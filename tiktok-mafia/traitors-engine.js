#!/usr/bin/env node
/**
 * ПРЕДАТЕЛИ — офлайн-движок партии.
 * Node 18+, без зависимостей.
 *
 * Запуск:
 *   ANTHROPIC_API_KEY=sk-... node traitors-engine.js
 *   PROVIDER=mock node traitors-engine.js --fast     // прогнать логику без API
 *
 * Переменные окружения:
 *   PROVIDER   anthropic | openai | mock   (default: anthropic)
 *   MODEL      default: claude-haiku-5-5
 *   BASE_URL   для OpenRouter/DeepSeek и прочих OpenAI-совместимых
 *   ANTHROPIC_API_KEY / OPENAI_API_KEY
 *
 * Флаги:
 *   --fast     без пауз между репликами
 *   --seed=N   фиксированный расклад ролей (для повторяемых прогонов)
 */

'use strict';

const fs = require('fs');

// ─────────────────────────────── КОНФИГ ───────────────────────────────

const ARGS = process.argv.slice(2);
const flag = (name) => ARGS.some((a) => a === `--${name}`);
const opt = (name) => {
  const hit = ARGS.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=')[1] : null;
};

const PROVIDER = process.env.PROVIDER || 'anthropic';
const MODEL = process.env.MODEL || 'claude-haiku-5-5';
const API_KEY = process.env.ANTHROPIC_API_KEY || process.env.OPENAI_API_KEY || '';
const BASE_URL =
  process.env.BASE_URL ||
  (PROVIDER === 'anthropic' ? 'https://api.anthropic.com' : 'https://api.openai.com/v1');

const CONFIG = {
  rosterSize: 8,           // сколько персонажей из пула выходит в партию
  voteSeconds: Number(process.env.VOTE_SECONDS) || 50,
  beat: Number(process.env.BEAT_MS ?? 2800),   // пауза под карточку главы и закадровый голос // окно голосования. Меньше 45 нельзя: задержка стрима 5-10 сек
  traitorCount: 2,
  linesPerDiscussion: Number(process.env.LINES) || 6,   // сколько реплик в раунде обсуждения
  maxWords: 25,            // жёсткий лимит на реплику
  maxRounds: 12,
  pause: flag('fast') ? 0 : Number(process.env.PAUSE_MS ?? 900),  // PAUSE_MS=0 ускоряет прогон на сервере
};

// ───────────────────────────── ПЕРСОНАЖИ ─────────────────────────────

const { CAST, relationsFor } = require('./characters');

// Род берём из голоса персонажа: «женский, …» → женский род в текстах.
const female = (p) => /^женск/.test(p?.voice || '');
const g = (p, m, f) => (female(p) ? f : m);
const byName = (name) => CAST.find((c) => c.name === name);
const { recordParty, historyFor, statsFor, rotationScore, partyNumber, lastParty } = require('./history');
const { rollEvent, clearEvent } = require('./events');
const { tierByKind } = require('./gifts');
const { CITY, cityTonight, byId, placeEveryone, whoWasAt, nightKnowledge } = require('./city');
const { narrate } = require('./narrator');
const { LANG, LATIN, PACK, tr } = require('./i18n');

const RULES = `Игра «Город засыпает». В городе восемь человек. Двое из них — МАФИЯ, один — ШЕРИФ, остальные — мирные жители.
Ночью город засыпает: все расходятся по местам, а мафия убирает одного человека. Шериф этой же ночью тайно проверяет одного жителя и узнаёт, мафия он или нет.
Днём город обсуждает, кто виноват, и голосованием выгоняет одного. Мирные побеждают, если выгнали обоих мафиози. Мафия побеждает, когда её становится столько же, сколько остальных.
Каждый знает, где он был ночью и кого там видел. Кто был один — алиби у него нет.`;

// ───────────────────── ТРАНСЛЯЦИЯ И ВНЕШНИЕ ГОЛОСА ─────────────────────
// Движок ничего не знает ни про сцену, ни про TikTok. Он просто кричит,
// что произошло, и спрашивает, кого выгнали. Кто это слушает — его не касается.

let broadcast = () => {};
let voteProvider = null;

/** server.js подписывается сюда, чтобы гнать события в сцену */
function setBroadcast(fn) {
  broadcast = (ev) => { trackSpeech(ev); fn(ev); };
}

/**
 * Темп эфира по голосу. Реплика в 25 слов звучит 8–10 секунд, а модель
 * отвечает за секунду-две: без ожидания следующая реплика начиналась,
 * пока голос ещё читал прошлую, субтитры убегали вперёд, сцены рвались.
 * Движок считает, сколько займёт озвучка всего, что он отправил, и
 * перед следующей репликой, катсценой и голосованием ждёт, пока она кончится.
 */
const SPOKEN = new Set(['line', 'narrate', 'lastword', 'clue', 'interrogate', 'twist', 'teaser', 'event', 'evidence']);
let speechUntil = 0;
function speechMs(text) {
  const words = String(text || '').split(/\s+/).filter(Boolean).length;
  return Math.round(words / 2.5 * 1000) + 700;   // ~150 слов в минуту + вдох
}
function trackSpeech(ev) {
  if (ev.type === 'cutscene') {
    // озвученная съёмка: голос идёт по планам, до конца последнего
    const says = ev.says || (ev.say ? [ev.say] : []);
    if (says.some(Boolean)) speechUntil = Math.max(Date.now(), speechUntil)
      + (ev.cuts ? ev.cuts.reduce((a, x) => a + (x || 5040), 0) : speechMs(ev.say));
    return;
  }
  if (!SPOKEN.has(ev.type) || !ev.text) return;
  // браузер читает фразы по очереди: новая встаёт в хвост
  speechUntil = Math.max(Date.now(), speechUntil) + speechMs(ev.text);
}
/** Дождаться, пока голос договорит. В режиме без пауз (--fast) не ждём */
async function settle(extra = 0) {
  if (!CONFIG.pause) return;
  const left = speechUntil - Date.now() + extra;
  if (left > 0) await sleep(left);
}
/** server.js подставляет сюда реальные голоса зрителей вместо имитации */
function setVoteProvider(fn) {
  voteProvider = fn;
}

/**
 * Действия, купленные подарками. Сервер кидает их сюда в любой момент,
 * движок разбирает очередь на стыках: перед репликой, перед ночью,
 * перед изгнанием. Так донат срабатывает быстро, но не рвёт сцену посередине.
 */
const actionQueue = [];
function queueAction(a) {
  actionQueue.push(a);
}

// ссылка на идущую партию: нужна, чтобы сервер мог попросить речь посреди голосования
let currentState = null;

// ────────────────────────────── УТИЛИТЫ ──────────────────────────────

const C = {
  dim: (s) => `\x1b[2m${s}\x1b[0m`,
  bold: (s) => `\x1b[1m${s}\x1b[0m`,
  red: (s) => `\x1b[31m${s}\x1b[0m`,
  green: (s) => `\x1b[32m${s}\x1b[0m`,
  yellow: (s) => `\x1b[33m${s}\x1b[0m`,
  cyan: (s) => `\x1b[36m${s}\x1b[0m`,
  mag: (s) => `\x1b[35m${s}\x1b[0m`,
};

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Кино-вставка во весь кадр. Движок ждёт, пока она идёт: реплики и
// голосование не должны начаться поверх катсцены.
const cinema = require('./cinema');
const hooks = require('./hooks');
const story = require('./story');
const { storyFor } = require('./backstories');

/** Строка-вопрос на экране: сколько живых, сколько мафии, что за фаза.
    Новичок за секунду понимает, что происходит и что делать. */
function status(state, phase) {
  const alive = state.players.filter((p) => p.alive);
  broadcast({
    type: 'status', phase, round: state.round,
    alive: alive.length, mafia: alive.filter((p) => p.role === 'traitor').length,
  });
}
async function cutscene(reel, caption = '', sub = '', say = '') {
  const clips = reel.filter(Boolean);
  if (!clips.length) return;
  await settle();
  broadcast({ type: 'cutscene', clips: clips.map((c) => c.src), caption, sub, say });
  await sleep(Math.max(cinema.reelMs(clips), say ? speechMs(say) + 900 : 0));
}

