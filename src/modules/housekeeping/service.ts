/**
 * Housekeeping, Inspection, Maintenance & Live Status Visibility Service (Phase 4).
 * Enforces FR-039 to FR-047, BR-003, BR-007, NFR-012, and UAT-05.
 */

import { randomUUID } from 'node:crypto';
import { conflictError, PmsError, validationError } from '../../core/errors.ts';
import { evaluateRoomReadiness, getStayNights, rangesOverlap } from '../../core/inventory.ts';
import { assertPermission } from '../../core/rbac.ts';
import type { MemoryStore } from '../../store/memory-store.ts';
import type {
  HousekeepingTaskRecord,
  MaintenanceIssueRecord,
  RoomBlockRecord,
  RoomRecord,
  TaskPriority,
} from '../../store/types.ts';
import type { AuthContext } from '../identity/service.ts';

export interface LiveStatusEvent {
  readonly eventId: string;
  readonly propertyId: string;
  readonly type: 'room_status_changed' | 'hk_task_updated' | 'maintenance_updated';
  readonly roomId: string;
  readonly roomNumber: string;
  readonly payload: Readonly<Record<string, unknown>>;
  readonly timestamp: string;
}

type EventListener = (event: LiveStatusEvent) => void;

export class HousekeepingService {
  private readonly store: MemoryStore;
  private readonly listeners = new Map<string, Set<EventListener>>();

  constructor(store: MemoryStore) {
    this.store = store;
  }

  /**
   * FR-044: Property-scoped pub/sub for Server-Sent Events (SSE).
   * Guaranteed tenant isolation: listeners ONLY receive events for their subscribed propertyId.
   */
  subscribe(propertyId: string, listener: EventListener): () => void {
    let set = this.listeners.get(propertyId);
    if (!set) {
      set = new Set();
      this.listeners.set(propertyId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(propertyId);
    };
  }

  private emit(propertyId: string, type: LiveStatusEvent['type'], room: RoomRecord, payload: Record<string, unknown>) {
    const set = this.listeners.get(propertyId);
    if (!set || set.size === 0) return;
    const evt: LiveStatusEvent = Object.freeze({
      eventId: randomUUID(),
      propertyId,
      type,
      roomId: room.id,
      roomNumber: room.roomNumber,
      payload: Object.freeze({ ...payload }),
      timestamp: new Date().toISOString(),
    });
    for (const listener of set) {
      try {
        listener(evt);
      } catch {
        // Never allow one broken SSE client to fail the transaction
      }
    }
  }

  private getScopedRoom(propertyId: string, roomId: string): RoomRecord {
    const room = this.store.rooms.get(roomId);
    if (!room || room.propertyId !== propertyId || !room.isActive) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Room not found.' });
    }
    return room;
  }

