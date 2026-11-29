const $ = (id) => document.getElementById(id);

const state = {
  status: null,
  chats: [],
  reasons: {},
  revision: -1,
  checked: new Set(),
  previewReady: false,
  showRest: true,
  waSignature: "",
  protectedSignature: "",
  tableSignature: "",
  seenLogId: 0,
  seenLogReady: false,
  autoReady: false,
  pending: false,
  bootScan: "",
  bootKey: "",
  tgBoot: false,
  accountTab: "",
  bootFailed: false,
};

const KIND = { private: "личный", group: "группа", channel: "канал" };

function chatKey(chat) {
  return `${chat.platform}:${chat.id}`;
}

function plural(count, one, few, many) {
  const mod10 = count % 10;
  const mod100 = count % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

function formatDate(ms) {
  if (!ms) return "нет даты";
  return new Intl.DateTimeFormat("ru", { day: "numeric", month: "short", year: "numeric" }).format(ms);
}

function formatAge(ms) {
  if (!ms) return "нет даты";
  const days = Math.floor((Date.now() - ms) / 86400000);
  if (days <= 0) return "сегодня";
  return `${days} ${plural(days, "день", "дня", "дней")}`;
}

function toast(message, isError = false) {
  const node = $("toast");
  node.hidden = !message;
  node.textContent = message || "";
  node.className = isError ? "toast error" : "toast";
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: {
      "X-Archive-Request": "1",
      ...(options.body ? { "Content-Type": "application/json" } : {}),
    },
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 401) {
    const error = new Error(data.error || "Нет доступа.");
    error.name = "AccessError";
    throw error;
  }
  if (!response.ok) throw new Error(data.error || "Запрос не выполнен");
  return data;
}

function checkedValues(name) {
  return [...document.querySelectorAll(`input[name="${name}"]:checked`)].map((input) => input.value);
}

function filtersFromForm() {
  return {
    inactiveDays: Number($("inactive-days").value),
    inactivityBy: $("inactivity-by").value,
    platforms: checkedValues("platform"),
    types: checkedValues("type"),
    excludePinned: $("exclude-pinned").checked,
    excludeUnread: $("exclude-unread").checked,
    excludeMuted: $("exclude-muted").checked,
    excludeBots: $("exclude-bots").checked,
    nameInclude: $("name-include").value,
    nameExclude: $("name-exclude").value,
    filtering: $("filter-on").checked,
  };
}

function setChecked(name, values) {
  for (const input of document.querySelectorAll(`input[name="${name}"]`)) {
    input.checked = values.includes(input.value);
  }
}

function fillForms(status) {
  if (!state.formReady && status.filters) {
    const filters = status.filters;
    $("inactive-days").value = filters.inactiveDays;
    $("inactivity-by").value = filters.inactivityBy;
    $("inactivity-by").dispatchEvent(new Event("picker-sync"));
    setChecked("platform", filters.platforms || ["whatsapp", "telegram"]);
    setChecked("type", filters.types);
    $("exclude-pinned").checked = filters.excludePinned;
    $("exclude-unread").checked = filters.excludeUnread;
    $("exclude-muted").checked = filters.excludeMuted;
    $("exclude-bots").checked = filters.excludeBots;
    $("name-include").value = filters.nameInclude;
    $("name-exclude").value = filters.nameExclude;
    $("filter-on").checked = Boolean(filters.filtering);
    state.formReady = true;
  }
  if (!state.autoReady && status.auto) {
    $("auto-enabled").checked = status.auto.enabled;
    $("auto-interval").value = status.auto.intervalHours;
    $("auto-limit").value = status.auto.limit;
    state.autoReady = true;
  }
}

function isProtected(chat) {
  return (state.status?.protectedChats || []).some((item) => item.platform === chat.platform && item.id === chat.id);
}

function reasonFor(chat) {
  if (isProtected(chat)) return "в исключениях";
  if (!state.status?.filters?.filtering) return null;
  if (!state.previewReady) return null;
  const key = chatKey(chat);
  return Object.prototype.hasOwnProperty.call(state.reasons, key) ? state.reasons[key] : "нет данных фильтра";
}

