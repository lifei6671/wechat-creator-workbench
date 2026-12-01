import { MAX_PAGE_BYTES } from "./protocol.js";
import { query, type BlobStore, type Database } from "./storage.js";

// Opaque records are inspected by the client against its confirmed snapshot.
// The coordinator does not parse article, canvas or image payloads.
export async function diagnoseEntities(db: Database, _blobs: BlobStore, afterType: string, afterId: string) {
  const rows = await query<{entity_type:string;entity_id:string;revision:number;payload_json:string;deleted_at:number|null;scanned:number}>(db,
    [`WITH candidates AS MATERIALIZED (
      SELECT entity_type,entity_id,length(CAST(payload_json AS BLOB))+1024 AS bytes FROM sync_entities
      WHERE (entity_type,entity_id)>(?,?) ORDER BY entity_type,entity_id LIMIT 101
    ),sized AS(SELECT *,SUM(bytes) OVER(ORDER BY entity_type,entity_id) AS total FROM candidates)
    SELECT e.*,(SELECT count(*) FROM candidates) AS scanned FROM sized JOIN sync_entities e USING(entity_type,entity_id)
    WHERE sized.total<=? ORDER BY sized.entity_type,sized.entity_id LIMIT 100`,afterType,afterId,MAX_PAGE_BYTES]);
  const page=rows.slice(0,100),last=page.at(-1);
  return {validationRequired:true,entities:page.map(row=>({entityType:row.entity_type,entityId:row.entity_id,remoteRevision:row.revision,
    deletedAt:row.deleted_at,payload:JSON.parse(row.payload_json) as unknown})),
    nextAfter:last&&last.scanned>page.length?{entityType:last!.entity_type,entityId:last!.entity_id}:null};
}
