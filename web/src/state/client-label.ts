export function browserClientLabel(): string {
  return globalThis.navigator?.userAgent.trim() || "web";
}

export function clusterDisplayLabel(raw: string): string {
  const encoder = new TextEncoder();
  let label = "",
    bytes = 0;
  for (const char of raw.trim()) {
    if (/[\u0000-\u001f\u007f-\u009f]/.test(char)) continue;
    bytes += encoder.encode(char).length;
    if (bytes > 256) break;
    label += char;
  }
  return label.trim() || "web";
}
