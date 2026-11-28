/**
 * СЕРВЕР-ХАБ.
 *
 * Держит партию, раздаёт сцену, гонит события в браузер и собирает голоса.
 * Зависимостей нет: сцена слушает через SSE, источники шлют обычным POST.
 *
 *   node server.js            → http://localhost:3000/scene.html
 *
 * Вход  (POST /input):  { type: 'comment'|'gift', user, text, gift, coins }
 * Выход (GET  /stream): поток событий партии для сцены
 *
 * Источников входа два и они взаимозаменяемы:
 *   tiktok-bridge.js  — реальный эфир
 *   emulator.js       — фейковые зрители для отладки без эфира
 */

'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const engine = require('./traitors-engine');
const { actionFor, voteWeight, payoutUsd, LADDER } = require('./gifts');
const { LANG } = require('./i18n');
const fsp = require('fs');

const PORT = process.env.PORT || 3000;

// ─────────────────────────── ПОДПИСЧИКИ СЦЕНЫ ───────────────────────────

const clients = new Set();
let lastParty = null; // чтобы сцена, открытая посреди партии, сразу увидела состав

let lastStats = null;

/**
 * Озвучка встраивается в поток событий: реплика уходит в сцену вместе
 * с готовым mp3. Очередь сохраняет порядок событий — пока синтезируется
 * фраза, следующее событие ждёт за ней.
 */
const tts = require('./tts');
const SPEAKER = {
  line: (e) => e.slug, lastword: (e) => e.slug, interrogate: (e) => e.slug,
  narrate: () => 'narrator', clue: () => 'narrator', event: () => 'host', evidence: () => 'host',
  teaser: () => 'narrator', twist: () => 'narrator',
};
// что читать: у поворота — заголовок и текст, у остальных — текст
const SAY = { twist: (e) => `${e.title}. ${e.text}` };
let sendChain = Promise.resolve();
const synth = (text, who) => (text ? tts.speak(text, who).catch(() => null) : Promise.resolve(null));
function push(ev) {
  let ready = null;
  if (tts.ON && SPEAKER[ev.type] && ev.text) {
    ready = synth((SAY[ev.type] || ((e) => e.text))(ev), SPEAKER[ev.type](ev)).then((audio) => (audio ? { ...ev, audio } : ev));
  } else if (tts.ON && ev.type === 'cutscene' && (ev.says || ev.say)) {
    // съёмка: голос на каждый план, все фразы синтезируются сразу
    ready = Promise.all([Promise.all((ev.says || []).map((t) => synth(t, 'narrator'))), synth(ev.say, 'host')])
      .then(([audios, audio]) => ({ ...ev, audios, audio }));
  }
  sendChain = sendChain.then(async () => pushNow(ready ? await ready : ev));
}
function pushNow(ev) {
  if (ev.type === 'stats') lastStats = ev;
  if (ev.type === 'over') {
    flushCalibration({
      applied: (lastStats && lastStats.applied.length) || 0,
      dropped: (lastStats && lastStats.dropped) || [],
      rounds: (lastStats && lastStats.rounds) || 0,
      winner: ev.winner,
    });
  }
  if (ev.type === 'party') {
    lastParty = ev;
    ALL_NAMES.length = 0;
    ALL_NAMES.push(...ev.players.map((p) => p.name));
    ALIVE.clear();
    for (const p of ev.players) ALIVE.add(p.name);
  }
  if (ev.type === 'out') ALIVE.delete(ev.name);
  const data = `data: ${JSON.stringify(ev)}\n\n`;
  for (const res of clients) {
    try {
      res.write(data);
    } catch {
      clients.delete(res);
    }
  }
}

engine.setBroadcast(push);

// ───────────────────────────── ГОЛОСОВАНИЕ ─────────────────────────────

const vote = {
  open: false,
  lastword: null,     // кому купили последнее слово
  candidates: [],
  tally: {},           // имя → вес
  voted: new Set(),    // один зритель — один голос за окно
};

/**
 * Кого назвал зритель последним.
 * К подарку в TikTok текст не приложить, поэтому цель действия берётся
 * из последнего имени, которое этот зритель написал в чат. Живёт минуту.
 */
const lastNamed = new Map();   // user → { name, at }
const ALIVE = new Set();       // кто ещё в игре: за выбывших голоса не принимаем

/**
 * Журнал калибровки. Пороги подарков нельзя выставить умозрительно —
 * их показывает только живой зал. Пишем каждый подарок с его уровнем,
 * потом `node calibrate.js` говорит, что двигать.
 */
const party = { gifts: [], noTarget: 0 };

function logGift(msg, act, hadTarget) {
  party.gifts.push({ coins: Number(msg.coins) || 1, kind: act.kind, user: msg.user, hadTarget });
  if (!hadTarget && act.kind !== 'vote') party.noTarget++;
}