const INITIAL_SEED = Number(opt('seed')) || Math.floor(Math.random() * 1e9);
let seed = INITIAL_SEED;
function rand() {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
}
const pick = (arr) => arr[Math.floor(rand() * arr.length)];
function shuffle(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

const transcript = [];
function say(consoleLine, mdLine) {
  console.log(consoleLine);
  if (mdLine !== null) transcript.push(mdLine === undefined ? stripAnsi(consoleLine) : mdLine);
}
const stripAnsi = (s) => s.replace(/\x1b\[[0-9;]*m/g, '');

// ──────────────────────────── ВЫЗОВ МОДЕЛИ ────────────────────────────

const usage = { calls: 0, inTokens: 0, outTokens: 0, ms: 0 };

async function callLLM(system, user, maxTokens = 200) {
  if (PROVIDER === 'mock') return mockResponse(user, system);

  const started = Date.now();
  let res, data;

  if (PROVIDER === 'anthropic') {
    res = await fetch(`${BASE_URL}/v1/messages`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-api-key': API_KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        system,
        messages: [{ role: 'user', content: user }],
        // Haiku 5.5 по умолчанию сначала «думает», и раздумья съедают
        // короткий лимит реплики. Реплика в 25 слов раздумий не требует:
        // выключаем их и ставим низкое усилие — быстрее и дешевле.
        ...(/^claude-haiku-5/.test(MODEL)
          ? { thinking: { type: 'disabled' }, output_config: { effort: 'low' } }
          : {}),
      }),
    });
    data = await res.json();
    if (data.error) throw new Error(data.error.message);
    // фильтр безопасности отклонил запрос — как ошибка: движок подставит запасной ход
    if (data.stop_reason === 'refusal') throw new Error('refusal');
    usage.inTokens += data.usage?.input_tokens || 0;
    usage.outTokens += data.usage?.output_tokens || 0;
    var text = data.content.map((b) => b.text || '').join('');
  } else {
    res = await fetch(`${BASE_URL}/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${API_KEY}` },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        messages: [
          { role: 'system', content: system },
          { role: 'user', content: user },
        ],
      }),
    });
    data = await res.json();
    if (data.error) throw new Error(data.error.message);
    usage.inTokens += data.usage?.prompt_tokens || 0;
    usage.outTokens += data.usage?.completion_tokens || 0;
    var text = data.choices[0].message.content;
  }

  usage.calls++;
  usage.ms += Date.now() - started;
  return text;
}

function parseJSON(text, fallback) {
  try {
    const clean = text.replace(/```json|```/g, '').trim();
    const start = clean.indexOf('{');
    const end = clean.lastIndexOf('}');
    return JSON.parse(clean.slice(start, end + 1));
  } catch {
    return fallback;
  }
}

// заглушка для прогона логики без API
function mockResponse(user, system = '') {
  if (user.includes('НОЧЬ')) {
    const names = user.match(/ВЕРНЫЕ В ИГРЕ: (.+)/)?.[1].split(', ') || ['Лиза'];
    return JSON.stringify({ target: pick(names), reason: 'слишком много замечает' });
  }
  // список «В ИГРЕ» — в системном промпте, без него подозреваемый всегда был мимо
  const names = (user + '\n' + system).match(/В ИГРЕ: (.+)/)?.[1].split(', ') || ['Лиза'];
  const viewer = user.match(/ЗРИТЕЛЬ @(\S+)/)?.[1];
  if (viewer) {
    return JSON.stringify({
      line: LANG === 'en'
        ? `@${viewer}, ${pick(["you really think it's me? Watch the quiet ones.", 'nice try. Ask yourself who was at the pier.', "good eye. I've been saying it all day."])}`
        : `@${viewer}, ${pick(['ты правда думаешь, что это я? Смотри на тихих.', 'хорошая попытка. Спроси, кто был у пирса.', 'верно подмечено. Я весь день об этом.'])}`,
      suspect: pick(names),
    });
  }
  return JSON.stringify({
    line: LATIN ? pick([
      "I don't like how quiet you've been all round.",
      'Yesterday you defended the one we kicked out. Explain that.',
      'Are you serious? I was asleep all night.',
      'Facts, people. Not feelings.',
      'You were alone last night. Nobody can vouch for you. Nobody.',
      "Funny how you always talk first and say nothing.",
      "I saw who was by the warehouse. I'm not saying yet.",
      "Don't look at me like that. I was at the bar, ask anyone.",
      "Every time someone gets close, you change the subject.",
      "If I were mafia, would I really be this loud? Think.",
      "That alibi is too clean. Real nights are messy.",
      "Okay, I'll say it. I don't trust you. Never did.",
      "We kicked out an innocent yesterday. Let's not do it twice.",
      "You're defending them a little too hard, aren't you?",
    ]) : pick([
      'Мне не нравится, как он молчит весь раунд.',
      'Вчера ты защищал того, кого выгнали. Объяснись.',
      'Да вы серьёзно? Я всю ночь спала.',
      'Давайте по фактам, а не по ощущениям.',
    ]),
    suspect: pick(names),
  });
}

// ───────────────────────────── ИГРОВОЙ ЦИКЛ ─────────────────────────────

function buildAgentSystem(player, state) {
  const alive = state.players.filter((p) => p.alive).map((p) => p.name);
  const partner = state.players.find(
    (p) => p.role === 'traitor' && p.name !== player.name && p.alive
  );

  const roleBlock =
    player.role === 'sheriff'
      ? `ТЫ ШЕРИФ. Результаты проверок знаешь только ты, доказать их нечем.
Откроешься слишком рано — мафия придёт за тобой следующей ночью. Промолчишь — выгонят невиновных.
Решай сам, когда и как вбросить то, что знаешь.

КАК ТЫ ИЩЕШЬ: ${player.asFaithful}`
    : player.role === 'traitor'
      ? `ТЫ МАФИЯ. Напарник: ${partner ? partner.name : 'уже выбыл, ты один'}.

ТВОЯ ШКОЛА ВРАНЬЯ: ${player.asTraitor}

Никогда не выдавай напарника — но и не защищай его заметно. Если напарника топят, а спасти нельзя — сдай его, это выглядит убедительнее всего.`
      : `ТЫ МИРНЫЙ ЖИТЕЛЬ. Кто мафия — не знаешь.

КАК ТЫ ИЩЕШЬ: ${player.asFaithful}`;

  const rel = relationsFor(player.name);
  const relBlock = rel.length ? `\nТВОИ ОТНОШЕНИЯ В ДОМЕ:\n${rel.map((r) => '- ' + r).join('\n')}\n` : '';

  // память о прошлых эфирах: роли вскрываются в конце, значит это общее знание
  const hist = historyFor(player.name, alive);
  const histBlock = hist.length
    ? `\nЧТО БЫЛО В ПРОШЛЫХ ПАРТИЯХ (все это помнят, можешь ссылаться вслух):\n${hist
        .map((r) => '- ' + r)
        .join('\n')}\n`
    : '';

  const mine = state.knowledge[player.name] || [];
  const knowBlock = mine.length
    ? `\nТЫ ЗНАЕШЬ (только ты, вслух это никто не подтвердит):\n${mine.map((k) => '- ' + k).join('\n')}\n`
    : '';

  const ev = state.event;
  let evBlock = '';
  if (ev?.id === 'note') evBlock = `\nСЕГОДНЯ: найдена записка про ${ev.target}. Автор неизвестен — возможно, это подстава.\n`;
  if (ev?.id === 'return') evBlock = `\nСЕГОДНЯ: ${ev.target} ${g(byName(ev.target), 'вернулся', 'вернулась')} в дом. ${g(byName(ev.target), 'Он выбыл', 'Она выбыла')} ночью, значит точно ${g(byName(ev.target), 'верный', 'верная')}.\n`;
  if (state.doubleBanish) evBlock += `\nСЕГОДНЯ ИЗГОНЯЮТ ДВОИХ. Ставки выше обычного.\n`;
  if (state.openVote) evBlock += `\nТЫ ОБЯЗАН назвать одно конкретное имя прямо в реплике. Уклониться нельзя.\n`;

  return `${RULES}

Ты — ${player.name}, ${player.bio}. ${player.archetype}.

КАК ТЫ ГОВОРИШЬ: ${player.speech}
ТВОЯ ПРИВЫЧКА: ${player.tic}
${relBlock}${histBlock}${knowBlock}${evBlock}
${roleBlock}

В ИГРЕ: ${alive.join(', ')}

ФОРМАТ — только JSON, без markdown:
{"line": "твоя реплика", "suspect": "имя или null"}

Жёстко:
- максимум ${player.maxWords} слов
- ${PACK ? PACK.ai : LANG === 'en'
    ? 'ОТВЕЧАЙ ТОЛЬКО ПО-АНГЛИЙСКИ: живой разговорный американский английский, как в реалити-шоу, а не как в книге. Имена пиши как есть.'
    : 'живой разговорный русский, как в реалити-шоу, а не как в книге'}
- реагируй на конкретную реплику, которая прозвучала прямо перед твоей
- не пересказывай правила, не описывай свои действия, только прямая речь
- не повторяй мысль, которую уже высказал кто-то до тебя — возражай или добавляй новое
- без мата и без угроз расправы`;
}

