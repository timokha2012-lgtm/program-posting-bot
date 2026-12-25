// Файл: index.js
// Главный файл бота. Не пугайся, разберём по кусочкам.
// Бот публикует в @go_rehab три поста по шагу в неделю (решение Дмитрия 20.12.2026).
// Расписание: Пн, Ср, Пт 10:00 МСК (cron с timezone Europe/Moscow). Других постов нет.
// Проверка без публикации: node index.js --dry-deep (ничего не отправляет ни в канал, ни в личку).

const https = require('https');
const cron = require('node-cron');

const { STEPS, getCurrentStep, randomFrom } = require('./steps.js');
const { deepPostPrompt } = require('./prompts.js');

// ─────────── НАСТРОЙКИ (берутся из переменных окружения Railway) ───────────
const TG_TOKEN       = process.env.TG_TOKEN;        // токен от @BotFather
const AI_API_KEY     = process.env.AI_COMPAT_API_KEY || process.env.VSEGPT_API_KEY;
const AI_BASE_URL    = (process.env.AI_COMPAT_BASE_URL || 'https://api.vsegpt.ru/v1').replace(/\/+$/, '');
// Пятничный пост — gpt-5.6-terra. AI_COMPAT_MODEL в Railway сюда больше не влияет;
// сменить модель можно только явно через STEP_MODEL. Claude не использовать.
const AI_MODEL       = process.env.STEP_MODEL || 'openai/gpt-5.6-terra';
const REASONING_EFFORT = process.env.STEP_REASONING_EFFORT || 'medium';
const MAX_COMPLETION = Number(process.env.STEP_MAX_COMPLETION_TOKENS || 8000);
const CHANNELS       = ['@go_rehab'];
const START_DATE     = process.env.START_DATE || '2026-05-12'; // дата старта программы
const TIMEZONE       = 'Europe/Moscow';
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 240000); // 4 минуты на запрос
const RETRY_DELAY_MS = 60 * 60 * 1000; // если пост не вышел — повтор через час
const MAX_ROUNDS     = 3;              // 10:00, 11:00, 12:00 МСК
const NOTIFY_CHAT_ID = process.env.OWNER_CHAT_ID || '702376537'; // личка Дмитрия: уведомления об ошибках
const DRY_RUN        = process.argv.includes('--dry-deep');

// Проверки на запуске — если что-то не так, бот сразу скажет
if (!TG_TOKEN && !DRY_RUN) { console.error('❌ TG_TOKEN не задан в переменных окружения'); process.exit(1); }
if (!AI_API_KEY) { console.error('❌ AI_COMPAT_API_KEY не задан в переменных окружения'); process.exit(1); }

// ─────────── ХЕЛПЕРЫ: запросы к API ───────────

// Универсальный POST-запрос (для Telegram и VseGPT)
function apiRequest(hostname, path, data, extraHeaders = {}) {
  return new Promise((resolve, reject) => {
    const body = JSON.stringify(data);
    const options = {
      hostname,
      path,
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
        ...extraHeaders
      }
    };
    let connected = false; // соединение установлено (TLS прошёл или сокет взят из пула)
    const req = https.request(options, (res) => {
      connected = true;
      res.setEncoding('utf8');
      let chunks = '';
      res.on('data', c => chunks += c);
      res.on('end', () => {
        try { resolve(JSON.parse(chunks)); }
        catch (e) { resolve({ raw: chunks, error: e.message }); }
      });
      res.on('error', (e) => { if (e && typeof e === 'object') e.requestConnected = true; reject(e); });
    });
    req.on('socket', (socket) => {
      if (!socket.connecting) { connected = true; return; } // переиспользованный сокет
      socket.once('secureConnect', () => { connected = true; });
    });
    // Без таймаута зависший ответ VseGPT молча съедал пятничный пост (04.12, 18.12)
    req.setTimeout(REQUEST_TIMEOUT_MS, () => req.destroy(new Error(`таймаут ${REQUEST_TIMEOUT_MS / 1000} сек (${hostname})`)));
    req.on('error', (e) => {
      if (e && typeof e === 'object') e.requestConnected = connected;
      reject(e);
    });
    req.write(body);
    req.end();
  });
}

