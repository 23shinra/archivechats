import express from "express";
import type { Server } from "node:http";
import path from "node:path";
import { hasSession, issueSession, openSession, readCookie, sessionCookie } from "./access.js";
import { imageType } from "./avatars.js";
import type { ArchiveService } from "./service.js";
import type { ChatRef, Platform } from "./types.js";

export async function startHttp(service: ArchiveService, rootDir: string): Promise<Server> {
  const app = express();
  app.disable("x-powered-by");
  app.use(express.json({ limit: "1mb" }));
  app.use((req, res, next) => {
    if (localHost(req)) {
      next();
      return;
    }
    res.status(403).end();
  });
  app.get("/enter", (req, res) => {
    const token = typeof req.query.t === "string" ? req.query.t : "";
    const session = openSession(token);
    res.setHeader("Cache-Control", "no-store");
    if (!session) {
      res.status(404).end();
      return;
    }
    res.setHeader("Set-Cookie", sessionCookie(session));
    res.redirect(302, "/login");
  });
  app.use("/api", (req, res, next) => {
    res.setHeader("Cache-Control", "no-store");
    if (!hasSession(readCookie(req.headers.cookie))) {
      res.status(401).json({ error: "Нет доступа." });
      return;
    }
    if (req.method !== "GET" && req.method !== "HEAD") {
      const origin = req.get("origin");
      if (req.get("X-Archive-Request") !== "1" || (origin && !sameOrigin(origin, req))) {
        res.status(403).json({ error: "Запрос отклонён." });
        return;
      }
    }
    next();
  });

  app.get("/api/status", (req, res) => {
    res.json(service.statusFor(sessionOf(req)));
  });

  app.get("/api/chats", (req, res) => {
    res.json({ chats: service.chatsFor(sessionOf(req)) });
  });

  app.get("/api/avatar", async (req, res) => {
    const platform = req.query.platform;
    const id = typeof req.query.id === "string" ? req.query.id : "";
    if ((platform !== "whatsapp" && platform !== "telegram") || !id || id.length > 160 || /[\r\n]/.test(id)) {
      res.status(404).end();
      return;
    }
    try {
      const buf = await service.picture(sessionOf(req), platform, id);
      if (!buf) {
        res.setHeader("Cache-Control", "no-store");
        res.status(404).end();
        return;
      }
      res.setHeader("Content-Type", imageType(buf));
      res.setHeader("Cache-Control", "private, max-age=86400");
      res.end(buf);
    } catch {
      res.setHeader("Cache-Control", "no-store");
      res.status(404).end();
    }
  });

  app.post("/api/preview", (req, res) => {
    res.json({ reasons: service.preview(sessionOf(req), req.body ?? {}) });
  });

  app.post("/api/scan", (req, res) => {
    try {
      service.startScan(sessionOf(req), req.body ?? {});
      res.json({ ok: true });
    } catch (err) {
      res.status(409).json({ error: message(err) });
    }
  });

  app.post("/api/archive", (req, res) => {
    try {
      const chats = Array.isArray(req.body?.chats) ? (req.body.chats as ChatRef[]) : [];
      service.startArchive(sessionOf(req), chats);
      res.json({ ok: true });
    } catch (err) {
      res.status(403).json({ error: message(err) });
    }
  });

  app.post("/api/protect", (req, res) => {
    const chats = Array.isArray(req.body?.chats) ? (req.body.chats as ChatRef[]) : [req.body as ChatRef];
    const session = sessionOf(req);
    service.protectMany(session, chats);
    res.json({ ok: true, protectedChats: service.statusFor(session).protectedChats });
  });

  app.post("/api/unprotect", (req, res) => {
    const platform = req.body?.platform as Platform;
    const id = typeof req.body?.id === "string" ? req.body.id : "";
    const session = sessionOf(req);
    if ((platform === "whatsapp" || platform === "telegram") && id) service.unprotect(session, platform, id);
    res.json({ ok: true, protectedChats: service.statusFor(session).protectedChats });
  });

  app.post("/api/auto", (req, res) => {
    try {
      res.json({ auto: service.setAuto(sessionOf(req), req.body ?? {}) });
    } catch (err) {
      res.status(403).json({ error: message(err) });
    }
  });

  app.post("/api/whatsapp/start", (req, res) => {
    try {
      service.startWhatsApp(sessionOf(req));
      res.json({ ok: true });
    } catch (err) {
      reject(err, res);
    }
  });

  app.post("/api/telegram/start", async (req, res) => {
    try {
      await service.startTelegram(sessionOf(req));
      res.json({ ok: true });
    } catch (err) {
      reject(err, res);
    }
  });

  app.post("/api/telegram/password", async (req, res) => {
    try {
      const password = typeof req.body?.password === "string" ? req.body.password : "";
      await service.submitPassword(sessionOf(req), password);
      res.json({ ok: true });
    } catch (err) {
      res.status(400).json({ error: message(err) });
    }
  });

  app.post("/api/telegram/logout", async (req, res) => {
    try {
      await service.logoutTelegram(sessionOf(req));
      res.json({ ok: true });
    } catch (err) {
      reject(err, res);
    }
  });

  app.post("/api/whatsapp/logout", async (req, res) => {
    try {
      await service.logoutWhatsApp(sessionOf(req));
      res.json({ ok: true });
    } catch (err) {
      reject(err, res);
    }
  });

  app.get("/", (req, res, next) => {
    if (!hasSession(readCookie(req.headers.cookie))) {
      res.redirect(302, "/login");
      return;
    }
    next();
  });

  app.get("/login", (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (!hasSession(readCookie(req.headers.cookie))) {
      res.setHeader("Set-Cookie", sessionCookie(issueSession()));
    }
    res.sendFile(path.join(rootDir, "public", "login.html"));
  });

  app.get("/favicon.ico", (_req, res) => {
    res.status(204).end();
  });

  app.use(
    express.static(path.join(rootDir, "public"), {
      etag: false,
      maxAge: 0,
      setHeaders(res) {
        res.setHeader("Cache-Control", "no-store");
      },
    }),
  );

  const server = await listen(app);
  server.requestTimeout = 0;
  return server;
}

