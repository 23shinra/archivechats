import QRCode from "qrcode";
import { Api, TelegramClient } from "telegram";
import { LogLevel } from "telegram/extensions/Logger";
import { StringSession } from "telegram/sessions";
import { floodSeconds, translateTelegram, telegramCode } from "./errors.js";
import { chatIsQuiet, structuralReason } from "./filters.js";
import { sleep, toMs } from "./time.js";
import type { ChatKind, ChatSummary, Filters, TelegramView } from "./types.js";

export interface CollectResult {
  chats: ChatSummary[];
  skippedArchived: number;
}

export interface ArchiveResult {
  archivedIds: string[];
  failed: { id: string; error: string }[];
}

type Progress = (text: string) => void;

export interface TelegramVault {
  telegram(): { apiId: string; apiHash: string; session: string };
  setTelegramCreds(apiId: string, apiHash: string): void;
  setTelegramSession(session: string): void;
  clearTelegramSession(): void;
}

const API_ID = 2040;
const API_HASH = "b18441a1ff607e10a989891a5462e627";

export class TelegramAccount {
  private client: TelegramClient | null = null;
  private entities = new Map<string, unknown>();
  private phone = "";
  private phoneCodeHash = "";
  private apiId = 0;
  private apiHash = "";
  status: TelegramView["status"] = "disconnected";
  codeViaApp = false;
  passwordHint = "";
  accountName = "";
  error = "";
  qr: string | null = null;
  private passwordResolve: ((value: string) => void) | null = null;
  private passwordReject: ((err: Error) => void) | null = null;
  onRelease: (() => void) | null = null;
  onClaim: ((id: string) => void) | null = null;

  constructor(private readonly store: TelegramVault) {}

  view(): TelegramView {
    const saved = this.store.telegram();
    return {
      status: this.status,
      apiId: saved.apiId,
      hasApiHash: saved.apiHash.length > 0,
      codeViaApp: this.codeViaApp,
      passwordHint: this.passwordHint,
      accountName: this.accountName,
      error: this.error,
      qr: this.status === "qr" ? this.qr : null,
    };
  }

  async restore(): Promise<void> {
    const saved = this.store.telegram();
    if (!saved.session) return;
    const apiId = API_ID;
    const apiHash = API_HASH;
    this.status = "connecting";
    this.error = "";
    const client = this.makeClient(saved.session, apiId, apiHash);
    try {
      await client.connect();
      if (!(await client.checkAuthorization())) {
        await client.disconnect();
        this.store.clearTelegramSession();
        this.status = "error";
        this.error = "Сессия Telegram устарела. Войдите снова.";
        return;
      }
      this.client = client;
      this.apiId = apiId;
      this.apiHash = saved.apiHash;
      this.status = "ready";
      await this.loadProfile();
    } catch (err) {
      try {
        await client.disconnect();
      } catch {
        /* already closed */
      }
      this.status = "error";
      this.error = translateTelegram(err);
    }
  }

  async startQr(): Promise<void> {
    if (this.status === "ready" || this.status === "qr" || this.status === "connecting" || this.status === "waiting_password") return;
    this.status = "connecting";
    this.error = "";
    this.qr = null;
    this.onRelease?.();
    const apiId = API_ID;
    const apiHash = API_HASH;
    this.store.setTelegramCreds(String(apiId), apiHash);
    this.cancelPassword();
    await this.dropClient();
    this.apiId = apiId;
    this.apiHash = apiHash;
    const client = this.makeClient("", apiId, apiHash);
    this.client = client;
    try {
      await client.connect();
    } catch (err) {
      this.status = "error";
      this.error = translateTelegram(err);
      throw new Error(this.error);
    }
    void this.runQrLogin(client);
  }

