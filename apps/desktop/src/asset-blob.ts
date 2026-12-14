// asset_read validates image bytes. The URL may be extensionless or an asset ID.
export function assetBlob(bytes: ArrayBuffer) {
  const data = new Uint8Array(bytes);
  const signature = String.fromCharCode(...data.subarray(0, 12));
  let start = signature.startsWith("\xef\xbb\xbf") ? 3 : 0;
  while ([9, 10, 13, 32].includes(data[start])) start++;
  const type = signature.startsWith("\x89PNG\r\n\x1a\n") ? "image/png"
    : signature.startsWith("\xff\xd8\xff") ? "image/jpeg"
    : /^GIF8[79]a/.test(signature) ? "image/gif"
    : signature.startsWith("RIFF") && signature.slice(8) === "WEBP" ? "image/webp"
    : data[start] === 0x3c ? "image/svg+xml" : "";
  return new Blob([bytes], { type });
}
