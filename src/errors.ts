export function telegramCode(err: unknown): string {
  if (err && typeof err === "object" && "errorMessage" in err) {
    const code = (err as { errorMessage?: unknown }).errorMessage;
    if (typeof code === "string") return code;
  }
  if (err instanceof Error) {
    const match = err.message.match(/\b[A-Z][A-Z0-9_]{3,}\b/);
    return match?.[0] ?? "";
  }
  return "";
}

export function floodSeconds(err: unknown): number | null {
  if (err && typeof err === "object" && "seconds" in err) {
    const seconds = Number((err as { seconds?: unknown }).seconds);
    if (Number.isFinite(seconds) && seconds >= 0) return seconds;
  }
  const match = telegramCode(err).match(/FLOOD_WAIT_(\d+)/);
  return match ? Number(match[1]) : null;
}

export function translateTelegram(err: unknown): string {
  const code = telegramCode(err);
  const seconds = floodSeconds(err);
  if (code.startsWith("FLOOD_WAIT") || seconds != null) {
    const wait = seconds ?? Number(code.split("_").pop());
    const pause = Number.isFinite(wait) && wait > 0 ? `${wait} с` : "немного";
    return `Telegram просит подождать ${pause}. Повторите чуть позже.`;
  }
  switch (code) {
    case "PHONE_NUMBER_INVALID":
      return "Неверный номер. Пишите его в международном формате, например +79991234567.";
    case "PHONE_CODE_INVALID":
      return "Неверный код.";
    case "PHONE_CODE_EXPIRED":
    case "PHONE_CODE_HASH_EMPTY":
      return "Код устарел. Запросите новый.";
    case "PHONE_CODE_EMPTY":
      return "Введите код.";
    case "API_ID_INVALID":
    case "API_ID_PUBLISHED_FLOOD":
      return "Неверные api_id или api_hash. Возьмите свои на my.telegram.org.";
    case "PHONE_NUMBER_BANNED":
      return "Telegram не пускает этот номер.";
    case "PHONE_NUMBER_FLOOD":
      return "Слишком много попыток входа. Подождите и попробуйте снова.";
    case "PASSWORD_HASH_INVALID":
      return "Неверный пароль двухфакторной защиты.";
    case "SESSION_PASSWORD_NEEDED":
      return "Нужен пароль двухфакторной защиты.";
    default:
      break;
  }
  if (err instanceof Error && err.message.trim()) return err.message;
  return "Ошибка Telegram.";
}

export function translateWhatsApp(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  if (/failed to launch|could not find chrome|no usable sandbox|browser process/i.test(message)) {
    return "Не удалось открыть браузер для WhatsApp. Установите Google Chrome или укажите путь в переменной CHROME_PATH.";
  }
  if (/auth timeout|timeout/i.test(message)) {
    return "Время входа в WhatsApp вышло. Запросите QR ещё раз.";
  }
  return message.startsWith("WhatsApp") ? message : `WhatsApp: ${message}`;
}