function searchText(chat) {
  return `${chat.title} ${chat.handle || ""} ${KIND[chat.kind] || ""}`.toLocaleLowerCase("ru");
}

function matchesSearch(chat) {
  const query = $("search").value.trim().toLocaleLowerCase("ru");
  return !query || searchText(chat).includes(query);
}

function myActivity(chat) {
  if (chat.kind === "channel") return "канал, по последнему сообщению";
  if (!chat.myLastKnown) return "не проверялось";
  if (chat.myLastExact && chat.myLastActivityAt == null) return "вы не писали";
  if (chat.myLastExact) return formatDate(chat.myLastActivityAt);
  if (chat.lastActivityAt) return `раньше ${formatDate(chat.lastActivityAt)}`;
  return "нет сообщений";
}

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(action, text, className) {
  const node = el("button", className, text);
  node.type = "button";
  node.dataset.action = action;
  return node;
}

function renderConnections(status) {
  const whatsapp = status.whatsapp;
  const telegram = status.telegram || {};
  if (!state.accountTab) {
    state.accountTab = whatsapp.status !== "ready" && telegram.status === "ready" ? "telegram" : "whatsapp";
  }
  const signature = [
    whatsapp.status, whatsapp.detail, whatsapp.accountName, whatsapp.qr || "", whatsapp.error || "",
    telegram.status, telegram.accountName, telegram.qr || "", telegram.error || "", telegram.passwordHint || "",
  ].join("|");
  const root = $("connections");
  if (!root.childElementCount || signature !== state.waSignature) {
    const wa = renderWhatsApp(whatsapp);
    const tg = renderTelegram(telegram);
    wa.classList.add("account-whatsapp");
    tg.classList.add("account-telegram");
    root.replaceChildren(accountSwitch(whatsapp, telegram), wa, tg);
    state.waSignature = signature;
  }
  applyAccountTab();
  const waError = $("wa-error");
  if (waError) waError.textContent = whatsapp.error || "";
  const tgError = $("tg-error");
  if (tgError) tgError.textContent = telegram.error || "";
}

function applyAccountTab() {
  for (const button of document.querySelectorAll(".switch-btn")) {
    button.setAttribute("aria-pressed", button.dataset.account === state.accountTab ? "true" : "false");
  }
  const wa = document.querySelector(".account-whatsapp");
  const tg = document.querySelector(".account-telegram");
  if (wa) wa.hidden = state.accountTab !== "whatsapp";
  if (tg) tg.hidden = state.accountTab !== "telegram";
}

function accountSwitch(whatsapp, telegram) {
  const bar = el("div", "account-switch");
  bar.append(switchButton("whatsapp", "WhatsApp", whatsAppMark(), whatsapp.status === "ready"));
  bar.append(switchButton("telegram", "Telegram", telegramMark(), telegram.status === "ready"));
  return bar;
}

function switchButton(platform, label, icon, ready) {
  const button = el("button", "switch-btn");
  button.type = "button";
  button.dataset.account = platform;
  button.setAttribute("aria-pressed", state.accountTab === platform ? "true" : "false");
  const name = el("span", "switch-name");
  name.append(icon, el("span", null, label));
  button.append(name);
  if (ready) button.append(loggedMark());
  return button;
}

function loggedMark() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("aria-label", "подключено");
  svg.classList.add("logged-check");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("d", "M3.2 8.3 6.3 11.4 12.8 4.6");
  path.setAttribute("fill", "none");
  path.setAttribute("stroke", "currentColor");
  path.setAttribute("stroke-width", "1.8");
  path.setAttribute("stroke-linecap", "round");
  path.setAttribute("stroke-linejoin", "round");
  svg.append(path);
  return svg;
}

function telegramMark() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("tg-mark");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", "M9.04 15.32 8.9 18.7c.36 0 .52-.16.7-.34l1.68-1.62 3.48 2.56c.64.36 1.1.16 1.28-.6l2.32-10.94c.2-.9-.34-1.26-1-.98L4.7 10.1c-.88.34-.86.82-.16 1.04l3.7 1.16 8.58-5.4c.4-.26.78-.12.46.16");
  svg.append(path);
  return svg;
}