function flushCalibration(extra) {
  let all = [];
  try { all = JSON.parse(fsp.readFileSync('calibration.json', 'utf8')); } catch {}
  const coins = party.gifts.reduce((s, g) => s + g.coins, 0);
  all.push({
    at: new Date().toISOString(),
    gifts: party.gifts.length,
    coins,
    payoutUsd: payoutUsd(coins),
    noTarget: party.noTarget,
    byKind: party.gifts.reduce((m, g) => ((m[g.kind] = (m[g.kind] || 0) + 1), m), {}),
    ...extra,
  });
  fsp.writeFileSync('calibration.json', JSON.stringify(all.slice(-200), null, 2));
  party.gifts = [];
  party.noTarget = 0;
}
const ALL_NAMES = [];          // имена текущего состава

/**
 * Имя живого участника в тексте.
 * Ищем только среди живых: зал по инерции пишет выбывших ещё минуту после
 * изгнания, и без этой проверки мертвецы копят голоса и лезут в полоски.
 */
const { LATIN } = require('./i18n');
function nameIn(text) {
  const t = (text || '').toLowerCase();
  if (LATIN) {
    // по-английски имя должно стоять отдельным словом: иначе «general»
    // голосует за Gene, а «Ross» прячется в «across». «Gene's» засчитывается
    return ALL_NAMES.find((n) => ALIVE.has(n)
      && new RegExp(`(?<!\\p{L})${n.toLowerCase()}(?!\\p{L})`, 'u').test(t)) || null;
  }
  return ALL_NAMES.find((n) => ALIVE.has(n) && t.includes(n.toLowerCase())) || null;
}

function targetFor(msg) {
  const direct = nameIn(msg.text);
  if (direct) return direct;
  const remembered = lastNamed.get(msg.user);
  if (remembered && Date.now() - remembered.at < 60000 && ALIVE.has(remembered.name)) {
    return remembered.name;
  }
  return null;
}

function applyInput(msg) {
  const named = nameIn(msg.text);
  if (named) lastNamed.set(msg.user, { name: named, at: Date.now() });
  // память о зрителях для крючков: ответы по нику, предсказания
  if (msg.type === 'comment') engine.noteComment(msg.user, msg.text, named);

  if (msg.type === 'gift') {
    const act = actionFor(msg.coins, msg.gift);
    const target = targetFor(msg);

    logGift(msg, act, !!target);

    // последнее слово имеет смысл только во время голосования.
    // Куплено вне окна — не пропадает, а отрабатывает как «дать слово»
    if (act.kind === 'lastword' && target) {
      if (vote.open && !vote.lastword) {
        vote.lastword = target;
        push({ type: 'bought', user: msg.user, label: act.label, target, gift: msg.gift });
        console.log(`${msg.user}: последнее слово → ${target}`);
      } else {
        engine.queueAction({ kind: 'speak', target, user: msg.user, gift: msg.gift, label: require('./i18n').tr('дать слово', 'make them talk') });
      }
      return;
    }

    // без цели действие не применить — тогда подарок просто усиливает голос
    if (act.kind !== 'vote' && target) {
      // объявляет движок, когда действие применится: лимиты и окна могут
      // его отклонить, и обещать заранее нельзя
      engine.queueAction({ kind: act.kind, target, user: msg.user, gift: msg.gift, label: act.label });
      console.log(`${msg.user}: ${act.label} → ${target}`);
      return;
    }

    if (vote.open && target) {
      vote.tally[target] = (vote.tally[target] || 0) + voteWeight(msg.coins);
      push({ type: 'tally', tally: vote.tally });
    }
    return;
  }

  // комментарий — один голос за окно
  if (!vote.open || !named) return;
  if (vote.voted.has(msg.user)) return;
  vote.voted.add(msg.user);
  engine.noteBallot(msg.user, named);
  vote.tally[named] = (vote.tally[named] || 0) + 1;
  push({ type: 'tally', tally: vote.tally });
}