// Запрос к VseGPT через OpenAI-compatible API.
// gpt-5.x — модели с рассуждениями: скрытые рассуждения едят тот же лимит токенов,
// поэтому лимит с запасом (8000) и reasoning_effort=medium. Если VseGPT не принимает эти параметры —
// повторяем запрос в старом формате (max_tokens).
async function callModel(prompt) {
  const endpoint = new URL(AI_BASE_URL + '/chat/completions');
  const retryDelays = [2000, 5000, 10000, 20000];
  const bodies = [
    { model: AI_MODEL, max_completion_tokens: MAX_COMPLETION, reasoning_effort: REASONING_EFFORT, messages: [{ role: 'user', content: prompt }] },
    { model: AI_MODEL, max_tokens: MAX_COMPLETION, messages: [{ role: 'user', content: prompt }] },
  ];
  let b = 0;
  for (let attempt = 0; ; attempt++) {
    const result = await apiRequest(endpoint.hostname, endpoint.pathname + endpoint.search, bodies[b],
      { 'Authorization': `Bearer ${AI_API_KEY}` });

    const isRateLimit = result && result.error && Number(result.error.code) === 429;
    if (isRateLimit && attempt < retryDelays.length) {
      const delay = retryDelays[attempt];
      console.warn(`⚠️ VseGPT временно ограничил запрос. Повтор через ${delay / 1000} сек.`);
      await new Promise(resolve => setTimeout(resolve, delay));
      continue;
    }
    const errText = result && result.error ? JSON.stringify(result.error) : '';
    if (b === 0 && /reasoning_effort|max_completion_tokens|unsupported|unrecognized|not supported/i.test(errText)) {
      console.warn('⚠️ VseGPT не принял max_completion_tokens/reasoning_effort — повторяю с max_tokens.');
      b = 1;
      continue;
    }
    if (result.error || !result.choices || !result.choices[0]) {
      throw new Error('VseGPT API ошибка: ' + JSON.stringify(result).slice(0, 500));
    }
    const choice = result.choices[0];
    return {
      text: String(choice.message && choice.message.content || '').trim(),
      finishReason: choice.finish_reason || null,
      usage: result.usage || null,
    };
  }
}

// Проверка готового поста. Пустой список — всё хорошо.
const FORBIDDEN = [
  [/(^|[^а-яё])(вы|из|за|под)?леч(ен|ит|ат|ил|и|у|еб)/i, 'лечение'],
  [/терапи|терапевт/i, 'терапия'],
  [/детокс/i, 'детокс'],
  [/исцел/i, 'исцеление'],
  [/аноним/i, 'анонимно'],
  [/бесплатн/i, 'бесплатно'],
  [/ты справишься|станет легче|вс[её] изменится|гарантир|обязательно получится|вс[её] получится|вс[её] будет хорошо/i, 'обещание результата'],
  [/ya_lichnost|восстановлени[ея] личности|программ[аеуы] восстановления|путь-преодоления/i, 'чужая аудитория (Восстановление личности)'],
];