/**
 * Разбор очереди по требованию — сервер зовёт это каждую секунду
 * голосования. Без него купленное во время голосования ждёт следующего
 * стыка: зритель платит и десять секунд не видит ничего. Флаг не даёт
 * двум разборам наложиться, пока модель сочиняет улику.
 */
let draining = false;
async function drainNow() {
  if (draining || !currentState) return [];
  draining = true;
  try {
    return await drainActions(currentState);
  } finally {
    draining = false;
  }
}

/**
 * Последнее слово.
 * Сервер зовёт это посреди голосования, когда кто-то купил Galaxy:
 * обвиняемый получает финальную речь, и голосование стартует заново.
 * Зал ничего не теряет — он просто решает ещё раз, уже послушав человека.
 */
async function requestSpeech(name, mode = 'lastword') {
  const state = currentState;
  if (!state) return null;
  const p = state.players.find((x) => x.name === name && x.alive);
  if (!p) return null;

  const brief = mode === 'lastword'
    ? `Тебя вот-вот изгонят. Это твоё последнее слово перед голосованием.
${p.role === 'traitor'
  ? 'Ты предатель. Врать спокойно и до конца — оправдания должны звучать как у невиновного.'
  : 'Ты верный. Тебя изгоняют ни за что. Говори так, чтобы поверили.'}
Обратись к дому напрямую. Не пересказывай правила.`
    : 'Скажи реплику по ситуации.';

  const raw = await callLLM(
    buildAgentSystem(p, state),
    `${brief}\n\nЧТО ГОВОРИЛИ:\n${publicLog(state)}\n\nТвоя речь:`,
    240
  );
  const out = parseJSON(raw, null);
  if (!out || !out.line) return null;

  state.log.push(`[ПОСЛЕДНЕЕ СЛОВО] ${p.name}: ${out.line}`);
  broadcast({ type: 'lastword', name: p.name, slug: p.slug, text: out.line, voice: p.voice });
  return out.line;
}

/**
 * Объявление покупки на экране.
 * Делает это движок, а не сервер, и только когда действие реально
 * применилось. Иначе зритель видит «проверка → Лиза», платит, а лимит
 * на партию уже исчерпан и ничего не происходит: хуже, чем отказ.
 */
function announce(a) {
  broadcast({ type: 'bought', user: a.user, label: a.label, target: a.target, gift: a.gift });
}

/**
 * Отказ в действии. Молча для зрителя, но с причиной в лог:
 * по этим причинам потом и видно, что пороги стоят не там.
 */
function drop(state, a, reason) {
  state.dropped.push({ ...a, reason });
  broadcast({ type: 'dropped', kind: a.kind, user: a.user, reason });
}

/**
 * Разбор купленных действий.
 * Возвращает список того, что реально применилось — сервер покажет это на экране
 * с именем донатера. Невыполнимое (проверка второй раз, цель уже выбыла)
 * молча отбрасывается: спорить со зрителем в эфире некогда.
 */
async function drainActions(state) {
  const done = [];

  while (actionQueue.length) {
    const a = actionQueue.shift();
    const target = state.players.find((p) => p.name === a.target && p.alive);
    if (!target) { drop(state, a, 'цель уже выбыла'); continue; }

    // потолок на партию, пауза между одинаковыми, окно применения
    const tier = tierByKind(a.kind);
    if (tier) {
      const used = state.actionUse[a.kind] || { n: 0, at: 0 };
      if (tier.perParty && used.n >= tier.perParty) { drop(state, a, 'исчерпан лимит на партию'); continue; }
      if (tier.cooldownMs && Date.now() - used.at < tier.cooldownMs) { drop(state, a, 'слишком часто'); continue; }
      if (tier.maxRound && state.round > tier.maxRound) { drop(state, a, 'поздний раунд'); continue; }
      if (tier.minAlive && state.players.filter((p) => p.alive).length < tier.minAlive) {
        drop(state, a, 'в доме слишком мало людей'); continue;
      }
      state.actionUse[a.kind] = { n: used.n + 1, at: Date.now() };
    }

    switch (a.kind) {
      case 'shield':
        await cutscene([cinema.clip('act-shield')], `@${a.user}`, tr(`щит для ${target.name}: полиция стережёт дом`, 'shield for {name}: police watch the house', { name: target.name }),
          `${a.user}: ${tr(`щит для ${target.name}: полиция стережёт дом`, 'shield for {name}: police watch the house', { name: target.name })}`);
        state.shielded = target.name;
        state.log.push(`[${target.name} под защитой на эту ночь]`);
        announce(a);
        done.push({ ...a, ok: true });
        break;

      case 'speak':
        state.forcedSpeakers.push(target.name);
        announce(a);
        done.push({ ...a, ok: true });
        break;

      case 'inspect': {
        await cutscene([cinema.clip('act-inspect')], `@${a.user}`, tr(`проверка: досье на ${target.name}`, 'background check on {name}', { name: target.name }),
          `${a.user}: ${tr(`проверка: досье на ${target.name}`, 'background check on {name}', { name: target.name })}`);
        const role = target.role;
        state.log.push(`[ПРОВЕРКА: ${target.name} — ${role === 'traitor' ? 'ПРЕДАТЕЛЬ' : 'ВЕРНЫЙ'}]`);
        announce(a);
        broadcast({ type: 'inspect', name: target.name, role, user: a.user });
        done.push({ ...a, ok: true, role });
        break;
      }

      case 'evidence': {
        await cutscene([cinema.clip('act-evidence')], `@${a.user}`, tr(`подкинул улику против ${target.name}`, 'planted evidence on {name}', { name: target.name }),
          `${a.user}: ${tr(`подкинул улику против ${target.name}`, 'planted evidence on {name}', { name: target.name })}`);
        // улику придумывает модель — так она ложится в текущий разговор,
        // а не выглядит вставкой из другого эфира
        let text = tr(`Кто-то видел, как ${target.name} ночью ${female(target) ? 'выходила' : 'выходил'} из комнаты.`,
          'Someone saw {name} sneaking out last night.', { name: target.name });
        try {
          const raw = await callLLM(
            `Ты анонимный голос в доме. Придумай короткую правдоподобную улику против участника.
Опирайся на то, что уже обсуждали. Максимум 20 слов, ${PACK ? PACK.aiShort : tr('разговорный русский', 'разговорный АНГЛИЙСКИЙ — пиши только по-английски')}.
ФОРМАТ — только JSON: {"line": "текст улики"}`,
            `УЛИКА ПРОТИВ: ${target.name}\n\nЧТО ОБСУЖДАЛИ:\n${publicLog(state)}`,
            120
          );
          const out = parseJSON(raw, null);
          if (out && out.line) text = out.line;
        } catch {}
        state.log.push(`[УЛИКА против ${target.name}: ${text}]`);
        announce(a);
        broadcast({ type: 'evidence', name: target.name, text, user: a.user });
        done.push({ ...a, ok: true, text });
        break;
      }
    }
  }

  state.applied.push(...done);
  return done;
}

function publicLog(state, limit = 14) {
  return state.log.slice(-limit).join('\n') || '(разговор только начался)';
}

