import { DAY_MS } from "./time.js";
import type { AutoSettings, ChatKind, ChatSummary, Filters, InactivityBy, Platform } from "./types.js";

const KINDS: ChatKind[] = ["private", "group", "channel"];
const PLATFORMS: Platform[] = ["whatsapp", "telegram"];

export function defaultFilters(): Filters {
  return {
    inactiveDays: 90,
    inactivityBy: "me",
    platforms: ["whatsapp", "telegram"],
    types: ["private", "group", "channel"],
    excludePinned: false,
    excludeUnread: false,
    excludeMuted: false,
    excludeBots: false,
    nameInclude: "",
    nameExclude: "",
    filtering: false,
  };
}

export function defaultAuto(): AutoSettings {
  return {
    enabled: false,
    intervalHours: 24,
    limit: 30,
    lastRunAt: null,
    armedAt: null,
  };
}

export function chatKey(platform: Platform, id: string): string {
  return `${platform}:${id}`;
}

export function parseTerms(value: string): string[] {
  return value
    .split(/[,;\n]/)
    .map((part) => part.trim().toLocaleLowerCase("ru"))
    .filter(Boolean);
}

function asBool(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback;
}

function asText(value: unknown): string {
  return typeof value === "string" ? value.slice(0, 500) : "";
}

function pickEnum<T extends string>(value: unknown, allowed: readonly T[], fallback: T[]): T[] {
  if (!Array.isArray(value)) return [...fallback];
  return allowed.filter((item) => value.includes(item));
}

export function normalizeFilters(input: Partial<Filters> | null | undefined): Filters {
  const base = defaultFilters();
  const source = input ?? {};
  const days = Number(source.inactiveDays);
  const inactivityBy: InactivityBy = source.inactivityBy === "chat" ? "chat" : "me";
  return {
    inactiveDays: Number.isFinite(days) ? Math.min(3650, Math.max(1, Math.round(days))) : base.inactiveDays,
    inactivityBy,
    platforms: (() => {
      const picked = pickEnum(source.platforms, PLATFORMS, base.platforms);
      return picked.length ? picked : base.platforms;
    })(),
    types: pickEnum(source.types, KINDS, base.types),
    excludePinned: asBool(source.excludePinned, base.excludePinned),
    excludeUnread: asBool(source.excludeUnread, base.excludeUnread),
    excludeMuted: asBool(source.excludeMuted, base.excludeMuted),
    excludeBots: asBool(source.excludeBots, base.excludeBots),
    nameInclude: asText(source.nameInclude),
    nameExclude: asText(source.nameExclude),
    filtering: asBool(source.filtering, false),
  };
}

export function normalizeAuto(input: Partial<AutoSettings> | null | undefined): AutoSettings {
  const base = defaultAuto();
  const source = input ?? {};
  const hours = Number(source.intervalHours);
  const limit = Number(source.limit);
  return {
    enabled: asBool(source.enabled, false),
    intervalHours: Number.isFinite(hours) ? Math.min(168, Math.max(1, Math.round(hours))) : base.intervalHours,
    limit: Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.round(limit))) : base.limit,
    lastRunAt: typeof source.lastRunAt === "number" ? source.lastRunAt : null,
    armedAt: typeof source.armedAt === "number" ? source.armedAt : null,
  };
}

export function cutoffMs(filters: Filters, now = Date.now()): number {
  return now - filters.inactiveDays * DAY_MS;
}

export function structuralReason(chat: ChatSummary, filters: Filters): string | null {
  if (!filters.platforms.includes(chat.platform)) return "площадка выключена";
  if (!filters.types.includes(chat.kind)) return "тип выключен";
  if (filters.excludePinned && chat.pinned) return "закреплён";
  if (filters.excludeUnread && chat.unreadCount > 0) return "есть непрочитанные";
  if (filters.excludeMuted && chat.muted) return "без звука";
  if (filters.excludeBots && chat.isBot) return "бот";
  const haystack = `${chat.title} ${chat.handle ?? ""}`.toLocaleLowerCase("ru");
  const include = parseTerms(filters.nameInclude);
  if (include.length > 0 && !include.some((term) => haystack.includes(term))) return "название не совпало";
  const exclude = parseTerms(filters.nameExclude);
  if (exclude.some((term) => haystack.includes(term))) return "название в списке «кроме»";
  return null;
}

/**
 * A chat that has been completely quiet since the cutoff is also a chat the user
 * has not written in. An extra lookup is only needed when a newer message exists
 * and it was not sent by the user. A non-exact bound ("I wrote at or before the
 * last message") stays valid when the threshold gets shorter, and becomes
 * insufficient when the threshold gets longer than that last message.
 */
export function matchReason(chat: ChatSummary, filters: Filters, now = Date.now()): string | null {
  if (chat.archived) return "уже в архиве";
  if (!filters.filtering) return null;
  const structural = structuralReason(chat, filters);
  if (structural) return structural;
  const cutoff = cutoffMs(filters, now);
  const useMine = filters.inactivityBy === "me" && chat.kind !== "channel";
  if (!useMine) {
    if (chat.lastActivityAt == null || chat.lastActivityAt <= cutoff) return null;
    return "недавно было сообщение";
  }
  if (!chat.myLastKnown) return "ещё не проверено, когда вы писали";
  if (chat.myLastExact) {
    if (chat.myLastActivityAt == null || chat.myLastActivityAt <= cutoff) return null;
    return "вы писали недавно";
  }
  if (chat.lastActivityAt == null || chat.lastActivityAt <= cutoff) return null;
  return "нужен новый поиск: порог дней больше даты последнего сообщения";
}

export function sortActivity(chat: ChatSummary, filters: Filters): number {
  if (filters.inactivityBy === "me" && chat.kind !== "channel" && chat.myLastExact) {
    return chat.myLastActivityAt ?? 0;
  }
  return chat.lastActivityAt ?? 0;
}

export function pickForAuto(
  chats: ChatSummary[],
  filters: Filters,
  protectedKeys: Set<string>,
  limit: number,
  now = Date.now(),
): ChatSummary[] {
  if (!filters.filtering) return [];
  return chats
    .filter((chat) => !chat.archived && !protectedKeys.has(chatKey(chat.platform, chat.id)) && matchReason(chat, filters, now) == null)
    .sort((a, b) => sortActivity(a, filters) - sortActivity(b, filters))
    .slice(0, limit);
}

export function chatIsQuiet(lastActivityAt: number | null, filters: Filters, now = Date.now()): boolean {
  return lastActivityAt == null || lastActivityAt <= cutoffMs(filters, now);
}