function whatsAppMark() {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add("wa-mark");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.435 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413");
  svg.append(path);
  return svg;
}

function renderWhatsApp(whatsapp) {
  const card = el("div", "account");
  if (whatsapp.status === "occupied") {
    card.append(el("p", "account-name", "Открыт в другом окне"));
  } else if (whatsapp.status === "ready") {
    const row = el("div", "account-row");
    row.append(el("p", "account-name", whatsapp.accountName || "Подключён"));
    row.append(button("wa-logout", "Отвязать"));
    card.append(row);
  } else if (whatsapp.status === "qr" && whatsapp.qr) {
    const image = el("img", "qr");
    image.alt = "QR WhatsApp";
    image.src = whatsapp.qr;
    card.append(image);
  } else if (whatsapp.status === "starting" || whatsapp.status === "loading") {
    card.append(el("div", "spinner"));
  } else {
    card.append(button("wa-start", "QR", "primary"));
  }
  const error = el("p", "error-line");
  error.id = "wa-error";
  card.append(error);
  return card;
}

function renderTelegram(telegram) {
  const card = el("div", "account");
  if (telegram.status === "occupied") {
    card.append(el("p", "account-name", "Открыт в другом окне"));
  } else if (telegram.status === "ready") {
    const row = el("div", "account-row");
    row.append(el("p", "account-name", telegram.accountName || "Подключён"));
    row.append(button("tg-logout", "Отвязать"));
    card.append(row);
  } else if (telegram.status === "qr" && telegram.qr) {
    const image = el("img", "qr");
    image.alt = "QR Telegram";
    image.src = telegram.qr;
    card.append(image);
  } else if (telegram.status === "waiting_password") {
    const input = el("input");
    input.id = "tg-password";
    input.type = "password";
    input.placeholder = telegram.passwordHint ? `Пароль: ${telegram.passwordHint}` : "Пароль";
    card.append(input, button("tg-password", "Войти", "primary"));
  } else if (telegram.status === "connecting") {
    card.append(el("div", "spinner"));
  } else if (telegram.status !== "ready") {
    card.append(button("tg-start", "QR", "primary"));
  }
  const error = el("p", "error-line");
  error.id = "tg-error";
  card.append(error);
  return card;
}

function renderProtected(chats) {
  const signature = chats.map((chat) => `${chat.platform}:${chat.id}`).join("|");
  if (signature === state.protectedSignature) return;
  state.protectedSignature = signature;
  const list = $("protected");
  list.replaceChildren();
  $("protected-empty").hidden = chats.length > 0;
  for (const chat of chats) {
    const item = el("li");
    item.append(el("span", null, chat.title), button("unprotect", "убрать"));
    item.lastElementChild.dataset.platform = chat.platform;
    item.lastElementChild.dataset.id = chat.id;
    list.append(item);
  }
}

function tableSignature() {
  return [
    state.revision,
    state.chats.length,
    state.status?.filters?.filtering ? `${state.previewReady ? "1" : "0"}:${JSON.stringify(state.reasons)}` : "",
    state.pending ? "1" : "0",
    state.status?.skippedArchived || 0,
    (state.status?.notes || []).join("|"),
    state.status?.filters?.filtering ? "1" : "0",
    state.status?.scannedAt || 0,
    (state.status?.protectedChats || []).map((chat) => `${chat.platform}:${chat.id}`).join("|"),
    $("search").value,
  ].join("~");
}

function updateButtons() {
  const busy = Boolean(state.status?.busy) || state.pending;
  $("scan").disabled = busy;
  $("archive").disabled = busy || state.checked.size === 0;
  $("scan").setAttribute("aria-busy", busy ? "true" : "false");
  $("archive").setAttribute("aria-busy", busy ? "true" : "false");
  $("select-matching").disabled = busy || state.chats.length === 0;
  $("protect-checked").disabled = busy || state.checked.size === 0;
  $("clear-selection").disabled = state.checked.size === 0;
  $("save-auto").disabled = busy;
  $("archive").textContent = `В архив · ${state.checked.size}`;
  const filtering = Boolean(state.status?.filters?.filtering);
  $("open-filter").textContent = filtering ? "Фильтр · вкл" : "Фильтр";
  $("open-filter").setAttribute("aria-pressed", filtering ? "true" : "false");
}

