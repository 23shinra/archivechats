import {
  chatKey,
  defaultFilters,
  matchReason,
  normalizeFilters,
  pickForAuto,
} from "./filters.js";
import type { ChatSummary, Filters } from "./types.js";

const now = Date.parse("2026-01-01T00:00:00Z");
const day = 86_400_000;
let passed = 0;

function check(condition: boolean, message: string): void {
  if (!condition) throw new Error(message);
  passed += 1;
}

function chat(overrides: Partial<ChatSummary> = {}): ChatSummary {
  return {
    platform: "whatsapp",
    id: "1",
    title: "Аня",
    handle: "anya",
    kind: "private",
    isBot: false,
    lastActivityAt: now - 200 * day,
    myLastActivityAt: now - 200 * day,
    myLastExact: true,
    myLastKnown: true,
    unreadCount: 0,
    pinned: false,
    muted: false,
    archived: false,
    ...overrides,
  };
}

function filters(overrides: Partial<Filters> = {}): Filters {
  return { ...defaultFilters(), filtering: true, ...overrides };
}

check(matchReason(chat(), filters(), now) == null, "старый личный чат подходит");
check(
  matchReason(chat({ myLastActivityAt: now - 10 * day, lastActivityAt: now - 10 * day }), filters(), now) === "вы писали недавно",
  "недавняя своя реплика не подходит",
);
check(
  matchReason(
    chat({ lastActivityAt: now - day, myLastActivityAt: now - 200 * day }),
    filters(),
    now,
  ) == null,
  "шумный чат, в котором сам молчишь, подходит",
);
check(
  matchReason(chat({ kind: "channel", lastActivityAt: now - day, myLastActivityAt: null, myLastKnown: false }), filters(), now) ===
    "недавно было сообщение",
  "у канала смотрим последнее сообщение",
);
check(matchReason(chat({ pinned: true }), filters({ excludePinned: true }), now) === "закреплён", "закреплённый исключён");
check(matchReason(chat({ unreadCount: 2 }), filters({ excludeUnread: true }), now) === "есть непрочитанные", "непрочитанный исключён");
check(matchReason(chat(), filters({ nameInclude: "босс" }), now) === "название не совпало", "фильтр названия");
check(matchReason(chat(), filters({ nameInclude: "аня" }), now) == null, "имя на кириллице");
check(matchReason(chat(), filters({ nameInclude: "anya" }), now) == null, "фильтр по @имени");
check(matchReason(chat(), filters({ nameExclude: "мама, аня" }), now) === "название в списке «кроме»", "список кроме");
check(matchReason(chat({ isBot: true }), filters({ excludeBots: true }), now) === "бот", "боты");
check(
  matchReason(chat({ myLastExact: false, myLastActivityAt: null }), filters(), now) == null,
  "верхняя граница старше порога",
);
check(
  matchReason(
    chat({ myLastExact: false, myLastActivityAt: null, lastActivityAt: now - 10 * day }),
    filters(),
    now,
  ) === "нужен новый поиск: порог дней больше даты последнего сообщения",
  "верхней границы не хватает для более длинного порога",
);
check(
  matchReason(chat({ myLastKnown: false, myLastExact: false, myLastActivityAt: null }), filters(), now) ===
    "ещё не проверено, когда вы писали",
  "непроверенный чат не архивируется сам",
);
check(matchReason(chat({ kind: "group" }), filters({ types: ["private"] }), now) === "тип выключен", "тип");
check(normalizeFilters({ inactiveDays: 0 }).inactiveDays === 1, "минимум один день");
check(normalizeFilters({ inactivityBy: "chat" }).inactivityBy === "chat", "режим тишины");
check(normalizeFilters({}).filtering === false, "фильтр по умолчанию выключен");

const older = chat({ id: "old", myLastActivityAt: now - 400 * day, lastActivityAt: now - 400 * day });
const newer = chat({ id: "new", myLastActivityAt: now - 120 * day, lastActivityAt: now - 120 * day });
const picked = pickForAuto([newer, older], filters(), new Set([chatKey("whatsapp", "old")]), 10, now);
check(picked.length === 1 && picked[0]?.id === "new", "исключение и лимит");
const limited = pickForAuto([newer, older], filters(), new Set(), 1, now);
check(limited.length === 1 && limited[0]?.id === "old", "сначала самый старый");

console.log(`ok ${passed}`);
