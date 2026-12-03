import { SyncError } from "../protocol.js";
import type { BlobStore } from "../storage.js";

declare const FixedLengthStream: new (length: number) => TransformStream<Uint8Array, Uint8Array>;

export type R2Binding = {
  head(hash: string): Promise<{ size: number; version?: string } | null>;
  put(hash: string, source: ReadableStream<Uint8Array> | Uint8Array, options: { sha256: string }): Promise<{ size: number }>;
  get(hash: string): Promise<{ body: ReadableStream<Uint8Array>; size: number } | null>;
  delete(key: string): Promise<void>;
};

export function r2Blobs(bucket: R2Binding): BlobStore {
  return {
    head: hash => bucket.head(hash),
    async put(hash, size, source, checksum = hash) {
      try {
        let result: { size: number };
        if (source instanceof Uint8Array) result = await bucket.put(hash, source, { sha256: checksum });
        else {
          const fixed = new FixedLengthStream(size);
          [, result] = await Promise.all([
            source.pipeTo(fixed.writable),
            Promise.resolve().then(() => bucket.put(hash, fixed.readable, { sha256: checksum })),
          ]);
        }
        if (result.size !== size) throw new SyncError(400, "blob_length_mismatch");
      } catch (error) {
        if (error instanceof Error && /FixedLengthStream|too many bytes|too few bytes/i.test(error.message)) {
          throw new SyncError(400, "blob_length_mismatch");
        }
        if (error instanceof Error && /checksum|digest/i.test(error.message)) {
          throw new SyncError(422, "blob_checksum_mismatch");
        }
        throw error;
      }
    },
    async get(hash) {
      return (await bucket.get(hash))?.body ?? null;
    },
    remove: key => bucket.delete(key),
  };
}