function renderTable(force = false) {
  const signature = tableSignature();
  if (!force && signature === state.tableSignature) {
    updateButtons();
    return;
  }
  state.tableSignature = signature;
  updateButtons();
  const host = $("table");
  const filterButton = $("open-filter");
  if (filterButton) $("results-head").append(filterButton);
  host.replaceChildren();

  if (!state.chats.length) {
    const counted = loadLine(state.status);
    const note = counted
      ? counted
      : state.status?.scannedAt
        ? "Поиск ничего не нашёл. Ослабьте фильтр и нажмите «Найти чаты» ещё раз."
        : "";
    if (note) host.append(el("p", "empty", note));
    $("counts").textContent = counted;
    return;
  }

  const visible = state.chats.filter(matchesSearch);
  const liveVisible = visible.filter((chat) => !chat.archived);
  const matched = [];
  const rest = [];
  for (const chat of liveVisible) (reasonFor(chat) ? rest : matched).push(chat);
  const hiddenBySearch = state.chats.length - visible.length;
  const archived = state.status?.skippedArchived || 0;
  const notes = (state.status?.notes || []).filter(Boolean).join(" ");
  $("counts").textContent = [
    loadLine(state.status),
    `Под фильтр: ${matched.length}`,
    `остальные: ${rest.length}`,
    hiddenBySearch ? `скрыто поиском: ${hiddenBySearch}` : "",
    archived ? `уже в архиве: ${visible.filter((chat) => chat.archived).length || archived}` : "",
    notes,
  ].filter(Boolean).join(" · ");

  const live = visible.filter((chat) => !chat.archived);
  const archivedChats = visible.filter((chat) => chat.archived);
  const plain = !state.status?.filters?.filtering || !state.status?.scannedAt;
  host.append(platformBlock("WhatsApp", live.filter((chat) => chat.platform === "whatsapp"), plain, true));
  host.append(platformBlock("Telegram", live.filter((chat) => chat.platform === "telegram"), plain));
  if (archivedChats.length) host.append(archivedBlock(archivedChats));
}

function archivedBlock(chats) {
  const block = el("section", "platform-block");
  block.append(el("h3", "platform-title", `Уже в архиве · ${chats.length}`));
  block.append(renderRows(chats, false));
  return block;
}

function platformBlock(title, chats, plain, withFilter = false) {
  const block = el("section", "platform-block");
  const head = el("div", "platform-head");
  head.append(el("h3", "platform-title", `${title} · ${chats.length}`));
  if (withFilter) head.append($("open-filter"));
  block.append(head);
  if (!chats.length) {
    block.append(el("p", "empty", "Пока нет чатов"));
    return block;
  }
  if (plain) {
    block.append(renderRows(chats, false));
    return block;
  }
  const matched = [];
  const rest = [];
  for (const chat of chats) (reasonFor(chat) ? rest : matched).push(chat);
  block.append(el("h3", "group-title", `Подходят · ${matched.length}`));
  block.append(renderRows(matched, true));
  if (rest.length) {
    const details = document.createElement("details");
    details.open = true;
    details.append(el("summary", "group-title", `Остальные · ${rest.length}`));
    details.append(renderRows(rest, false));
    block.append(details);
  }
  return block;
}