async function nightPhase(state) {
  if (state.skipNight) return null;

  const traitors = state.players.filter((p) => p.alive && p.role === 'traitor');
  const alive = state.players.filter((p) => p.alive);
  if (!traitors.length) return null;

  // город засыпает: все расходятся по местам
  const placement = placeEveryone(state.players, rand, state.city);
  state.placement = placement;

  // мафия выбирает жертву. Убрать можно только того, до кого дошли:
  // либо он там же, где они, либо он остался один — тогда его легко застать
  const targets = alive.filter((p) => {
    if (p.role === 'traitor') return false;
    if (p.name === state.shielded) return false;
    const withThem = traitors.some((t) => placement[t.name] === placement[p.name]);
    const alone = whoWasAt(placement, placement[p.name], [p.name]).length === 0;
    return withThem || alone;
  });
  if (!targets.length) return null;   // до всех не дотянулись — ночь пустая

  const system = `${RULES}

Ты — мафия: ${traitors.map((t) => t.name).join(' и ')}.
Ночью вы убираете одного. Логика: убирать тех, кто ближе всех подобрался к правде,
кому больше всех верят, или того, кто мог вас видеть.

ФОРМАТ — только JSON: {"target": "имя", "reason": "почему, одно предложение"}`;

  const user = `НОЧЬ ${state.round}.
ГДЕ ВЫ: ${traitors.map((t) => `${t.name} — ${byId(placement[t.name]).name}`).join('; ')}
ДО КОГО ДОТЯНУЛИСЬ: ${targets.map((p) => `${p.name} (${byId(placement[p.name]).name})`).join(', ')}
ЧТО ГОВОРИЛИ ДНЁМ:
${publicLog(state)}`;

  const raw = await callLLM(system, user, 160);
  const out = parseJSON(raw, { target: pick(targets).name, reason: '—' });
  const victim = state.players.find((p) => p.name === out.target && targets.includes(p)) || pick(targets);

  victim.alive = false;
  victim.outBy = 'night';
  victim.where = placement[victim.name];
  state.nightKills.push({ victim: victim.name, traitors: traitors.map((t) => t.name) });

  // что каждый узнал за ночь: где был и кого видел
  const known = nightKnowledge(placement);
  for (const p of state.players) {
    if (!p.alive) continue;
    state.knowledge[p.name] = [known[p.name]];
  }

  // свидетели: кто был там же, где всё случилось
  const witnesses = whoWasAt(placement, placement[victim.name], [victim.name])
    .filter((n) => state.players.find((p) => p.name === n && p.alive));
  for (const w of witnesses) {
    state.knowledge[w].push(
      `Ты ${g(byName(w), 'был', 'была')} там же, где ночью убрали ${victim.name}. Говорить об этом или молчать — решай сам.`
    );
  }

  await sheriffCheck(state);

  story.recordNight(state, {
    round: state.round, placement: { ...placement }, victim: victim.name, female: female(victim),
    where: byId(placement[victim.name]).name, whereId: placement[victim.name],
    killers: traitors.map((t) => t.name),
  });

  return {
    victim, reason: out.reason, witnesses,
    where: byId(placement[victim.name]).name,
    whereId: placement[victim.name],
  };
}

/**
 * Шериф проверяет одного за ночь и узнаёт правду — но только для себя.
 * В этом вся его драма: знание есть, а доказать нечем, и стоит открыть рот,
 * как мафия придёт за ним следующей ночью. Платная проверка от зрителей
 * устроена наоборот — она публичная и спорить с ней нельзя.
 */
async function sheriffCheck(state) {
  const sheriff = state.players.find((p) => p.alive && p.role === 'sheriff');
  if (!sheriff) return;

  const pool = state.players.filter((p) => p.alive && p !== sheriff && !state.checked[p.name]);
  if (!pool.length) return;

  let target = pick(pool);
  try {
    const raw = await callLLM(
      `Ты шериф в игре «Город засыпает». Ночью проверяешь одного жителя и узнаёшь, мафия он или нет.
Выбирай того, кто вызывает больше вопросов по разговорам.
ФОРМАТ — только JSON: {"target": "имя"}`,
      `Можно проверить: ${pool.map((p) => p.name).join(', ')}
Уже проверял: ${Object.entries(state.checked).map(([n, r]) => `${n} — ${r}`).join('; ') || 'никого'}
ЧТО ГОВОРИЛИ ДНЁМ:
${publicLog(state)}`,
      100
    );
    const out = parseJSON(raw, null);
    const picked = pool.find((p) => p.name === (out && out.target));
    if (picked) target = picked;
  } catch {}

  const verdict = target.role === 'traitor' ? 'МАФИЯ' : 'не мафия';
  state.checked[target.name] = verdict;
  state.knowledge[sheriff.name] = state.knowledge[sheriff.name] || [];
  state.knowledge[sheriff.name].push(`Ты ${g(sheriff, 'проверил', 'проверила')} ${target.name}: ${verdict}.`);
  // Имя проверенного в эфир НЕ уходит: это знание шерифа, а не зрителей.
  // Показываем только сам факт, что проверка была — этого хватает для нерва.
  broadcast({ type: 'sheriff' });
}

/**
 * Кто берёт слово.
 * Не просто шафл: у каждого свой вес, обвинённый получает право ответа,
 * подряд никто не говорит дважды. Из этого рождается ритм эфира —
 * Давид тараторит, Лиза за партию скажет три фразы, и они будут весомыми.
 */
function pickSpeakers(state, count) {
  const alive = state.players.filter((p) => p.alive);
  const out = [];
  let last = null;

  for (let i = 0; i < count; i++) {
    const pool = alive.filter((p) => p !== last);
    const weights = pool.map((p) => ({
      p,
      w: p.weight / (1 + out.filter((x) => x === p).length * 1.2) + rand() * 0.3,
    }));
    const chosen = weights.reduce((a, b) => (b.w > a.w ? b : a)).p;
    out.push(chosen);
    last = chosen;
  }
  return out;
}

async function discussionPhase(state) {
  const alive = state.players.filter((p) => p.alive);
  const suspicions = {};

  const speakers = pickSpeakers(state, Math.min(CONFIG.linesPerDiscussion, alive.length * 2));

  for (let i = 0; i < speakers.length; i++) {
    let sp = speakers[i];

    // купленное «дать слово» — вне очереди
    const actions = await drainActions(state);
    broadcast({ type: 'actions', actions });
    if (state.forcedSpeakers.length) {
      const forced = state.forcedSpeakers.shift();
      const fp = alive.find((p) => p.name === forced && p.alive);
      if (fp) sp = fp;
    }

    // право ответа: если тебя только что обвинили — отвечаешь вне очереди
    const lastLine = state.log[state.log.length - 1] || '';
    const accused = alive.find((p) => p.name !== sp.name && lastLine.includes(p.name) && !lastLine.startsWith(p.name));
    if (accused && rand() < 0.45) sp = accused;

    const system = buildAgentSystem(sp, state);
    // крючок: персонаж отвечает конкретному зрителю по нику. Не чаще
    // раза в две реплики — иначе персонажи перестанут спорить друг с другом
    const viewer = i % 2 === 1 ? hooks.viewerFor(sp.name, alive.map((p) => p.name)) : null;
    const user = `ДЕНЬ ${state.round}. Обсуждение.

ЧТО УЖЕ СКАЗАЛИ:
${publicLog(state)}
${viewer ? `
ЗРИТЕЛЬ @${viewer.user} написал в чат: «${viewer.text}»
Ответь ему прямо, начни реплику с @${viewer.user}. Оставайся в роли.
` : ''}
Твоя реплика сейчас:`;

    let out;
    try {
      out = parseJSON(await callLLM(system, user, 200), null);
    } catch (e) {
      say(C.red(`  [ошибка API: ${e.message}]`), null);
      continue;
    }
    if (!out || !out.line) continue;

    await settle(300);   // прошлая реплика договорена — только тогда новая
    state.log.push(`${sp.name}: ${out.line}`);
    // suspect нужен сцене для склейки на реакцию того, на кого показали
    const suspect = out.suspect && alive.some((p) => p.name === out.suspect && p.name !== sp.name) ? out.suspect : null;
    broadcast({ type: 'line', name: sp.name, slug: sp.slug, text: out.line, voice: sp.voice, suspect,
      viewer: viewer && out.line.includes('@' + viewer.user) ? viewer.user : null });
    say(`  ${C.bold(sp.name)}: ${out.line}`, `**${sp.name}:** ${out.line}`);

    if (out.suspect && alive.some((p) => p.name === out.suspect && p.name !== sp.name)) {
      suspicions[out.suspect] = (suspicions[out.suspect] || 0) + 1;
      state.accusations.push({ from: sp.name, to: out.suspect, round: state.round });
    }
    if (CONFIG.pause) await sleep(CONFIG.pause);
  }
  return suspicions;
}

