import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import QRCode from "qrcode";
import { translateWhatsApp } from "./errors.js";
import { chatIsQuiet, structuralReason } from "./filters.js";
import { sleep, toMs } from "./time.js";
import type { ChatKind, ChatSummary, Filters, WhatsAppView } from "./types.js";

export interface CollectResult {
  chats: ChatSummary[];
  skippedArchived: number;
}

export interface ArchiveResult {
  archivedIds: string[];
  failed: { id: string; error: string }[];
}

const require = createRequire(import.meta.url);
const { Client, LocalAuth } = require("whatsapp-web.js") as {
  Client: new (options: Record<string, unknown>) => WaClient;
  LocalAuth: new (options: { dataPath: string }) => unknown;
};

type Progress = (text: string) => void;

interface WaClient {
  on(event: string, listener: (...args: unknown[]) => void): void;
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  logout(): Promise<void>;
  getChats(): Promise<WaChat[]>;
  archiveChat(chatId: string): Promise<boolean>;
  pupPage?: {
    evaluate<T>(fn: () => T | Promise<T>): Promise<T>;
    evaluate<A, T>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
  };
  getProfilePicUrl?(contactId: string): Promise<string | undefined>;
  info?: { pushname?: string; wid?: { _serialized?: string } };
}

interface WaChat {
  id?: { _serialized?: string } | string;
  name?: string;
  formattedTitle?: string;
  isGroup?: boolean;
  isChannel?: boolean;
  archived?: boolean;
  pinned?: boolean;
  isMuted?: boolean;
  muteExpiration?: number;
  unreadCount?: number;
  timestamp?: number;
  lastMessage?: { fromMe?: boolean; timestamp?: number } | null;
  fetchMessages?(options: { limit: number }): Promise<{ fromMe?: boolean; timestamp?: number }[]>;
}

export class WhatsAppAccount {
  private client: WaClient | null = null;
  private booting = false;
  private intentional = false;
  private readonly dataPath: string;
  status: WhatsAppView["status"] = "disconnected";
  accountName = "";
  error = "";
  qr: string | null = null;
  detail = "";
  intakeChats: ChatSummary[] = [];
  intakeDone = 0;
  loadPercent: number | null = null;
  private intakeTimer: ReturnType<typeof setInterval> | null = null;
  private sampling = false;
  onRelease: (() => void) | null = null;
  onClaim: ((id: string) => void) | null = null;
  private releasedLogin = false;

  constructor(rootDir: string, dataPath?: string) {
    this.dataPath = dataPath ?? path.join(rootDir, "data", "whatsapp");
  }

  view(): WhatsAppView {
    return {
      status: this.status,
      accountName: this.accountName,
      error: this.error,
      qr: this.status === "qr" ? this.qr : null,
      detail: this.detail,
    };
  }

  restore(): void {
    if (!fs.existsSync(path.join(this.dataPath, "session"))) return;
    this.start();
  }

  start(): void {
    if (this.booting) return;
    if (this.client && (this.status === "starting" || this.status === "qr" || this.status === "loading" || this.status === "ready")) return;
    this.booting = true;
    this.intentional = false;
    this.releasedLogin = false;
    this.status = "starting";
    this.error = "";
    this.qr = null;
    this.detail = "";
    this.intakeChats = [];
    this.intakeDone = 0;
    this.loadPercent = null;
    void this.boot().finally(() => {
      this.booting = false;
    });
  }

  async logout(): Promise<void> {
    this.onRelease?.();
    this.intentional = true;
    const client = this.client;
    this.client = null;
    try {
      if (client) await client.logout();
    } catch {
      try {
        await client?.destroy();
      } catch {
        /* browser already closed */
      }
    }
    await sleep(400);
    await fs.promises.rm(this.dataPath, { recursive: true, force: true });
    this.stopIntake();
    this.status = "disconnected";
    this.accountName = "";
    this.error = "";
    this.qr = null;
    this.detail = "";
    this.intentional = false;
  }