function validateDeepPost(text, finishReason) {
  const problems = [];
  if (!text) return ['пустой ответ' + (finishReason ? ` (finish_reason=${finishReason})` : '')];
  if (finishReason !== 'stop') problems.push(`ответ обрезан или неполный (finish_reason=${finishReason})`);
  const lines = text.trim().split('\n');
  const tagLine = lines[lines.length - 1].trim();
  if (!/^#РЯХАБ\s/.test(tagLine)) problems.push('нет строки хэштегов #РЯХАБ в конце');
  const body = lines.slice(0, -1).join('\n').trim();
  if (!/[.?!…»"]$/.test(body)) problems.push('текст не закончен (нет точки или вопроса перед хэштегами)');
  if (/[A-Za-z]/.test(body)) problems.push('латиница в тексте');
  const words = body.split(/\s+/).filter(Boolean).length;
  if (words < 100 || words > 300) problems.push(`длина ${words} слов (нужно ~150–200)`);
  for (const [re, name] of FORBIDDEN) if (re.test(text)) problems.push(`запрещено: ${name}`);
  return problems;
}

// Генерация с проверкой: до трёх попыток за раунд.
async function generateText(prompt) {
  const attempts = [];
  for (let i = 0; i < 3; i++) {
    const r = await callModel(prompt);
    const problems = validateDeepPost(r.text, r.finishReason);
    attempts.push({ ...r, problems });
    if (r.usage) console.log(`Токены: ${JSON.stringify(r.usage)}`);
    if (!problems.length) return { ok: true, text: r.text, attempts };
    console.warn(`⚠️ Попытка ${i + 1} не прошла проверку: ${problems.join('; ')}`);
  }
  return { ok: false, attempts };
}

// Настоящая причина ошибки: code, message и вложенные errors (у AggregateError message пустой).
function describeError(e, depth = 0) {
  if (e === null || e === undefined) return 'неизвестная ошибка';
  if (typeof e !== 'object') return hideSecrets(String(e));
  const parts = [];
  if (e.code) parts.push(String(e.code));
  if (e.message) parts.push(String(e.message));
  if (Array.isArray(e.errors) && depth < 3) {
    for (const inner of e.errors) parts.push('[' + describeError(inner, depth + 1) + ']');
  }
  if (!parts.length && e.name) parts.push(String(e.name));
  return hideSecrets(parts.join(' ') || 'ошибка без описания');
}

// Токен бота и URL с токеном не должны попасть в лог или уведомление.
function hideSecrets(s) {
  let out = String(s);
  if (TG_TOKEN) out = out.split(TG_TOKEN).join('[скрыто]');
  if (AI_API_KEY) out = out.split(AI_API_KEY).join('[скрыто]');
  return out.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[скрыто]');
}

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

// Уведомление Дмитрию в личку (в сухом прогоне — только в лог). Возвращает true, если ушло.
async function notifyOwner(text) {
  text = hideSecrets(text);
  if (DRY_RUN) { console.log(`[dry] уведомление в ${NOTIFY_CHAT_ID} НЕ отправлено:\n${text}`); return true; }
  try {
    const r = await apiRequest('api.telegram.org', `/bot${TG_TOKEN}/sendMessage`, { chat_id: NOTIFY_CHAT_ID, text });
    if (!r.ok) { console.error('❌ Уведомление не ушло:', hideSecrets(r.description || r.raw || '')); return false; }
    return true;
  } catch (e) { console.error('❌ Уведомление не ушло:', describeError(e)); return false; }
}

// Сообщение владельцу с полным текстом поста. Если не влезает в одно сообщение Telegram (4096),
// текст уходит отдельными сообщениями следом.
async function notifyOwnerWithPost(head, postText) {
  const full = `${head}\n\nТекст поста (для ручной отправки):\n\n${postText}`;
  if (full.length <= 4000) return notifyOwner(full);
  await notifyOwner(`${head}\n\nТекст поста — в следующих сообщениях.`);
  for (let i = 0; i < postText.length; i += 4000) await notifyOwner(postText.slice(i, i + 4000));
}

function escapeHtml(t) {
  return t.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

// Отправка сообщения в Telegram-канал
async function sendToChannel(channelId, text) {
  return apiRequest(
    'api.telegram.org',
    `/bot${TG_TOKEN}/sendMessage`,
    {
      chat_id: channelId,
      text: escapeHtml(text),
      parse_mode: 'HTML',
      disable_web_page_preview: false
    }
  );
}

// Публикация поста во все каналы из списка
// Возвращает список ошибок; пустой — всё опубликовано.
// Если соединение не установилось (запрос точно не ушёл) — повтор ТОГО ЖЕ текста, всего до SEND_CONNECT_ATTEMPTS попыток.
const SEND_CONNECT_ATTEMPTS = 3;
const SEND_RETRY_PAUSE_MS = Number(process.env.SEND_RETRY_PAUSE_MS || 5000);
async function publishToAll(text) {
  const errors = [];
  for (const channel of CHANNELS) {
    for (let attempt = 1; attempt <= SEND_CONNECT_ATTEMPTS; attempt++) {
      try {
        const result = await sendToChannel(channel, text);
        if (result.ok) {
          console.log(`✅ Опубликовано в ${channel}, message_id=${result.result && result.result.message_id}`);
        } else {
          const why = hideSecrets(result.description || result.raw || 'ответ без описания');
          console.error(`❌ Ошибка публикации в ${channel}:`, why);
          errors.push(`${channel}: ${why}`);
        }
        break;
      } catch (e) {
        const why = describeError(e);
        const notSent = !!e && typeof e === 'object' && e.requestConnected === false;
        console.error(`❌ Исключение при публикации в ${channel} (попытка ${attempt}/${SEND_CONNECT_ATTEMPTS}): ${why}`);
        if (notSent && attempt < SEND_CONNECT_ATTEMPTS) {
          console.log(`🔁 Соединение не установилось, запрос не ушёл — повтор того же текста через ${SEND_RETRY_PAUSE_MS / 1000} сек.`);
          await sleep(SEND_RETRY_PAUSE_MS);
          continue;
        }
        errors.push(notSent
          ? `${channel}: соединение не установилось после ${attempt} попыток: ${why}`
          : `${channel}: ${why}. Связь оборвалась после соединения — пост мог уйти, проверь канал @go_rehab перед повторной отправкой`);
        break;
      }
    }
  }
  return errors;
}

// ─────────── ПЯТНИЧНЫЙ ПОСТ ПО ШАГУ ───────────
let running = false;

// Один раунд. Возвращает { ok, reason, retryable }.
async function tryDeepPostOnce() {
  const { step, weekInStep } = getCurrentStep(START_DATE);
  const topic = randomFrom(step.topics);
  console.log(`Шаг ${step.number} (${step.name}), неделя ${weekInStep}, тема: ${topic.idea}`);
  try {
    const prompt = deepPostPrompt(step, weekInStep, topic);
    const res = await generateText(prompt);
    if (!res.ok) {
      const last = res.attempts[res.attempts.length - 1];
      if (DRY_RUN) res.attempts.forEach((a, i) => console.log(`--- попытка ${i + 1} (${a.problems.join('; ')}) ---\n${a.text}\n---`));
      return { ok: false, retryable: true, reason: `текст не прошёл проверку. Шаг ${step.number} (${step.name}), тема: ${topic.idea}. Причины: ${last.problems.join('; ')}` };
    }
    if (DRY_RUN) { console.log(`--- ГОТОВЫЙ ПОСТ (не опубликован) ---\n${res.text}\n---`); return { ok: true }; }
    console.log('Пост готов, первые 80 символов:', res.text.substring(0, 80) + '...');
    const errors = await publishToAll(res.text);
    // Ошибку отправки не повторяем автоматически: Telegram мог принять пост, повтор дал бы дубль.
    if (errors.length) return { ok: false, retryable: false, reason: `Telegram не принял пост: ${errors.join('; ')}`, postText: res.text };
    return { ok: true };
  } catch (e) {
    return { ok: false, retryable: true, reason: `ошибка генерации: ${e.message.slice(0, 300)}` };
  }
}

async function publishDeepPost(round = 1) {
  if (round === 1 && running) { console.warn('⚠️ Пост по шагу уже готовится — второй запуск пропущен.'); return; }
  running = true;
  console.log(`${DRY_RUN ? '▶ [dry] ' : '▶ '}Готовлю пост по шагу (раунд ${round}/${MAX_ROUNDS})...`);
  let r;
  try { r = await tryDeepPostOnce(); }
  catch (e) { r = { ok: false, retryable: true, reason: `непредвиденная ошибка: ${e.message}` }; }
  if (r.ok) { running = false; return; }
  console.error(`❌ Раунд ${round}: ${r.reason}`);
  if (r.retryable && round < MAX_ROUNDS && !DRY_RUN) {
    console.log(`🔁 Повтор через ${RETRY_DELAY_MS / 60000} мин.`);
    setTimeout(() => publishDeepPost(round + 1), RETRY_DELAY_MS);
    return;
  }
  running = false;
  const roundsNote = r.retryable
    ? ` (раунд ${round}/${MAX_ROUNDS}, повторов больше не будет)`
    : (round < MAX_ROUNDS ? ' (повторов не будет)' : ` (раунд ${round}/${MAX_ROUNDS})`);
  const head = `⚠️ Пост по шагу в @go_rehab не опубликован${roundsNote}: ${r.reason}`;
  if (r.postText) await notifyOwnerWithPost(head, r.postText);
  else await notifyOwner(head);
}

// Любая неожиданная ошибка процесса — в лог и в личку, а не тихий перезапуск.
process.on('unhandledRejection', (e) => { console.error('❌ unhandledRejection:', e); notifyOwner(`⚠️ program-posting-bot: необработанная ошибка: ${String(e && e.message || e).slice(0, 300)}`); });
process.on('uncaughtException', (e) => { console.error('❌ uncaughtException:', e); notifyOwner(`⚠️ program-posting-bot упал: ${String(e && e.message || e).slice(0, 300)}`).finally(() => process.exit(1)); });

// ─────────── РАСПИСАНИЕ ───────────
// Формат cron: "минута час день_месяца месяц день_недели"
// День недели: 0 = Вс, 1 = Пн, ..., 6 = Сб

if (DRY_RUN) {
  // Сухой прогон: сгенерировать и показать, ничего не публиковать, cron не ставить
  publishDeepPost();
} else {
  console.log('🤖 Бот "Посты по шагам" запущен');
  console.log(`📅 Дата старта программы: ${START_DATE}`);
  console.log(`🌍 Часовой пояс: ${TIMEZONE}`);
  console.log(`📡 Каналы: ${CHANNELS.join(', ')}`);
  console.log(`🧠 ИИ: VseGPT / ${AI_MODEL}`);

  const { step, weekInStep, weeksPassed } = getCurrentStep(START_DATE);
  console.log(`📍 Сейчас: Шаг ${step.number} (${step.name}), неделя ${weekInStep}/4 этого шага. Всего недель прошло: ${weeksPassed}`);

  // Пн, Ср, Пт 10:00 МСК — посты по шагу. Цитаты (n8n) выходят Вт, Чт, Сб 10:00.
  cron.schedule('0 10 * * 1,3,5', () => publishDeepPost(), { timezone: TIMEZONE });
  console.log('🕐 Расписание: Пн, Ср, Пт 10:00 МСК. Жду время публикации...');

  // ВНИМАНИЕ: --test-deep публикует НАСТОЯЩИЙ пост в канал. Для проверки — только --dry-deep.
  if (process.argv.includes('--test-deep')) publishDeepPost();
}
