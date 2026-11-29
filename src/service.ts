import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { adoptOperator, blockedFor, claimViewer, clearHolder, dropViewer, isOperator, pendingViewer, watchViewer } from "./access.js";
import { cachedAvatar, clearAvatars } from "./avatars.js";
import { MemoryBook, type Book } from "./book.js";
import { chatKey, defaultAuto, defaultFilters, matchReason, normalizeAuto, normalizeFilters, pickForAuto } from "./filters.js";
import { Store } from "./store.js";
import { TelegramAccount } from "./telegram.js";
import type { CollectResult } from "./whatsapp.js";
import { WhatsAppAccount } from "./whatsapp.js";
import type { AutoSettings, ChatRef, ChatSummary, Filters, Platform } from "./types.js";
import { FileVault } from "./vault.js";

interface ScanCache {
  revision: number;
  scannedAt: number | null;
  skippedArchived: number;
  notes: string[];
  chats: ChatSummary[];
}

interface LaneHooks {
  afterRelease?: (platform: Platform) => void;
  afterClaim?: (platform: Platform) => void;
}

const GUEST_LIMIT = 4;

export class ArchiveService {
  private readonly primary: Lane;
  private readonly guests = new Map<string, Lane>();
  private readonly startedAt = Date.now();

  constructor(
    private readonly store: Store,
    private readonly rootDir: string,
  ) {
    this.primary = new Lane(new WhatsAppAccount(rootDir), new TelegramAccount(store), store, rootDir, true, {
      afterRelease: (platform) => clearHolder(platform),
      afterClaim: (platform) => {
        const session = pendingViewer(platform);
        if (session) claimViewer(session, platform);
      },
    });
    bindLane(this.primary);
    setInterval(() => {
      this.primary.tick(this.startedAt);
      for (const lane of this.guests.values()) lane.tick(this.startedAt);
    }, 30_000);
    setInterval(() => {
      this.primary.advance();
      for (const lane of this.guests.values()) lane.advance();
    }, 350);
  }

  async restore(): Promise<void> {
    this.primary.log("info", "Программа запущена. Архив сам ничего не тронет, пока вы не нажмёте кнопку или не включите расписание.");
    try {
      this.primary.whatsapp.restore();
    } catch (err) {
      this.primary.log("error", err instanceof Error ? err.message : "Не удалось восстановить WhatsApp.");
    }
    try {
      await this.primary.telegram.restore();
    } catch (err) {
      this.primary.log("error", err instanceof Error ? err.message : "Не удалось восстановить Telegram.");
    }
  }

  statusFor(session: string) {
    if (isOperator(session)) {
      adoptOperator(session, (["whatsapp", "telegram"] as const).filter((platform) => this.primary.isLive(platform)));
      return this.primary.status();
    }
    const guest = this.ensureGuest(session);
    if (!guest) return deniedStatus("Слишком много людей входят одновременно. Подождите пару минут.");
    this.kick(guest);
    return guest.status();
  }

  chatsFor(session: string): ChatSummary[] {
    if (isOperator(session)) return this.primary.chats();
    return this.guests.get(guestId(session))?.chats() ?? [];
  }

  async picture(session: string, platform: Platform, id: string): Promise<Buffer | null | undefined> {
    const lane = isOperator(session) ? this.primary : this.guests.get(guestId(session));
    if (!lane || !lane.hasChat(platform, id)) return null;
    return cachedAvatar(this.rootDir, platform, id, () =>
      platform === "whatsapp" ? lane.whatsapp.picture(id) : lane.telegram.picture(id),
    );
  }

  preview(session: string, input: Partial<Filters>): Record<string, string | null> {
    return this.lane(session).preview(input);
  }

  startScan(session: string, input: Partial<Filters>): void {
    this.lane(session).startScan(input);
  }

  startArchive(session: string, items: ChatRef[]): void {
    this.lane(session).startArchive(items);
  }

  protectMany(session: string, items: ChatRef[]): void {
    const lane = this.lane(session);
    for (const item of items) lane.protect(item);
  }

  unprotect(session: string, platform: Platform, id: string): void {
    this.lane(session).unprotect(platform, id);
  }

  setAuto(session: string, input: Partial<AutoSettings>): AutoSettings {
    return this.lane(session).setAuto(input);
  }

