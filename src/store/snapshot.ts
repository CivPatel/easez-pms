/**
 * Checksum-verified backup & restore snapshot engine for UAT-09 / NFR-016 drill.
 * Handles bigint minor-unit fields losslessly and verifies SHA-256 integrity before restore.
 */

import { createHash } from 'node:crypto';
import { validationError } from '../core/errors.ts';
import { MemoryStore } from './memory-store.ts';

const BIGINT_TAG = '__bigint__';

function replacer(_key: string, value: unknown): unknown {
  if (typeof value === 'bigint') {
    return { [BIGINT_TAG]: value.toString() };
  }
  return value;
}

function reviver(_key: string, value: unknown): unknown {
  if (
    typeof value === 'object' &&
    value !== null &&
    Object.keys(value).length === 1 &&
    BIGINT_TAG in value &&
    typeof (value as Record<string, unknown>)[BIGINT_TAG] === 'string'
  ) {
    return BigInt((value as Record<string, string>)[BIGINT_TAG]!);
  }
  return value;
}

export interface StoreSnapshotEnvelope {
  readonly schemaVersion: '1.0';
  readonly createdAt: string;
  readonly checksumSha256: string;
  readonly payloadJson: string;
}

export function exportStoreSnapshot(store: MemoryStore): StoreSnapshotEnvelope {
  const payload = {
    properties: Array.from(store.properties.entries()),
    users: Array.from(store.users.entries()),
    memberships: Array.from(store.memberships.entries()),
    taxRules: Array.from(store.taxRules.entries()),
    roomTypes: Array.from(store.roomTypes.entries()),
    rooms: Array.from(store.rooms.entries()),
    ratePlans: Array.from(store.ratePlans.entries()),
    ratePlanDates: Array.from(store.ratePlanDates.entries()),
    roomBlocks: Array.from(store.roomBlocks.entries()),
    commitments: Array.from(store.commitments.entries()),
    guests: Array.from(store.guests.entries()),
    reservations: Array.from(store.reservations.entries()),
    housekeepingTasks: Array.from(store.housekeepingTasks.entries()),
    maintenanceIssues: Array.from(store.maintenanceIssues.entries()),
    folios: Array.from(store.folios.entries()),
    payments: Array.from(store.payments.entries()),
    immutable: store.getAllImmutableCollections(),
  };
  const payloadJson = JSON.stringify(payload, replacer);
  const checksumSha256 = createHash('sha256').update(payloadJson, 'utf8').digest('hex');

  return {
    schemaVersion: '1.0',
    createdAt: new Date().toISOString(),
    checksumSha256,
    payloadJson,
  };
}

/**
 * Restores a verified snapshot into a fresh, isolated MemoryStore.
 * Fails hard if checksum verification fails (corrupted/tampered backup).
 */
export function restoreStoreSnapshot(envelope: StoreSnapshotEnvelope): MemoryStore {
  const actualHash = createHash('sha256').update(envelope.payloadJson, 'utf8').digest('hex');
  if (actualHash !== envelope.checksumSha256) {
    throw validationError('BACKUP_CHECKSUM_MISMATCH', 'Backup snapshot integrity check failed; restore aborted.');
  }

  const parsed = JSON.parse(envelope.payloadJson, reviver) as Record<string, unknown>;
  const restored = new MemoryStore();

  const loadMap = <T>(target: Map<string, T>, entries: unknown) => {
    if (!Array.isArray(entries)) return;
    for (const [k, v] of entries as Array<[string, T]>) {
      target.set(k, v);
    }
  };

  loadMap(restored.properties, parsed.properties);
  loadMap(restored.users, parsed.users);
  loadMap(restored.memberships, parsed.memberships);
  loadMap(restored.taxRules, parsed.taxRules);
  loadMap(restored.roomTypes, parsed.roomTypes);
  loadMap(restored.rooms, parsed.rooms);
  loadMap(restored.ratePlans, parsed.ratePlans);
  loadMap(restored.ratePlanDates, parsed.ratePlanDates);
  loadMap(restored.roomBlocks, parsed.roomBlocks);
  loadMap(restored.commitments, parsed.commitments);
  loadMap(restored.guests, parsed.guests);
  loadMap(restored.reservations, parsed.reservations);
  loadMap(restored.housekeepingTasks, parsed.housekeepingTasks);
  loadMap(restored.maintenanceIssues, parsed.maintenanceIssues);
  loadMap(restored.folios, parsed.folios);
  loadMap(restored.payments, parsed.payments);

  if (parsed.immutable && typeof parsed.immutable === 'object') {
    restored.restoreImmutableCollections(parsed.immutable as Parameters<MemoryStore['restoreImmutableCollections']>[0]);
  }

  return restored;
}
