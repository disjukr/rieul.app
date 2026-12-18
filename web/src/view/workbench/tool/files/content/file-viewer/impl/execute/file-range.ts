// The CBOR decoder gives each byte string its own slice. Keep those
// chunks until the stream completes. Allocate for the bytes received,
// since a read crossing EOF can be much shorter than the requested range.
export function joinFileRange(parts: Uint8Array[], length: number): ArrayBuffer {
  const first = parts[0];
  if (
    parts.length === 1 &&
    first &&
    first.buffer instanceof ArrayBuffer &&
    first.byteOffset === 0 &&
    first.buffer.byteLength === length
  )
    return first.buffer;

  const result = new Uint8Array(length);
  let offset = 0;
  for (const part of parts) {
    result.set(part, offset);
    offset += part.byteLength;
  }
  return result.buffer;
}
