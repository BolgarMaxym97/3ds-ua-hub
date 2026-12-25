import { serveStdio } from "@modelcontextprotocol/server/stdio";
import { Hub } from "./hub";
import { createServer } from "./server";
import { Store } from "./store";

declare const __VERSION__: string;

// stdout carries the protocol: anything meant for a person goes to stderr.
try {
  const hub = new Hub(process.env.HUB_URL || "https://3ds-ua-hub.bolgar-maxym.workers.dev", __VERSION__);
  const handle = serveStdio(() => createServer(hub, new Store(), __VERSION__));
  process.on("SIGINT", () => void handle.close());
} catch (e) {
  console.error(e instanceof Error ? e.message : e);
  process.exit(1);
}
