# program-posting-bot

Telegram-бот, публикующий в канал РЯХАБ (@go_rehab) один глубокий пост в неделю по одному из 11 шагов.

## Расписание (МСК)
- **Пт, 10:00** — пост по шагу (cron с timezone Europe/Moscow). Других постов нет.
- Если ответ модели обрезан, пустой или не прошёл проверку (дважды) — пост НЕ публикуется, в личку `OWNER_CHAT_ID` (по умолчанию 702376537) приходит уведомление.

## Канал
Публикует в @go_rehab.

## Стек
- Node.js 18+
- node-cron — для расписания
- VseGPT (OpenAI-compatible API) — генерация постов
- Telegram Bot API — публикация
- Деплой: Railway

## Переменные окружения
- `TG_TOKEN` — токен бота от @BotFather
- `AI_COMPAT_API_KEY` — API-ключ VseGPT
- `AI_COMPAT_BASE_URL` — по умолчанию `https://api.vsegpt.ru/v1`
- `STEP_MODEL` — модель (по умолчанию `openai/gpt-5.6-terra`; `AI_COMPAT_MODEL` не используется)
- `STEP_REASONING_EFFORT` — по умолчанию `medium`; `STEP_MAX_COMPLETION_TOKENS` — по умолчанию 8000
- `OWNER_CHAT_ID` — куда слать уведомления об ошибках (по умолчанию 702376537)
- `START_DATE` — дата старта программы в формате YYYY-MM-DD (по умолчанию 2026-05-12)

## Структура файлов
- `index.js` — основной код бота, расписание, публикация
- `prompts.js` — системные промпты для ИИ (правь здесь, если хочешь изменить тон/стиль)
- `steps.js` — данные 11 шагов программы (имя, идея, темы, практики)
- `package.json` — зависимости
- `railway.json` — конфигурация деплоя на Railway

## Тестирование
```bash
node index.js --dry-deep   # БЕЗОПАСНО: сгенерировать и показать пост, ничего не отправлять
node index.js --test-deep  # ВНИМАНИЕ: публикует НАСТОЯЩИЙ пост в @go_rehab
```

## Установка локально (для разработки)
```bash
npm install
TG_TOKEN=xxx AI_COMPAT_API_KEY=yyy node index.js
```
