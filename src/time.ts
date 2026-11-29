export const DAY_MS = 86_400_000;

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function toMs(value: unknown): number | null {
  if (value == null) return null;
  if (value instanceof Date) {
    const time = value.getTime();
    return Number.isFinite(time) && time > 0 ? time : null;
  }
  if (typeof value === "bigint") return toMs(Number(value));
  if (typeof value === "number") {
    if (!Number.isFinite(value) || value <= 0) return null;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
  }
  if (typeof value === "string" && value.trim()) {
    const numeric = Number(value);
    return Number.isFinite(numeric) ? toMs(numeric) : null;
  }
  if (typeof value === "object" && "toString" in value) {
    const numeric = Number(String(value));
    return Number.isFinite(numeric) ? toMs(numeric) : null;
  }
  return null;
}
