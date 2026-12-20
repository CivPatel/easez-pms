/**
 * Versioned /api/v1 HTTP server for EasezPMS Phase 1 (IF-002, NFR-013, NFR-018).
 * Built on native node:http — zero external dependencies.
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { PmsError, toSafeErrorBody, validationError } from '../core/errors.ts';
import { assertPermission, type PermissionKey, type StaffRole } from '../core/rbac.ts';
import { RateLimiter } from '../core/security.ts';
import { BillingService } from '../modules/billing/service.ts';
import { FrontDeskService } from '../modules/front-desk/service.ts';
import { HousekeepingService } from '../modules/housekeeping/service.ts';
import { IdentityService, type AuthContext } from '../modules/identity/service.ts';
import { InventoryService } from '../modules/inventory/service.ts';
import { ReservationService } from '../modules/reservations/service.ts';
import type { MemoryStore } from '../store/memory-store.ts';
import type { BookingSource, PaymentMethod, PaymentStatus, TaskPriority } from '../store/types.ts';

const SESSION_COOKIE = 'easez_session';
const MAX_BODY_BYTES = 1_048_576; // 1 MB safety limit

export interface AppInstance {
  readonly server: http.Server;
  readonly store: MemoryStore;
  readonly identity: IdentityService;
  readonly inventory: InventoryService;
  readonly reservations: ReservationService;
  readonly frontDesk: FrontDeskService;
  readonly housekeeping: HousekeepingService;
  readonly billing: BillingService;
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(val);
  }
  return out;
}

function extractToken(req: IncomingMessage): string | null {
  const auth = req.headers.authorization;
  if (auth && auth.startsWith('Bearer ')) {
    return auth.slice(7).trim() || null;
  }
  const cookies = parseCookies(req.headers.cookie);
  return cookies[SESSION_COOKIE] ?? null;
}

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new PmsError({
        code: 'PAYLOAD_TOO_LARGE',
        category: 'validation',
        httpStatus: 413,
        message: 'Request body exceeds maximum allowed size.',
      });
    }
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw validationError('INVALID_JSON', 'Request body must be a JSON object.');
    }
    return parsed as Record<string, unknown>;
  } catch (e) {
    if (e instanceof PmsError) throw e;
    throw validationError('INVALID_JSON', 'Malformed JSON request body.');
  }
}

function securityHeaders(): Record<string, string> {
  return {
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
    ...(process.env.NODE_ENV === 'production'
      ? { 'Strict-Transport-Security': 'max-age=31536000; includeSubDomains' }
      : {}),
  };
}

function sendJson(res: ServerResponse, status: number, body: unknown, correlationId: string, extraHeaders?: Record<string, string>) {
  const payload = JSON.stringify(body, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'X-Correlation-Id': correlationId,
    'Cache-Control': 'no-store',
    ...securityHeaders(),
    ...extraHeaders,
  });
  res.end(payload);
}

function requireString(obj: Record<string, unknown>, key: string): string {
  const v = obj[key];
  if (typeof v !== 'string' || !v.trim()) {
    throw validationError('FIELD_REQUIRED', `Field "${key}" is required.`, key);
  }
  return v.trim();
}

export function createApp(store: MemoryStore, options?: { publicDir?: string }): AppInstance {
  const identity = new IdentityService(store);
  const inventory = new InventoryService(store);
  const reservations = new ReservationService(store, inventory);
  const frontDesk = new FrontDeskService(store, reservations);
  const housekeeping = new HousekeepingService(store);
  const billing = new BillingService(store);
  const loginLimiter = new RateLimiter(30, 60_000); // NFR-014 login abuse protection
  const publicDir = options?.publicDir ?? resolve(process.cwd(), 'public');

  let cachedIndexHtml: string | null = null;
  const loadIndexHtml = () => {
    if (process.env.NODE_ENV !== 'production' || cachedIndexHtml === null) {
      cachedIndexHtml = readFileSync(resolve(publicDir, 'index.html'), 'utf8');
    }
    return cachedIndexHtml;
  };

  const requireAuth = (req: IncomingMessage, correlationId: string): AuthContext => {
    const token = extractToken(req);
    if (!token) {
      throw new PmsError({
        code: 'UNAUTHENTICATED',
        category: 'authentication',
        httpStatus: 401,
        message: 'Authentication required.',
      });
    }
    return identity.authenticateSession(token, correlationId);
  };

  const server = http.createServer(async (req, res) => {
    const correlationId = (typeof req.headers['x-correlation-id'] === 'string' && req.headers['x-correlation-id'].trim()) || randomUUID();
    const method = req.method ?? 'GET';
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    try {
      // Health checks (NFR-018)
      if (method === 'GET' && path === '/api/health/live') {
        return sendJson(res, 200, { status: 'ok', service: 'easez-pms', version: '0.1.0' }, correlationId);
      }
      if (method === 'GET' && path === '/api/health/ready') {
        return sendJson(res, 200, { status: 'ready', properties: store.properties.size, rooms: store.rooms.size }, correlationId);
      }

      // Serve Phase 1 Web Console
      if (method === 'GET' && (path === '/' || path === '/index.html')) {
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'X-Correlation-Id': correlationId,
        });
        res.end(loadIndexHtml());
        return;
      }

      // Auth routes (FR-001 to FR-006)
      if (method === 'POST' && path === '/api/v1/auth/sign-in') {
        const clientIp = (req.socket.remoteAddress ?? 'unknown');
        const rl = loginLimiter.check(`login:${clientIp}`);
        if (!rl.allowed) {
          throw new PmsError({
            code: 'RATE_LIMITED',
            category: 'authentication',
            httpStatus: 429,
            message: `Too many sign-in attempts. Retry in ${rl.retryAfterSeconds}s.`,
            retryable: true,
          });
        }
        const body = await readJsonBody(req);
        const email = requireString(body, 'email');
        const password = requireString(body, 'password');
        const mfaCode = typeof body.mfaCode === 'string' ? body.mfaCode.trim() : undefined;
        const { token, context } = identity.signIn({
          email,
          password,
          ...(mfaCode ? { mfaCode } : {}),
          correlationId,
        });
        const cookieFlags = `HttpOnly; SameSite=Lax; Path=/; Max-Age=${12 * 3600}`;
        return sendJson(
          res,
          200,
          { token, session: formatAuthContext(context) },
          correlationId,
          { 'Set-Cookie': `${SESSION_COOKIE}=${encodeURIComponent(token)}; ${cookieFlags}` },
        );
      }

      if (method === 'POST' && path === '/api/v1/auth/sign-out') {
        const token = extractToken(req);
        if (token) identity.signOut(token, correlationId);
        return sendJson(
          res,
          200,
          { ok: true },
          correlationId,
          { 'Set-Cookie': `${SESSION_COOKIE}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0` },
        );
      }

      if (method === 'GET' && path === '/api/v1/auth/me') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { session: formatAuthContext(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/auth/active-property') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const propertyId = requireString(body, 'propertyId');
        const updated = identity.switchActiveProperty(ctx, propertyId);
        return sendJson(res, 200, { session: formatAuthContext(updated) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/auth/password-reset/request') {
        const body = await readJsonBody(req);
        const email = requireString(body, 'email');
        // Never leak whether email exists; token returned only for non-prod demo testing
        const { resetToken } = identity.requestPasswordReset(email);
        const includeDemoToken = process.env.NODE_ENV !== 'production' && resetToken !== null;
        return sendJson(
          res,
          200,
          { ok: true, message: 'If an active account exists, a reset link has been issued.', ...(includeDemoToken ? { devResetToken: resetToken } : {}) },
          correlationId,
        );
      }

      if (method === 'POST' && path === '/api/v1/auth/password-reset/confirm') {
        const body = await readJsonBody(req);
        const token = requireString(body, 'token');
        const newPassword = requireString(body, 'newPassword');
        identity.confirmPasswordReset(token, newPassword);
        return sendJson(res, 200, { ok: true }, correlationId);
      }

      // Staff management routes (FR-004)
      if (method === 'GET' && path === '/api/v1/staff') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { staff: identity.listStaff(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/staff/invite') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const member = identity.inviteStaff(ctx, {
          email: requireString(body, 'email'),
          fullName: requireString(body, 'fullName'),
          role: requireString(body, 'role') as StaffRole,
          tempPassword: requireString(body, 'tempPassword'),
        });
        return sendJson(res, 201, { member }, correlationId);
      }

      const deactivateMatch = path.match(/^\/api\/v1\/staff\/([^/]+)\/deactivate$/);
      if (method === 'POST' && deactivateMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reason = typeof body.reason === 'string' ? body.reason : 'deactivated_by_admin';
        const result = identity.deactivateStaff(ctx, deactivateMatch[1]!, reason);
        return sendJson(res, 200, result, correlationId);
      }

      const grantMatch = path.match(/^\/api\/v1\/staff\/([^/]+)\/grants$/);
      if (method === 'POST' && grantMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = identity.grantDelegatedPermission(
          ctx,
          grantMatch[1]!,
          requireString(body, 'permission') as PermissionKey,
          requireString(body, 'reason'),
        );
        return sendJson(res, 200, result, correlationId);
      }

      // Property & setup routes (FR-007 to FR-010)
      if (method === 'GET' && path === '/api/v1/property') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { property: inventory.getProperty(ctx) }, correlationId);
      }

      if (method === 'PATCH' && path === '/api/v1/property') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const updated = inventory.updateProperty(ctx, body);
        return sendJson(res, 200, { property: updated }, correlationId);
      }

      if (method === 'GET' && path === '/api/v1/property/setup-check') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, inventory.validatePropertySetup(ctx), correlationId);
      }

      // Room types & rooms (FR-009)
      if (method === 'GET' && path === '/api/v1/room-types') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { roomTypes: inventory.listRoomTypes(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/room-types') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const rt = inventory.createRoomType(ctx, {
          code: requireString(body, 'code'),
          name: requireString(body, 'name'),
          ...(typeof body.description === 'string' ? { description: body.description } : {}),
          maxAdults: Number(body.maxAdults ?? 2),
          maxChildren: Number(body.maxChildren ?? 0),
          maxOccupancy: Number(body.maxOccupancy ?? 2),
          baseRateMinor: Number(body.baseRateMinor ?? 0),
        });
        return sendJson(res, 201, { roomType: rt }, correlationId);
      }

      if (method === 'GET' && path === '/api/v1/rooms') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { rooms: inventory.listRooms(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/rooms') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const room = inventory.createRoom(ctx, {
          roomTypeId: requireString(body, 'roomTypeId'),
          roomNumber: requireString(body, 'roomNumber'),
          ...(typeof body.floor === 'string' ? { floor: body.floor } : {}),
          ...(typeof body.notes === 'string' ? { notes: body.notes } : {}),
        });
        return sendJson(res, 201, { room }, correlationId);
      }

      const roomMatch = path.match(/^\/api\/v1\/rooms\/([^/]+)$/);
      if (method === 'DELETE' && roomMatch) {
        const ctx = requireAuth(req, correlationId);
        const room = inventory.deactivateRoom(ctx, roomMatch[1]!);
        return sendJson(res, 200, { room }, correlationId);
      }

      // Rate plans (FR-011)
      if (method === 'GET' && path === '/api/v1/rate-plans') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { ratePlans: inventory.listRatePlans(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/rate-plans') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const ratePlan = inventory.createRatePlan(ctx, {
          roomTypeId: requireString(body, 'roomTypeId'),
          code: requireString(body, 'code'),
          name: requireString(body, 'name'),
          fallbackRateMinor: Number(body.fallbackRateMinor),
          ...(typeof body.isDefault === 'boolean' ? { isDefault: body.isDefault } : {}),
        });
        return sendJson(res, 201, { ratePlan }, correlationId);
      }

      const ratePlanPatchMatch = path.match(/^\/api\/v1\/rate-plans\/([^/]+)$/);
      if (method === 'PATCH' && ratePlanPatchMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const ratePlan = inventory.updateRatePlan(ctx, ratePlanPatchMatch[1]!, {
          ...(body.fallbackRateMinor !== undefined ? { fallbackRateMinor: Number(body.fallbackRateMinor) } : {}),
          ...(typeof body.name === 'string' ? { name: body.name } : {}),
        });
        return sendJson(res, 200, { ratePlan }, correlationId);
      }

      const rateDateMatch = path.match(/^\/api\/v1\/rate-plans\/([^/]+)\/dates$/);
      if (method === 'POST' && rateDateMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const dateOverride = inventory.setRatePlanDateOverride(ctx, {
          ratePlanId: rateDateMatch[1]!,
          startDate: requireString(body, 'startDate'),
          endDate: requireString(body, 'endDate'),
          nightlyRateMinor: Number(body.nightlyRateMinor),
        });
        return sendJson(res, 201, { dateOverride }, correlationId);
      }

      const rateDateDelMatch = path.match(/^\/api\/v1\/rate-plans\/([^/]+)\/dates\/([^/]+)$/);
      if (method === 'DELETE' && rateDateDelMatch) {
        const ctx = requireAuth(req, correlationId);
        const result = inventory.deleteRatePlanDateOverride(ctx, rateDateDelMatch[1]!, rateDateDelMatch[2]!);
        return sendJson(res, 200, result, correlationId);
      }

      // Out-of-order blocks (FR-018)
      if (method === 'GET' && path === '/api/v1/blocks') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { blocks: inventory.listBlocks(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/blocks') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const block = inventory.scheduleOutOfOrderBlock(ctx, {
          roomId: requireString(body, 'roomId'),
          startDate: requireString(body, 'startDate'),
          endDate: requireString(body, 'endDate'),
          reason: requireString(body, 'reason'),
        });
        return sendJson(res, 201, { block }, correlationId);
      }

      // Availability & Quotes (FR-012, FR-016)
      if (method === 'GET' && path === '/api/v1/availability') {
        const ctx = requireAuth(req, correlationId);
        const checkIn = url.searchParams.get('checkIn') ?? '';
        const checkOut = url.searchParams.get('checkOut') ?? '';
        const adults = Number(url.searchParams.get('adults') ?? '2');
        const children = Number(url.searchParams.get('children') ?? '0');
        const roomTypeId = url.searchParams.get('roomTypeId') ?? undefined;
        const availability = inventory.searchAvailability(ctx, {
          checkInDate: checkIn,
          checkOutDate: checkOut,
          adults,
          children,
          ...(roomTypeId ? { roomTypeId } : {}),
        });
        return sendJson(res, 200, availability, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/quotes') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const quote = inventory.quoteStayRate(ctx, {
          roomTypeId: requireString(body, 'roomTypeId'),
          ...(typeof body.ratePlanId === 'string' ? { ratePlanId: body.ratePlanId } : {}),
          checkInDate: requireString(body, 'checkInDate'),
          checkOutDate: requireString(body, 'checkOutDate'),
        });
        return sendJson(res, 200, { quote }, correlationId);
      }

      // Atomic reservation test endpoint (FR-013, UAT-02)
      if (method === 'POST' && path === '/api/v1/inventory/reserve') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const commitment = await inventory.reserveCapacityAtomically(ctx, {
          roomTypeId: requireString(body, 'roomTypeId'),
          checkInDate: requireString(body, 'checkInDate'),
          checkOutDate: requireString(body, 'checkOutDate'),
          ...(typeof body.assignedRoomId === 'string' ? { assignedRoomId: body.assignedRoomId } : {}),
        });
        return sendJson(res, 201, { commitment }, correlationId);
      }

      // Guests (FR-026, FR-027, FR-028)
      if (method === 'GET' && path === '/api/v1/guests') {
        const ctx = requireAuth(req, correlationId);
        const q = url.searchParams.get('q') ?? '';
        return sendJson(res, 200, { guests: reservations.searchGuests(ctx, q) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/guests') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = reservations.createGuest(ctx, {
          firstName: requireString(body, 'firstName'),
          lastName: requireString(body, 'lastName'),
          email: typeof body.email === 'string' ? body.email : null,
          phone: typeof body.phone === 'string' ? body.phone : null,
          city: typeof body.city === 'string' ? body.city : null,
          stateRegion: typeof body.stateRegion === 'string' ? body.stateRegion : null,
          notes: typeof body.notes === 'string' ? body.notes : null,
        });
        return sendJson(res, 201, result, correlationId);
      }

      const guestPatchMatch = path.match(/^\/api\/v1\/guests\/([^/]+)$/);
      if (method === 'PATCH' && guestPatchMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const guest = reservations.updateGuest(ctx, guestPatchMatch[1]!, body);
        return sendJson(res, 200, { guest }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/guests/merge') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = reservations.mergeGuests(
          ctx,
          requireString(body, 'sourceGuestId'),
          requireString(body, 'targetGuestId'),
          requireString(body, 'reason'),
        );
        return sendJson(res, 200, result, correlationId);
      }

      // Reservations (FR-020 to FR-029)
      if (method === 'GET' && path === '/api/v1/reservations') {
        const ctx = requireAuth(req, correlationId);
        const dateFilter = url.searchParams.get('date');
        let list = reservations.searchReservations(ctx, {
          ...(url.searchParams.get('q') ? { query: url.searchParams.get('q')! } : {}),
          ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
          ...(url.searchParams.get('checkIn') ? { checkInDate: url.searchParams.get('checkIn')! } : {}),
        });
        if (dateFilter && /^\d{4}-\d{2}-\d{2}$/.test(dateFilter)) {
          list = list.filter(
            (r) =>
              r.checkInDate === dateFilter ||
              r.checkOutDate === dateFilter ||
              (r.checkInDate <= dateFilter && dateFilter < r.checkOutDate),
          );
        }
        return sendJson(res, 200, { reservations: list }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/reservations') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const guestObj = typeof body.guest === 'object' && body.guest !== null ? (body.guest as Record<string, unknown>) : undefined;
        const rateOvObj = typeof body.rateOverride === 'object' && body.rateOverride !== null ? (body.rateOverride as Record<string, unknown>) : undefined;
        const result = await reservations.createReservation(ctx, {
          ...(typeof body.guestId === 'string' && body.guestId.trim() ? { guestId: body.guestId.trim() } : {}),
          ...(guestObj
            ? {
                guest: {
                  firstName: requireString(guestObj, 'firstName'),
                  lastName: requireString(guestObj, 'lastName'),
                  email: typeof guestObj.email === 'string' ? guestObj.email : null,
                  phone: typeof guestObj.phone === 'string' ? guestObj.phone : null,
                  addressLine1: typeof guestObj.addressLine1 === 'string' ? guestObj.addressLine1 : null,
                  city: typeof guestObj.city === 'string' ? guestObj.city : null,
                  stateRegion: typeof guestObj.stateRegion === 'string' ? guestObj.stateRegion : null,
                  postalCode: typeof guestObj.postalCode === 'string' ? guestObj.postalCode : null,
                  countryCode: typeof guestObj.countryCode === 'string' ? guestObj.countryCode : null,
                  notes: typeof guestObj.notes === 'string' ? guestObj.notes : null,
                },
              }
            : {}),
          roomTypeId: requireString(body, 'roomTypeId'),
          ...(typeof body.ratePlanId === 'string' && body.ratePlanId ? { ratePlanId: body.ratePlanId } : {}),
          ...(typeof body.assignedRoomId === 'string' && body.assignedRoomId ? { assignedRoomId: body.assignedRoomId } : {}),
          checkInDate: requireString(body, 'checkInDate'),
          checkOutDate: requireString(body, 'checkOutDate'),
          adults: Number(body.adults ?? 2),
          children: Number(body.children ?? 0),
          bookingSource: (typeof body.bookingSource === 'string' ? body.bookingSource : 'direct') as BookingSource,
          ...(typeof body.specialRequests === 'string' ? { specialRequests: body.specialRequests } : {}),
          ...(typeof body.internalNotes === 'string' ? { internalNotes: body.internalNotes } : {}),
          ...(typeof body.sendEmailConfirmation === 'boolean' ? { sendEmailConfirmation: body.sendEmailConfirmation } : {}),
          ...(rateOvObj
            ? {
                rateOverride: {
                  nightlyRateMinor: Number(rateOvObj.nightlyRateMinor),
                  reason: requireString(rateOvObj, 'reason'),
                },
              }
            : {}),
        });
        return sendJson(res, 201, result, correlationId);
      }

      const resConfHtmlMatch = path.match(/^\/reservations\/([^/]+)\/confirmation$/);
      if (method === 'GET' && resConfHtmlMatch) {
        const ctx = requireAuth(req, correlationId);
        const html = reservations.renderPrintableConfirmationHtml(ctx, resConfHtmlMatch[1]!);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'X-Correlation-Id': correlationId,
        });
        res.end(html);
        return;
      }

      const resDetailMatch = path.match(/^\/api\/v1\/reservations\/([^/]+)$/);
      if (method === 'GET' && resDetailMatch) {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { reservation: reservations.getReservation(ctx, resDetailMatch[1]!) }, correlationId);
      }
      if (method === 'PATCH' && resDetailMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = await reservations.modifyReservation(ctx, resDetailMatch[1]!, {
          expectedVersion: Number(body.expectedVersion),
          ...(typeof body.checkInDate === 'string' ? { checkInDate: body.checkInDate } : {}),
          ...(typeof body.checkOutDate === 'string' ? { checkOutDate: body.checkOutDate } : {}),
          ...(typeof body.roomTypeId === 'string' ? { roomTypeId: body.roomTypeId } : {}),
          ...(body.adults !== undefined ? { adults: Number(body.adults) } : {}),
          ...(body.children !== undefined ? { children: Number(body.children) } : {}),
          ...(body.assignedRoomId !== undefined ? { assignedRoomId: body.assignedRoomId as string | null } : {}),
          ...(body.specialRequests !== undefined ? { specialRequests: body.specialRequests as string | null } : {}),
          ...(body.internalNotes !== undefined ? { internalNotes: body.internalNotes as string | null } : {}),
        });
        return sendJson(res, 200, result, correlationId);
      }

      const resCancelMatch = path.match(/^\/api\/v1\/reservations\/([^/]+)\/cancel$/);
      if (method === 'POST' && resCancelMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reservation = reservations.cancelReservation(
          ctx,
          resCancelMatch[1]!,
          requireString(body, 'reason'),
          Boolean(body.applyPolicyFee),
        );
        return sendJson(res, 200, { reservation }, correlationId);
      }

      const resNoShowMatch = path.match(/^\/api\/v1\/reservations\/([^/]+)\/no-show$/);
      if (method === 'POST' && resNoShowMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reservation = reservations.markNoShow(
          ctx,
          resNoShowMatch[1]!,
          typeof body.reason === 'string' && body.reason.trim() ? body.reason.trim() : 'Guest did not arrive',
        );
        return sendJson(res, 200, { reservation }, correlationId);
      }

      const resReinstateMatch = path.match(/^\/api\/v1\/reservations\/([^/]+)\/reinstate$/);
      if (method === 'POST' && resReinstateMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reservation = await reservations.reinstateReservation(ctx, resReinstateMatch[1]!, requireString(body, 'reason'));
        return sendJson(res, 200, { reservation }, correlationId);
      }

      const resEmailMatch = path.match(/^\/api\/v1\/reservations\/([^/]+)\/send-confirmation$/);
      if (method === 'POST' && resEmailMatch) {
        const ctx = requireAuth(req, correlationId);
        const delivery = reservations.sendConfirmationEmail(ctx, resEmailMatch[1]!);
        return sendJson(res, 200, { delivery }, correlationId);
      }

      // 30-Day Room Availability Calendar (FR-015, NFR-006)
      if (method === 'GET' && path === '/api/v1/calendar') {
        const ctx = requireAuth(req, correlationId);
        const cal = reservations.getRoomCalendar(ctx, {
          ...(url.searchParams.get('startDate') ? { startDate: url.searchParams.get('startDate')! } : {}),
          ...(url.searchParams.get('days') ? { days: Number(url.searchParams.get('days')) } : {}),
          ...(url.searchParams.get('roomTypeId') ? { roomTypeId: url.searchParams.get('roomTypeId')! } : {}),
          ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
        });
        return sendJson(res, 200, cal, correlationId);
      }

      // Front Desk Operations (FR-030 to FR-038)
      if (method === 'GET' && path === '/api/v1/front-desk/queues') {
        const ctx = requireAuth(req, correlationId);
        const dateParam = url.searchParams.get('date') ?? undefined;
        return sendJson(res, 200, frontDesk.getQueues(ctx, dateParam), correlationId);
      }

      const fdAssignMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/assign-room$/);
      if (method === 'POST' && fdAssignMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reservation = await frontDesk.assignRoom(ctx, fdAssignMatch[1]!, requireString(body, 'roomId'));
        return sendJson(res, 200, { reservation }, correlationId);
      }

      const fdCheckInMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/check-in$/);
      if (method === 'POST' && fdCheckInMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reservation = await frontDesk.checkIn(ctx, fdCheckInMatch[1]!, {
          ...(typeof body.roomId === 'string' && body.roomId ? { roomId: body.roomId } : {}),
          ...(typeof body.depositSatisfied === 'boolean' ? { depositSatisfied: body.depositSatisfied } : {}),
          ...(typeof body.allowReadinessException === 'boolean' ? { allowReadinessException: body.allowReadinessException } : {}),
          ...(typeof body.exceptionReason === 'string' ? { exceptionReason: body.exceptionReason } : {}),
        });
        return sendJson(res, 200, { reservation }, correlationId);
      }

      const fdStayDatesMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/stay-dates$/);
      if (method === 'POST' && fdStayDatesMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = await frontDesk.extendOrShortenStay(ctx, fdStayDatesMatch[1]!, requireString(body, 'newCheckOutDate'));
        return sendJson(res, 200, result, correlationId);
      }

      const fdTransferMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/transfer$/);
      if (method === 'POST' && fdTransferMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = await frontDesk.transferRoom(ctx, fdTransferMatch[1]!, requireString(body, 'newRoomId'), requireString(body, 'reason'));
        return sendJson(res, 200, result, correlationId);
      }

      const fdCheckOutMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/check-out$/);
      if (method === 'POST' && fdCheckOutMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = frontDesk.checkOut(ctx, fdCheckOutMatch[1]!, {
          ...(typeof body.balanceSettled === 'boolean' ? { balanceSettled: body.balanceSettled } : {}),
          ...(typeof body.exceptionReason === 'string' ? { exceptionReason: body.exceptionReason } : {}),
        });
        return sendJson(res, 200, result, correlationId);
      }

      const fdReopenMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/reopen$/);
      if (method === 'POST' && fdReopenMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const reservation = frontDesk.reopenStay(ctx, fdReopenMatch[1]!, requireString(body, 'reason'));
        return sendJson(res, 200, { reservation }, correlationId);
      }

      const fdNoteMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/notes$/);
      if (method === 'POST' && fdNoteMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const event = frontDesk.addOperationalNote(ctx, fdNoteMatch[1]!, requireString(body, 'note'));
        return sendJson(res, 201, { event }, correlationId);
      }

      const fdTimelineMatch = path.match(/^\/api\/v1\/front-desk\/reservations\/([^/]+)\/timeline$/);
      if (method === 'GET' && fdTimelineMatch) {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { timeline: frontDesk.getTimeline(ctx, fdTimelineMatch[1]!) }, correlationId);
      }

      // Housekeeping & Maintenance + Live SSE Stream (FR-039 to FR-047)
      if (method === 'GET' && path === '/api/v1/events/stream') {
        const ctx = requireAuth(req, correlationId);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive',
          'X-Correlation-Id': correlationId,
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ propertyId: ctx.activeProperty.id })}\n\n`);
        const unsubscribe = housekeeping.subscribe(ctx.activeProperty.id, (evt) => {
          res.write(`event: ${evt.type}\ndata: ${JSON.stringify(evt)}\n\n`);
        });
        const heartbeat = setInterval(() => {
          res.write(': keepalive\n\n');
        }, 25_000);
        req.on('close', () => {
          clearInterval(heartbeat);
          unsubscribe();
        });
        return;
      }

      if (method === 'GET' && path === '/api/v1/housekeeping/summary') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, housekeeping.getSummary(ctx), correlationId);
      }

      if (method === 'GET' && path === '/api/v1/housekeeping/tasks') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(
          res,
          200,
          {
            tasks: housekeeping.listTasks(ctx, {
              ...(url.searchParams.get('status') ? { status: url.searchParams.get('status')! } : {}),
              ...(url.searchParams.get('dueDate') ? { dueDate: url.searchParams.get('dueDate')! } : {}),
              ...(url.searchParams.get('mine') === 'true' ? { mineOnly: true } : {}),
            }),
          },
          correlationId,
        );
      }

      if (method === 'POST' && path === '/api/v1/housekeeping/tasks') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const task = housekeeping.createTask(ctx, {
          roomId: requireString(body, 'roomId'),
          ...(typeof body.priority === 'string' ? { priority: body.priority as TaskPriority } : {}),
          ...(typeof body.dueDate === 'string' ? { dueDate: body.dueDate } : {}),
          ...(typeof body.assignedToUserId === 'string' ? { assignedToUserId: body.assignedToUserId } : {}),
          ...(typeof body.operationalNotes === 'string' ? { operationalNotes: body.operationalNotes } : {}),
        });
        return sendJson(res, 201, { task }, correlationId);
      }

      const hkAssignMatch = path.match(/^\/api\/v1\/housekeeping\/tasks\/([^/]+)\/assign$/);
      if (method === 'POST' && hkAssignMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const task = housekeeping.assignTask(ctx, hkAssignMatch[1]!, {
          assignedToUserId: requireString(body, 'assignedToUserId'),
          ...(typeof body.priority === 'string' ? { priority: body.priority as TaskPriority } : {}),
          ...(typeof body.dueDate === 'string' ? { dueDate: body.dueDate } : {}),
          ...(body.expectedVersion !== undefined ? { expectedVersion: Number(body.expectedVersion) } : {}),
        });
        return sendJson(res, 200, { task }, correlationId);
      }

      const hkProgressMatch = path.match(/^\/api\/v1\/housekeeping\/tasks\/([^/]+)\/progress$/);
      if (method === 'POST' && hkProgressMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const task = housekeeping.updateTaskProgress(ctx, hkProgressMatch[1]!, {
          action: requireString(body, 'action') as 'start' | 'complete',
          expectedVersion: Number(body.expectedVersion),
          ...(typeof body.operationalNotes === 'string' ? { operationalNotes: body.operationalNotes } : {}),
        });
        return sendJson(res, 200, { task }, correlationId);
      }

      const hkInspectMatch = path.match(/^\/api\/v1\/housekeeping\/rooms\/([^/]+)\/inspect$/);
      if (method === 'POST' && hkInspectMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = housekeeping.inspectRoom(ctx, hkInspectMatch[1]!, {
          passed: Boolean(body.passed),
          ...(typeof body.notes === 'string' ? { notes: body.notes } : {}),
          ...(typeof body.taskId === 'string' ? { taskId: body.taskId } : {}),
          ...(body.expectedRoomVersion !== undefined ? { expectedRoomVersion: Number(body.expectedRoomVersion) } : {}),
        });
        return sendJson(res, 200, result, correlationId);
      }

      if (method === 'GET' && path === '/api/v1/maintenance/issues') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { issues: housekeeping.listMaintenanceIssues(ctx) }, correlationId);
      }

      if (method === 'POST' && path === '/api/v1/maintenance/issues') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = housekeeping.reportMaintenanceIssue(ctx, {
          roomId: requireString(body, 'roomId'),
          title: requireString(body, 'title'),
          description: requireString(body, 'description'),
          ...(typeof body.priority === 'string' ? { priority: body.priority as TaskPriority } : {}),
          ...(typeof body.removesInventory === 'boolean' ? { removesInventory: body.removesInventory } : {}),
          ...(typeof body.blockStartDate === 'string' ? { blockStartDate: body.blockStartDate } : {}),
          ...(typeof body.blockEndDate === 'string' ? { blockEndDate: body.blockEndDate } : {}),
        });
        return sendJson(res, 201, result, correlationId);
      }

      const maintResolveMatch = path.match(/^\/api\/v1\/maintenance\/issues\/([^/]+)\/resolve$/);
      if (method === 'POST' && maintResolveMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = housekeeping.resolveMaintenanceAndReturnToService(
          ctx,
          maintResolveMatch[1]!,
          requireString(body, 'resolutionNotes'),
        );
        return sendJson(res, 200, result, correlationId);
      }

      // Billing, Immutable Ledger, Payments, Invoices, Night Audit & Reports (FR-048 to FR-066)
      const folioMatch = path.match(/^\/api\/v1\/folios\/([^/]+)$/);
      if (method === 'GET' && folioMatch) {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, billing.getFolioSummary(ctx, folioMatch[1]!), correlationId);
      }

      const folioChargeMatch = path.match(/^\/api\/v1\/folios\/([^/]+)\/charges$/);
      if (method === 'POST' && folioChargeMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const idemp = typeof req.headers['idempotency-key'] === 'string' ? req.headers['idempotency-key'].trim() : undefined;
        const result = billing.postManualCharge(ctx, folioChargeMatch[1]!, {
          description: requireString(body, 'description'),
          quantity: Number(body.quantity ?? 1),
          unitAmountMinor: Number(body.unitAmountMinor),
          ...(typeof body.businessDate === 'string' ? { businessDate: body.businessDate } : {}),
          ...(typeof body.applyFeeTaxes === 'boolean' ? { applyFeeTaxes: body.applyFeeTaxes } : {}),
          ...(idemp ? { chargeKey: idemp } : {}),
        });
        return sendJson(res, result.duplicate ? 200 : 201, result, correlationId);
      }

      const folioPaymentMatch = path.match(/^\/api\/v1\/folios\/([^/]+)\/payments$/);
      if (method === 'POST' && folioPaymentMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = billing.recordPayment(ctx, folioPaymentMatch[1]!, {
          method: requireString(body, 'method') as PaymentMethod,
          amountMinor: Number(body.amountMinor),
          referenceNumber: requireString(body, 'referenceNumber'),
          ...(typeof body.status === 'string' ? { status: body.status as PaymentStatus } : {}),
          ...(typeof body.transactionDate === 'string' ? { transactionDate: body.transactionDate } : {}),
          rawPayloadCheck: body,
        });
        return sendJson(res, 201, result, correlationId);
      }

      const refundMatch = path.match(/^\/api\/v1\/payments\/([^/]+)\/refund$/);
      if (method === 'POST' && refundMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = billing.recordRefund(ctx, refundMatch[1]!, {
          amountMinor: Number(body.amountMinor),
          referenceNumber: requireString(body, 'referenceNumber'),
          reason: requireString(body, 'reason'),
          ...(typeof body.status === 'string' ? { status: body.status as PaymentStatus } : {}),
        });
        return sendJson(res, 201, result, correlationId);
      }

      const reverseEntryMatch = path.match(/^\/api\/v1\/folio-entries\/([^/]+)\/reverse$/);
      if (method === 'POST' && reverseEntryMatch) {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = billing.reverseFolioEntry(ctx, reverseEntryMatch[1]!, requireString(body, 'reason'));
        return sendJson(res, 201, result, correlationId);
      }

      const issueInvMatch = path.match(/^\/api\/v1\/folios\/([^/]+)\/invoices$/);
      if (method === 'POST' && issueInvMatch) {
        const ctx = requireAuth(req, correlationId);
        const invoice = billing.issueInvoice(ctx, issueInvMatch[1]!);
        return sendJson(res, 201, { invoice }, correlationId);
      }

      const invHtmlMatch = path.match(/^\/invoices\/([^/]+)$/);
      if (method === 'GET' && invHtmlMatch) {
        const ctx = requireAuth(req, correlationId);
        const html = billing.renderPrintableInvoiceHtml(ctx, invHtmlMatch[1]!);
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'X-Content-Type-Options': 'nosniff',
          'X-Correlation-Id': correlationId,
        });
        res.end(html);
        return;
      }

      if (method === 'GET' && path === '/api/v1/night-audit/preview') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, billing.previewNightAudit(ctx), correlationId);
      }

      if (method === 'POST' && path === '/api/v1/night-audit/close') {
        const ctx = requireAuth(req, correlationId);
        const body = await readJsonBody(req);
        const result = await billing.closeBusinessDate(ctx, {
          ...(typeof body.overrideReason === 'string' ? { overrideReason: body.overrideReason } : {}),
          ...(typeof body.targetDate === 'string' ? { targetDate: body.targetDate } : {}),
        });
        return sendJson(res, 200, result, correlationId);
      }

      if (method === 'GET' && path === '/api/v1/night-audit/history') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, { runs: billing.getNightAuditHistory(ctx) }, correlationId);
      }

      if (method === 'GET' && path === '/api/v1/dashboard') {
        const ctx = requireAuth(req, correlationId);
        return sendJson(res, 200, billing.getDashboard(ctx), correlationId);
      }

      if (method === 'GET' && path === '/api/v1/home-snapshot') {
        const ctx = requireAuth(req, correlationId);
        const prop = ctx.activeProperty;
        const requestedDate = url.searchParams.get('date');
        const bDate = requestedDate && /^\d{4}-\d{2}-\d{2}$/.test(requestedDate) ? requestedDate : prop.currentBusinessDate;
        const isToday = bDate === prop.currentBusinessDate;
        const rooms = Array.from(store.rooms.values()).filter((r) => r.propertyId === prop.id && r.isActive);
        const roomTypes = Array.from(store.roomTypes.values()).filter((rt) => rt.propertyId === prop.id && rt.isActive);
        const resList = Array.from(store.reservations.values()).filter((r) => r.propertyId === prop.id);
        const blocks = Array.from(store.roomBlocks.values()).filter(
          (b) => b.propertyId === prop.id && b.isActive && b.startDate <= bDate && b.endDate > bDate,
        );
        const blockedRoomIds = new Set(blocks.map((b) => b.roomId));

        const arrivalsTotal = resList.filter((r) => (r.status === 'confirmed' || r.status === 'checked_in') && r.checkInDate === bDate).length;
        const checkInsCompleted = resList.filter((r) => r.status === 'checked_in' && r.checkInDate === bDate).length;
        const checkInsRemaining = resList.filter((r) => r.status === 'confirmed' && r.checkInDate === bDate).length;
        const stayovers = resList.filter((r) => (isToday ? r.status === 'checked_in' : (r.status === 'confirmed' || r.status === 'checked_in')) && r.checkInDate < bDate && r.checkOutDate > bDate).length;
        const departuresTotal = resList.filter((r) => (isToday ? (r.status === 'checked_in' || r.status === 'checked_out') : (r.status === 'confirmed' || r.status === 'checked_in' || r.status === 'checked_out')) && r.checkOutDate === bDate).length;
        const inHouse = isToday
          ? resList.filter((r) => r.status === 'checked_in').length
          : resList.filter((r) => (r.status === 'confirmed' || r.status === 'checked_in') && r.checkInDate <= bDate && bDate < r.checkOutDate).length;
        const outOfOrder = rooms.filter((r) => r.operationalStatus === 'out_of_order' || blockedRoomIds.has(r.id)).length;
        const vacantDirty = rooms.filter((r) => r.occupancyStatus === 'vacant' && r.operationalStatus === 'in_service' && r.cleanlinessStatus === 'dirty').length;
        const awaitingInspection = rooms.filter((r) => r.occupancyStatus === 'vacant' && r.operationalStatus === 'in_service' && r.cleanlinessStatus === 'clean').length;
        const vacantReady = rooms.filter(
          (r) =>
            r.occupancyStatus === 'vacant' &&
            r.operationalStatus === 'in_service' &&
            !blockedRoomIds.has(r.id) &&
            (prop.inspectionRequired ? r.cleanlinessStatus === 'inspected' : (r.cleanlinessStatus === 'clean' || r.cleanlinessStatus === 'inspected')),
        ).length;
        const sellableRooms = Math.max(rooms.length - outOfOrder, 0);
        const occupancyPercent = sellableRooms > 0 ? Math.round((inHouse / sellableRooms) * 100) : 0;

        // Expected ADR from active in-house/arriving rate plans or fallback avg
        const activeToday = resList.filter((r) => (r.status === 'confirmed' || r.status === 'checked_in') && r.checkInDate <= bDate && bDate < r.checkOutDate);
        let expectedAdrMinor = 0n;
        if (activeToday.length > 0) {
          const sum = activeToday.reduce((acc, r) => {
            const snap = store.getRateSnapshotsForReservation(prop.id, r.id).find((s) => s.stayDate === bDate);
            return acc + (snap ? snap.effectiveRateMinor : r.quotedSubtotalMinor);
          }, 0n);
          expectedAdrMinor = sum / BigInt(activeToday.length);
        } else if (roomTypes.length > 0) {
          expectedAdrMinor = roomTypes.reduce((acc, rt) => acc + rt.baseRateMinor, 0n) / BigInt(roomTypes.length);
        }

        const roomTypeBars = roomTypes.map((rt) => {
          const rtRooms = rooms.filter((r) => r.roomTypeId === rt.id);
          const rtRoomIds = new Set(rtRooms.map((r) => r.id));
          const ooo = blocks.filter((b) => rtRoomIds.has(b.roomId)).length;
          const committed = Array.from(store.commitments.values()).filter(
            (c) => c.propertyId === prop.id && c.roomTypeId === rt.id && (c.status === 'confirmed' || c.status === 'checked_in') && c.checkInDate <= bDate && bDate < c.checkOutDate,
          ).length;
          const plan = Array.from(store.ratePlans.values()).find((rp) => rp.propertyId === prop.id && rp.roomTypeId === rt.id && rp.isDefault);
          const dateOv = plan
            ? Array.from(store.ratePlanDates.values()).find((d) => d.propertyId === prop.id && d.ratePlanId === plan.id && d.startDate <= bDate && bDate <= d.endDate)
            : undefined;
          return {
            roomTypeId: rt.id,
            code: rt.code,
            name: rt.name,
            total: rtRooms.length,
            available: Math.max(rtRooms.length - ooo - committed, 0),
            rateMinor: (dateOv?.nightlyRateMinor ?? plan?.fallbackRateMinor ?? rt.baseRateMinor).toString(),
          };
        });

        const totalAvailable = roomTypeBars.reduce((acc, b) => acc + b.available, 0);
        const openMaint = Array.from(store.maintenanceIssues.values()).filter((m) => m.propertyId === prop.id && m.status !== 'resolved' && m.status !== 'closed');

        const alerts: Array<{ severity: 'high' | 'warn' | 'info'; title: string; detail: string; tab: string }> = [];
        if (checkInsRemaining > 0) {
          alerts.push({ severity: 'info', title: `${checkInsRemaining} arrival${checkInsRemaining > 1 ? 's' : ''} awaiting check-in`, detail: `Ready for front desk processing on ${bDate}.`, tab: 'arrivals' });
        }
        if (openMaint.length > 0) {
          alerts.push({ severity: 'high', title: `${openMaint.length} open maintenance issue${openMaint.length > 1 ? 's' : ''}`, detail: openMaint[0]!.title, tab: 'maintenance' });
        }
        if (awaitingInspection > 0) {
          alerts.push({ severity: 'warn', title: `${awaitingInspection} room${awaitingInspection > 1 ? 's' : ''} awaiting inspection`, detail: 'Clean rooms require inspection before check-in.', tab: 'housekeeping' });
        }
        if (vacantDirty > 0) {
          alerts.push({ severity: 'warn', title: `${vacantDirty} vacant/dirty room${vacantDirty > 1 ? 's' : ''}`, detail: 'Assigned to housekeeping turnaround queue.', tab: 'housekeeping' });
        }

        const recentEvents = ctx.membership.role === 'housekeeping'
          ? []
          : store.getAuditEventsForProperty(prop.id, 6).map((e) => ({ action: e.action, reason: e.reason, outcome: e.outcome, createdAt: e.createdAt }));

        return sendJson(
          res,
          200,
          {
            property: {
              id: prop.id,
              name: prop.name,
              code: prop.code,
              currencyCode: prop.currencyCode,
              timezone: prop.timezone,
              businessDate: bDate,
            },
            kpis: {
              occupancyPercent,
              expectedAdrMinor: expectedAdrMinor.toString(),
              arrivalsTotal,
              checkInsCompleted,
              checkInsRemaining,
              departuresTotal,
              vacantDirty,
              awaitingInspection,
              vacantReady,
              stayovers,
              inHouse,
              outOfOrder,
              totalRooms: rooms.length,
              sellableRooms,
              totalAvailable,
            },
            roomTypeBars,
            alerts,
            recentEvents,
            isHkLimited: ctx.membership.role === 'housekeeping',
          },
          correlationId,
        );
      }

      if (method === 'GET' && path === '/api/v1/reports/financial') {
        const ctx = requireAuth(req, correlationId);
        const startDate = url.searchParams.get('startDate') ?? ctx.activeProperty.currentBusinessDate;
        const endDate = url.searchParams.get('endDate') ?? ctx.activeProperty.currentBusinessDate;
        return sendJson(res, 200, billing.getFinancialReport(ctx, startDate, endDate), correlationId);
      }

      if (method === 'GET' && path === '/api/v1/reports/export.csv') {
        const ctx = requireAuth(req, correlationId);
        const startDate = url.searchParams.get('startDate') ?? ctx.activeProperty.currentBusinessDate;
        const endDate = url.searchParams.get('endDate') ?? ctx.activeProperty.currentBusinessDate;
        const csv = billing.exportTransactionsCsv(ctx, startDate, endDate);
        res.writeHead(200, {
          'Content-Type': 'text/csv; charset=utf-8',
          'Content-Disposition': `attachment; filename="easezpms-${ctx.activeProperty.code}-${startDate}.csv"`,
          'X-Content-Type-Options': 'nosniff',
          'X-Correlation-Id': correlationId,
        });
        res.end(csv);
        return;
      }

      // Audit events (NFR-013)
      if (method === 'GET' && path === '/api/v1/audit-events') {
        const ctx = requireAuth(req, correlationId);
        assertPermission(ctx.membership, ctx.activeProperty.id, 'audit.read');
        const events = store.getAuditEventsForProperty(ctx.activeProperty.id, 100);
        return sendJson(res, 200, { events }, correlationId);
      }

      return sendJson(
        res,
        404,
        { error: { code: 'NOT_FOUND', category: 'not_found', message: `Route not found: ${method} ${path}`, retryable: false, correlationId } },
        correlationId,
      );
    } catch (err) {
      const safe = toSafeErrorBody(err, correlationId);
      return sendJson(res, safe.status, safe.body, correlationId);
    }
  });

  return { server, store, identity, inventory, reservations, frontDesk, housekeeping, billing };
}

function formatAuthContext(ctx: AuthContext) {
  return {
    user: ctx.user,
    role: ctx.membership.role,
    delegatedGrants: ctx.membership.delegatedGrants,
    activeProperty: {
      id: ctx.activeProperty.id,
      code: ctx.activeProperty.code,
      name: ctx.activeProperty.name,
      timezone: ctx.activeProperty.timezone,
      currencyCode: ctx.activeProperty.currencyCode,
      currentBusinessDate: ctx.activeProperty.currentBusinessDate,
    },
    availableProperties: ctx.availableProperties,
  };
}