/** Время на подписи «камеры»: ночь идёт вперёд по минутам */
function stamp(round, step) {
  let m = 23 * 60 + 14 + ((round * 13) % 30) + step * 7;
  m %= 24 * 60;
  const h = Math.floor(m / 60), mm = String(m % 60).padStart(2, '0');
  if (LANG !== 'en') return `${String(h).padStart(2, '0')}:${mm}`;
  return `${h % 12 || 12}:${mm} ${h < 12 ? 'AM' : 'PM'}`;
}

/**
 * Ночь как запись городских камер. Несколько героев — куда пошли и с кем,
 * потом жертва, шаги следом и само убийство, где видна только тень
 * убийцы. Каждый кадр подписан: время, место, что происходит. Всё правда:
 * подписи берутся из настоящего расселения, по ним можно вести следствие.
 */
function nightFootage(state, night) {
  const P = state.placement || {};
  const victim = night && night.victim;
  const alive = state.players.filter((p) => p.alive && p !== victim);
  const seen = shuffle(alive).slice(0, victim ? 3 : 4);
  const segs = [];
  let step = 0;
  const withWhom = (p) => whoWasAt(P, P[p.name], [p.name]);
  for (const p of seen) {
    const c = cinema.walk(p.slug);
    if (!c) continue;
    const others = withWhom(p);
    segs.push({ c, cut: 2800,
      cap: others.length
        ? tr(`${p.name} — у места «${byId(P[p.name]).name}». Рядом: ${others.join(', ')}`, '{name} at {place}. Also there: {others}',
          { name: p.name, place: byId(P[p.name]).name, others: others.join(', ') })
        : tr(`${p.name} — у места «${byId(P[p.name]).name}». ${g(p, 'Один', 'Одна')}`, '{name} at {place}. Alone',
          { name: p.name, place: byId(P[p.name]).name }),
      sub: `${stamp(state.round, step++)} · ${tr('камера', 'camera')} ${10 + ((step * 7) % 80)}` });
  }
  if (victim) {
    const w = cinema.walk(victim.slug);
    const place = byId(night.whereId).name;
    if (w) segs.push({ c: w, cut: 0,
      cap: tr(`${victim.name} идёт к месту «${place}»`, '{name} heads to {place}', { name: victim.name, place }),
      sub: `${stamp(state.round, step++)} · ${place}` });
    const a = cinema.approach();
    if (a) segs.push({ c: a, cut: 4000, cap: tr('Кто-то идёт следом', 'Someone is following'), sub: `${stamp(state.round, step++)} · ${place}` });
    const m = cinema.murderFor(night.whereId);
    if (m) segs.push({ c: m, cut: 0, cap: tr('Тень убийцы', "The killer's shadow"), sub: `${stamp(state.round, step++)} · ${place}` });
  } else {
    const a = cinema.approach();
    if (a) segs.push({ c: a, cut: 0, cap: tr('Кто-то бродит по городу. Но до двери не дошёл', 'Someone is out there. But never reached a door'), sub: stamp(state.round, step++) });
  }
  return segs;
}
/** Разгадка видеорядом: каждая ночь заново, но теперь с именами мафии */
function truthFootage(state) {
  const segs = [];
  const bySlug = (name) => state.players.find((p) => p.name === name);
  for (const n of state.nightLog || []) {
    if (!n.victim) continue;
    const k = bySlug(n.killers[0]);
    const v = bySlug(n.victim);
    const night = `${tr('НОЧЬ', 'NIGHT')} ${roman(n.round)}`;
    const kw = k && cinema.walk(k.slug);
    if (kw) segs.push({ c: kw, cut: 3800,
      cap: tr(`${k.name} — мафия. Выходит в ночь от места «${byId(n.placement[k.name]).name}»`, '{name} is the mafia. Slips out from {place}',
        { name: k.name, place: byId(n.placement[k.name]).name }),
      sub: `${night} · ${stamp(n.round, 1)}` });
    const vw = v && cinema.walk(v.slug);
    if (vw) segs.push({ c: vw, cut: 3400,
      cap: tr(`${v.name} не знает, что за ${g(v, 'ним', 'ней')} идут`, '{name} has no idea someone is following', { name: v.name }),
      sub: `${night} · ${stamp(n.round, 2)} · ${n.where}` });
    const m = cinema.murderFor(n.whereId);
    if (m) segs.push({ c: m, cut: 0,
      cap: tr(`${n.where}: ${n.killers.join(' и ')} — вот чья это тень`, '{place}: that shadow was {killers}',
        { place: n.where, killers: n.killers.join(tr(' и ', ' and ')) }),
      sub: `${night} · ${stamp(n.round, 3)}` });
  }
  return segs;
}
/* Съёмка озвучена: каждую подпись читает рассказчик (say — если читать надо
   не ровно то, что написано). План держится, пока фраза не договорена. */
function voiced(segs) {
  for (const x of segs) {
    const text = x.say ?? x.cap;
    if (text) x.cut = Math.max(x.cut || x.c.ms, speechMs(text) + 200);
  }
  return segs;
}
function footageMs(segs) { return segs.reduce((s, x) => s + (x.cut || x.c.ms), 0) + 700; }
function footageEvent(segs) {
  return { type: 'cutscene', clips: segs.map((x) => x.c.src), cuts: segs.map((x) => x.cut || 0),
    captions: segs.map((x) => x.cap), subs: segs.map((x) => x.sub), says: segs.map((x) => x.say ?? x.cap ?? '') };
}

/**
 * Допрос в участке. Утром детектив спрашивает каждого живого, где он был
 * ночью. Ответы уходят в общий лог — днём персонажи спорят уже о них,
 * и ложь мафии можно поймать уликой или свидетелем.
 */
async function interrogate(state) {
  const alive = state.players.filter((p) => p.alive);
  if (!state.placement || !alive.length) return;
  const answers = [];
  for (const p of alive) {
    const placeId = state.placement[p.name];
    const placeName = byId(placeId).name;
    const saw = whoWasAt(state.placement, placeId, [p.name]).filter((n) => alive.some((x) => x.name === n));
    let line;
    if (PROVIDER === 'mock') line = story.mockAlibi(p, placeName, saw);
    else {
      try {
        const { system, user } = story.interrogation(p, state, placeName, saw);
        line = parseJSON(await callLLM(system, user, 120), {}).line;
      } catch {}
    }
    if (!line) continue;
    answers.push(`${p.name}: ${line}`);
    await settle(200);
    broadcast({ type: 'interrogate', name: p.name, slug: p.slug, voice: p.voice, text: line,
      question: tr('Где вы были этой ночью?', 'Where were you last night?') });
  }
  await settle(600);
  broadcast({ type: 'interrogate_end' });
  if (answers.length) state.log.push(`[ДОПРОС] ${answers.join(' | ')}`);
}

/** Комната допросов: видео держится последним кадром, пока идут карточки */
async function interrogationRoom(state) {
  await settle();
  const room = cinema.clip('final-interrog');
  if (!room) return;
  broadcast({ type: 'cutscene', clips: [room.src], hold: true,
    caption: tr('Полиция допрашивает всех', 'The police question everyone'),
    sub: `08:${String(10 + state.round * 3).padStart(2, '0')} · ${tr('полицейский участок', 'police station')}` });
  broadcast({ type: 'chapter', title: tr('ДОПРОС', 'INTERROGATION'), sub: '' });
  await sleep(1800);
}

/** Поворот утра: блокнот шерифа, перехваченный звонок или свидетель */
async function plotTwist(state, night) {
  if (rand() > 0.75) return;
  const t = story.twist(state, night, { pick, byId, clock: narrate.clock(state.round), g });
  if (!t) return;
  await settle();
  const c = cinema.clip(t.clip);
  if (c) broadcast({ type: 'cutscene', clips: [c.src], caption: '', sub: '' });
  broadcast({ type: 'twist', title: t.title, text: t.text });   // сцена читает его сама
  state.log.push(`[${t.title}: ${t.text}]`);
  await sleep(Math.max(c ? c.ms : 0, 4500));
  await settle();
}