function renderRows(chats, matching) {
  const wrap = el("div", "table-wrap");
  const table = document.createElement("table");
  const head = document.createElement("thead");
  const row = document.createElement("tr");
  for (const title of ["", "Чат", "Тип", "Последнее", "Вы писали", "Непрочит.", ""]) row.append(el("th", null, title));
  head.append(row);
  const body = document.createElement("tbody");
  for (const chat of chats) body.append(renderChatRow(chat, matching));
  if (!chats.length) {
    const empty = document.createElement("tr");
    const cell = document.createElement("td");
    cell.colSpan = 7;
    cell.textContent = matching ? "Под текущий фильтр никто не попал." : "Все видимые чаты подходят под фильтр.";
    empty.append(cell);
    body.append(empty);
  }
  table.append(head, body);
  wrap.append(table);
  return wrap;
}

function renderChatRow(chat, matching) {
  const row = document.createElement("tr");
  row.className = matching ? "match" : "rest";
  const key = chatKey(chat);
  const pick = document.createElement("td");
  if (!chat.archived && !isProtected(chat)) {
    const box = el("input");
    box.type = "checkbox";
    box.checked = state.checked.has(key);
    box.addEventListener("change", () => {
      if (box.checked) state.checked.add(key);
      else state.checked.delete(key);
      updateButtons();
    });
    pick.append(box);
  }
  const name = document.createElement("td");
  const who = el("div", "who");
  const text = el("div", "who-text");
  text.append(el("div", "name", chat.title));
  if (chat.handle) text.append(el("div", "handle", `@${chat.handle}`));
  const badges = [chat.pinned ? "закреплён" : "", chat.muted ? "без звука" : "", chat.isBot ? "бот" : ""].filter(Boolean);
  if (badges.length) text.append(el("div", "meta", badges.join(" · ")));
  const reason = reasonFor(chat);
  if (reason) text.append(el("div", "why", reason));
  who.append(avatarEl(chat), text);
  name.append(who);
  const keep = button("protect-one", "Не трогать", "link");
  keep.dataset.platform = chat.platform;
  keep.dataset.id = chat.id;
  keep.dataset.title = chat.title;
  row.append(
    pick,
    name,
    el("td", null, KIND[chat.kind] || chat.kind),
    el("td", null, chat.lastActivityAt ? `${formatDate(chat.lastActivityAt)} · ${formatAge(chat.lastActivityAt)}` : "нет даты"),
    el("td", null, myActivity(chat)),
    el("td", null, chat.unreadCount ? String(chat.unreadCount) : "0"),
    el("td"),
  );
  row.lastElementChild.append(keep);
  return row;
}

function avatarEl(chat) {
  const wrap = el("span", "avatar");
  const letter = el("span", "avatar-letter", initial(chat.title));
  letter.style.background = tint(chat.title);
  const img = el("img");
  img.alt = "";
  img.loading = "lazy";
  img.decoding = "async";
  img.src = `/api/avatar?platform=${encodeURIComponent(chat.platform)}&id=${encodeURIComponent(chat.id)}`;
  img.addEventListener("load", () => {
    if (img.naturalWidth > 0) wrap.classList.add("has-photo");
  });
  img.addEventListener("error", () => img.remove());
  wrap.append(img, letter);
  return wrap;
}

function initial(title) {
  const chars = [...(title || "").trim()];
  const first = chars.find((char) => /\p{L}|\p{N}/u.test(char)) || chars[0] || "?";
  return first.toLocaleUpperCase("ru");
}

function tint(title) {
  const palette = ["#3b82f6", "#8b5cf6", "#ec4899", "#f97316", "#14b8a6", "#22c55e", "#eab308", "#6366f1"];
  let hash = 0;
  for (const char of title || "") hash = (hash * 31 + char.charCodeAt(0)) >>> 0;
  return palette[hash % palette.length];
}

async function refreshReasons() {
  const data = await api("/api/preview", { method: "POST", body: JSON.stringify(filtersFromForm()) });
  state.reasons = data.reasons || {};
  state.previewReady = true;
  renderTable();
}

let previewTimer = 0;
function schedulePreview() {
  clearTimeout(previewTimer);
  previewTimer = setTimeout(() => {
    refreshReasons().catch((err) => toast(err.message, true));
  }, 250);
}