  async shutdown(): Promise<void> {
    this.stopIntake();
    this.intentional = true;
    const client = this.client;
    this.client = null;
    try {
      await client?.destroy();
    } catch {
      /* browser already closed */
    }
  }

  async collect(
    filters: Filters,
    progress: Progress,
    onList?: (result: CollectResult & { done: number; total: number }) => void,
  ): Promise<CollectResult> {
    const client = this.requireReady();
    const rawChats = await this.readChats(client);
    const chats: ChatSummary[] = [];
    const lookups: { summary: ChatSummary; chat: WaChat }[] = [];
    let skippedArchived = 0;

    for (const raw of rawChats) {
      const summary = toSummary(raw);
      if (!summary) continue;
      if (summary.archived) {
        skippedArchived += 1;
        chats.push(summary);
        continue;
      }
      applyKnownMine(summary, raw, filters);
      chats.push(summary);
      if (needsLookup(summary, raw, filters)) lookups.push({ summary, chat: raw });
    }

    const total = chats.length;
    onList?.({ chats, skippedArchived, done: total, total });
    if (total === 0) progress("0 из 0");

    if (lookups.length === 0) return { chats, skippedArchived };

    let finished = 0;
    await runPool(lookups, 4, async (item) => {
      try {
        const found = await readMyLast(item.chat);
        item.summary.myLastKnown = found.known;
        item.summary.myLastExact = found.exact;
        item.summary.myLastActivityAt = found.at;
      } catch {
        item.summary.myLastKnown = false;
      }
      finished += 1;
      progress(`Когда вы писали: ${finished} из ${lookups.length}`);
      if (finished % 3 === 0 || finished === lookups.length) onList?.({ chats, skippedArchived, done: total, total });
    });

    return { chats, skippedArchived };
  }

  async archive(ids: string[], progress: Progress): Promise<ArchiveResult> {
    const client = this.requireReady();
    const archivedIds: string[] = [];
    const failed: ArchiveResult["failed"] = [];
    for (let index = 0; index < ids.length; index += 1) {
      const id = ids[index];
      if (!id) continue;
      progress(`WhatsApp: в архив ${index + 1} из ${ids.length}`);
      try {
        await client.archiveChat(id);
        archivedIds.push(id);
      } catch (err) {
        failed.push({ id, error: translateWhatsApp(err) });
      }
      await sleep(1200);
    }
    return { archivedIds, failed };
  }

  async picture(id: string): Promise<Buffer | null | undefined> {
    const page = this.client?.pupPage;
    if (!page || (this.status !== "ready" && this.status !== "loading")) return undefined;
    return enqueuePicture(page, id);
  }

  private watchIntake(): void {
    if (this.intakeTimer) return;
    this.intakeTimer = setInterval(() => {
      void this.sampleIntake();
    }, 700);
    void this.sampleIntake();
  }

  private stopIntake(): void {
    if (!this.intakeTimer) return;
    clearInterval(this.intakeTimer);
    this.intakeTimer = null;
  }

  private async sampleIntake(): Promise<void> {
    if (!this.client || this.status !== "loading" || this.sampling) return;
    this.sampling = true;
    try {
      const stored = await readStore(this.client);
      const raw = stored.length
        ? stored
        : await Promise.race([
          this.client.getChats(),
          sleep(1800).then(() => null as WaChat[] | null),
        ]);
      if (!raw || this.status !== "loading") return;
      const chats: ChatSummary[] = [];
      for (const item of raw) {
        const summary = toSummary(item);
        if (summary) chats.push(summary);
      }
      if (chats.length < this.intakeChats.length) return;
      this.intakeChats = chats;
      this.intakeDone = chats.length;
    } catch {
      /* список ещё не готов */
    } finally {
      this.sampling = false;
    }
  }

