// Secrets are not in wrangler.jsonc, so `wrangler types` does not know them.
declare global {
  interface Env {
    SIGNING_KEY: string; // Ed25519 private key as a JWK, from `npm run keygen`
    TURNSTILE_SECRET?: string; // the Turnstile widget's secret key (docs/DEPLOY.md)
    IP_SALT_KEY?: string; // any long random string: keys the daily per-IP count of submissions
    BREVO_API_KEY?: string; // status letters; without it none are sent
    GH_DISPATCH_TOKEN?: string; // fine-grained PAT, this repository only, Contents: write - starts the check
    VERDICT_HMAC?: string; // shared with the GitHub Action: signs its requests (src/action-auth.ts)
    TG_BOT_TOKEN?: string; // the moderation bot, from @BotFather
    TG_WEBHOOK_SECRET?: string; // setWebhook's secret_token: Telegram sends it back with each update
    ADMIN_TG_ID?: string; // the moderator's numeric Telegram id
    BACKUP_TG_ID?: string; // the backup moderator's: gets what waited BACKUP_AFTER_HOURS; without it nobody does
    GAMESHELF_KEY?: string; // Game Shelf's hub key (gsh_...); without it the import is off
  }
}

export {};