  async begin(apiIdRaw: string, apiHashRaw: string, phoneRaw: string): Promise<void> {
    this.onRelease?.();
    await this.dropClient();
    const saved = this.store.telegram();
    const apiId = Number((apiIdRaw || saved.apiId).trim());
    const apiHash = (apiHashRaw || saved.apiHash).trim();
    const phone = phoneRaw.replace(/[^\d+]/g, "");
    if (!Number.isInteger(apiId) || apiId <= 0) throw new Error("Укажите числовой api_id с my.telegram.org.");
    if (!/^[a-fA-F0-9]{16,64}$/.test(apiHash)) throw new Error("api_hash выглядит неправильно. Скопируйте его с my.telegram.org.");
    if (phone.length < 8) throw new Error("Укажите телефон в международном формате, например +79991234567.");

    this.store.setTelegramCreds(String(apiId), apiHash);
    this.status = "connecting";
    this.error = "";
    const client = this.makeClient("", apiId, apiHash);
    try {
      await client.connect();
      const sent = await client.sendCode({ apiId, apiHash }, phone);
      this.client = client;
      this.apiId = apiId;
      this.apiHash = apiHash;
      this.phone = phone;
      this.phoneCodeHash = sent.phoneCodeHash;
      this.codeViaApp = Boolean(sent.isCodeViaApp);
      this.passwordHint = "";
      this.status = "waiting_code";
    } catch (err) {
      try {
        await client.disconnect();
      } catch {
        /* already closed */
      }
      this.status = "error";
      this.error = translateTelegram(err);
      throw new Error(this.error);
    }
  }

  async submitCode(codeRaw: string): Promise<void> {
    if (!this.client || !this.phoneCodeHash) throw new Error("Сначала запросите код.");
    const phoneCode = codeRaw.replace(/\D/g, "");
    if (!phoneCode) throw new Error("Введите код из Telegram.");
    try {
      const result = await this.client.invoke(
        new Api.auth.SignIn({
          phoneNumber: this.phone,
          phoneCodeHash: this.phoneCodeHash,
          phoneCode,
        }),
      );
      if (result instanceof Api.auth.AuthorizationSignUpRequired) {
        throw new Error("Этот номер не зарегистрирован в Telegram.");
      }
      await this.finishLogin();
    } catch (err) {
      if (telegramCode(err) === "SESSION_PASSWORD_NEEDED") {
        try {
          const password = await this.client.invoke(new Api.account.GetPassword());
          this.passwordHint = password.hint || "";
        } catch {
          this.passwordHint = "";
        }
        this.status = "waiting_password";
        this.error = "";
        return;
      }
      const message = translateTelegram(err);
      const expired = telegramCode(err) === "PHONE_CODE_EXPIRED" || telegramCode(err) === "PHONE_CODE_HASH_EMPTY";
      this.error = message;
      this.status = expired ? "error" : "waiting_code";
      throw new Error(message);
    }
  }

  async submitPassword(password: string): Promise<void> {
    if (!password) throw new Error("Введите пароль двухфакторной защиты.");
    if (this.passwordResolve) {
      const resolve = this.passwordResolve;
      this.passwordResolve = null;
      this.passwordReject = null;
      this.status = "connecting";
      this.error = "";
      resolve(password);
      return;
    }
    if (!this.client) throw new Error("Сначала покажите QR.");
    try {
      await this.client.signInWithPassword(
        { apiId: this.apiId, apiHash: this.apiHash },
        {
          password: async () => password,
          onError: (err: Error) => {
            throw new Error(translateTelegram(err));
          },
        },
      );
      await this.finishLogin();
    } catch (err) {
      const message = err instanceof Error && /[А-Яа-яЁё]/.test(err.message) ? err.message : translateTelegram(err);
      this.error = message;
      this.status = "waiting_password";
      throw new Error(message);
    }
  }

  async logout(): Promise<void> {
    this.onRelease?.();
    this.cancelPassword();
    const client = this.client;
    this.client = null;
    this.entities.clear();
    this.qr = null;
    if (client) {
      try {
        await client.invoke(new Api.auth.LogOut());
      } catch {
        /* local session is removed anyway */
      }
      try {
        await client.disconnect();
      } catch {
        /* already closed */
      }
    }
    this.store.clearTelegramSession();
    this.phone = "";
    this.phoneCodeHash = "";
    this.accountName = "";
    this.passwordHint = "";
    this.error = "";
    this.status = "disconnected";
  }

