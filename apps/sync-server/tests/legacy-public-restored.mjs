// Frozen public restoration state machine from 92c726c, used only for client compatibility.
import { id, SyncError } from "../dist/protocol.js";
import { query, identity } from "../dist/storage.js";
import { checkIdentity } from "../dist/sync.js";
async function active(db, client) {
    const state = await identity(db);
    checkIdentity(state, client);
    const [device] = await query(db, ["SELECT id FROM sync_devices WHERE id=? AND token_hash=? AND revoked_at IS NULL", client.deviceId, client.tokenHash]);
    if (!device)
        throw new SyncError(401, "invalid_device");
    return state;
}
async function batch(db, client, statements) {
    try {
        const rows = await db.batch([[`INSERT INTO image_gc_authorization SELECT 1,EXISTS(SELECT 1 FROM sync_identity s JOIN sync_devices d
      ON d.id=? AND d.token_hash=? AND d.revoked_at IS NULL WHERE s.instance_id=? AND s.epoch=?)`, client.deviceId, client.tokenHash, client.instanceId, client.epoch],
            ...statements, ["DELETE FROM image_gc_authorization"]]);
        return rows.slice(1, -1);
    }
    catch (error) {
        await active(db, client);
        throw error;
    }
}
async function job(db, client, jobId) {
    const state = await active(db, client);
    const [row] = await query(db, ["SELECT j.*,c.content_sha256,c.size_bytes,c.created_epoch FROM image_gc_jobs j JOIN image_gc_copies c ON c.id=j.copy_id WHERE j.id=? AND c.backend='s3'", id(jobId)]);
    if (!row || row.created_epoch !== client.epoch)
        throw new SyncError(409, "gc_object_identity_changed");
    return { ...row, key: `wcbgc_recycle_${state.instance_id}_${state.workspace_id}_${state.epoch}_${row.id}_${row.content_sha256}` };
}
export async function restoredPublic(db, client, input) {
    const j = await job(db, client, id(input.jobId)), copy = id(input.copyId);
    const [rows] = await batch(db, client, [[`UPDATE image_gc_jobs SET state='restored',restored_copy_id=? WHERE id=?
    AND state IN ('restoring','restored') AND EXISTS(SELECT 1 FROM image_gc_copies c JOIN image_gc_copies old ON old.id=?
    WHERE c.id=? AND c.backend='s3' AND c.managed=1 AND c.state='live' AND c.scope=old.scope
    AND c.content_sha256=old.content_sha256 AND c.source_sha256=old.source_sha256 AND c.id<>old.id AND c.created_epoch=?) RETURNING id`,
            copy, j.id, j.copy_id, copy, client.epoch],
        ["UPDATE image_gc_copies SET state='retired' WHERE id=? AND EXISTS(SELECT 1 FROM image_gc_jobs WHERE id=? AND state='restored')", j.copy_id, j.id]]);
    if (!rows.length)
        throw new SyncError(409, "gc_job_changed");
    return { restored: true };
}
