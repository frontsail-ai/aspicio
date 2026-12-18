// Base64 for binary payloads, on web-standard globals only (no Buffer): the
// request logic stays runnable on any runtime, and the check tsconfig has no
// Node types.

/** Chunked encode — String.fromCharCode(...4MB) would blow the arg limit. */
export function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000)
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  return btoa(binary);
}

export function fromBase64(text: string): Uint8Array {
  const binary = atob(text);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
