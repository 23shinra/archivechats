import fs from "node:fs";
import path from "node:path";
import { defaultAuto, defaultFilters, normalizeAuto, normalizeFilters } from "./filters.js";
import type { AutoSettings, Filters, LogEntry, Platform, ProtectedChat } from "./types.js";

interface TelegramSecrets {
  apiId: string;
  apiHash: string;
  session: string;
}

interface Persisted {
  filters: Filters;
  protectedChats: ProtectedChat[];
  auto: AutoSettings;
  telegram: TelegramSecrets;
  owners: Record<Platform, string>;
  log: LogEntry[];
  nextLogId: number;
}

function empty(): Persisted {
  return {
    filters: defaultFilters(),
    protectedChats: [],
    auto: defaultAuto(),
    telegram: { apiId: "", apiHash: "", session: "" },
    owners: { whatsapp: "", telegram: "" },
    log: [],
    nextLogId: 1,
  };
}

export class Store {
  private readonly file: string;
  private data: Persisted;
  private saveTimer: NodeJS.Timeout | null = null;

  constructor(rootDir: string) {
    const dir = path.join(rootDir, "data");
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* keep the directory the process can already use */
    }
    this.file = path.join(dir, "state.json");
    this.data = this.read();
  }

  private read(): Persisted {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.file, "utf8")) as Partial<Persisted>;
      const base = empty();
      return {
        filters: normalizeFilters(parsed.filters),
        protectedChats: Array.isArray(parsed.protectedChats) ? parsed.protectedChats.filter(isProtected) : [],
        auto: normalizeAuto(parsed.auto),
        telegram: {
          apiId: typeof parsed.telegram?.apiId === "string" ? parsed.telegram.apiId : "",
          apiHash: typeof parsed.telegram?.apiHash === "string" ? parsed.telegram.apiHash : "",
          session: typeof parsed.telegram?.session === "string" ? parsed.telegram.session : "",
        },
        owners: {
          whatsapp: ownerOf(parsed.owners, "whatsapp"),
          telegram: ownerOf(parsed.owners, "telegram"),
        },
        log: Array.isArray(parsed.log) ? parsed.log.filter(isLog).slice(-200) : [],
        nextLogId: typeof parsed.nextLogId === "number" ? parsed.nextLogId : 1,
      };
    } catch {
      return empty();
    }
  }

  private writeNow(): void {
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data, null, 2), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* the file stays readable by this user */
    }
  }

  private schedule(): void {
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.writeNow();
    }, 300);
  }

  flush(): void {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    this.writeNow();
  }

  getFilters(): Filters {
    return this.data.filters;
  }

  setFilters(filters: Filters): void {
    this.data.filters = filters;
    this.schedule();
  }

  getAuto(): AutoSettings {
    return this.data.auto;
  }

  setAuto(auto: AutoSettings): void {
    this.data.auto = auto;
    this.schedule();
  }

  markAutoRun(at = Date.now()): void {
    this.data.auto.lastRunAt = at;
    this.data.auto.armedAt = null;
    this.schedule();
  }

  protectedChats(): ProtectedChat[] {
    return this.data.protectedChats;
  }

  protect(chat: ProtectedChat): void {
    const key = `${chat.platform}:${chat.id}`;
    this.data.protectedChats = this.data.protectedChats.filter((item) => `${item.platform}:${item.id}` !== key);
    this.data.protectedChats.push(chat);
    if (this.data.protectedChats.length > 2000) {
      this.data.protectedChats.splice(0, this.data.protectedChats.length - 2000);
    }
    this.schedule();
  }

  unprotect(platform: Platform, id: string): void {
    const key = `${platform}:${id}`;
    this.data.protectedChats = this.data.protectedChats.filter((item) => `${item.platform}:${item.id}` !== key);
    this.schedule();
  }

  telegram(): TelegramSecrets {
    return this.data.telegram;
  }

  setTelegramCreds(apiId: string, apiHash: string): void {
    this.data.telegram.apiId = apiId;
    this.data.telegram.apiHash = apiHash;
    this.schedule();
  }

  setTelegramSession(session: string): void {
    this.data.telegram.session = session;
    this.flush();
  }

  clearTelegramSession(): void {
    this.data.telegram.session = "";
    this.flush();
  }

  owner(platform: Platform): string {
    return this.data.owners[platform] || "";
  }

  setOwner(platform: Platform, id: string): void {
    this.data.owners[platform] = id;
    this.flush();
  }

  clearOwner(platform: Platform): void {
    this.data.owners[platform] = "";
    this.flush();
  }

  dropProtected(platform: Platform): void {
    this.data.protectedChats = this.data.protectedChats.filter((item) => item.platform !== platform);
    this.flush();
  }

  log(level: LogEntry["level"], text: string): LogEntry {
    const entry: LogEntry = { id: this.data.nextLogId++, at: Date.now(), level, text };
    this.data.log.push(entry);
    if (this.data.log.length > 200) this.data.log.splice(0, this.data.log.length - 200);
    this.schedule();
    return entry;
  }

  recentLog(): LogEntry[] {
    return [...this.data.log].reverse().slice(0, 80);
  }
}

function ownerOf(value: unknown, platform: Platform): string {
  if (!value || typeof value !== "object") return "";
  const id = (value as Record<string, unknown>)[platform];
  return typeof id === "string" ? id.slice(0, 160) : "";
}

function isProtected(value: unknown): value is ProtectedChat {
  if (!value || typeof value !== "object") return false;
  const item = value as ProtectedChat;
  return (item.platform === "telegram" || item.platform === "whatsapp") && typeof item.id === "string" && typeof item.title === "string";
}

function isLog(value: unknown): value is LogEntry {
  if (!value || typeof value !== "object") return false;
  const item = value as LogEntry;
  return typeof item.id === "number" && typeof item.at === "number" && typeof item.text === "string" && (item.level === "info" || item.level === "error");
}
