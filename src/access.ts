import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Platform } from "./types.js";

const COOKIE = "archive_session";
const WINDOW_MS = 3 * 60 * 1000;
const SESSION_MS = 12 * 60 * 60 * 1000;

let bootToken = "";
let bootUntil = 0;
let bootFile = "";
let storeFile = "";
const sessions = new Map<string, number>();
const operators = new Set<string>();
const holders: Record<Platform, string> = { whatsapp: "", telegram: "" };
const pending: Record<Platform, string> = { whatsapp: "", telegram: "" };

export function mintBoot(rootDir: string): string {
  bootToken = crypto.randomBytes(32).toString("base64url");
  bootUntil = Date.now() + WINDOW_MS;
  const dir = path.join(rootDir, "data");
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    fs.chmodSync(dir, 0o700);
  } catch {
    /* the directory is already private enough */
  }
  storeFile = path.join(dir, "sessions.json");
  loadSessions();
  bootFile = path.join(dir, ".boot");
  fs.writeFileSync(bootFile, bootToken, { mode: 0o600 });
  try {
    fs.chmodSync(bootFile, 0o600);
  } catch {
    /* write mode already restricts it */
  }
  const file = bootFile;
  setTimeout(() => {
    if (bootFile === file) eraseBoot();
  }, WINDOW_MS + 1000).unref?.();
  return bootToken;
}

export function issueSession(): string {
  const session = crypto.randomBytes(32).toString("base64url");
  sessions.set(session, Date.now() + SESSION_MS);
  saveSessions();
  return session;
}

export function openSession(presented: string): string | null {
  if (!bootToken || Date.now() > bootUntil || !same(presented, bootToken)) return null;
  const session = issueSession();
  operators.add(session);
  saveSessions();
  return session;
}

export function isOperator(session: string): boolean {
  return operators.has(session) && hasSession(session);
}

export function canSee(session: string, platform: Platform): boolean {
  if (!hasSession(session)) return false;
  const holder = holders[platform];
  if (holder && holder === session) return true;
  if (pending[platform] === session) return true;
  return Boolean(holder && operators.has(holder) && operators.has(session));
}

export function claimViewer(session: string, platform: Platform): void {
  if (!hasSession(session)) return;
  holders[platform] = session;
  pending[platform] = "";
  saveSessions();
}

export function watchViewer(session: string, platform: Platform): void {
  if (!hasSession(session)) return;
  pending[platform] = session;
  saveSessions();
}

export function clearHolder(platform: Platform): void {
  holders[platform] = "";
  saveSessions();
}

export function dropViewer(platform: Platform): void {
  holders[platform] = "";
  pending[platform] = "";
  saveSessions();
}

export function adoptOperator(session: string, platforms: Platform[]): void {
  if (!isOperator(session)) return;
  let changed = false;
  for (const platform of platforms) {
    if (!holders[platform]) {
      holders[platform] = session;
      changed = true;
    }
  }
  if (changed) saveSessions();
}

export function blockedFor(session: string, platform: Platform, live: boolean): boolean {
  if (!live) return false;
  return !canSee(session, platform);
}

export function hasSession(token: string): boolean {
  if (!token) return false;
  const until = sessions.get(token);
  if (!until || until <= Date.now()) {
    sessions.delete(token);
    return false;
  }
  sessions.set(token, Date.now() + SESSION_MS);
  saveSessions();
  return true;
}

export function pendingViewer(platform: Platform): string {
  return pending[platform];
}

export function readCookie(header: string | undefined, name = COOKIE): string {
  if (!header) return "";
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    const key = part.slice(0, eq).trim();
    if (key !== name) continue;
    try {
      return decodeURIComponent(part.slice(eq + 1).trim());
    } catch {
      return "";
    }
  }
  return "";
}

export function sessionCookie(token: string): string {
  return `${COOKIE}=${encodeURIComponent(token)}; HttpOnly; SameSite=Strict; Path=/; Max-Age=${SESSION_MS / 1000}`;
}

function saveSessions(): void {
  if (!storeFile) return;
  const data = {
    sessions: [...sessions.entries()],
    operators: [...operators],
    holders,
  };
  const temp = `${storeFile}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data), { mode: 0o600 });
  fs.renameSync(temp, storeFile);
  try {
    fs.chmodSync(storeFile, 0o600);
  } catch {
    /* already private to this user */
  }
}

function loadSessions(): void {
  try {
    const parsed = JSON.parse(fs.readFileSync(storeFile, "utf8")) as {
      sessions?: [string, number][];
      operators?: string[];
      holders?: Partial<Record<Platform, string>>;
    };
    const now = Date.now();
    for (const pair of parsed.sessions || []) {
      if (typeof pair?.[0] === "string" && typeof pair?.[1] === "number" && pair[1] > now) sessions.set(pair[0], pair[1]);
    }
    for (const id of parsed.operators || []) if (sessions.has(id)) operators.add(id);
    for (const platform of ["whatsapp", "telegram"] as const) {
      const id = parsed.holders?.[platform];
      holders[platform] = typeof id === "string" && sessions.has(id) ? id : "";
    }
  } catch {
    /* first launch has no saved sessions */
  }
}

function eraseBoot(): void {
  bootToken = "";
  bootUntil = 0;
  if (!bootFile) return;
  fs.rmSync(bootFile, { force: true });
  bootFile = "";
}

function same(left: string, right: string): boolean {
  const a = Buffer.from(left);
  const b = Buffer.from(right);
  if (a.length !== b.length || a.length === 0) return false;
  return crypto.timingSafeEqual(a, b);
}
