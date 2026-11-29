import { defaultAuto, defaultFilters } from "./filters.js";
import type { AutoSettings, Filters, LogEntry, Platform, ProtectedChat } from "./types.js";

export interface Book {
  getFilters(): Filters;
  setFilters(filters: Filters): void;
  getAuto(): AutoSettings;
  setAuto(auto: AutoSettings): void;
  markAutoRun(at?: number): void;
  protectedChats(): ProtectedChat[];
  protect(chat: ProtectedChat): void;
  unprotect(platform: Platform, id: string): void;
  dropProtected(platform: Platform): void;
  owner(platform: Platform): string;
  setOwner(platform: Platform, id: string): void;
  clearOwner(platform: Platform): void;
  log(level: "info" | "error", text: string): void;
  recentLog(): LogEntry[];
}

export class MemoryBook implements Book {
  private filters = defaultFilters();
  private auto = defaultAuto();
  private kept: ProtectedChat[] = [];
  private owners: Record<Platform, string> = { whatsapp: "", telegram: "" };
  private entries: LogEntry[] = [];
  private nextLogId = 1;

  getFilters(): Filters {
    return this.filters;
  }

  setFilters(filters: Filters): void {
    this.filters = filters;
  }

  getAuto(): AutoSettings {
    return this.auto;
  }

  setAuto(auto: AutoSettings): void {
    this.auto = auto;
  }

  markAutoRun(at = Date.now()): void {
    this.auto.lastRunAt = at;
    this.auto.armedAt = null;
  }

  protectedChats(): ProtectedChat[] {
    return this.kept;
  }

  protect(chat: ProtectedChat): void {
    const key = `${chat.platform}:${chat.id}`;
    this.kept = this.kept.filter((item) => `${item.platform}:${item.id}` !== key);
    this.kept.push(chat);
    if (this.kept.length > 2000) this.kept.splice(0, this.kept.length - 2000);
  }

  unprotect(platform: Platform, id: string): void {
    const key = `${platform}:${id}`;
    this.kept = this.kept.filter((item) => `${item.platform}:${item.id}` !== key);
  }

  dropProtected(platform: Platform): void {
    this.kept = this.kept.filter((item) => item.platform !== platform);
  }

  owner(platform: Platform): string {
    return this.owners[platform] || "";
  }

  setOwner(platform: Platform, id: string): void {
    this.owners[platform] = id;
  }

  clearOwner(platform: Platform): void {
    this.owners[platform] = "";
  }

  log(level: LogEntry["level"], text: string): void {
    this.entries.push({ id: this.nextLogId++, at: Date.now(), level, text });
    if (this.entries.length > 200) this.entries.splice(0, this.entries.length - 200);
  }

  recentLog(): LogEntry[] {
    return [...this.entries].reverse().slice(0, 80);
  }
}
