import fs from "node:fs";
import path from "node:path";
import type { TelegramVault } from "./telegram.js";

export class FileVault implements TelegramVault {
  private data = { apiId: "", apiHash: "", session: "" };

  constructor(private readonly file: string) {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as Partial<typeof this.data>;
      if (typeof parsed.apiId === "string") this.data.apiId = parsed.apiId;
      if (typeof parsed.apiHash === "string") this.data.apiHash = parsed.apiHash;
      if (typeof parsed.session === "string") this.data.session = parsed.session;
    } catch {
      /* a new visitor has no saved telegram session */
    }
  }

  telegram(): { apiId: string; apiHash: string; session: string } {
    return this.data;
  }

  setTelegramCreds(apiId: string, apiHash: string): void {
    this.data.apiId = apiId;
    this.data.apiHash = apiHash;
    this.write();
  }

  setTelegramSession(session: string): void {
    this.data.session = session;
    this.write();
  }

  clearTelegramSession(): void {
    this.data.session = "";
    this.write();
  }

  private write(): void {
    fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
    const temp = `${this.file}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(this.data), { mode: 0o600 });
    fs.renameSync(temp, this.file);
    try {
      fs.chmodSync(this.file, 0o600);
    } catch {
      /* the file is already private to this user */
    }
  }
}