/**
 * Голосование.
 * Если подключён внешний источник (сцена + TikTok) — ждём реальные голоса.
 * Если нет — имитируем по обвинениям персонажей, чтобы отлаживать без эфира.
 */
async function runVote(state, suspicions) {
  const alive = state.players.filter((p) => p.alive);

  if (voteProvider) {
    const tally = await voteProvider(alive.map((p) => p.name), CONFIG.voteSeconds);
    const weights = alive.map((p) => ({ p, w: (tally[p.name] || 0) + 0.001 }));
    const total = weights.reduce((s, x) => s + x.w, 0);
    const target = weights.reduce((a, b) => (b.w > a.w ? b : a)).p;
    return { target, weights, total };
  }

  const weights = alive.map((p) => ({
    p,
    w: 1 + 3 * (suspicions[p.name] || 0) + rand() * 1.5,
  }));
  const total = weights.reduce((s, x) => s + x.w, 0);
  const target = weights.reduce((a, b) => (b.w > a.w ? b : a)).p;
  return { target, weights, total };
}

/** Состав партии: 8 из пула в 14. Приоритет тем, кто давно не играл. */
function pickRoster(size) {
  const scored = CAST.map((c) => ({ c, s: rotationScore(c.name) + rand() * 2.5 }));
  scored.sort((a, b) => b.s - a.s);
  return shuffle(scored.slice(0, size).map((x) => x.c));
}