  private async readChats(client: WaClient): Promise<WaChat[]> {
    const listed = await readStore(client);
    if (listed.length) return listed;
    try {
      return await Promise.race([
        client.getChats(),
        sleep(4_000).then(() => [] as WaChat[]),
      ]);
    } catch {
      return [];
    }
  }

  private requireReady(): WaClient {
    if (!this.client || this.status !== "ready") throw new Error("WhatsApp не подключён.");
    return this.client;
  }

  private async boot(): Promise<void> {
    if (this.client) {
      const previous = this.client;
      this.client = null;
      this.intentional = true;
      try {
        await previous.destroy();
      } catch {
        /* browser already closed */
      }
      this.intentional = false;
    }
    fs.mkdirSync(this.dataPath, { recursive: true });
    const puppeteer: Record<string, unknown> = {
      headless: true,
      handleSIGINT: false,
      timeout: 60_000,
      args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    };
    if (process.env.CHROME_PATH) puppeteer.executablePath = process.env.CHROME_PATH;

    const client = new Client({
      authStrategy: new LocalAuth({ dataPath: this.dataPath }),
      puppeteer,
      authTimeoutMs: 90_000,
      deviceName: "Archive Chats",
    });
    this.client = client;
    const active = () => this.client === client;

    client.on("qr", (qr: unknown) => {
      if (!active() || typeof qr !== "string") return;
      if (!this.releasedLogin) {
        this.releasedLogin = true;
        this.onRelease?.();
      }
      void QRCode.toDataURL(qr, { margin: 1, width: 260, errorCorrectionLevel: "M" })
        .then((url) => {
          if (!active()) return;
          this.qr = url;
          this.status = "qr";
          this.detail = "Считайте код телефоном";
          this.error = "";
        })
        .catch(() => {
          if (!active()) return;
          this.status = "error";
          this.error = "Не удалось показать QR-код.";
        });
    });

    client.on("loading_screen", (percent: unknown, message: unknown) => {
      if (!active()) return;
      this.status = "loading";
      this.qr = null;
      this.loadPercent = typeof percent === "number" ? Math.max(0, Math.min(100, Math.round(percent))) : this.loadPercent;
      const value = this.loadPercent == null ? "" : `${this.loadPercent}%`;
      this.detail = [typeof message === "string" ? message : "", value].filter(Boolean).join(" ");
      this.watchIntake();
    });

    client.on("authenticated", () => {
      if (!active()) return;
      this.status = "loading";
      this.qr = null;
      this.detail = "";
      this.watchIntake();
    });

    client.on("ready", () => {
      if (!active()) return;
      this.stopIntake();
      this.status = "ready";
      this.qr = null;
      this.detail = "";
      this.error = "";
      this.loadPercent = 100;
      this.accountName = client.info?.pushname || "WhatsApp";
      this.releasedLogin = false;
      const owner = client.info?.wid?._serialized || "";
      if (owner) this.onClaim?.(owner);
    });

    client.on("auth_failure", (message: unknown) => {
      if (!active()) return;
      this.status = "error";
      this.qr = null;
      this.client = null;
      this.error = `Не удалось войти в WhatsApp${typeof message === "string" && message ? `: ${message}` : "."}`;
      void client.destroy().catch(() => undefined);
    });

    client.on("disconnected", () => {
      if (!active() || this.intentional) return;
      this.client = null;
      this.qr = null;
      this.status = "error";
      this.error = "WhatsApp отключился. Подключите его снова.";
    });

    try {
      await client.initialize();
    } catch (err) {
      this.client = null;
      this.status = "error";
      this.qr = null;
      this.error = translateWhatsApp(err);
      try {
        await client.destroy();
      } catch {
        /* browser already closed */
      }
    }
  }
}

interface PicturePage {
  evaluate<A, T>(fn: (arg: A) => T | Promise<T>, arg: A): Promise<T>;
}

interface PictureWaiter {
  id: string;
  resolve: (value: Buffer | null | undefined) => void;
}