function listen(app: express.Express): Promise<Server> {
  const start = Number(process.env.PORT) || 3847;
  return new Promise((resolve, reject) => {
    const attempt = (port: number) => {
      const server = app.listen(port, "127.0.0.1");
      const fail = (err: NodeJS.ErrnoException) => {
        server.off("listening", ready);
        if (err.code === "EADDRINUSE" && port < start + 10) {
          attempt(port + 1);
          return;
        }
        reject(err);
      };
      const ready = () => {
        server.off("error", fail);
        resolve(server);
      };
      server.once("error", fail);
      server.once("listening", ready);
    };
    attempt(start);
  });
}

function hostName(req: express.Request): string {
  const raw = req.headers.host;
  const value = Array.isArray(raw) ? raw[0] : raw || "";
  return value.replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
}

function sessionOf(req: express.Request): string {
  return readCookie(req.headers.cookie);
}

function localHost(req: express.Request): boolean {
  const host = hostName(req);
  return host === "127.0.0.1" || host === "localhost" || host === "::1";
}

function sameOrigin(origin: string, req: express.Request): boolean {
  try {
    const url = new URL(origin);
    const current = Array.isArray(req.headers.host) ? req.headers.host[0] : req.headers.host;
    return (url.hostname === "127.0.0.1" || url.hostname === "localhost" || url.hostname === "::1") && url.host === current;
  } catch {
    return false;
  }
}

function message(err: unknown): string {
  return err instanceof Error && err.message ? err.message : "Запрос не выполнен.";
}

function reject(err: unknown, res: express.Response): void {
  const text = message(err);
  res.status(/Дождитесь|уже выполняется/i.test(text) ? 409 : 403).json({ error: text });
}
