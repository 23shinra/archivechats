export type Platform = "telegram" | "whatsapp";
export type ChatKind = "private" | "group" | "channel";
export type InactivityBy = "chat" | "me";

export interface Filters {
  inactiveDays: number;
  inactivityBy: InactivityBy;
  platforms: Platform[];
  types: ChatKind[];
  excludePinned: boolean;
  excludeUnread: boolean;
  excludeMuted: boolean;
  excludeBots: boolean;
  nameInclude: string;
  nameExclude: string;
  filtering: boolean;
}

export interface ChatSummary {
  platform: Platform;
  id: string;
  title: string;
  handle: string | null;
  kind: ChatKind;
  isBot: boolean;
  lastActivityAt: number | null;
  myLastActivityAt: number | null;
  myLastExact: boolean;
  myLastKnown: boolean;
  unreadCount: number;
  pinned: boolean;
  muted: boolean;
  archived: boolean;
}

export interface ProtectedChat {
  platform: Platform;
  id: string;
  title: string;
}

export interface AutoSettings {
  enabled: boolean;
  intervalHours: number;
  limit: number;
  lastRunAt: number | null;
  armedAt: number | null;
}

export interface LogEntry {
  id: number;
  at: number;
  level: "info" | "error";
  text: string;
}

export interface TelegramView {
  status: "disconnected" | "connecting" | "qr" | "waiting_code" | "waiting_password" | "ready" | "occupied" | "error";
  apiId: string;
  hasApiHash: boolean;
  codeViaApp: boolean;
  passwordHint: string;
  accountName: string;
  error: string;
  qr: string | null;
}

export interface WhatsAppView {
  status: "disconnected" | "starting" | "qr" | "loading" | "ready" | "occupied" | "error";
  accountName: string;
  error: string;
  qr: string | null;
  detail: string;
}

export interface ChatRef {
  platform: Platform;
  id: string;
  title?: string;
}