engine.setVoteProvider(async (candidates, seconds) => {
  vote.open = true;
  vote.candidates = candidates;
  vote.tally = Object.fromEntries(candidates.map((n) => [n, 0]));
  vote.voted = new Set();
  vote.lastword = null;

  push({ type: 'vote_open', candidates, seconds });

  let left = seconds;
  let restarted = false;

  while (left > 0) {
    // кто-то купил последнее слово: обвиняемый говорит, голосование заново
    if (vote.lastword && !restarted) {
      const target = vote.lastword;
      vote.lastword = null;
      restarted = true;
      vote.open = false;                     // на время речи голоса не принимаем

      push({ type: 'vote_paused', name: target });
      try {
        await engine.requestSpeech(target, 'lastword');
        await new Promise((r) => setTimeout(r, Number(process.env.LASTWORD_MS) || 9000));
      } catch (e) {
        console.error('речь не получилась:', e.message);
      }

      // голосуем с нуля: иначе речь ничего не решает, а зритель
      // уже отдавший голос не может передумать
      vote.tally = Object.fromEntries(candidates.map((n) => [n, 0]));
      vote.voted = new Set();
      vote.open = true;
      left = Number(process.env.VOTE_RESTART_SECONDS) || 30;
      push({ type: 'vote_restart', name: target, seconds: left });
      push({ type: 'tally', tally: vote.tally });
    }

    // купленное во время голосования должно отрабатывать сразу,
    // а не ждать конца окна. Намеренно без await: улика идёт в модель,
    // и ждать её нельзя — таймер поедет
    engine.drainNow().catch(() => {});

    push({ type: 'tick', left });
    await new Promise((r) => setTimeout(r, 1000));
    left--;
  }

  // добираем голоса ещё 8 секунд: у зрителя картинка отстаёт от твоей на 5-10 сек,
  // и те, кто нажал "по таймеру на экране", попадают именно в это окно
  push({ type: 'tick', left: 0 });
  await new Promise((r) => setTimeout(r, Number(process.env.VOTE_TAIL_MS) || 8000));

  vote.open = false;
  push({ type: 'vote_closed', tally: vote.tally });
  return vote.tally;
});

// ──────────────────────────────── HTTP ────────────────────────────────

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://localhost:${PORT}`);

  if (url.pathname === '/stream') {
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    res.write('retry: 1000\n\n');
    clients.add(res);
    res.write(`data: ${JSON.stringify({
      type: 'ladder',
      lang: LANG,
      items: LADDER.map((s) => ({ gift: s.gift, label: s.label, hint: s.hint })),
    })}\n\n`);
    if (lastParty) res.write(`data: ${JSON.stringify(lastParty)}\n\n`);
    req.on('close', () => clients.delete(res));
    return;
  }

  // фраза, которую сцена говорит сама («Город засыпает», вскрытие роли…):
  // озвучиваем по запросу, дальше — из кэша. Нет озвучки — 404, и сцена
  // говорит голосом браузера
  if (url.pathname === '/say') {
    const text = (url.searchParams.get('t') || '').slice(0, 600);
    const who = (url.searchParams.get('w') || 'narrator').replace(/[^a-z]/g, '');
    const file = tts.ON && text ? await tts.speak(text, who).catch(() => null) : null;
    if (!file) { res.writeHead(404); return res.end(); }
    res.writeHead(302, { Location: file, 'Cache-Control': 'no-store' });
    return res.end();
  }

  if (url.pathname === '/input' && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      try {
        applyInput(JSON.parse(body));
      } catch {}
      res.writeHead(204).end();
    });
    return;
  }

  // статика
  const file = url.pathname === '/' ? '/scene.html' : url.pathname;
  const full = path.join(__dirname, file);
  if (!full.startsWith(__dirname) || !fs.existsSync(full)) {
    res.writeHead(404).end('not found');
    return;
  }
  const MIME = {
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.svg': 'image/svg+xml',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
    '.mp3': 'audio/mpeg',
  };
  const ext = path.extname(file).toLowerCase();
  const type = MIME[ext] || 'application/octet-stream';
  // Видео браузер просит кусками (Range): без ответа 206 катсцены в OBS
  // не перематываются и иногда не стартуют вовсе
  const size = fs.statSync(full).size;
  const m = /bytes=(\d*)-(\d*)/.exec(req.headers.range || '');
  if (m) {
    const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
    res.writeHead(206, {
      'content-type': type, 'accept-ranges': 'bytes',
      'content-range': `bytes ${start}-${end}/${size}`, 'content-length': end - start + 1,
    });
    fs.createReadStream(full, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { 'content-type': type, 'accept-ranges': 'bytes', 'content-length': size });
  fs.createReadStream(full).pipe(res);
});

server.listen(PORT, () => {
  console.log(tts.ON ? 'озвучка: нейроголоса Edge (msedge-tts)' : 'озвучка: голоса браузера (npm install — чтобы включить нейроголоса)');
  console.log(`сцена:   http://localhost:${PORT}/scene.html`);
  console.log(`вход:    POST http://localhost:${PORT}/input`);
  console.log(`\nждём сцену 3 секунды, потом начинаем партию...\n`);
  setTimeout(runForever, 3000);
});

/** Партии идут одна за другой, пока процесс жив. Между ними пауза на заставку. */
async function runForever() {
  for (;;) {
    try {
      await engine.runGame();
    } catch (e) {
      console.error('партия упала:', e.message);
      push({ type: 'error', text: e.message });
    }
    const gap = Number(process.env.INTERMISSION_MS) || 30000;
    push({ type: 'intermission', seconds: Math.round(gap / 1000) });
    await new Promise((r) => setTimeout(r, gap));
  }
}
