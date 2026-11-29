import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Platform } from "./types.js";

const memory = new Map<string, Buffer>();
const missingUntil = new Map<string, number>();
const inflight = new Map<string, Promise<Buffer | null>>();
const generation = new Map<string, number>();

export async function cachedAvatar(
  rootDir: string,
  platform: Platform,
  id: string,
  load: () => Promise<Buffer | null | undefined>,
): Promise<Buffer | null> {
  const key = `${platform}:${id}`;
  const saved = memory.get(key);
  if (saved) return saved;
  const until = missingUntil.get(key) ?? 0;
  if (until > Date.now()) return null;
  const pending = inflight.get(key);
  if (pending) return pending;
  const job = readAvatar(rootDir, platform, id, key, load).finally(() => {
    inflight.delete(key);
  });
  inflight.set(key, job);
  return job;
}

export async function clearAvatars(rootDir: string, platform: Platform): Promise<void> {
  generation.set(platform, (generation.get(platform) ?? 0) + 1);
  for (const key of memory.keys()) if (key.startsWith(`${platform}:`)) memory.delete(key);
  for (const key of missingUntil.keys()) if (key.startsWith(`${platform}:`)) missingUntil.delete(key);
  await fs.promises.rm(path.join(rootDir, "data", "avatars", platform), { recursive: true, force: true });
}

export function imageType(buf: Buffer): string {
  if (buf[0] === 0xff && buf[1] === 0xd8) return "image/jpeg";
  if (buf[0] === 0x89 && buf[1] === 0x50) return "image/png";
  if (buf[0] === 0x47 && buf[1] === 0x49) return "image/gif";
  if (buf.subarray(0, 4).toString() === "RIFF") return "image/webp";
  return "image/jpeg";
}

async function readAvatar(
  rootDir: string,
  platform: Platform,
  id: string,
  key: string,
  load: () => Promise<Buffer | null | undefined>,
): Promise<Buffer | null> {
  const file = path.join(rootDir, "data", "avatars", platform, crypto.createHash("sha256").update(id).digest("hex"));
  const stamp = generation.get(platform) ?? 0;
  try {
    const saved = await fs.promises.readFile(file);
    if (saved.length > 32 && (generation.get(platform) ?? 0) === stamp) {
      memory.set(key, saved);
      return saved;
    }
  } catch {
    /* not saved yet */
  }
  const fresh = await load();
  if (fresh === undefined) return null;
  if (!fresh) {
    missingUntil.set(key, Date.now() + 20_000);
    return null;
  }
  if ((generation.get(platform) ?? 0) !== stamp) return null;
  memory.set(key, fresh);
  missingUntil.delete(key);
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  await fs.promises.writeFile(file, fresh, { mode: 0o600 });
  return fresh;
}