async function loadChats(revision) {
  const data = await api("/api/chats");
  state.chats = data.chats || [];
  state.revision = revision;
  const live = new Set(state.chats.map(chatKey));
  for (const key of state.checked) if (!live.has(key)) state.checked.delete(key);
  state.previewReady = false;
  renderTable();
  refreshReasons().catch((err) => toast(err.message, true));
}

function loadLine(status) {
  const load = status?.load;
  if (load?.total) return `Подгружено ${load.done} из ${load.total}`;
  if (load?.done) return `Подгружено ${load.done}`;
  if (status?.progress && String(status.progress).includes("из")) return status.progress;
  return "";
}

async function poll() {
  const status = await api("/api/status");
  const phase = status.whatsapp?.status;
  const tgPhase = status.telegram?.status;
  const inside = phase === "ready" || phase === "loading" || phase === "starting" || tgPhase === "ready" || tgPhase === "qr" || tgPhase === "connecting" || tgPhase === "waiting_password";
  if (!inside && !status.scannedAt) {
    location.replace("/login");
    return;
  }
  state.status = status;
  if ($("app").hidden) {
    $("app").hidden = false;
    $("app").classList.add("enter");
  }
  fillForms(status);
  const counted = loadLine(status);
  $("progress").textContent = status.progress && String(status.progress).startsWith("Когда") ? status.progress : (counted || status.progress || "");
  if (!state.tgBoot && (tgPhase === "disconnected" || tgPhase === "error")) {
    state.tgBoot = true;
    api("/api/telegram/start", { method: "POST", body: "{}" }).catch((err) => {
      state.tgBoot = false;
      toast(err.message, true);
    });
  }
  const readyKey = `${phase === "ready" ? "w" : ""}${tgPhase === "ready" ? "t" : ""}`;
  if (state.bootKey !== readyKey) {
    state.bootKey = readyKey;
    state.bootFailed = false;
  }
  if (readyKey && state.bootScan !== readyKey && !status.busy && !state.bootFailed) {
    state.bootScan = readyKey;
    api("/api/scan", { method: "POST", body: JSON.stringify(filtersFromForm()) }).catch((err) => {
      if (state.bootScan === readyKey) state.bootScan = "";
      const busy = /уже выполняется|Дождитесь/i.test(err.message || "");
      if (!busy) {
        state.bootFailed = true;
        toast(err.message, true);
      }
    });
  }
  renderConnections(status);
  renderProtected(status.protectedChats || []);
  const newest = status.log?.[0];
  if (!state.seenLogReady) {
    state.seenLogReady = true;
    state.seenLogId = newest?.id ?? 0;
  } else if (newest && newest.id !== state.seenLogId) {
    state.seenLogId = newest.id;
    if (newest.level === "error") toast(newest.text, true);
  }
  const ran = status.auto?.lastRunAt ? `Последний заход: ${formatDate(status.auto.lastRunAt)}.` : "Расписание ещё не срабатывало.";
  $("auto-note").textContent = status.auto?.enabled ? `${ran} Пока эта страница открыта в запущенной программе, проверка идёт сама.` : "Пока выключено: архив только по кнопке.";
  if (status.revision > 0 && status.revision !== state.revision) await loadChats(status.revision);
  else renderTable();
}

async function guard(action) {
  if (state.pending) return;
  state.pending = true;
  renderTable();
  try {
    await action();
    toast("");
    await poll();
  } catch (err) {
    toast(err.message, true);
    try { await poll(); } catch { /* status will return on the next tick */ }
  } finally {
    state.pending = false;
    renderTable();
  }
}

function selectedChats() {
  return state.chats.filter((chat) => !chat.archived && state.checked.has(chatKey(chat)) && !isProtected(chat));
}

$("filter-form").addEventListener("submit", (event) => {
  event.preventDefault();
  $("scan").click();
});
$("auto-form").addEventListener("submit", (event) => {
  event.preventDefault();
  $("save-auto").click();
});
$("connections").addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.target instanceof HTMLButtonElement) return;
  const primary = event.target.closest(".account")?.querySelector("button.primary");
  primary?.click();
});

$("filter-form").addEventListener("input", schedulePreview);
$("filter-form").addEventListener("change", schedulePreview);
$("search").addEventListener("input", renderTable);