  private getScopedTask(propertyId: string, taskId: string): HousekeepingTaskRecord {
    const task = this.store.housekeepingTasks.get(taskId);
    if (!task || task.propertyId !== propertyId) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Housekeeping task not found.' });
    }
    return task;
  }

  private enrichTask(t: HousekeepingTaskRecord) {
    const room = this.store.rooms.get(t.roomId);
    const assignee = t.assignedToUserId ? this.store.users.get(t.assignedToUserId) : undefined;
    // NFR-012 privacy minimization: zero guest payment or contact info returned to housekeeping
    return {
      ...t,
      roomNumber: room?.roomNumber ?? '?',
      floor: room?.floor ?? null,
      roomOccupancyStatus: room?.occupancyStatus ?? 'vacant',
      roomCleanlinessStatus: room?.cleanlinessStatus ?? 'dirty',
      roomOperationalStatus: room?.operationalStatus ?? 'in_service',
      assigneeName: assignee?.fullName ?? null,
    };
  }

  // ---------------------------------------------------------------------------
  // FR-047: Housekeeping Summary Dashboard
  // ---------------------------------------------------------------------------

  getSummary(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.status.read');
    const prop = ctx.activeProperty;
    const rooms = Array.from(this.store.rooms.values()).filter((r) => r.propertyId === prop.id && r.isActive);
    const tasks = Array.from(this.store.housekeepingTasks.values()).filter(
      (t) => t.propertyId === prop.id && t.dueDate === prop.currentBusinessDate,
    );

    const readyCount = rooms.filter(
      (r) =>
        evaluateRoomReadiness({
          occupancyStatus: r.occupancyStatus,
          cleanlinessStatus: r.cleanlinessStatus,
          operationalStatus: r.operationalStatus,
          inspectionRequired: prop.inspectionRequired,
        }).ready,
    ).length;

    return {
      businessDate: prop.currentBusinessDate,
      inspectionRequired: prop.inspectionRequired,
      rooms: {
        total: rooms.length,
        ready: readyCount,
        dirty: rooms.filter((r) => r.cleanlinessStatus === 'dirty').length,
        cleaningInProgress: rooms.filter((r) => r.cleanlinessStatus === 'cleaning_in_progress').length,
        clean: rooms.filter((r) => r.cleanlinessStatus === 'clean').length,
        inspected: rooms.filter((r) => r.cleanlinessStatus === 'inspected').length,
        outOfOrder: rooms.filter((r) => r.operationalStatus === 'out_of_order').length,
      },
      tasks: {
        total: tasks.length,
        unassigned: tasks.filter((t) => t.status === 'unassigned').length,
        assigned: tasks.filter((t) => t.status === 'assigned').length,
        inProgress: tasks.filter((t) => t.status === 'in_progress').length,
        completed: tasks.filter((t) => t.status === 'completed').length,
        outstanding: tasks.filter((t) => t.status !== 'completed' && t.status !== 'cancelled').length,
      },
    };
  }

  // ---------------------------------------------------------------------------
  // FR-040, FR-041: Task Listing, Creation & Assignment
  // ---------------------------------------------------------------------------

  listTasks(ctx: AuthContext, filters: { status?: string; dueDate?: string; mineOnly?: boolean } = {}) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.status.read');
    const isHK = ctx.membership.role === 'housekeeping';
    const result = [];

    for (const t of this.store.housekeepingTasks.values()) {
      if (t.propertyId !== ctx.activeProperty.id) continue;
      // NFR-012 / FR-042: Housekeepers see only their own assigned tasks by default
      if ((isHK || filters.mineOnly) && t.assignedToUserId !== ctx.user.id) continue;
      if (filters.status && t.status !== filters.status) continue;
      if (filters.dueDate && t.dueDate !== filters.dueDate) continue;
      result.push(this.enrichTask(t));
    }
    const priorityRank: Record<TaskPriority, number> = { urgent: 0, high: 1, normal: 2, low: 3 };
    return result.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority] || a.roomNumber.localeCompare(b.roomNumber, undefined, { numeric: true }));
  }

  createTask(
    ctx: AuthContext,
    input: {
      roomId: string;
      taskType?: HousekeepingTaskRecord['taskType'];
      dueDate?: string;
      priority?: TaskPriority;
      assignedToUserId?: string | null;
      operationalNotes?: string;
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.ooo.manage');
    const room = this.getScopedRoom(ctx.activeProperty.id, input.roomId);
    const now = new Date().toISOString();
    const task: HousekeepingTaskRecord = {
      id: randomUUID(),
      propertyId: ctx.activeProperty.id,
      roomId: room.id,
      taskType: input.taskType ?? 'turnover',
      dueDate: input.dueDate ?? ctx.activeProperty.currentBusinessDate,
      priority: input.priority ?? 'normal',
      status: input.assignedToUserId ? 'assigned' : 'unassigned',
      assignedToUserId: input.assignedToUserId ?? null,
      operationalNotes: input.operationalNotes?.trim() || null,
      startedAt: null,
      completedAt: null,
      inspectedByUserId: null,
      inspectedAt: null,
      inspectionNotes: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.store.housekeepingTasks.set(task.id, task);
    this.emit(ctx.activeProperty.id, 'hk_task_updated', room, { taskId: task.id, status: task.status });
    return this.enrichTask(task);
  }

  assignTask(
    ctx: AuthContext,
    taskId: string,
    input: { assignedToUserId: string; priority?: TaskPriority; dueDate?: string; expectedVersion?: number },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.ooo.manage');
    const task = this.getScopedTask(ctx.activeProperty.id, taskId);
    if (input.expectedVersion !== undefined && task.version !== input.expectedVersion) {
      throw conflictError('STALE_VERSION', 'Task was updated by someone else. Please refresh.', 'expectedVersion');
    }
    const member = Array.from(this.store.memberships.values()).find(
      (m) => m.propertyId === ctx.activeProperty.id && m.userId === input.assignedToUserId && m.isActive,
    );
    if (!member) {
      throw validationError('INVALID_ASSIGNEE', 'Selected staff member is not active at this property.', 'assignedToUserId');
    }
    task.assignedToUserId = member.userId;
    if (input.priority) task.priority = input.priority;
    if (input.dueDate) task.dueDate = input.dueDate;
    if (task.status === 'unassigned') task.status = 'assigned';
    task.version += 1;
    task.updatedAt = new Date().toISOString();

    const room = this.getScopedRoom(ctx.activeProperty.id, task.roomId);
    this.emit(ctx.activeProperty.id, 'hk_task_updated', room, { taskId: task.id, status: task.status, assignedToUserId: member.userId });
    return this.enrichTask(task);
  }

  // ---------------------------------------------------------------------------
  // FR-042, FR-044: Start / Complete Cleaning (optimistic concurrency protected)
  // ---------------------------------------------------------------------------

  updateTaskProgress(
    ctx: AuthContext,
    taskId: string,
    input: { action: 'start' | 'complete'; expectedVersion: number; operationalNotes?: string },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.cleanliness.update');
    const task = this.getScopedTask(ctx.activeProperty.id, taskId);

    // Housekeepers can only mutate their own assigned tasks
    if (ctx.membership.role === 'housekeeping' && task.assignedToUserId !== ctx.user.id) {
      throw new PmsError({
        code: 'FORBIDDEN',
        category: 'authorization',
        httpStatus: 403,
        message: 'You can only update cleaning tasks assigned to you.',
      });
    }

    if (task.version !== input.expectedVersion) {
      throw conflictError('STALE_VERSION', 'This task was updated elsewhere. Refresh before saving.', 'expectedVersion');
    }

    const room = this.getScopedRoom(ctx.activeProperty.id, task.roomId);
    const now = new Date().toISOString();
    const prevClean = room.cleanlinessStatus;

    if (input.action === 'start') {
      if (task.status === 'completed' || task.status === 'cancelled') {
        throw conflictError('INVALID_TASK_STATE', `Cannot start a task in "${task.status}" status.`);
      }
      task.status = 'in_progress';
      task.startedAt = now;
      room.cleanlinessStatus = 'cleaning_in_progress';
    } else {
      if (task.status === 'cancelled') {
        throw conflictError('INVALID_TASK_STATE', 'Cannot complete a cancelled task.');
      }
      task.status = 'completed';
      if (!task.startedAt) task.startedAt = now;
      task.completedAt = now;
      room.cleanlinessStatus = 'clean';
    }

    if (input.operationalNotes !== undefined) {
      task.operationalNotes = input.operationalNotes.trim() || task.operationalNotes;
    }
    task.version += 1;
    task.updatedAt = now;
    room.version += 1;

    this.store.appendRoomStatusEvent({
      propertyId: ctx.activeProperty.id,
      roomId: room.id,
      dimension: 'cleanliness',
      fromValue: prevClean,
      toValue: room.cleanlinessStatus,
      reason: `Task ${task.id} ${input.action}`,
      actorUserId: ctx.user.id,
    });

    this.emit(ctx.activeProperty.id, 'room_status_changed', room, {
      cleanlinessStatus: room.cleanlinessStatus,
      operationalStatus: room.operationalStatus,
      occupancyStatus: room.occupancyStatus,
    });

    return this.enrichTask(task);
  }

  // ---------------------------------------------------------------------------
  // FR-043: Inspection (Pass -> inspected | Fail -> dirty w/ mandatory note)
  // ---------------------------------------------------------------------------

  inspectRoom(
    ctx: AuthContext,
    roomId: string,
    input: { passed: boolean; notes?: string; taskId?: string; expectedRoomVersion?: number },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.inspect');
    const room = this.getScopedRoom(ctx.activeProperty.id, roomId);
    if (input.expectedRoomVersion !== undefined && room.version !== input.expectedRoomVersion) {
      throw conflictError('STALE_VERSION', 'Room status changed concurrently. Refresh and retry.', 'expectedRoomVersion');
    }
    if (!input.passed && !input.notes?.trim()) {
      throw validationError('REASON_REQUIRED', 'An explanation is required when returning a room to dirty.', 'notes');
    }
    if (input.passed && room.cleanlinessStatus !== 'clean') {
      throw conflictError('ROOM_NOT_CLEAN', `Room ${room.roomNumber} must be marked clean before inspection.`);
    }

    const prevClean = room.cleanlinessStatus;
    const now = new Date().toISOString();
    room.cleanlinessStatus = input.passed ? 'inspected' : 'dirty';
    room.version += 1;

    if (input.taskId) {
      const task = this.getScopedTask(ctx.activeProperty.id, input.taskId);
      task.inspectedByUserId = ctx.user.id;
      task.inspectedAt = now;
      task.inspectionNotes = input.notes?.trim() || null;
      if (!input.passed) {
        task.status = task.assignedToUserId ? 'assigned' : 'unassigned';
        task.completedAt = null;
      }
      task.version += 1;
      task.updatedAt = now;
    }

    this.store.appendRoomStatusEvent({
      propertyId: ctx.activeProperty.id,
      roomId: room.id,
      dimension: 'cleanliness',
      fromValue: prevClean,
      toValue: room.cleanlinessStatus,
      reason: input.passed ? 'Inspection passed' : `Inspection failed: ${input.notes!.trim()}`,
      actorUserId: ctx.user.id,
    });

    this.emit(ctx.activeProperty.id, 'room_status_changed', room, {
      cleanlinessStatus: room.cleanlinessStatus,
      operationalStatus: room.operationalStatus,
    });

    return {
      room,
      readiness: evaluateRoomReadiness({
        occupancyStatus: room.occupancyStatus,
        cleanlinessStatus: room.cleanlinessStatus,
        operationalStatus: room.operationalStatus,
        inspectionRequired: ctx.activeProperty.inspectionRequired,
      }),
    };
  }

  // ---------------------------------------------------------------------------
  // FR-045, FR-046: Maintenance Issues & Return to Service
  // ---------------------------------------------------------------------------

  listMaintenanceIssues(ctx: AuthContext) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.status.read');
    return Array.from(this.store.maintenanceIssues.values())
      .filter((m) => m.propertyId === ctx.activeProperty.id)
      .map((m) => {
        const room = this.store.rooms.get(m.roomId);
        const linkedBlock = Array.from(this.store.roomBlocks.values()).find(
          (b) => b.propertyId === ctx.activeProperty.id && b.maintenanceIssueId === m.id && b.isActive,
        );
        return {
          ...m,
          roomNumber: room?.roomNumber ?? '?',
          roomCleanlinessStatus: room?.cleanlinessStatus ?? 'dirty',
          roomOperationalStatus: room?.operationalStatus ?? 'in_service',
          activeBlock: linkedBlock ?? null,
        };
      });
  }

  reportMaintenanceIssue(
    ctx: AuthContext,
    input: {
      roomId: string;
      title: string;
      description: string;
      priority?: TaskPriority;
      removesInventory?: boolean;
      blockStartDate?: string;
      blockEndDate?: string;
    },
  ) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'maintenance.issue.create');
    const prop = ctx.activeProperty;
    const room = this.getScopedRoom(prop.id, input.roomId);
    if (!input.title.trim() || !input.description.trim()) {
      throw validationError('FIELDS_REQUIRED', 'Issue title and description are required.');
    }

    const removesInventory = Boolean(input.removesInventory);
    if (removesInventory) {
      assertPermission(ctx.membership, prop.id, 'rooms.ooo.manage');
      const start = input.blockStartDate ?? prop.currentBusinessDate;
      const end = input.blockEndDate;
      if (!end) {
        throw validationError('BLOCK_DATES_REQUIRED', 'End date is required when placing a room out of order.', 'blockEndDate');
      }
      getStayNights(start, end);

      // FR-018: Conflict check against active bookings
      const conflict = Array.from(this.store.commitments.values()).find(
        (c) =>
          c.propertyId === prop.id &&
          c.assignedRoomId === room.id &&
          (c.status === 'confirmed' || c.status === 'checked_in') &&
          rangesOverlap(c.checkInDate, c.checkOutDate, start, end),
      );
      if (conflict) {
        throw conflictError(
          'BLOCK_CONFLICTS_BOOKING',
          `Room ${room.roomNumber} has an active booking during ${start} to ${end}.`,
        );
      }
    }

    const now = new Date().toISOString();
    const issue: MaintenanceIssueRecord = {
      id: randomUUID(),
      propertyId: prop.id,
      roomId: room.id,
      title: input.title.trim(),
      description: input.description.trim(),
      priority: input.priority ?? 'normal',
      status: 'open',
      removesInventory,
      reportedByUserId: ctx.user.id,
      assignedToUserId: null,
      resolvedByUserId: null,
      resolvedAt: null,
      resolutionNotes: null,
      version: 1,
      createdAt: now,
      updatedAt: now,
    };
    this.store.maintenanceIssues.set(issue.id, issue);

    let block: RoomBlockRecord | null = null;
    if (removesInventory) {
      const start = input.blockStartDate ?? prop.currentBusinessDate;
      const end = input.blockEndDate!;
      block = {
        id: randomUUID(),
        propertyId: prop.id,
        roomId: room.id,
        maintenanceIssueId: issue.id,
        startDate: start,
        endDate: end,
        reason: `${issue.title}: ${issue.description}`,
        isActive: true,
        createdByUserId: ctx.user.id,
        releasedByUserId: null,
        releasedAt: null,
        createdAt: now,
      };
      this.store.roomBlocks.set(block.id, block);
      if (start <= prop.currentBusinessDate && end > prop.currentBusinessDate) {
        const prevOp = room.operationalStatus;
        room.operationalStatus = 'out_of_order';
        room.version += 1;
        this.store.appendRoomStatusEvent({
          propertyId: prop.id,
          roomId: room.id,
          dimension: 'operational',
          fromValue: prevOp,
          toValue: 'out_of_order',
          reason: issue.title,
          actorUserId: ctx.user.id,
        });
      }
    }

    this.emit(prop.id, 'maintenance_updated', room, {
      issueId: issue.id,
      status: issue.status,
      operationalStatus: room.operationalStatus,
    });

    return { issue, block };
  }

  /**
   * FR-046 & Sec 7.1: Resolves a maintenance issue and releases its OOO block.
   * CRITICAL INVARIANT: Resolving maintenance does NOT automatically mark the room clean!
   */
  resolveMaintenanceAndReturnToService(ctx: AuthContext, issueId: string, resolutionNotes: string) {
    assertPermission(ctx.membership, ctx.activeProperty.id, 'rooms.ooo.manage');
    if (!resolutionNotes.trim()) {
      throw validationError('REASON_REQUIRED', 'Resolution notes are required.', 'resolutionNotes');
    }
    const issue = this.store.maintenanceIssues.get(issueId);
    if (!issue || issue.propertyId !== ctx.activeProperty.id) {
      throw new PmsError({ code: 'NOT_FOUND', category: 'not_found', httpStatus: 404, message: 'Maintenance issue not found.' });
    }
    const room = this.getScopedRoom(ctx.activeProperty.id, issue.roomId);
    const now = new Date().toISOString();

    issue.status = 'resolved';
    issue.resolvedByUserId = ctx.user.id;
    issue.resolvedAt = now;
    issue.resolutionNotes = resolutionNotes.trim();
    issue.version += 1;
    issue.updatedAt = now;

    // Release any linked active OOO blocks
    let releasedBlocks = 0;
    for (const b of this.store.roomBlocks.values()) {
      if (b.propertyId === ctx.activeProperty.id && b.maintenanceIssueId === issue.id && b.isActive) {
        b.isActive = false;
        b.releasedByUserId = ctx.user.id;
        b.releasedAt = now;
        releasedBlocks += 1;
      }
    }

    // Return to service ONLY if no other active current-date blocks remain
    const stillBlockedToday = Array.from(this.store.roomBlocks.values()).some(
      (b) =>
        b.propertyId === ctx.activeProperty.id &&
        b.roomId === room.id &&
        b.isActive &&
        b.startDate <= ctx.activeProperty.currentBusinessDate &&
        b.endDate > ctx.activeProperty.currentBusinessDate,
    );
    if (!stillBlockedToday && room.operationalStatus === 'out_of_order') {
      room.operationalStatus = 'in_service';
      room.version += 1;
      this.store.appendRoomStatusEvent({
        propertyId: ctx.activeProperty.id,
        roomId: room.id,
        dimension: 'operational',
        fromValue: 'out_of_order',
        toValue: 'in_service',
        reason: `Resolved: ${resolutionNotes.trim()}`,
        actorUserId: ctx.user.id,
      });
    }

    this.store.appendAuditEvent({
      propertyId: ctx.activeProperty.id,
      actorUserId: ctx.user.id,
      action: 'maintenance.resolved',
      targetType: 'maintenance_issue',
      targetId: issue.id,
      reason: resolutionNotes.trim(),
      outcome: 'success',
      metadata: {
        roomNumber: room.roomNumber,
        releasedBlocks,
        cleanlinessPreserved: room.cleanlinessStatus,
      },
      correlationId: ctx.correlationId,
    });

    this.emit(ctx.activeProperty.id, 'maintenance_updated', room, {
      issueId: issue.id,
      status: 'resolved',
      operationalStatus: room.operationalStatus,
      cleanlinessStatus: room.cleanlinessStatus,
    });

    const readiness = evaluateRoomReadiness({
      occupancyStatus: room.occupancyStatus,
      cleanlinessStatus: room.cleanlinessStatus,
      operationalStatus: room.operationalStatus,
      inspectionRequired: ctx.activeProperty.inspectionRequired,
    });
    return { issue, room, releasedBlocks, readiness };
  }
}
