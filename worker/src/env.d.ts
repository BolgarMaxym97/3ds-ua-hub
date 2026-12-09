// Secrets are not in wrangler.jsonc, so `wrangler types` does not know them.
declare global {
  interface Env {
    SIGNING_KEY: string; // Ed25519 private key as a JWK, from `npm run keygen`
    TURNSTILE_SECRET?: string; // the Turnstile widget's secret key (docs/DEPLOY.md)
    IP_SALT_KEY?: string; // any long random string: keys the daily per-IP count of submissions
    BREVO_API_KEY?: string; // status letters; without it none are sent
  }
}

export {};