async function runGame() {
  const roster = pickRoster(CONFIG.rosterSize);
  const roles = shuffle(roster.map((_, i) =>
    i < CONFIG.traitorCount ? 'traitor' : i === CONFIG.traitorCount ? 'sheriff' : 'faithful'));
  const state = {
    round: 0,
    log: [],
    accusations: [],
    nightKills: [],
    event: null,
    shielded: null,
    skipNight: false,
    doubleBanish: false,
    openVote: false,
    forcedSpeakers: [],
    knowledge: {},     // что каждый узнал ночью: где был, кого видел, кого проверил
    checked: {},       // кого уже проверял шериф
    placement: {},
    actionUse: {},     // сколько раз купили каждое действие за партию
    applied: [],       // что сработало
    dropped: [],       // что отклонили и почему
    players: roster.map((c, i) => ({ ...c, role: roles[i], alive: true })),
    city: cityTonight(roster, rand),   // какие места города открыты в эту партию
    verdicts: [],      // решения зала по порядку — из них пишется финал
  };

  say(C.mag('\n╔══════════════════════════════════════╗'));
  say(C.mag(`║   Г О Р О Д   З А С Ы П А Е Т  #${String(partyNumber() + 1).padEnd(4)}║`));
  say(C.mag('╚══════════════════════════════════════╝'));
  say(C.dim(`seed=${INITIAL_SEED}  provider=${PROVIDER}  model=${MODEL}`), null);
  say('');
  currentState = state;
  hooks.newParty();

  broadcast({
    type: 'titles',
    lang: LANG,          // сцена переключает надписи и голоса под язык эфира
    no: partyNumber() + 1,
    cast: state.players.map((p) => ({ name: p.name, slug: p.slug, bio: p.bio })),
  });

  // город с воздуха под открывающие титры: первая картинка эфира — яркая.
  // После titles: титры гасят прошлую катсцену, а эту должны накрыть сверху.
  const opening = cinema.openingReel().filter(Boolean);
  if (opening.length) broadcast({ type: 'cutscene', clips: opening.map((c) => c.src), caption: '', sub: '' });

  broadcast({
    type: 'party',
    lang: LANG,          // сцена переключает надписи и голоса под язык эфира
    no: partyNumber() + 1,
    players: state.players.map((p) => ({ name: p.name, slug: p.slug, bio: p.bio, voice: p.voice })),
  });
  // Открытие — видео целиком: титры поверх пролёта, затем «Ранее в Городе»
  // голосом поверх улицы. Ни чёрных карточек, ни статичных перебивок.
  const openMs = opening.length ? cinema.reelMs(opening) : 0;
  await sleep(Math.min(CONFIG.beat * 2.5, openMs || Infinity));

  // «Ранее в Городе»: чем кончилась прошлая серия и что решил тогда зал
  const recap = narrate.previously(lastParty());
  if (openMs) await sleep(Math.max(0, openMs - CONFIG.beat * 2.5));
  if (recap) {
    // пересказ — поверх кадров прошлых ночей, нарезка по длине голоса
    const b = cinema.broll('recap', speechMs(recap) + 600);
    if (b) broadcast({ type: 'cutscene', clips: b.clips.map((c) => c.src), cuts: b.cuts,
      caption: tr('РАНЕЕ', 'PREVIOUSLY'), sub: tr(`серия ${partyNumber()}`, 'episode {n}', { n: partyNumber() }) });
    else broadcast({ type: 'chapter', title: tr('РАНЕЕ', 'PREVIOUSLY'), sub: tr(`серия ${partyNumber()}`, 'episode {n}', { n: partyNumber() }) });
    broadcast({ type: 'narrate', text: recap });
    say(C.dim(recap), `_${recap}_`);
    if (b) await sleep(b.ms);
  }
  await settle();

  // Город: обычная жизнь мест, где потом всё случится. Зритель понимает,
  // где он, до того как здесь начнут умирать.
  const life = cinema.cityLife();
  if (life.length) {
    const segs = voiced(life.map((c, i) => ({ c, cut: 3600, cap: c.cap, sub: tr('город', 'the city'),
      say: i ? c.cap : `${tr('Приморский город. Солнце, пальмы и люди, у каждого из которых есть тайна.',
        'A seaside city. Sun, palms, and people who each have a secret.')} ${c.cap}` })));
    broadcast(footageEvent(segs));
    await sleep(footageMs(segs));
  }

  // Знакомство: каждый герой на видео, имя, кто он и что скрывает —
  // рассказчик читает предысторию. Зритель знает всех до первого убийства.
  const intro = cinema.introReel(state.players).filter(Boolean);
  if (intro.length) {
    const cuts = intro.map((c) => { const pl = state.players.find((p) => p.name === c.name); return Math.max(4800, speechMs(storyFor(pl.slug)) + 400); });
    broadcast({ type: 'cutscene', clips: intro.map((c) => c.src), cuts,
      captions: intro.map((c) => c.name), subs: intro.map((c) => c.bio || '') });
    for (let k = 0; k < intro.length; k++) {
      const pl = state.players.find((p) => p.name === intro[k].name);
      const text = storyFor(pl.slug);
      if (text) broadcast({ type: 'narrate', text, quiet: true });
      await sleep(cuts[k]);
    }
    speechUntil = Date.now();   // голос шёл ровно по нарезке, ждать нечего
  }

  // Устанавливающая сцена из статичных мест — только если видео нет.
  // Город уже показан пролётом, второй раз картинками он не нужен.
  if (!openMs) broadcast({
    type: 'montage',
    clock: narrate.clock(1),
    hold: 2400,
    places: [
      { id: CITY.id, name: CITY.name, figures: 0 },
      ...shuffle(state.city).slice(0, 3).map((id) => ({ id, name: byId(id).name, figures: 1 })),
    ],
  });
  if (!openMs) await sleep(2400 * 4 + 600);

  say(C.dim('Расклад (зрителям не показывается):'), '_Расклад:_');
  for (const p of state.players) {
    const tag = p.role === 'traitor' ? C.red('МАФИЯ')
      : p.role === 'sheriff' ? C.cyan('ШЕРИФ') : C.dim('мирный');
    const st = statsFor(p.name);
    const streak = st && st.traitorStreak >= 1 && p.role === 'traitor' ? C.dim(` (предатель ${st.traitorStreak + 1}-ю партию подряд)`) : '';
    say(`  ${p.name.padEnd(8)} ${tag}${streak}`, `- ${p.name} — ${p.role === 'traitor' ? '**МАФИЯ**' : p.role === 'sheriff' ? '**ШЕРИФ**' : 'мирный'}`);
  }

  let winner = null;

  while (state.round < CONFIG.maxRounds) {
    state.round++;
    clearEvent(state);

    // ── СОБЫТИЕ ──
    const ev = rollEvent(state, { rand, pick });
    if (ev) {
      broadcast({ type: 'event', title: ev.title, text: ev.text });
      say(C.mag(`\n▸ ${ev.title}`), `\n> **${ev.title}** — ${ev.text}`);
      say(`  ${ev.text}`, null);
      state.log.push(`[${ev.title}: ${ev.text}]`);
      if (CONFIG.pause) await sleep(CONFIG.pause);
    }

    // ── НОЧЬ ──
    if (state.round > 1) {
      await drainActions(state);   // щит должен успеть до выбора жертвы
      // Ночь — отдельная сцена, а не мгновение: карточке главы и закадровому
      // голосу надо дать отзвучать, иначе всё слипается в одну секунду.
      await settle();
      // крючок: зал гадает, кто не доживёт до утра
      hooks.openPrediction();
      status(state, 'night');
      broadcast({
        type: 'phase', phase: 'night', round: state.round,
        title: tr('ГОРОД ЗАСЫПАЕТ', 'THE CITY SLEEPS'),
        rain: state.round % 2 === 0,   // погода меняется от ночи к ночи
      });
      // пока город гаснет, мафия выбирает жертву
      const night = await nightPhase(state);
      const nightReel = nightFootage(state, night);

      // Ночь — сразу съёмка камер. Рассказчик открывает ночь первой фразой
      // первого плана, дальше читает подписи камер — один голос, без наложений
      if (nightReel.length) {
        nightReel[0].say = `${narrate.nightOpen(state.round)} ${nightReel[0].cap || ''}`.trim();
        voiced(nightReel);
        broadcast(footageEvent(nightReel));
        broadcast({ type: 'chapter', title: `${tr('НОЧЬ', 'NIGHT')} ${roman(state.round)}`, sub: narrate.clock(state.round) });
        await sleep(footageMs(nightReel));
      }
      const occupied = [...new Set(Object.values(state.placement))];
      // перебивка по городу картинками — только если видео нет
      if (!nightReel.length) broadcast({
        type: 'montage',
        clock: narrate.clock(state.round),
        hold: 2600,
        // число силуэтов — реальное число людей в месте. Кто именно, не говорим:
        // зритель видит, что место обитаемо, и не получает расклада
        places: shuffle(occupied).slice(0, 3).map((id) => ({
          id, name: byId(id).name,
          figures: whoWasAt(state.placement, id).length,
        })),
      });
      if (!nightReel.length) await sleep(2600 * 3 + 600);
      say(C.cyan(`\n───── НОЧЬ ${state.round} ─────`), `\n### Ночь ${state.round}`);
      if (night) {
        state.log.push(`[Ночью не стало ${night.victim.name}. Нашли здесь: ${night.where}]`);
        broadcast({
          type: 'out', name: night.victim.name, role: night.victim.role,
          by: 'night', where: night.where,
        });
        // голос рассказчика идёт поверх утренней катсцены: полиция, лента, простыня
        const morningText = narrate.morning(state.round, night.victim.name,
          (night.victim.voice || '').startsWith('женский'));
        const reel = cinema.morningReel().filter(Boolean);
        if (reel.length) {
          broadcast({ type: 'cutscene', clips: reel.map((c) => c.src), caption: night.where, sub: narrate.clock(state.round) });
          broadcast({ type: 'chapter', title: tr('УТРО', 'MORNING'), sub: '' });
          await sleep(1200);
          broadcast({ type: 'narrate', text: morningText });
          await sleep(cinema.reelMs(reel) - 1200);
        } else {
          broadcast({ type: 'chapter', title: tr('УТРО', 'MORNING'), sub: '' });
          await sleep(CONFIG.beat);
          broadcast({ type: 'narrate', text: morningText });
          await sleep(CONFIG.beat * 1.5);
        }
        // утро в участке: видео комнаты допросов, поверх — предсказание и улика
        await interrogationRoom(state);
        // крючок: сколько зала угадало жертву
        const guess = hooks.closePrediction(night.victim.name);
        if (guess) {
          broadcast({ type: 'prediction', victim: night.victim.name, ...guess });
          await sleep(CONFIG.beat * 1.2);
        }
        // крючок: правдивая улика — где ночью был кто-то из мафии
        const mafiaNow = state.players.filter((p) => p.alive && p.role === 'traitor');
        if (mafiaNow.length && state.placement) {
          const t = pick(mafiaNow);
          const place = byId(state.placement[t.name]);
          if (place && state.placement[t.name] !== night.whereId) {
            const hour = narrate.clock(state.round);
            const text = hooks.clue(place.name, hour);
            state.log.push(`[УЛИКА: ${text}]`);
            broadcast({ type: 'clue', title: tr('УЛИКА', 'CLUE'), text });
            await sleep(CONFIG.beat * 1.8);
          }
        }
        await interrogate(state);
        await plotTwist(state, night);
        status(state, 'day');
        say(`  ${C.bold(night.victim.name)} — ${night.where}. ${C.green(night.victim.role === 'sheriff' ? g(night.victim, 'Он был ШЕРИФОМ.', 'Она была ШЕРИФОМ.') : g(night.victim, 'Мирный житель.', 'Мирная жительница.'))}`,
            `**${night.victim.name}** ${g(night.victim, 'не пережил', 'не пережила')} ночь. ${night.where}. _(${night.reason})_`);
        if (night.witnesses.length) {
          say(C.dim(`  там же были: ${night.witnesses.join(', ')}`), null);
        }
      } else {
        hooks.closePrediction(null);
      }
      if (!night && state.skipNight) {
        broadcast({ type: 'chapter', title: tr('УТРО', 'MORNING'), sub: '' });
        await sleep(CONFIG.beat);
        broadcast({ type: 'narrate', text: narrate.quiet(state.round) });
        await sleep(CONFIG.beat * 1.5);
        say(C.green('  Этой ночью никто не выбыл.'), '_Ночь прошла без потерь._');
      }
      if (checkWin(state)) { winner = checkWin(state); break; }
      if (CONFIG.pause) await sleep(CONFIG.pause);
    }

    // ── ОБСУЖДЕНИЕ ──
    if (state.round > 1) {
      broadcast({ type: 'chapter', title: `${tr('ДЕНЬ', 'DAY')} ${roman(state.round)}`, sub: '' });
      await sleep(CONFIG.beat);
    }
    broadcast({ type: 'phase', phase: 'day', round: state.round });
    status(state, 'day');
    // крючок: открытая петля — ответ обещан после голосования.
    // Звучит над дневным городом, а не над доской
    {
      const loop = hooks.openLoop(state.round);
      const b = cinema.broll('day', Math.max(CONFIG.beat * 1.4, speechMs(loop) + 300));
      if (b) broadcast({ type: 'cutscene', clips: b.clips.map((c) => c.src), cuts: b.cuts });
      broadcast({ type: 'narrate', text: loop });
      await sleep(b ? b.ms : CONFIG.beat * 1.4);
    }
    say(C.yellow(`\n───── ДЕНЬ ${state.round}. Обсуждение ─────`), `\n### День ${state.round}`);
    const suspicions = await discussionPhase(state);

    // ── ГОЛОСОВАНИЕ ──
    say(C.yellow('\n───── ГОЛОСОВАНИЕ ЗРИТЕЛЕЙ ─────'), '\n**Голосование:**');
    broadcast({ type: 'narrate', text: narrate.vote(state.round) });
    hooks.resetBallots();
    status(state, 'vote');
    await settle(400);   // окно голоса открывается, когда рассказчик договорил
    const { target, weights, total } = await runVote(state, suspicions);
    for (const { p, w } of weights.sort((a, b) => b.w - a.w)) {
      const pct = Math.round((w / total) * 100);
      say(`  ${p.name.padEnd(8)} ${'█'.repeat(Math.max(1, Math.round(pct / 3)))} ${pct}%`,
          `- ${p.name} — ${pct}%`);
    }

    await drainActions(state);

    const victim = target;
    const banished = [victim];
    if (state.doubleBanish) {
      const second = weights
        .filter((x) => x.p !== victim && x.p.alive)
        .sort((a, b) => b.w - a.w)[0];
      if (second) banished.push(second.p);
    }

    if (CONFIG.pause) await sleep(CONFIG.pause * 2);
    say('');
    for (const b of banished) {
      b.alive = false;
      b.outBy = 'vote';
      const bw = weights.find((x) => x.p === b);
      state.verdicts.push({ round: state.round, name: b.name, role: b.role, female: female(b),
        pct: bw ? Math.round((bw.w / total) * 100) : 0 });
      const wasTraitor = b.role === 'traitor';
      const roleWord = wasTraitor ? 'МАФИЕЙ' : b.role === 'sheriff' ? 'ШЕРИФОМ' : g(b, 'мирным', 'мирной');
      const was = g(b, 'Он был', 'Она была');
      state.log.push(`[${g(b, 'Изгнан', 'Изгнана')} ${b.name}. ${was} ${roleWord}]`);
      broadcast({ type: 'out', name: b.name, role: b.role, by: 'vote' });
      say(`  ${g(b, 'Изгнан', 'Изгнана')}: ${C.bold(b.name)}`, `**${g(b, 'Изгнан', 'Изгнана')}: ${b.name}**`);
      say(wasTraitor ? C.red('  ЭТО БЫЛА МАФИЯ.') : C.green(`  ${was} ${roleWord}.`),
          wasTraitor ? '> ЭТО БЫЛА МАФИЯ.' : `> ${was} ${roleWord}.`);
      if (CONFIG.pause) await sleep(CONFIG.pause);
      // вскрытие роли отыгрывает, потом катсцена: наручники или уход из города
      // доска детективов: кто голосовал за настоящую мафию
      const board = hooks.scoreBallots(b.name, wasTraitor);
      if (cinema.ON) {
        await sleep(7800);   // вскрытие с паузой «Он был…» отыгрывает
        await cutscene(cinema.banishReel(b), b.name,
          wasTraitor ? tr('мафия за решёткой', 'mafia behind bars') : tr('уходит из города', 'leaves the city'));
      }
      if (board && board.length && wasTraitor) {
        broadcast({ type: 'detectives', top: board });
        await sleep(CONFIG.beat * 1.5);
      }
      status(state, 'day');
    }

    winner = checkWin(state);
    if (winner) break;
  }

  // ── ФИНАЛ ──
  say(C.mag('\n╔══════════════════════════════════════╗'));
  say(winner === 'faithful'
    ? C.green('   ПОБЕДА ГОРОДА — мафия вычислена')
    : C.red('   ПОБЕДА МАФИИ'),
    `\n## ${winner === 'faithful' ? 'Победа города' : 'Победа мафии'}`);
  say(C.mag('╚══════════════════════════════════════╝'));

  say('\nИтог:', '\n**Итог:**');
  for (const p of state.players) {
    const status = p.alive ? 'остался' : p.outBy === 'night' ? 'ночь' : 'изгнан';
    const rw = p.role === 'traitor' ? 'МАФИЯ' : p.role === 'sheriff' ? 'ШЕРИФ' : 'мирный';
    say(`  ${p.name.padEnd(8)} ${rw.padEnd(10)} ${status}`, `- ${p.name} — ${rw} — ${status}`);
  }

  // ── ТЕЛЕМЕТРИЯ (для расчёта стоимости эфира) ──
  const partyMinutes = estimateAirtime(state);
  say(C.dim(`\nвызовов модели: ${usage.calls}`), null);
  say(C.dim(`токены: ${usage.inTokens} in / ${usage.outTokens} out`), null);
  say(C.dim(`средняя задержка вызова: ${usage.calls ? Math.round(usage.ms / usage.calls) : 0} мс`), null);
  say(C.dim(`раундов: ${state.round}  →  хронометраж в эфире ≈ ${partyMinutes} мин`), null);

  const file = `transcript-${Date.now()}.md`;
  fs.writeFileSync(file, transcript.join('\n'));
  console.log(C.dim(`\nтранскрипт: ${file}`));

  broadcast({
    type: 'stats',
    applied: state.applied.map((a) => ({ kind: a.kind, user: a.user })),
    dropped: state.dropped.map((a) => ({ kind: a.kind, reason: a.reason })),
    rounds: state.round,
  });

  broadcast({ type: 'chapter', title: winner === 'faithful' ? tr('ГОРОД ВЫСТОЯЛ', 'THE CITY SURVIVES') : tr('МАФИЯ ПОБЕДИЛА', 'THE MAFIA WINS'), sub: '' });
  await sleep(CONFIG.beat);
  // финал называет решения зала, а не просто победителя
  state.epilogue = narrate.epilogue(winner, state.players, state.verdicts);
  say(`\n${state.epilogue}`, `\n_${state.epilogue}_`);
  const finale = cinema.finaleReel(winner, state.players.filter((p) => p.alive)).filter(Boolean);
  if (finale.length) {
    broadcast({ type: 'cutscene', clips: finale.map((c) => c.src), caption: '', sub: '', hold: true });
    await sleep(800);
  }
  broadcast({ type: 'narrate', text: state.epilogue });
  await sleep(Math.max(CONFIG.beat * 2, finale.length ? cinema.reelMs(finale) - 800 : 0));

  // крючок: тизер следующей серии и лучшие детективы эфира
  // «Как это было»: каждая ночь по фактам. Разгадка была возможна — вот она
  const replay = voiced(truthFootage(state));
  if (replay.length) {
    await settle();
    broadcast(footageEvent(replay));
    broadcast({ type: 'chapter', title: tr('КАК ЭТО БЫЛО', 'WHAT REALLY HAPPENED'), sub: '' });
    await sleep(footageMs(replay));
  }
  const cards = story.truth(state, { byId, g });
  if (cards.length) {
    await settle();
    broadcast({ type: 'truth', title: tr('КАК ЭТО БЫЛО', 'WHAT REALLY HAPPENED'), cards });
    for (const c of cards) {
      broadcast({ type: 'narrate', text: c.text });
      await sleep(Math.max(4200, (c.text.split(/\s+/).length / 2.5) * 1000 + 900));
    }
  }
  const best = hooks.top();
  if (best.length) {
    broadcast({ type: 'detectives', top: best, final: true });
    await sleep(CONFIG.beat * 2.5);
  }
  const next = hooks.teaser(state, winner);
  broadcast({ type: 'teaser', text: next });   // сцена читает его сама
  await sleep(CONFIG.beat * 2);

  await settle();
  broadcast({
    type: 'over',
    winner,
    players: state.players.map((p) => ({ name: p.name, role: p.role, alive: p.alive })),
  });

  const no = recordParty(state, winner);
  console.log(C.dim(`партия #${no} записана в history.json — следующая партия её помнит`));
}

