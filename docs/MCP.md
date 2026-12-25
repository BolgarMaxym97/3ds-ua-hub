# MCP-сервер `3ds-ua-hub-mcp`

Тека `mcp/`. Працює на комп'ютері автора (stdio), ходить у те саме API, що й сайт, тож окремого
хостингу не потребує. Для авторів: [mcp/README.md](../mcp/README.md).

- Перевірки не дублюються: збірка бере `checkForm` і `deepCheck` з `worker/src`. Нові правила
  потрапляють до авторів разом із деплоєм сайту.
- Замість Turnstile — код з листа (`POST /v1/submissions/code`, `worker/src/email-code.ts`). Для
  оновлення він же підтверджує власника. Ліміти: 5 листів на добу на пошту, 5 з IP, 40 усього.
- Решта така сама, як із сайту: 2 заявки на добу з IP, перевірка в GitHub Action, модерація.

## Розробка

```bash
cd mcp && npm ci
npm test && npm run typecheck      # test спершу збирає dist/index.cjs
```

З локальним Worker (`npx wrangler dev` у `worker/`; без `BREVO_API_KEY` код з'являється в його логах):

```bash
claude mcp add hub-dev --env HUB_URL=http://localhost:8787 -- node "$PWD/dist/index.cjs"
```

## Випуск

Окремо нічого не публікується. `npm run build:web` (його запускає `wrangler deploy`) збирає `mcp/` і
кладе на сайт як `/downloads/3ds-ua-hub-mcp.js`, а команда автора завантажує цей файл при кожному
запуску. Деплой сайту — це й випуск MCP. Перевірка після деплою, має мовчки чекати (Ctrl+C):

```bash
node -e "fetch('https://3ds-ua-hub.bolgar-maxym.workers.dev/downloads/3ds-ua-hub-mcp.js').then(r=>r.text()).then(eval)"
```

Чому не `npx`: за адресою він лишає в кеші першу версію, а npm 12 типово не ставить пакетів за
адресою (`EALLOWREMOTE`).
