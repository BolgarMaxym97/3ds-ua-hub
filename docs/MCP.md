# MCP-сервер `3ds-ua-hub-mcp`

Тека `mcp/`. Працює на комп'ютері автора (stdio), ходить у те саме API, що й сайт, тож окремого
хостингу не потребує. Для авторів: [mcp/README.md](../mcp/README.md).

- Перевірки не дублюються: збірка бере `checkForm` і `deepCheck` з `worker/src`. **Змінили правила
  там — випустіть нову версію пакета**, інакше локальна перевірка відстане (Hub усе одно перевірить сам).
- Замість Turnstile — код з листа (`POST /v1/submissions/code`, `worker/src/email-code.ts`). Для
  оновлення він же підтверджує власника. Ліміти: 5 листів на добу на пошту, 5 з IP, 40 усього.
- Решта така сама, як із сайту: 2 заявки на добу з IP, перевірка в GitHub Action, модерація.

## Розробка

```bash
cd mcp && npm ci
npm test && npm run typecheck      # test спершу збирає dist/index.js
```

З локальним Worker (`npx wrangler dev` у `worker/`; без `BREVO_API_KEY` код з'являється в його логах):

```bash
claude mcp add hub-dev --env HUB_URL=http://localhost:8787 -- node "$PWD/dist/index.js"
```

## Публікація в npm

Спершу міграція 0023 і деплой Worker, інакше `request_code` відповість 404.

```bash
cd mcp
npm login
npm version patch --no-git-tag-version   # не для першої публікації
npm publish                              # сам збирає й проганяє тести
npx -y 3ds-ua-hub-mcp@latest             # має мовчки чекати; Ctrl+C
```
