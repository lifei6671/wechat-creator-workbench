import { hashPattern, id, integer, record, SyncError, type operation } from "./protocol.js";
import { query, type Database } from "./storage.js";
import type { Client } from "./sync.js";

export type Declarations = {
  pins: { sha256: string; reason: string; owner: string }[];
  blobs: { sha256: string; bytes: number }[];
};

export function declarations(value: unknown): Declarations {
  const input = record(value);
  if (!Array.isArray(input.pins) || !Array.isArray(input.blobs) || input.pins.length > 4096 || input.blobs.length > 512) {
    throw new SyncError(400, "invalid_declarations");
  }
  const hash = (value: unknown) => {
    if (typeof value !== "string" || !hashPattern.test(value)) throw new SyncError(400, "invalid_hash");
    return value;
  };
  return {
    pins: input.pins.map(value => {
      const pin = record(value);
      if (typeof pin.reason !== "string" || !pin.reason.length || pin.reason.length > 128) throw new SyncError(400, "invalid_declarations");
      return { sha256: hash(pin.sha256), reason: pin.reason, owner: id(pin.owner) };
    }),
    blobs: input.blobs.map(value => {
      const blob = record(value);
      return { sha256: hash(blob.sha256), bytes: integer(blob.bytes) };
    }),
  };
}

export type Snapshot = { expectedHead: number; gcRevision: number };
export function snapshot(value: unknown): Snapshot {
  if (value === undefined) throw new SyncError(426, "client_planning_required");
  const input = record(value);
  return { expectedHead: integer(input.expectedHead), gcRevision: integer(input.gcRevision) };
}

export async function coordination(db: Database, client: Client) {
  const [state] = await query<{ revision: number; head_cursor: number; active: number; seed_status: string }>(db, [
    `SELECT g.revision,s.head_cursor,s.seed_status,EXISTS(SELECT 1 FROM sync_devices d WHERE d.id=? AND d.token_hash=? AND d.revoked_at IS NULL) AS active
     FROM image_gc_state g CROSS JOIN sync_watermarks s WHERE s.instance_id=? AND s.epoch=?`,
    client.deviceId, client.tokenHash, client.instanceId, client.epoch,
  ]);
  if (!state?.active) throw new SyncError(401, "invalid_device");
  return state;
}

export function requestBody(input: ReturnType<typeof operation>, declared?: Declarations) {
  return declared === undefined ? JSON.stringify(input.mutations) : JSON.stringify({ mutations: input.mutations, declarations: declared });
}
