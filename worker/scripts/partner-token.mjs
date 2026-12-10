// Makes a token for a partner site (docs/PARTNER_API.md) and prints the command that adds it to D1.
// Only the token's sha256 goes into the database; the token itself is shown once, here.
//   node scripts/partner-token.mjs "Назва сайту" [--downloads 300] [--catalog 100]
// Nothing is written anywhere: run the printed command yourself.
import { createHash, randomBytes } from "node:crypto";

const args = process.argv.slice(2);
const name = args.find((a, i) => !a.startsWith("--") && !args[i - 1]?.startsWith("--"));
const option = (flag, fallback) => {
  const i = args.indexOf(flag);
  if (i === -1) return fallback;
  const value = Number(args[i + 1]);
  if (!Number.isInteger(value) || value < 0) {
    console.error(`${flag} wants a whole number, got "${args[i + 1]}"`);
    process.exit(1);
  }
  return value;
};

if (!name) {
  console.error('Usage: node scripts/partner-token.mjs "Назва сайту" [--downloads 300] [--catalog 100]');
  process.exit(1);
}
const downloads = option("--downloads", 300);
const catalog = option("--catalog", 100);

const token = `uahp_${randomBytes(24).toString("base64url")}`;
const hash = createHash("sha256").update(token).digest("hex");
const sql = `INSERT INTO partners (name, token_hash, daily_downloads, daily_catalog) VALUES ('${name.replaceAll("'", "''")}', '${hash}', ${downloads}, ${catalog})`;

console.log(`Token for the partner (shown only now; send it privately):\n  ${token}\n`);
console.log("Add it to D1:");
console.log(`  npx wrangler d1 execute 3ds-ua-hub --remote --command "${sql.replaceAll('"', '\\"')}"`);