/** Главы нумеруются римскими: мелочь, но именно из таких мелочей
    складывается ощущение фильма, а не таблицы */
function roman(n) {
  const R = ['', 'I', 'II', 'III', 'IV', 'V', 'VI', 'VII', 'VIII', 'IX', 'X', 'XI', 'XII'];
  return R[n] || String(n);
}

function checkWin(state) {
  const traitors = state.players.filter((p) => p.alive && p.role === 'traitor').length;
  const faithful = state.players.filter((p) => p.alive && p.role !== 'traitor').length;
  if (traitors === 0) return 'faithful';
  if (traitors >= faithful) return 'traitor';
  return null;
}

// хронометраж по таймингам из плана эфира
function estimateAirtime(state) {
  const perRound = 15 + 15 + CONFIG.linesPerDiscussion * 10 + 45 + 20; // ночь+утро+реплики+голосование+вскрытие
  return Math.round((state.round * perRound) / 60);
}

// ─────────────────────────────── СТАРТ ───────────────────────────────

if (require.main === module) {
  if (PROVIDER !== 'mock' && !API_KEY) {
    console.error('Нет ключа. ANTHROPIC_API_KEY=... node traitors-engine.js');
    console.error('Или прогнать логику без API: PROVIDER=mock node traitors-engine.js --fast');
    process.exit(1);
  }
  runGame().catch((e) => {
    console.error(C.red(`\nОшибка: ${e.message}`));
    process.exit(1);
  });
}

module.exports = { runGame, setBroadcast, setVoteProvider, queueAction, requestSpeech, drainNow, CONFIG,
  noteComment: hooks.noteComment, noteBallot: hooks.noteBallot };
