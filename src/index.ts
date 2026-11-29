import { spawn } from "node:child_process";
import type { Server } from "node:http";
import { mintBoot } from "./access.js";
import { rootDir } from "./paths.js";
import { startHttp } from "./server.js";
import { ArchiveService } from "./service.js";
import { Store } from "./store.js";

const store = new Store(rootDir);
const service = new ArchiveService(store, rootDir);
let server: Server | null = null;
let closing = false;

async function main(): Promise<void> {
  server = await startHttp(service, rootDir);
  const address = server.address();
  const port = address && typeof address === "object" ? address.port : 3847;
  const token = mintBoot(rootDir);
  const url = `http://127.0.0.1:${port}/enter?t=${encodeURIComponent(token)}`;
  console.log(`Архив старых чатов: http://127.0.0.1:${port}/`);
  if (process.platform === "darwin") {
    spawn("open", [url], { detached: true, stdio: "ignore" }).unref();
  }
  await service.restore();
}

async function shutdown(): Promise<void> {
  if (closing) return;
  closing = true;
  await service.shutdown();
  if (server) {
    await new Promise<void>((resolve) => server?.close(() => resolve()));
  }
  process.exit(0);
}

process.on("SIGINT", () => void shutdown());
process.on("SIGTERM", () => void shutdown());

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
