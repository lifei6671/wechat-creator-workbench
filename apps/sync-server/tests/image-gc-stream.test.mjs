import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { verifyBytes } from '../dist/image-gc-store.js';

test('stream verification bounds digest writes and preserves mixed chunk order', async t => {
  const original = Object.getOwnPropertyDescriptor(crypto, 'DigestStream');
  t.after(() => { if (original) Object.defineProperty(crypto, 'DigestStream', original); else delete crypto.DigestStream; });
  let writes;
  // Consume after an async boundary to detect premature scratch-block reuse.
  class DigestStream extends WritableStream {
    constructor() {
      let resolve, reject;
      const digest = new Promise((yes, no) => { resolve = yes; reject = no; });
      const hash = createHash('sha256');
      super({
        async write(chunk) { writes.push(chunk.byteLength); await new Promise(setImmediate); hash.update(chunk); },
        close() { resolve(Uint8Array.from(hash.digest()).buffer); },
        abort(reason) { reject(reason); },
      });
      this.digest = digest;
    }
  }
  Object.defineProperty(crypto, 'DigestStream', { configurable: true, value: DigestStream });
  const bytes = Uint8Array.from({ length: 4 * 1024 * 1024 + 17 }, (_, index) => index * 31 % 251);
  const hash = createHash('sha256').update(bytes).digest('hex');
  for (const sizes of [[128], [65536], [17, 98317, 65, 131071], [1024 * 1024]]) {
    let offset = 0, chunks = 0; writes = [];
    const source = new ReadableStream({ pull(controller) {
      if (offset === bytes.length) { controller.close(); return; }
      const end = Math.min(bytes.length, offset + sizes[chunks++ % sizes.length]);
      controller.enqueue(bytes.subarray(offset, end)); offset = end;
    } });
    await verifyBytes(source, hash, bytes.length);
    assert.equal(source.locked, false);
    assert.equal(writes.reduce((sum, count) => sum + count, 0), bytes.length);
    if (sizes[0] === 128) { assert.equal(chunks, 32769); assert.equal(writes.length, 65); assert.equal(Math.max(...writes), 65536); }
    if (sizes[0] === 1024 * 1024) assert.deepEqual(writes, [1048576, 1048576, 1048576, 1048576, 17]);
  }
});
