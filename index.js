// Файл: index.js
// Главный файл бота. Не пугайся, разберём по кусочкам.
// Бот публикует в @go_rehab один пост по шагу в неделю.
// Расписание: Пт 10:00 МСК (cron с timezone Europe/Moscow). Других постов нет.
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
    const req = https.request(options, (res) => {
      res.setEncoding('utf8');
      let chunks = '';
      res.on('data', c => chunks += c);
      res.on('end', () => {
        try { resolve(JSON.parse(chunks)); }
        catch (e) { resolve({ raw: chunks, error: e.message }); }
      });
    });
    req.on('error', reject);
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

// Генерация с проверкой: одна перегенерация, потом сдаёмся.
async function generateText(prompt) {
  const attempts = [];
  for (let i = 0; i < 2; i++) {
    const r = await callModel(prompt);
    const problems = validateDeepPost(r.text, r.finishReason);
    attempts.push({ ...r, problems });
    if (r.usage) console.log(`Токены: ${JSON.stringify(r.usage)}`);
    if (!problems.length) return { ok: true, text: r.text, attempts };
    console.warn(`⚠️ Попытка ${i + 1} не прошла проверку: ${problems.join('; ')}`);
  }
  return { ok: false, attempts };
}

// Уведомление Дмитрию в личку (в сухом прогоне — только в лог)
async function notifyOwner(text) {
  if (DRY_RUN) { console.log(`[dry] уведомление в ${NOTIFY_CHAT_ID} НЕ отправлено:\n${text}`); return; }
  try {
    const r = await apiRequest('api.telegram.org', `/bot${TG_TOKEN}/sendMessage`, { chat_id: NOTIFY_CHAT_ID, text });
    if (!r.ok) console.error('❌ Уведомление не ушло:', r.description);
  } catch (e) { console.error('❌ Уведомление не ушло:', e.message); }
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
async function publishToAll(text) {
  for (const channel of CHANNELS) {
    try {
      const result = await sendToChannel(channel, text);
      if (result.ok) {
        console.log(`✅ Опубликовано в ${channel}`);
      } else {
        console.error(`❌ Ошибка публикации в ${channel}:`, result.description);
      }
    } catch (e) {
      console.error(`❌ Исключение при публикации в ${channel}:`, e.message);
    }
  }
}

// ─────────── ПЯТНИЧНЫЙ ПОСТ ПО ШАГУ ───────────
async function publishDeepPost() {
  console.log(DRY_RUN ? '▶ [dry] Готовлю пост по шагу (без публикации)...' : '▶ Готовлю пост по шагу...');
  const { step, weekInStep } = getCurrentStep(START_DATE);
  const topic = randomFrom(step.topics);

  console.log(`Шаг ${step.number} (${step.name}), неделя ${weekInStep}, тема: ${topic.idea}`);

  try {
    const prompt = deepPostPrompt(step, weekInStep, topic);
    const res = await generateText(prompt);
    if (!res.ok) {
      const last = res.attempts[res.attempts.length - 1];
      if (DRY_RUN) res.attempts.forEach((a, i) => console.log(`--- попытка ${i + 1} (${a.problems.join('; ')}) ---\n${a.text}\n---`));
      console.error('❌ Пост по шагу не опубликован: текст дважды не прошёл проверку.');
      await notifyOwner(`⚠️ Пятничный пост по шагу в @go_rehab не опубликован: текст дважды не прошёл проверку.\nШаг ${step.number} (${step.name}), тема: ${topic.idea}\nПричины: ${last.problems.join('; ')}`);
      return;
    }
    if (DRY_RUN) { console.log(`--- ГОТОВЫЙ ПОСТ (не опубликован) ---\n${res.text}\n---`); return; }
    console.log('Пост готов, первые 80 символов:', res.text.substring(0, 80) + '...');
    await publishToAll(res.text);
  } catch (e) {
    console.error('❌ Ошибка генерации поста по шагу:', e.message);
    await notifyOwner(`⚠️ Пятничный пост по шагу в @go_rehab не опубликован: ${e.message.slice(0, 300)}`);
  }
}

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

  // Пт в 10:00 МСК — пост по шагу (единственный пост этого бота)
  cron.schedule('0 10 * * 5', publishDeepPost, { timezone: TIMEZONE });
  console.log('🕐 Расписание: Пт 10:00 МСК. Жду время публикации...');

  // ВНИМАНИЕ: --test-deep публикует НАСТОЯЩИЙ пост в канал. Для проверки — только --dry-deep.
  if (process.argv.includes('--test-deep')) publishDeepPost();
}
