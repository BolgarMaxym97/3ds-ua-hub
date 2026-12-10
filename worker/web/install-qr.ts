// The QR code FBI scans to install 3DS UA Hub, made at build time: the address never changes
// (the Worker redirects it to the latest release, worker/src/download.ts), so the page needs no QR
// library. Plain http: the app reaches the Worker the same way (app/source/paths.h HUB_URL), and
// the console's TLS is old.

import QRCode from "qrcode";
import type { Plugin } from "vite";

export const INSTALL_URL = "http://3ds-ua-hub.bolgar-maxym.workers.dev/dl/3ds-ua-hub.cia";
const VIRTUAL = "virtual:install";

export function installQr(): Plugin {
  return {
    name: "install-qr",
    resolveId: (id) => (id === VIRTUAL ? `\0${VIRTUAL}` : null),
    async load(id) {
      if (id !== `\0${VIRTUAL}`) return null;
      // Medium correction and a wide quiet zone: the 3DS camera is 0.3 MP.
      const svg = await QRCode.toString(INSTALL_URL, { type: "svg", errorCorrectionLevel: "M", margin: 4, color: { dark: "#000000", light: "#ffffff" } });
      return `export default ${JSON.stringify({ url: INSTALL_URL, svg })};`;
    },
  };
}
