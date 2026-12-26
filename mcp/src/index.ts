import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Hub } from "./hub";
import { createServer } from "./server";
import { HUB, Store } from "./store";

declare const __VERSION__: string;

// stdout carries the protocol: anything meant for a person goes to stderr.
try {
  const hub = new Hub(process.env.HUB_URL || HUB, __VERSION__);
  const handle = serveStdio(() => createServer(hub, new Store(), __VERSION__));
  process.on("SIGINT", () => void handle.close());
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