const filterModal = $("filter-modal");
$("open-filter").addEventListener("click", () => {
  if (!filterModal.open) filterModal.showModal();
});
$("close-filter").addEventListener("click", () => filterModal.close());
filterModal.addEventListener("click", (event) => {
  if (event.target === filterModal) filterModal.close();
});
filterModal.addEventListener("close", () => {
  document.querySelector("#filter-form .picker")?.classList.remove("is-open", "is-closing");
  const menu = $("inactivity-menu");
  if (menu) menu.hidden = true;
  document.querySelector("#filter-form .picker-face")?.setAttribute("aria-expanded", "false");
});

$("scan").addEventListener("click", () => guard(async () => {
  if (filterModal.open) filterModal.close();
  await refreshReasons();
  await api("/api/scan", { method: "POST", body: JSON.stringify(filtersFromForm()) });
}));

$("select-matching").addEventListener("click", () => {
  for (const chat of state.chats) {
    if (chat.archived || !matchesSearch(chat) || reasonFor(chat)) continue;
    state.checked.add(chatKey(chat));
  }
  renderTable(true);
});

$("clear-selection").addEventListener("click", () => {
  state.checked.clear();
  renderTable(true);
});

$("archive").addEventListener("click", () => guard(async () => {
  const chats = selectedChats();
  if (!chats.length) throw new Error("Отметьте чаты, которые нужно убрать в архив.");
  const preview = chats.slice(0, 6).map((chat) => chat.title).join(", ");
  const more = chats.length > 6 ? ` и ещё ${chats.length - 6}` : "";
  const agreed = confirm(`Убрать в архив ${chats.length} ${plural(chats.length, "чат", "чата", "чатов")}?\n${preview}${more}\n\nПереписка останется. Вернуть чат можно из архива в самом WhatsApp.`);
  if (!agreed) return;
  await api("/api/archive", {
    method: "POST",
    body: JSON.stringify({ chats: chats.map((chat) => ({ platform: chat.platform, id: chat.id, title: chat.title })) }),
  });
  state.checked.clear();
  toast("Архивация запущена.");
}));

$("protect-checked").addEventListener("click", () => guard(async () => {
  const chats = selectedChats();
  if (!chats.length) return;
  await api("/api/protect", {
    method: "POST",
    body: JSON.stringify({ chats: chats.map((chat) => ({ platform: chat.platform, id: chat.id, title: chat.title })) }),
  });
  state.checked.clear();
  state.protectedSignature = "";
}));

$("save-auto").addEventListener("click", () => guard(async () => {
  const enabled = $("auto-enabled").checked;
  const was = Boolean(state.status?.auto?.enabled);
  if (enabled && !was) {
    const agreed = confirm("Пока программа запущена, она сама будет убирать в архив чаты по фильтру, кроме списка «Не трогать». Первая проверка — примерно через минуту. Включить?");
    if (!agreed) {
      $("auto-enabled").checked = false;
      return;
    }
  }
  await refreshReasons();
  await api("/api/auto", {
    method: "POST",
    body: JSON.stringify({
      enabled,
      intervalHours: Number($("auto-interval").value),
      limit: Number($("auto-limit").value),
    }),
  });
  state.autoReady = false;
  toast(enabled ? "Расписание сохранено." : "Расписание выключено.");
}));

$("connections").addEventListener("click", (event) => {
  const tab = event.target.closest("[data-account]");
  if (tab) {
    state.accountTab = tab.dataset.account;
    applyAccountTab();
    return;
  }
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;
  if (action === "wa-logout" || action === "tg-logout") {
    void guard(async () => {
      await api(action === "wa-logout" ? "/api/whatsapp/logout" : "/api/telegram/logout", { method: "POST", body: "{}" });
      const left = action === "wa-logout" ? statusReady("telegram") : statusReady("whatsapp");
      if (!left) location.assign("/login");
    });
    return;
  }
  if (action === "wa-start") {
    void guard(async () => {
      await api("/api/whatsapp/start", { method: "POST", body: "{}" });
    });
    return;
  }
  if (action === "tg-start") {
    void guard(async () => {
      await api("/api/telegram/start", { method: "POST", body: "{}" });
    });
    return;
  }
  if (action === "tg-password") {
    void guard(async () => {
      await api("/api/telegram/password", {
        method: "POST",
        body: JSON.stringify({ password: $("tg-password")?.value || "" }),
      });
    });
  }
});

