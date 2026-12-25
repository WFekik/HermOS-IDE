export function isSafeImageDataUri(uri?: string): boolean {
  if (!uri) return false;
  const trimmed = uri.trim();
  if (/["'()\r\n\\]/.test(trimmed)) return false;
  return /^data:image\/(?!svg\+xml)[a-z0-9.+-]+(?:;[a-z0-9=+-]+)*,/i.test(trimmed);
}