let pictureQueue: PictureWaiter[] = [];
let pictureTimer: ReturnType<typeof setTimeout> | null = null;
let pictureFlush: Promise<void> = Promise.resolve();

function enqueuePicture(page: PicturePage, id: string): Promise<Buffer | null | undefined> {
  return new Promise((resolve) => {
    pictureQueue.push({ id, resolve });
    if (pictureQueue.length >= 20) {
      if (pictureTimer) clearTimeout(pictureTimer);
      pictureTimer = null;
      pictureFlush = pictureFlush.then(() => drainPictures(page));
      return;
    }
    if (!pictureTimer) {
      pictureTimer = setTimeout(() => {
        pictureTimer = null;
        pictureFlush = pictureFlush.then(() => drainPictures(page));
      }, 25);
    }
  });
}

async function drainPictures(page: PicturePage): Promise<void> {
  const batch = pictureQueue.splice(0, 20);
  if (!batch.length) return;
  let map: Record<string, string> = {};
  let failed = false;
  try {
    map = await page.evaluate(readThumbs, batch.map((item) => item.id));
  } catch (err) {
    failed = true;
    console.log(`avatar failed ${err instanceof Error ? err.message : "evaluate"}`);
  }
  for (const item of batch) {
    if (failed) {
      item.resolve(undefined);
      continue;
    }
    item.resolve(decodePicture(map[item.id] || ""));
  }
  if (pictureQueue.length) await drainPictures(page);
}

function decodePicture(data: string | Buffer): Buffer | null {
  if (!data) return null;
  const buf = typeof data === "string" ? Buffer.from(data, "base64") : data;
  if (buf.length < 32 || buf.length > 2_000_000) return null;
  if (buf[0] !== 0xff && buf[0] !== 0x89 && buf[0] !== 0x47 && buf.subarray(0, 4).toString() !== "RIFF") return null;
  return buf;
}

const readThumbs = new Function(`return async (ids) => {
  const requireFn = window.require;
  if (!requireFn) return {};
  const factory = requireFn("WAWebWidFactory");
  const cols = requireFn("WAWebCollections") || {};
  const migration = requireFn("WAWebLidMigrationUtils") || {};
  const out = {};
  const payload = (value) => {
    if (typeof value !== "string") return "";
    const text = value.trim();
    if (text.length < 40) return "";
    if (text.startsWith("data:")) return text.split(",")[1] || "";
    if (text.startsWith("http") || text.startsWith("blob:")) return text;
    return text;
  };
  const fromModel = (model) => {
    if (!model || typeof model !== "object") return "";
    const bag = typeof model.serialize === "function" ? model.serialize() : model;
    return payload(model.img) || payload(bag.eurl) || payload(bag.previewEurl) || payload(bag.preview) || payload(bag.img) || payload(bag.raw) || payload(model.eurl);
  };
  const widOf = (id) => {
    try { return factory && factory.createWid ? factory.createWid(id) : id; }
    catch (err) { return id; }
  };
  const cached = (id) => {
    const wid = widOf(id);
    const alts = [wid];
    try {
      const phone = id.endsWith("@lid") ? migration.toPn && migration.toPn(wid) : migration.toUserLid && migration.toUserLid(wid);
      if (phone) alts.push(phone);
    } catch (err) { /* original id still works */ }
    for (const key of alts) {
      const chat = cols.Chat && cols.Chat.get && cols.Chat.get(key);
      const contact = cols.Contact && cols.Contact.get && cols.Contact.get(key);
      const found = fromModel(cols.ProfilePicThumb && cols.ProfilePicThumb.get && cols.ProfilePicThumb.get(key))
        || fromModel(chat && chat.profilePicThumb)
        || fromModel(chat && chat.contact && chat.contact.profilePicThumb)
        || fromModel(contact && contact.profilePicThumb);
      if (found) return found;
    }
    return "";
  };
  const asBytes = async (value) => {
    if (!value.startsWith("http") && !value.startsWith("blob:")) return value;
    try {
      const response = await fetch(value);
      if (!response.ok) return "";
      const blob = await response.blob();
      const text = await new Promise((resolve) => {
        const reader = new FileReader();
        reader.onloadend = () => resolve(String(reader.result || ""));
        reader.onerror = () => resolve("");
        reader.readAsDataURL(blob);
      });
      return text.includes(",") ? text.split(",")[1] || "" : "";
    } catch (err) {
      return "";
    }
  };
  await Promise.all(ids.map(async (id) => {
    let data = cached(id);
    if (!data && cols.ProfilePicThumb && cols.ProfilePicThumb.find) {
      try {
        const thumb = await Promise.race([
          cols.ProfilePicThumb.find(widOf(id)),
          new Promise((resolve) => setTimeout(() => resolve(null), 900)),
        ]);
        data = fromModel(thumb);
      } catch (err) {
        data = "";
      }
    }
    if (!data) return;
    const bytes = await asBytes(data);
    if (bytes) out[id] = bytes;
  }));
  return out;
}`)() as (ids: string[]) => Promise<Record<string, string>>;