  startWhatsApp(session: string): void {
    if (isOperator(session)) {
      if (this.primary.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
      if (blockedFor(session, "whatsapp", this.primary.isLive("whatsapp"))) {
        throw new Error("Этот аккаунт уже открыт в другом окне.");
      }
      watchViewer(session, "whatsapp");
      this.primary.whatsapp.start();
      return;
    }
    const lane = this.lane(session);
    if (lane.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
    lane.waOpened = true;
    lane.whatsapp.start();
  }

  async startTelegram(session: string): Promise<void> {
    if (isOperator(session)) {
      if (this.primary.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
      if (blockedFor(session, "telegram", this.primary.isLive("telegram"))) {
        throw new Error("Этот аккаунт уже открыт в другом окне.");
      }
      watchViewer(session, "telegram");
      await this.primary.telegram.startQr();
      return;
    }
    const lane = this.lane(session);
    if (lane.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
    lane.tgOpened = true;
    await lane.openTelegram();
  }

  async submitPassword(session: string, password: string): Promise<void> {
    const lane = isOperator(session) ? this.primary : this.guests.get(guestId(session));
    if (!lane || (isOperator(session) && blockedFor(session, "telegram", this.primary.isLive("telegram")))) {
      throw new Error("Сначала начните вход в свой аккаунт.");
    }
    await lane.telegram.submitPassword(password);
  }

  async logoutWhatsApp(session: string): Promise<void> {
    if (isOperator(session)) {
      if (this.primary.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
      dropViewer("whatsapp");
      await this.primary.whatsapp.logout();
      return;
    }
    const lane = this.guests.get(guestId(session));
    if (!lane) return;
    if (lane.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
    await lane.whatsapp.logout();
    lane.waOpened = false;
  }

  async logoutTelegram(session: string): Promise<void> {
    if (isOperator(session)) {
      if (this.primary.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
      dropViewer("telegram");
      await this.primary.telegram.logout();
      return;
    }
    const lane = this.guests.get(guestId(session));
    if (!lane) return;
    if (lane.isBusy()) throw new Error("Дождитесь окончания текущей операции.");
    await lane.telegram.logout();
    lane.tgOpened = false;
  }

  async shutdown(): Promise<void> {
    this.store.flush();
    const lanes = [this.primary, ...this.guests.values()];
    await Promise.all(lanes.map((lane) => lane.shutdown()));
  }

  private lane(session: string): Lane {
    if (isOperator(session)) return this.primary;
    const guest = this.ensureGuest(session);
    if (!guest) throw new Error("Слишком много людей входят одновременно. Подождите пару минут.");
    return guest;
  }

  private ensureGuest(session: string): Lane | null {
    const id = guestId(session);
    const existing = this.guests.get(id);
    if (existing) return existing;
    if (this.guests.size >= GUEST_LIMIT) return null;
    const dir = path.join(this.rootDir, "data", "guests", id);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      fs.chmodSync(dir, 0o700);
    } catch {
      /* the directory is already private enough */
    }
    const lane = new Lane(
      new WhatsAppAccount(this.rootDir, path.join(dir, "whatsapp")),
      new TelegramAccount(new FileVault(path.join(dir, "telegram.json"))),
      new MemoryBook(),
      this.rootDir,
      false,
      {},
    );
    bindLane(lane);
    this.guests.set(id, lane);
    return lane;
  }

  private kick(lane: Lane): void {
    if (!lane.waOpened && (lane.whatsapp.status === "disconnected" || lane.whatsapp.status === "error")) {
      lane.waOpened = true;
      lane.whatsapp.start();
    }
    if (!lane.tgOpened && (lane.telegram.status === "disconnected" || lane.telegram.status === "error")) {
      lane.tgOpened = true;
      void lane.openTelegram().catch(() => {
        /* the account status already explains the failure */
      });
    }
  }
}

class Lane {
  waOpened = false;
  tgOpened = false;
  private cache: ScanCache = { revision: 0, scannedAt: null, skippedArchived: 0, notes: [], chats: [] };
  private remembered = new Map<Platform, { chats: ChatSummary[]; skipped: number }>();
  private job: string | null = null;
  private source: ChatSummary[] | null = null;
  private sourceSkipped = 0;
  private shown = 0;
  private loadDone = 0;
  private loadTotal: number | null = null;
  private readonly warmed = new Set<string>();
  private progress = "";

  constructor(
    readonly whatsapp: WhatsAppAccount,
    readonly telegram: TelegramAccount,
    private readonly book: Book,
    private readonly rootDir: string,
    private readonly wipeAvatars: boolean,
    private readonly hooks: LaneHooks,
  ) {}

  isBusy(): boolean {
    return this.job !== null;
  }

  isLive(platform: Platform): boolean {
    const status = platform === "whatsapp" ? this.whatsapp.status : this.telegram.status;
    return status === "starting" || status === "loading" || status === "qr" || status === "connecting" || status === "waiting_code" || status === "waiting_password" || status === "ready";
  }

  hasChat(platform: Platform, id: string): boolean {
    if (this.cache.chats.some((chat) => chat.platform === platform && chat.id === id)) return true;
    return platform === "whatsapp" && this.whatsapp.intakeChats.some((chat) => chat.id === id);
  }

  chats(): ChatSummary[] {
    return this.cache.chats;
  }

  log(level: "info" | "error", text: string): void {
    this.book.log(level, text);
  }

  status() {
    this.syncIntake();
    const loadingList = this.cache.scannedAt == null && this.loadTotal != null;
    return {
      whatsapp: this.whatsapp.view(),
      telegram: this.telegram.view(),
      busy: this.job,
      progress: this.progress,
      load: loadingList ? { done: this.loadDone, total: this.loadTotal } : null,
      filters: this.book.getFilters(),
      auto: this.book.getAuto(),
      protectedChats: this.book.protectedChats(),
      log: this.book.recentLog(),
      revision: this.cache.revision,
      scannedAt: this.cache.scannedAt,
      skippedArchived: this.cache.skippedArchived,
      notes: this.cache.notes,
    };
  }

  release(platform: Platform): void {
    this.forget(platform);
    this.book.clearOwner(platform);
    this.hooks.afterRelease?.(platform);
  }

  claim(platform: Platform, id: string): void {
    const clean = id.trim().slice(0, 160);
    if (!clean) return;
    const previous = this.book.owner(platform);
    if (previous && previous !== clean) {
      this.forget(platform);
      this.log("info", platform === "whatsapp"
        ? "В WhatsApp вошёл другой аккаунт. Чаты прошлого аккаунта скрыты."
        : "В Telegram вошёл другой аккаунт. Чаты прошлого аккаунта скрыты.");
    }
    if (previous !== clean) this.book.setOwner(platform, clean);
    this.hooks.afterClaim?.(platform);
  }

  async openTelegram(): Promise<void> {
    if (telegramPending(this.telegram.status)) return;
    if (this.telegram.status === "disconnected") await this.telegram.restore();
    if (telegramPending(this.telegram.status)) return;
    await this.telegram.startQr();
  }

  preview(input: Partial<Filters>): Record<string, string | null> {
    const filters = normalizeFilters(input);
    this.book.setFilters(filters);
    const reasons: Record<string, string | null> = {};
    for (const chat of this.cache.chats) reasons[chatKey(chat.platform, chat.id)] = reasonFor(chat, filters);
    return reasons;
  }

  startScan(input: Partial<Filters>): void {
    const filters = normalizeFilters(input);
    filters.platforms = filters.platforms.filter((platform) => this.connected(platform));
    if (!filters.platforms.length) throw new Error("Сначала войдите в свой аккаунт.");
    this.book.setFilters(filters);
    this.startJob("Ищу чаты", () => this.scan(filters));
  }

  startArchive(items: ChatRef[]): void {
    const own = items.filter((item) => item && this.hasChat(item.platform, item.id));
    if (own.length !== items.length || !own.length) throw new Error("Чужие чаты архивировать нельзя.");
    this.startJob("Убираю в архив", () => this.archive(own));
  }

  protect(input: ChatRef): void {
    const chat = cleanRef(input);
    if (!chat || !this.hasChat(chat.platform, chat.id)) return;
    this.book.protect({ ...chat, title: cleanTitle(input.title) });
  }

  unprotect(platform: Platform, id: string): void {
    if (!this.hasChat(platform, id) && !this.book.protectedChats().some((chat) => chat.platform === platform && chat.id === id)) return;
    this.book.unprotect(platform, id);
  }

  setAuto(input: Partial<AutoSettings>): AutoSettings {
    if (!this.connected("whatsapp") && !this.connected("telegram")) throw new Error("Сначала войдите в свой аккаунт.");
    const previous = this.book.getAuto();
    const next = normalizeAuto({ ...previous, ...input, lastRunAt: previous.lastRunAt, armedAt: previous.armedAt });
    if (next.enabled && !previous.enabled) {
      next.armedAt = Date.now() + 60_000;
      this.log("info", "Расписание включено. Первая проверка примерно через минуту, дальше — по выбранному интервалу.");
    } else if (!next.enabled && previous.enabled) {
      next.armedAt = null;
      this.log("info", "Расписание выключено.");
    }
    this.book.setAuto(next);
    return next;
  }

  async shutdown(): Promise<void> {
    await Promise.all([
      Promise.race([this.whatsapp.shutdown(), sleep(8_000)]),
      this.telegram.disconnect(),
    ]);
  }

  tick(startedAt: number): void {
    if (Date.now() - startedAt < 20_000) return;
    const auto = this.book.getAuto();
    if (!auto.enabled || this.job) return;
    if (auto.armedAt && Date.now() < auto.armedAt) return;
    if (auto.lastRunAt && Date.now() - auto.lastRunAt < auto.intervalHours * 3_600_000) return;
    try {
      this.startJob("Расписание", () => this.autoCycle());
    } catch {
      /* another job won the race */
    }
  }

  advance(): void {
    if (!this.source?.length || this.sameChats(this.cache.chats, this.source)) return;
    this.show(this.source, this.sourceSkipped, this.cache.notes, false);
  }

  private connected(platform: Platform): boolean {
    if (platform === "whatsapp") return this.whatsapp.status === "ready" || this.whatsapp.status === "loading";
    return this.telegram.status === "ready";
  }

  private forget(platform: Platform): void {
    this.remembered.delete(platform);
    for (const key of this.warmed) if (key.startsWith(`${platform}:`)) this.warmed.delete(key);
    if (platform === "whatsapp") {
      this.whatsapp.intakeChats = [];
      this.whatsapp.intakeDone = 0;
    }
    if (this.source) this.source = this.source.filter((chat) => chat.platform !== platform);
    const chats = this.cache.chats.filter((chat) => chat.platform !== platform);
    this.cache = {
      ...this.cache,
      revision: this.cache.revision + 1,
      chats,
      notes: this.cache.notes.filter((note) => !note.toLowerCase().includes(platform === "whatsapp" ? "whatsapp" : "telegram")),
    };
    this.book.dropProtected(platform);
    if (this.wipeAvatars) void clearAvatars(this.rootDir, platform);
  }

  private startJob(label: string, fn: () => Promise<void>): void {
    if (this.job) throw new Error("Уже выполняется другая операция. Дождитесь её окончания.");
    this.job = label;
    this.progress = label;
    void (async () => {
      try {
        await fn();
      } catch (err) {
        this.log("error", err instanceof Error ? err.message : "Операция не выполнена.");
      } finally {
        this.job = null;
        this.progress = "";
      }
    })();
  }

  private async scan(filters: Filters): Promise<void> {
    const parts = new Map<Platform, ChatSummary[]>();
    const skipped = new Map<Platform, number>();
    const notes: string[] = [];
    const publish = () => {
      const view = this.viewOf(filters, parts, skipped, notes);
      this.show(view.chats, view.skipped, view.notes, false);
    };
    const jobs: Promise<void>[] = [];
    const watch = (platform: Platform, ready: boolean, collect: () => Promise<CollectResult>, offline: string) => {
      if (!filters.platforms.includes(platform)) return;
      if (!ready) {
        if (!this.remembered.get(platform)?.chats.length) notes.push(offline);
        return;
      }
      jobs.push((async () => {
        try {
          const result = await collect();
          if (result.chats.length === 0 && (this.remembered.get(platform)?.chats.length ?? 0) > 0) {
            notes.push(platform === "whatsapp"
              ? "WhatsApp вернул пустой список, оставляю уже загруженные чаты."
              : "Telegram вернул пустой список, оставляю уже загруженные чаты.");
            return;
          }
          parts.set(platform, result.chats);
          skipped.set(platform, result.skippedArchived);
          publish();
        } catch (err) {
          const text = err instanceof Error ? err.message : "Не удалось прочитать чаты.";
          notes.push(platform === "whatsapp" ? `WhatsApp: ${text}` : `Telegram: ${text}`);
        }
      })());
    };
    watch("whatsapp", this.whatsapp.status === "ready", () => this.whatsapp.collect(filters, (text) => {
      this.progress = text;
    }, (partial) => {
      parts.set("whatsapp", partial.chats);
      skipped.set("whatsapp", partial.skippedArchived);
      publish();
    }), "WhatsApp не подключён.");
    watch("telegram", this.telegram.status === "ready", () => this.telegram.collect(filters, (text) => {
      this.progress = text;
    }, (partial) => {
      parts.set("telegram", partial.chats);
      skipped.set("telegram", partial.skippedArchived);
      publish();
    }), "Telegram не подключён.");
    if (jobs.length === 0 && ![...this.remembered.values()].some((item) => item.chats.length)) {
      throw new Error(notes[0] || "Подключите WhatsApp или Telegram.");
    }
    this.progress = "";
    await Promise.all(jobs);
    this.keepFresh(parts, skipped);
    const view = this.viewOf(filters, parts, skipped, notes);
    if (!view.chats.length && this.cache.chats.length) {
      throw new Error(view.notes[0] || "Не удалось прочитать чаты.");
    }
    const chats = this.show(view.chats, view.skipped, view.notes, true);
    const wa = chats.filter((chat) => chat.platform === "whatsapp").length;
    const tg = chats.filter((chat) => chat.platform === "telegram").length;
    const matched = chats.filter((chat) => reasonFor(chat, filters) == null && !this.isProtected(chat)).length;
    this.log("info", `Нашёл ${chats.length} чатов: WhatsApp ${wa}, Telegram ${tg}. Под фильтр попадает ${matched}.`);
  }

  private keepFresh(fresh: Map<Platform, ChatSummary[]>, skipped: Map<Platform, number>): void {
    for (const platform of ["whatsapp", "telegram"] as const) {
      if (!fresh.has(platform)) continue;
      const incoming = fresh.get(platform) ?? [];
      const previous = this.remembered.get(platform);
      if (incoming.length === 0 && previous?.chats.length) continue;
      this.remembered.set(platform, { chats: incoming, skipped: skipped.get(platform) ?? 0 });
    }
  }

  private viewOf(
    filters: Filters,
    fresh: Map<Platform, ChatSummary[]>,
    skipped: Map<Platform, number>,
    notes: string[],
  ): { chats: ChatSummary[]; skipped: number; notes: string[] } {
    const chats: ChatSummary[] = [];
    let skippedArchived = 0;
    const extra = [...notes];
    for (const platform of ["whatsapp", "telegram"] as const) {
      if (!filters.platforms.includes(platform)) continue;
      const previous = this.remembered.get(platform);
      const incoming = fresh.get(platform);
      const useIncoming = Boolean(incoming && incoming.length >= (previous?.chats.length ?? 0));
      const list = useIncoming ? incoming ?? [] : previous?.chats;
      if (!list) continue;
      chats.push(...list);
      skippedArchived += useIncoming ? skipped.get(platform) ?? 0 : previous?.skipped ?? 0;
      if (!useIncoming && list.length) {
        extra.push(platform === "whatsapp"
          ? "WhatsApp ещё не обновился, показываю уже загруженные чаты."
          : "Telegram ещё не обновился, показываю уже загруженные чаты.");
      }
    }
    return { chats, skipped: skippedArchived, notes: extra };
  }

  private sameChats(left: ChatSummary[] | null, right: ChatSummary[]): boolean {
    if (!left || left.length !== right.length) return false;
    for (let index = 0; index < left.length; index += 1) {
      const a = left[index];
      const b = right[index];
      if (a?.platform !== b?.platform || a?.id !== b?.id) return false;
    }
    return true;
  }

  private show(chats: ChatSummary[], skipped: number, notes: string[], done: boolean): ChatSummary[] {
    const merged = this.mergeShown(chats);
    this.warm(merged);
    const scannedAt = done ? Date.now() : this.cache.scannedAt;
    if (this.sameChats(this.cache.chats, merged) && this.cache.scannedAt === scannedAt && sameNotes(this.cache.notes, notes)) {
      return merged;
    }
    this.source = null;
    this.shown = merged.length;
    this.loadDone = merged.length;
    this.loadTotal = null;
    this.cache = {
      revision: this.cache.revision + 1,
      scannedAt,
      skippedArchived: skipped,
      notes,
      chats: merged,
    };
    return merged;
  }

  private mergeShown(incoming: ChatSummary[]): ChatSummary[] {
    const merged: ChatSummary[] = [];
    for (const platform of ["whatsapp", "telegram"] as const) {
      const next = incoming.filter((chat) => chat.platform === platform);
      const previous = this.cache.chats.filter((chat) => chat.platform === platform);
      const saved = this.remembered.get(platform)?.chats ?? [];
      const base = previous.length >= saved.length ? previous : saved;
      const list = next.length >= base.length ? next : unite(base, next);
      if (!list.length) continue;
      this.remembered.set(platform, { chats: list, skipped: this.remembered.get(platform)?.skipped ?? 0 });
      merged.push(...list);
    }
    return merged;
  }

  private warm(chats: ChatSummary[]): void {
    for (const chat of chats) {
      const key = `${chat.platform}:${chat.id}`;
      if (this.warmed.has(key)) continue;
      this.warmed.add(key);
      void cachedAvatar(this.rootDir, chat.platform, chat.id, () =>
        chat.platform === "whatsapp" ? this.whatsapp.picture(chat.id) : this.telegram.picture(chat.id),
      ).then((buf) => {
        if (!buf) setTimeout(() => this.warmed.delete(key), 20_000);
      }, () => {
        this.warmed.delete(key);
      });
    }
  }

  private syncIntake(): void {
    if (this.job || this.whatsapp.status !== "loading") return;
    const next = this.whatsapp.intakeChats;
    if (!next.length) return;
    const saved = this.remembered.get("whatsapp")?.chats ?? [];
    if (next.length < saved.length) return;
    this.remembered.set("whatsapp", { chats: next, skipped: 0 });
    const filters = this.book.getFilters();
    const telegram = filters.platforms.includes("telegram") ? (this.remembered.get("telegram")?.chats ?? []) : [];
    const whatsapp = filters.platforms.includes("whatsapp") ? next : [];
    this.show([...whatsapp, ...telegram], this.remembered.get("telegram")?.skipped ?? 0, [], false);
  }

  private async archive(items: ChatRef[]): Promise<void> {
    const unique = new Map<string, ChatRef>();
    let skippedProtected = 0;
    for (const item of items) {
      const chat = cleanRef(item);
      if (!chat) continue;
      if (this.isProtected(chat)) {
        skippedProtected += 1;
        continue;
      }
      unique.set(chatKey(chat.platform, chat.id), chat);
    }
    const selected = [...unique.values()];
    if (selected.length === 0) throw new Error(skippedProtected ? "Отмечены только чаты из исключений." : "Отметьте чаты, которые нужно убрать в архив.");
    if (selected.length > 1000) throw new Error("За один раз можно убрать в архив не больше 1000 чатов.");

    const titles = new Map(this.cache.chats.map((chat) => [chatKey(chat.platform, chat.id), chat.title]));
    const failed: { title: string; error: string }[] = [];
    const removed = new Set<string>();
    const whatsappIds = selected.filter((item) => item.platform === "whatsapp").map((item) => item.id);
    const telegramIds = selected.filter((item) => item.platform === "telegram").map((item) => item.id);

    if (whatsappIds.length) {
      const result = await this.whatsapp.archive(whatsappIds, (text) => {
        this.progress = text;
      });
      for (const id of result.archivedIds) removed.add(chatKey("whatsapp", id));
      for (const item of result.failed) failed.push({ title: titles.get(chatKey("whatsapp", item.id)) || item.id, error: item.error });
    }
    if (telegramIds.length) {
      const result = await this.telegram.archive(telegramIds, (text) => {
        this.progress = text;
      });
      for (const id of result.archivedIds) removed.add(chatKey("telegram", id));
      for (const item of result.failed) failed.push({ title: titles.get(chatKey("telegram", item.id)) || item.id, error: item.error });
    }

    if (removed.size) {
      this.cache = {
        ...this.cache,
        revision: this.cache.revision + 1,
        chats: this.cache.chats.filter((chat) => !removed.has(chatKey(chat.platform, chat.id))),
      };
    }

    const problem = failed
      .slice(0, 3)
      .map((item) => `${item.title}: ${item.error}`)
      .join("; ");
    this.log(
      failed.length ? "error" : "info",
      `В архив ушло ${removed.size}. Не удалось: ${failed.length}.${skippedProtected ? ` Исключения: ${skippedProtected}.` : ""}${problem ? ` ${problem}` : ""}`,
    );
  }

  private async autoCycle(): Promise<void> {
    this.book.markAutoRun();
    const filters = this.book.getFilters();
    if (!filters.filtering) {
      this.log("info", "Расписание: фильтр выключен, ничего не архивирую.");
      return;
    }
    await this.scan(filters);
    const picked = pickForAuto(this.cache.chats, filters, this.protectedKeys(), this.book.getAuto().limit);
    if (picked.length === 0) {
      this.log("info", "Расписание: под фильтр никто не попал.");
      return;
    }
    await this.archive(picked.map((chat) => ({ platform: chat.platform, id: chat.id, title: chat.title })));
  }

  private protectedKeys(): Set<string> {
    return new Set(this.book.protectedChats().map((chat) => chatKey(chat.platform, chat.id)));
  }

  private isProtected(chat: { platform: Platform; id: string }): boolean {
    return this.protectedKeys().has(chatKey(chat.platform, chat.id));
  }
}

function telegramPending(status: string): boolean {
  return status === "ready" || status === "qr" || status === "connecting" || status === "waiting_password";
}

function bindLane(lane: Lane): void {
  lane.whatsapp.onRelease = () => lane.release("whatsapp");
  lane.whatsapp.onClaim = (id) => lane.claim("whatsapp", id);
  lane.telegram.onRelease = () => lane.release("telegram");
  lane.telegram.onClaim = (id) => lane.claim("telegram", id);
}

function guestId(session: string): string {
  return crypto.createHash("sha256").update(session).digest("hex").slice(0, 32);
}

function deniedStatus(text: string) {
  return {
    whatsapp: { status: "error" as const, accountName: "", error: text, qr: null, detail: "" },
    telegram: {
      status: "error" as const,
      apiId: "",
      hasApiHash: false,
      codeViaApp: false,
      passwordHint: "",
      accountName: "",
      error: text,
      qr: null,
    },
    busy: null,
    progress: "",
    load: null,
    filters: defaultFilters(),
    auto: defaultAuto(),
    protectedChats: [],
    log: [],
    revision: 0,
    scannedAt: null,
    skippedArchived: 0,
    notes: [] as string[],
  };
}

function unite(base: ChatSummary[], incoming: ChatSummary[]): ChatSummary[] {
  if (!incoming.length) return base;
  const fresh = new Map(incoming.map((chat) => [chat.id, chat]));
  const kept = base.map((chat) => fresh.get(chat.id) ?? chat);
  for (const chat of incoming) {
    if (!kept.some((item) => item.id === chat.id)) kept.push(chat);
  }
  return kept;
}

function sameNotes(left: string[], right: string[]): boolean {
  return left.length === right.length && left.every((note, index) => note === right[index]);
}

function reasonFor(chat: ChatSummary, filters: Filters): string | null {
  return matchReason(chat, filters);
}

function cleanRef(input: ChatRef | null | undefined): { platform: Platform; id: string } | null {
  if (!input) return null;
  if (input.platform !== "whatsapp" && input.platform !== "telegram") return null;
  if (typeof input.id !== "string") return null;
  const id = input.id.trim();
  if (!id || id.length > 160 || /[\r\n]/.test(id)) return null;
  return { platform: input.platform, id };
}

function cleanTitle(value: unknown): string {
  if (typeof value !== "string") return "Чат";
  const title = value.replace(/\s+/g, " ").trim();
  return title.slice(0, 200) || "Чат";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