function statusReady(platform) {
  return state.status?.[platform]?.status === "ready";
}

$("table").addEventListener("click", (event) => {
  const target = event.target.closest("[data-action='protect-one']");
  if (!target) return;
  void guard(async () => {
    await api("/api/protect", {
      method: "POST",
      body: JSON.stringify({ platform: target.dataset.platform, id: target.dataset.id, title: target.dataset.title || "Чат" }),
    });
    state.checked.delete(`${target.dataset.platform}:${target.dataset.id}`);
    state.protectedSignature = "";
  });
});

$("protected").addEventListener("click", (event) => {
  const target = event.target.closest("[data-action='unprotect']");
  if (!target) return;
  void guard(async () => {
    await api("/api/unprotect", {
      method: "POST",
      body: JSON.stringify({ platform: target.dataset.platform, id: target.dataset.id }),
    });
    state.protectedSignature = "";
  });
});

function mountPicker(select) {
  const root = select.closest(".picker");
  const face = root?.querySelector(".picker-face");
  const menu = root?.querySelector(".picker-menu");
  const value = face?.querySelector(".picker-value");
  if (!root || !face || !menu || !value) return;

  function sync() {
    const current = select.value;
    const selected = select.selectedOptions[0];
    value.textContent = selected ? selected.textContent : "";
    for (const option of menu.querySelectorAll("[role='option']")) {
      option.setAttribute("aria-selected", option.dataset.value === current ? "true" : "false");
    }
  }

  let closeToken = 0;

  function finishClose(token) {
    if (token !== closeToken) return;
    menu.hidden = true;
    root.classList.remove("is-closing");
    face.setAttribute("aria-expanded", "false");
  }

  function close() {
    if (menu.hidden || root.classList.contains("is-closing")) return;
    const token = closeToken;
    root.classList.remove("is-open");
    root.classList.add("is-closing");
    const done = (event) => {
      if (event && event.target !== menu) return;
      finishClose(token);
    };
    menu.addEventListener("animationend", done);
    setTimeout(() => {
      menu.removeEventListener("animationend", done);
      finishClose(token);
    }, 220);
  }

  function open() {
    closeToken += 1;
    root.classList.remove("is-closing");
    root.classList.add("is-open");
    menu.hidden = false;
    face.setAttribute("aria-expanded", "true");
    menu.querySelector("[aria-selected='true']")?.focus();
  }

  face.addEventListener("click", () => {
    if (menu.hidden || root.classList.contains("is-closing")) open();
    else close();
  });

  face.addEventListener("keydown", (event) => {
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      open();
    }
  });

  menu.addEventListener("click", (event) => {
    const option = event.target.closest("[role='option']");
    if (!option) return;
    if (select.value !== option.dataset.value) {
      select.value = option.dataset.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
    }
    sync();
    close();
    face.focus();
  });

  menu.addEventListener("keydown", (event) => {
    const options = [...menu.querySelectorAll("[role='option']")];
    const index = options.indexOf(document.activeElement);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      const next = event.key === "ArrowDown" ? Math.min(index + 1, options.length - 1) : Math.max(index - 1, 0);
      options[next]?.focus();
    } else if (event.key === "Escape") {
      event.preventDefault();
      close();
      face.focus();
    }
  });

  document.addEventListener("click", (event) => {
    if (!root.contains(event.target)) close();
  });

  select.addEventListener("picker-sync", sync);
  sync();
}

mountPicker($("inactivity-by"));

async function loop() {
  try {
    await poll();
  } catch (err) {
    if (err?.name === "AccessError") location.replace("/login");
    else $("progress").textContent = err.message;
  }
  setTimeout(loop, 600);
}

void loop();