async function readStore(client: WaClient): Promise<WaChat[]> {
  const page = client.pupPage;
  if (!page) return [];
  try {
    return await page.evaluate(() => {
      const root = window as unknown as { require?: (name: string) => { Chat?: unknown; WAWebNewsletterCollection?: unknown } | undefined };
      const requireFn = root.require;
      if (!requireFn) return [];
      const seen = new Set<string>();
      const chats: WaChat[] = [];
      const modelsOf = (holder: unknown): StoreChat[] => {
        if (!holder || typeof holder !== "object") return [];
        const getModels = (holder as { getModelsArray?: () => StoreChat[] }).getModelsArray;
        if (typeof getModels !== "function") return [];
        try {
          const models = getModels.call(holder);
          return Array.isArray(models) ? models : [];
        } catch {
          return [];
        }
      };
      const idOf = (chat: StoreChat): string => {
        const id = chat?.id;
        if (typeof id === "string") return id;
        if (id && typeof id === "object") {
          if (typeof id._serialized === "string" && id._serialized) return id._serialized;
          if (typeof id.$1 === "string" && id.$1) return id.$1;
        }
        return "";
      };
      const push = (chat: StoreChat, forceChannel = false) => {
        const id = idOf(chat);
        if (!id || id === "status@broadcast" || seen.has(id)) return;
        seen.add(id);
        const contact = chat.contact;
        const title = [chat.formattedTitle, chat.name, contact?.name, contact?.pushname, contact?.verifiedName]
          .find((value) => typeof value === "string" && value.trim()) || "";
        const fromMe = typeof chat.lastMessage?.fromMe === "boolean"
          ? chat.lastMessage.fromMe
          : typeof chat.lastMessage?.id?.fromMe === "boolean"
            ? chat.lastMessage.id.fromMe
            : null;
        const timestamp = Number(chat.t || chat.timestamp) || 0;
        chats.push({
          id,
          name: title.trim(),
          formattedTitle: title.trim(),
          isGroup: Boolean(chat.groupMetadata) || id.endsWith("@g.us") || id.endsWith("@broadcast"),
          isChannel: forceChannel || id.endsWith("@newsletter"),
          archived: Boolean(chat.archive || chat.archived),
          pinned: Boolean(chat.pin),
          unreadCount: Number(chat.unreadCount) || 0,
          timestamp,
          muteExpiration: Number(chat.mute?.expiration ?? chat.muteExpiration) || 0,
          lastMessage: typeof fromMe === "boolean" ? { fromMe, timestamp } : null,
        });
      };
      const collection = requireFn("WAWebCollections");
      for (const chat of modelsOf(collection?.Chat)) push(chat);
      for (const channel of modelsOf(collection?.WAWebNewsletterCollection)) push(channel, true);
      return chats;
    });
  } catch {
    return [];
  }
}

