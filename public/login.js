const $ = (id) => document.getElementById(id);

const state = {
  started: false,
  left: false,
};

function el(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text != null) node.textContent = text;
  return node;
}

function button(action, text, className) {
  const node = el("button", className || "primary", text);
  node.type = "button";
  node.dataset.action = action;
  return node;
}

function field(id, label, type) {
  const wrap = el("label", "field");
  wrap.append(el("span", null, label));
  const input = el("input");
  input.id = id;
  input.type = type;
  input.autocomplete = "off";
  wrap.append(input);
  return wrap;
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

function mark(kind) {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 24 24");
  svg.setAttribute("aria-hidden", "true");
  svg.classList.add(kind === "tg" ? "tg-mark" : "wa-mark");
  const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
  path.setAttribute("fill", "currentColor");
  path.setAttribute("d", kind === "tg"
    ? "M9.04 15.32 8.9 18.7c.36 0 .52-.16.7-.34l1.68-1.62 3.48 2.56c.64.36 1.1.16 1.28-.6l2.32-10.94c.2-.9-.34-1.26-1-.98L4.7 10.1c-.88.34-.86.82-.16 1.04l3.7 1.16 8.58-5.4c.4-.26.78-.12.46.16"
    : "M17.472 14.382c-.297-.149-1.758-.867-2.03-.967-.273-.099-.471-.148-.67.15-.197.297-.767.966-.94 1.164-.173.199-.347.223-.644.075-.297-.15-1.255-.463-2.39-1.475-.883-.788-1.48-1.761-1.653-2.059-.173-.297-.018-.458.13-.606.134-.133.298-.347.446-.52.149-.174.198-.298.298-.497.099-.198.05-.371-.025-.52-.075-.149-.669-1.612-.916-2.207-.242-.579-.487-.5-.669-.51-.173-.008-.371-.01-.57-.01-.198 0-.52.074-.792.372-.272.297-1.04 1.016-1.04 2.479 0 1.462 1.065 2.875 1.213 3.074.149.198 2.096 3.2 5.077 4.487.709.306 1.262.489 1.694.625.712.227 1.36.195 1.871.118.571-.085 1.758-.719 2.006-1.413.248-.694.248-1.289.173-1.413-.074-.124-.272-.198-.57-.347m-5.421 7.403h-.004a9.87 9.87 0 0 1-5.031-1.378l-.361-.214-3.741.982.998-3.648-.235-.374a9.86 9.86 0 0 1-1.51-5.26c.001-5.45 4.436-9.884 9.888-9.884 2.64 0 5.122 1.03 6.988 2.898a9.825 9.825 0 0 1 2.893 6.994c-.003 5.45-4.435 9.884-9.885 9.884m8.413-18.297A11.815 11.815 0 0 0 12.05 0C5.495 0 .16 5.335.157 11.892c0 2.096.547 4.142 1.588 5.945L.057 24l6.305-1.654a11.882 11.882 0 0 0 5.683 1.448h.005c6.554 0 11.89-5.335 11.893-11.893a11.821 11.821 0 0 0-3.48-8.413");
  svg.append(path);
  return svg;
}

function paintQr(stageId, noteId, actionsId, errorId, account, alt, tone) {
  const stage = $(stageId);
  const signature = [account.status, account.qr || "", account.error || "", account.hasApiHash ? "1" : "0", account.passwordHint || ""].join("|");
  const existing = stage.querySelector("img.qr");
  if (account.status === "qr" && account.qr && existing && stage.dataset.sig?.startsWith("qr|")) {
    existing.src = account.qr;
    stage.dataset.sig = signature;
    return;
  }
  if (stage.dataset.sig === signature) return;
  stage.dataset.sig = signature;
  stage.className = `login-stage${tone ? " is-tg" : ""}`;
  stage.replaceChildren();
  $(actionsId).replaceChildren();
  $(noteId).textContent = "";
  $(errorId).textContent = account.error || "";
  if (account.status === "qr" && account.qr) {
    stage.classList.add("is-qr");
    const image = el("img", "qr");
    image.alt = alt;
    image.src = account.qr;
    stage.append(image);
    return;
  }
  if (account.status === "waiting_password") {
    $(noteId).textContent = account.passwordHint ? `Пароль: ${account.passwordHint}` : "Пароль";
    $(actionsId).append(field(tone ? "tg-password" : "wa-password", "Пароль", "password"), button(tone ? "tg-password" : "wa-password", "Войти"));
    return;
  }
  if (account.status === "starting" || account.status === "connecting" || account.status === "loading") {
    stage.append(el("div", "spinner"));
    return;
  }
  if (account.status !== "ready") $(actionsId).append(button(tone ? "tg-start" : "wa-start", "QR"));
}

function entered(status) {
  const wa = status.whatsapp?.status;
  const tg = status.telegram?.status;
  return wa === "loading" || wa === "ready" || tg === "ready";
}

$("wa-brand").append(mark("wa"), el("span", null, "WhatsApp"));
$("tg-brand").append(mark("tg"), el("span", null, "Telegram"));

$("login").addEventListener("click", (event) => {
  const target = event.target.closest("[data-action]");
  if (!target) return;
  const action = target.dataset.action;
  target.disabled = true;
  const run = action === "wa-start"
    ? api("/api/whatsapp/start", { method: "POST", body: "{}" })
    : action === "tg-start"
      ? api("/api/telegram/start", { method: "POST", body: "{}" })
      : api("/api/telegram/password", { method: "POST", body: JSON.stringify({ password: $("tg-password")?.value || "" }) });
  run.catch((err) => {
    $(action.startsWith("tg") ? "tg-error" : "wa-error").textContent = err.message;
  }).finally(() => {
    target.disabled = false;
  });
});

async function loop() {
  try {
    const status = await api("/api/status");
    if (!state.left && entered(status)) {
      state.left = true;
      location.replace("/");
      return;
    }
    paintQr("wa-stage", "wa-note", "wa-actions", "wa-error", status.whatsapp, "QR WhatsApp", false);
    paintQr("tg-stage", "tg-note", "tg-actions", "tg-error", status.telegram, "QR Telegram", true);
    const wa = status.whatsapp.status;
    const tg = status.telegram.status;
    const needsQr = (value) => value === "disconnected" || value === "error" || value === "occupied";
    if (needsQr(wa) && !state.waAsked) {
      state.waAsked = true;
      void api("/api/whatsapp/start", { method: "POST", body: "{}" }).catch((err) => {
        state.waAsked = false;
        $("wa-error").textContent = err.message;
      });
    }
    if (needsQr(tg) && !state.tgAsked) {
      state.tgAsked = true;
      void api("/api/telegram/start", { method: "POST", body: "{}" }).catch((err) => {
        state.tgAsked = false;
        $("tg-error").textContent = err.message;
      });
    }
  } catch (err) {
    if (err?.name === "AccessError") {
      location.replace("/login");
      return;
    }
    $("wa-error").textContent = err.message;
  }
  setTimeout(loop, 800);
}

void loop();
