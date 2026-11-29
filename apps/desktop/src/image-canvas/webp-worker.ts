import encode, { init } from "@jsquash/webp/encode.js";
import wasmUrl from "@jsquash/webp/codec/enc/webp_enc.wasm?url";
import simdWasmUrl from "@jsquash/webp/codec/enc/webp_enc_simd.wasm?url";

self.onmessage = async ({ data }: MessageEvent<{ image: ImageData; quality: number }>) => {
  try {
    await init({ locateFile: (name: string) => name.includes("simd") ? simdWasmUrl : wasmUrl });
    const bytes = await encode(data.image, { quality: data.quality * 100 });
    self.postMessage({ bytes }, { transfer: [bytes] });
  } catch (error) {
    self.postMessage({ error: error instanceof Error ? error.message : String(error) });
  }
};