interface StoreModule {
  Chat?: unknown;
  WAWebNewsletterCollection?: unknown;
}

interface StoreChat {
  id?: { _serialized?: string; $1?: string } | string;
  name?: string;
  formattedTitle?: string;
  archive?: boolean;
  archived?: boolean;
  pin?: unknown;
  unreadCount?: number;
  t?: number;
  timestamp?: number;
  mute?: { expiration?: number };
  muteExpiration?: number;
  groupMetadata?: unknown;
  contact?: { name?: string; pushname?: string; verifiedName?: string };
  lastMessage?: { fromMe?: boolean; id?: { fromMe?: boolean } } | null;
}

function waId(chat: WaChat): string {
  if (typeof chat.id === "string") return chat.id;
  return chat.id?._serialized || "";
}

function toSummary(chat: WaChat): ChatSummary | null {
  const id = waId(chat);
  if (!id || id === "status@broadcast") return null;
  const kind = kindOf(chat, id);
  const title = (chat.name || chat.formattedTitle || "").trim() || "Без названия";
  return {
    platform: "whatsapp",
    id,
    title,
    handle: null,
    kind,
    isBot: false,
    lastActivityAt: toMs(chat.timestamp) ?? toMs(chat.lastMessage?.timestamp),
    myLastActivityAt: null,
    myLastExact: false,
    myLastKnown: false,
    unreadCount: Number(chat.unreadCount) || 0,
    pinned: Boolean(chat.pinned),
    muted: Boolean(chat.isMuted) || (typeof chat.muteExpiration === "number" && chat.muteExpiration > Math.floor(Date.now() / 1000)),
    archived: Boolean(chat.archived),
  };
}

async function runPool<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let cursor = 0;
  const workers = Math.min(limit, items.length);
  await Promise.all(Array.from({ length: workers }, async () => {
    while (cursor < items.length) {
      const index = cursor;
      cursor += 1;
      const item = items[index];
      if (!item) continue;
      await task(item);
    }
  }));
}

function kindOf(chat: WaChat, id: string): ChatKind {
  if (id.endsWith("@newsletter") || chat.isChannel) return "channel";
  if (chat.isGroup || id.endsWith("@g.us") || id.endsWith("@broadcast")) return "group";
  return "private";
}

function topFromMe(chat: WaChat): boolean | null {
  if (typeof chat.lastMessage?.fromMe !== "boolean") return null;
  return chat.lastMessage.fromMe;
}

function applyKnownMine(chat: ChatSummary, raw: WaChat, filters: Filters): void {
  if (filters.inactivityBy !== "me" || chat.kind === "channel") return;
  const mine = topFromMe(raw);
  if (mine === true) {
    chat.myLastKnown = true;
    chat.myLastExact = true;
    chat.myLastActivityAt = chat.lastActivityAt;
    return;
  }
  if (chatIsQuiet(chat.lastActivityAt, filters)) {
    chat.myLastKnown = true;
    chat.myLastExact = false;
  }
}

function needsLookup(chat: ChatSummary, raw: WaChat, filters: Filters): boolean {
  if (chat.archived || !filters.filtering) return false;
  if (filters.inactivityBy !== "me" || chat.kind === "channel") return false;
  if (chat.myLastKnown) return false;
  if (structuralReason(chat, filters)) return false;
  return topFromMe(raw) !== true;
}

async function readMyLast(chat: WaChat): Promise<{ known: boolean; exact: boolean; at: number | null }> {
  if (!chat.fetchMessages) return { known: false, exact: false, at: null };
  const batch = await chat.fetchMessages({ limit: 80 });
  let latest: number | null = null;
  for (const message of batch) {
    if (!message.fromMe) continue;
    const at = toMs(message.timestamp);
    if (at != null && (latest == null || at > latest)) latest = at;
  }
  if (latest != null) return { known: true, exact: true, at: latest };
  if (batch.length < 80) return { known: true, exact: true, at: null };
  return { known: false, exact: false, at: null };
}