  async disconnect(): Promise<void> {
    await this.dropClient();
    if (this.status === "ready" || this.status === "connecting") this.status = "disconnected";
  }

  async collect(
    filters: Filters,
    progress: Progress,
    onList?: (result: CollectResult & { done: number; total: number }) => void,
  ): Promise<CollectResult> {
    const client = this.requireReady();
    progress("Telegram: читаю список чатов");
    // gramjs treats ignoreMigrated backwards: with it on, a dialog is kept only when
    // the entity has a migratedTo field. Basic groups always have that field, so the
    // call returned groups and dropped private chats, supergroups and channels.
    const live = (await client.getDialogs({ archived: false })) as unknown[];
    let boxed: unknown[] = [];
    try {
      boxed = (await client.getDialogs({ archived: true })) as unknown[];
    } catch {
      boxed = [];
    }
    const dialogs = [...live, ...boxed];
    const chats: ChatSummary[] = [];
    const lookups: { id: string; entity: unknown }[] = [];
    let skippedArchived = 0;

    const seen = new Set<string>();
    for (const raw of dialogs) {
      const dialog = raw as DialogLike;
      if (dialog?.entity?.self || abandonedGroup(dialog)) continue;
      const summary = toSummary(dialog);
      if (!summary || seen.has(summary.id)) continue;
      seen.add(summary.id);
      summary.archived = summary.archived || dialog.folderId === 1;
      this.entities.set(summary.id, dialog.entity);
      if (summary.archived) {
        skippedArchived += 1;
        chats.push(summary);
        continue;
      }
      applyKnownMine(summary, dialog, filters);
      chats.push(summary);
      if (needsLookup(summary, dialog, filters)) lookups.push({ id: summary.id, entity: dialog.entity });
    }

    const total = chats.length;
    onList?.({ chats, skippedArchived, done: total, total });
    if (total === 0) progress("Telegram: 0 из 0");
    if (lookups.length === 0) return { chats, skippedArchived };

    let finished = 0;
    await runPool(lookups, 3, async (item) => {
      const summary = chats.find((chat) => chat.id === item.id);
      try {
        const messages = await client.getMessages(item.entity as never, { limit: 1, fromUser: "me" });
        const latest = messages[0] as { date?: unknown } | undefined;
        if (summary) {
          summary.myLastKnown = true;
          summary.myLastExact = true;
          summary.myLastActivityAt = latest ? toMs(latest.date) : null;
        }
      } catch {
        if (summary) summary.myLastKnown = false;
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
    const ready: { id: string; peer: unknown }[] = [];

    for (const id of ids) {
      const entity = this.entities.get(id);
      if (!entity) {
        failed.push({ id, error: "Чат не найден. Нажмите «Найти чаты» ещё раз." });
        continue;
      }
      try {
        ready.push({ id, peer: await client.getInputEntity(entity as never) });
      } catch (err) {
        failed.push({ id, error: translateTelegram(err) });
      }
    }

    const chunkSize = 15;
    for (let index = 0; index < ready.length; index += chunkSize) {
      const chunk = ready.slice(index, index + chunkSize);
      progress(`Telegram: в архив ${Math.min(index + chunk.length, ready.length)} из ${ready.length}`);
      try {
        await this.moveToArchive(chunk.map((item) => item.peer));
        archivedIds.push(...chunk.map((item) => item.id));
      } catch {
        for (const item of chunk) {
          try {
            await this.moveToArchive([item.peer]);
            archivedIds.push(item.id);
          } catch (err) {
            failed.push({ id: item.id, error: translateTelegram(err) });
          }
          await sleep(400);
        }
      }
      await sleep(700);
    }

    return { archivedIds, failed };
  }

  private async moveToArchive(peers: unknown[]): Promise<void> {
    const client = this.requireReady();
    const run = () =>
      client.invoke(
        new Api.folders.EditPeerFolders({
          folderPeers: peers.map((peer) => new Api.InputFolderPeer({ peer: peer as never, folderId: 1 })),
        }),
      );
    try {
      await run();
    } catch (err) {
      const seconds = floodSeconds(err);
      if (seconds == null) throw err;
      await sleep((seconds + 1) * 1000);
      await run();
    }
  }

  private async runQrLogin(client: TelegramClient): Promise<void> {
    try {
      await client.signInUserWithQrCode(
        { apiId: this.apiId, apiHash: this.apiHash },
        {
          qrCode: async (code) => {
            if (this.client !== client) return;
            const token = Buffer.from(code.token).toString("base64url");
            this.qr = await QRCode.toDataURL(`tg://login?token=${token}`, { margin: 1, width: 220, errorCorrectionLevel: "M" });
            this.status = "qr";
            this.error = "";
          },
          password: async (hint) => {
            if (this.client !== client) throw new Error("AUTH_USER_CANCEL");
            this.passwordHint = hint || "";
            this.qr = null;
            this.status = "waiting_password";
            return await new Promise<string>((resolve, reject) => {
              this.passwordResolve = resolve;
              this.passwordReject = reject;
            });
          },
          onError: async (err) => {
            this.error = translateTelegram(err);
            return false;
          },
        },
      );
      if (this.client !== client) return;
      await this.finishLogin();
    } catch (err) {
      if (this.client !== client) return;
      this.qr = null;
      this.status = "error";
      this.error = translateTelegram(err);
    }
  }

  private cancelPassword(): void {
    const reject = this.passwordReject;
    this.passwordResolve = null;
    this.passwordReject = null;
    reject?.(new Error("AUTH_USER_CANCEL"));
  }

  async picture(id: string): Promise<Buffer | null | undefined> {
    if (!this.client || this.status !== "ready") return undefined;
    const entity = this.entities.get(id);
    if (!entity) return undefined;
    return telegramSlot(async () => {
      try {
        const bytes = await this.client?.downloadProfilePhoto(entity as never, { isBig: false });
        if (!bytes || typeof bytes === "string") return null;
        return bytes.length > 32 && bytes.length < 2_000_000 ? bytes : null;
      } catch {
        return null;
      }
    });
  }

  private requireReady(): TelegramClient {
    if (!this.client || this.status !== "ready") throw new Error("Telegram не подключён.");
    return this.client;
  }

  private makeClient(session: string, apiId: number, apiHash: string): TelegramClient {
    const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
      connectionRetries: 5,
      floodSleepThreshold: 60,
      deviceModel: "Archive Chats",
      appVersion: "1.0.0",
      systemVersion: `${process.platform} ${process.arch}`,
    });
    client.setLogLevel(LogLevel.NONE);
    return client;
  }

  private async finishLogin(): Promise<void> {
    if (!this.client) throw new Error("Нет активного входа в Telegram.");
    const saved = (this.client.session as unknown as { save: () => string }).save();
    if (!saved || saved.length < 10) throw new Error("Не удалось сохранить сессию Telegram.");
    this.store.setTelegramSession(saved);
    this.phone = "";
    this.phoneCodeHash = "";
    this.passwordHint = "";
    this.error = "";
    this.status = "ready";
    await this.loadProfile();
  }

  private async loadProfile(): Promise<void> {
    if (!this.client) return;
    try {
      const me = (await this.client.getMe()) as { id?: unknown; firstName?: string; lastName?: string; username?: string };
      const name = [me.firstName, me.lastName].filter(Boolean).join(" ").trim();
      this.accountName = me.username ? `${name || me.username} (@${me.username})` : name || "Telegram";
      if (me.id != null && String(me.id)) this.onClaim?.(String(me.id));
    } catch {
      this.accountName = "Telegram";
    }
  }

  private async dropClient(): Promise<void> {
    const client = this.client;
    this.client = null;
    if (!client) return;
    try {
      await client.disconnect();
    } catch {
      /* already closed */
    }
  }
}

interface DialogLike {
  id?: unknown;
  folderId?: number;
  title?: string;
  name?: string;
  pinned?: boolean;
  unreadCount?: number;
  date?: unknown;
  isUser?: boolean;
  isGroup?: boolean;
  isChannel?: boolean;
  entity?: {
    self?: boolean;
    bot?: boolean;
    username?: string;
    usernames?: { active?: boolean; username?: string }[];
    megagroup?: boolean;
    gigagroup?: boolean;
    broadcast?: boolean;
    migratedTo?: unknown;
  };
  message?: { out?: boolean; date?: unknown } | null;
  dialog?: { notifySettings?: { muteUntil?: number } };
}

function toSummary(dialog: DialogLike): ChatSummary | null {
  const id = dialog.id == null ? "" : String(dialog.id);
  if (!id || !dialog.entity) return null;
  const handle = readHandle(dialog.entity);
  const title = (dialog.title || dialog.name || (handle ? `@${handle}` : "")).trim() || "Без названия";
  return {
    platform: "telegram",
    id,
    title,
    handle,
    kind: kindOf(dialog),
    isBot: Boolean(dialog.entity.bot),
    lastActivityAt: toMs(dialog.message?.date ?? dialog.date),
    myLastActivityAt: null,
    myLastExact: false,
    myLastKnown: false,
    unreadCount: Number(dialog.unreadCount) || 0,
    pinned: Boolean(dialog.pinned),
    muted: isMuted(dialog),
    archived: dialog.folderId === 1,
  };
}

function abandonedGroup(dialog: DialogLike): boolean {
  const target = dialog.entity?.migratedTo;
  return target != null && typeof target === "object";
}

function kindOf(dialog: DialogLike): ChatKind {
  if (dialog.isUser) return "private";
  if (dialog.isGroup || dialog.entity?.megagroup || dialog.entity?.gigagroup) return "group";
  if (dialog.isChannel || dialog.entity?.broadcast) return "channel";
  return "private";
}

function readHandle(entity: NonNullable<DialogLike["entity"]>): string | null {
  if (typeof entity.username === "string" && entity.username) return entity.username;
  const found = entity.usernames?.find((item) => item?.username && item.active !== false);
  return found?.username ? String(found.username) : null;
}

function isMuted(dialog: DialogLike): boolean {
  const until = dialog.dialog?.notifySettings?.muteUntil;
  return typeof until === "number" && until > Math.floor(Date.now() / 1000);
}

let telegramActive = 0;
const telegramWaiters: Array<() => void> = [];

function telegramSlot<T>(task: () => Promise<T>): Promise<T> {
  return new Promise((resolve, reject) => {
    const start = () => {
      telegramActive += 1;
      task().then(resolve, reject).finally(() => {
        telegramActive -= 1;
        telegramWaiters.shift()?.();
      });
    };
    if (telegramActive < 6) start();
    else telegramWaiters.push(start);
  });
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

function topFromMe(dialog: DialogLike): boolean | null {
  if (!dialog.message || typeof dialog.message.out !== "boolean") return null;
  return dialog.message.out;
}

function applyKnownMine(chat: ChatSummary, dialog: DialogLike, filters: Filters): void {
  if (filters.inactivityBy !== "me" || chat.kind === "channel") return;
  const mine = topFromMe(dialog);
  const quiet = chatIsQuiet(chat.lastActivityAt, filters);
  if (mine === true) {
    chat.myLastKnown = true;
    chat.myLastExact = true;
    chat.myLastActivityAt = chat.lastActivityAt;
    return;
  }
  if (quiet) {
    chat.myLastKnown = true;
    chat.myLastExact = false;
    chat.myLastActivityAt = null;
  }
}

function needsLookup(chat: ChatSummary, dialog: DialogLike, filters: Filters): boolean {
  if (chat.archived || !filters.filtering) return false;
  if (filters.inactivityBy !== "me" || chat.kind === "channel") return false;
  if (chat.myLastKnown) return false;
  if (structuralReason(chat, filters)) return false;
  return topFromMe(dialog) !== true;
}
