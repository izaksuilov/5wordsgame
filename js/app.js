// Слова на букву — основная логика игры (vanilla JS, ES-модуль).
import * as api from "./api.js";
import * as fx from "./fx.js";
import * as store from "./store.js";
import * as code from "./code.js";
import * as build from "./build.js";
import { showScreen } from "./nav.js";

// ───────────────────────── утилиты ─────────────────────────
const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function normalize(word, strict) {
  let w = String(word).trim().toLowerCase().replace(/\s+/g, " ");
  if (!strict) w = w.replace(/ё/g, "е");
  return w;
}
function localDate() {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

function toast(msg, type = "", emoji = "") {
  const t = el("div", "toast " + type, (emoji ? `<span class="em">${emoji}</span>` : "") + `<span>${esc(msg)}</span>`);
  $("toast-root").append(t);
  setTimeout(() => t.remove(), 2100);
}
const announce = (m) => { $("sr-live").textContent = m; };

// ───────────────────────── режимы ─────────────────────────
const MODES = {
  classic:     { em: "🎯", name: "Зачистка",  tag: "найди все",    scoring: true,  hint: "limited_3", desc: "Случайная буква и выбранная длина. Без таймера — собери все слова и доведи счётчик до нуля." },
  time_attack: { em: "⏱️", name: "На время",  tag: "таймер",       scoring: true,  timed: true, hint: "costs_seconds", desc: "Тот же поиск, но против таймера. Каждое верное слово добавляет секунды, серия — ещё больше." },
  survival:    { em: "❤️", name: "Выживание", tag: "жизни",        scoring: true,  lives: true, hint: "disabled", desc: "Без часов, но с жизнями: неверное слово отнимает жизнь. Дотяни как можно дальше." },
  marathon:    { em: "🏃", name: "Марафон",   tag: "цепочка букв", scoring: true,  chain: true, hint: "limited_3", desc: "Непрерывная цепочка букв с общим счётом. Выполни норму на букве — и дальше. Режим «надолго»." },
  daily:       { em: "📅", name: "Слово дня", tag: "одно на день", scoring: true,  daily: true, hint: "limited_3", desc: "Одна и та же буква и длина для всех на сегодня. Сравни результат с домашними и держи серию." },
  blitz:       { em: "⚡", name: "Спринт",    tag: "на скорость",  scoring: true,  blitz: true, hint: "disabled", desc: "Найди первые несколько слов как можно быстрее. Ошибка и повтор добавляют штрафные секунды." },
  zen:         { em: "🧘", name: "Дзен",      tag: "без давления", scoring: false, hint: "unlimited", desc: "Без таймера и жизней, бесплатные подсказки. Просто играй и пополняй словарный запас. Очки не считаются." },
  battle:      { em: "🏆", name: "Битва",     tag: "вместе",       scoring: true,  hint: "disabled", desc: "Совместная игра по сети." },
};
const MODE_ORDER = ["classic", "time_attack", "survival", "marathon", "daily", "blitz", "zen"];

// ───────────────────────── состояние ─────────────────────────
let settings = store.loadSettings();
let meta = null;
let game = null;
let buffer = "";  // буфер экранной клавиатуры

// битва
let room = null;                          // { code, pid, isHost, phase, lastRound, pollId, fails }
let battleCfg = { mode: "classic", length: 5, timer: 90, lives: 3, name: "" }; // настройки создаваемой комнаты
let prefillCode = "";                     // код из ссылки-приглашения

const comboMult = (c) => (c >= 10 ? 3 : c >= 6 ? 2 : c >= 3 ? 1.5 : 1);
const comboTier = (c) => (c >= 10 ? 3 : c >= 6 ? 2 : c >= 3 ? 1 : 0);
const wordPoints = (word, combo) => Math.round(Math.round((10 * word.length) / 4) * comboMult(combo));

function effectiveHintPolicy(mode) {
  return settings.hintPolicy !== "auto" ? settings.hintPolicy : MODES[mode].hint;
}

// ───────────────────────── тема / настройки ─────────────────────────
function applyAppearance() {
  const r = document.documentElement;
  r.dataset.theme = settings.theme;
  r.dataset.accent = settings.accent;
  r.dataset.motion = settings.motion;
  fx.config(settings);
}

// ───────────────────────── запуск ─────────────────────────
async function boot() {
  applyAppearance();
  wireStatic();
  await refreshMeta();
  renderHub();
  flushLocalSuggestions();   // дотправить слова, сохранённые офлайн
  // ссылка-приглашение ?room=КОД → сразу в «Слова на букву» и открыть вход
  const invite = new URLSearchParams(location.search).get("room");
  if (invite && meta.totalWords) { store.clearProgress(); prefillCode = invite.toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4); enterWordGame(); openJoinRoom(); return; }
  // ссылка-приглашение ?duel=КОД → сразу в дуэль «Угадай код»
  const duelInvite = new URLSearchParams(location.search).get("duel");
  if (duelInvite) { code.openDuelInvite(duelInvite); return; }
  // ссылка-приглашение ?build=КОД → сразу в «Составь слова»
  const buildInvite = new URLSearchParams(location.search).get("build");
  if (buildInvite) { build.openBuildInvite(buildInvite); return; }
  // переподключение к «Битве» после перезагрузки (приоритетнее одиночной партии)
  if (await resumeRoom()) return;
  // восстановление сессии «Угадай код» (дуэль/одиночная) после перезагрузки
  if (await code.resumeCode()) return;
  // восстановление сессии «Составь слова» (совместная/одиночная)
  if (await build.resumeBuild()) return;
  maybeResume();
}

async function refreshMeta() {
  try {
    meta = await api.getMeta(settings.strictness === "strict");
  } catch (e) {
    toast("Не удалось загрузить словарь. Сервер запущен?", "err");
    meta = { totalWords: 0, lengths: [], alphabet: [], pairs: {}, chars: [] };
  }
}

function maybeResume() {
  const p = store.loadProgress();
  if (p && p.active && meta.totalWords) {
    if (p.policy !== "limited_3") p.hintsLeft = Infinity; // JSON теряет Infinity
    game = p;
    enterGame(true);
    toast("Партия восстановлена", "ok", "↩️");
  }
}

// ───────────────────────── ИГРОТЕКА (выбор игры) ─────────────────────────
// Каталог игр. Пока активна одна — «Слова на букву». Остальные — заглушки
// «скоро»: чтобы добавить новую игру, замените soon на обработчик в renderHub.
const GAMES = [
  { id: "slova", em: "🔤", name: "Слова на букву", desc: "Придумывай слова на заданную букву. 7 режимов, подсказки и битва с друзьями по сети." },
  { id: "code",  em: "🔢", name: "Угадай код",     desc: "Взломай числовой код по подсказкам «быки и коровы». Одному или дуэль 1×1 с другом." },
  { id: "build", em: "🧩", name: "Составь слова",  desc: "Раскладывай выпадающие буквы по клеткам и собирай слова. Одному или вдвоём по сети." },
];

function renderHub() {
  const grid = $("games-grid"); grid.innerHTML = "";
  for (const g of GAMES) {
    const card = el("button", "game-card" + (g.soon ? " is-soon" : ""),
      `<span class="gc-emoji">${g.em}</span>
       <span class="gc-main"><span class="gc-name">${esc(g.name)}</span><span class="gc-desc">${esc(g.desc)}</span></span>
       ${g.soon ? `<span class="gc-badge">Скоро</span>` : `<span class="gc-arrow" aria-hidden="true">▸</span>`}`);
    if (g.soon) card.disabled = true;
    else card.onclick = () => { if (g.id === "slova") enterWordGame(); else if (g.id === "code") code.openCode(); else if (g.id === "build") build.openBuild(); };
    grid.append(card);
  }
}

function showHub() { showScreen("hub"); renderHub(); }
function enterWordGame() { showScreen("home"); renderHome(); }

// ───────────────────────── ДОМ ─────────────────────────
function renderHome() {
  $("dict-stat").textContent = meta.totalWords
    ? `${meta.totalWords} слов в словаре · ${meta.lengths.length} вариантов длины`
    : "Словарь пуст — добавьте слова в words.txt";

  // режимы
  const ml = $("mode-list"); ml.innerHTML = "";
  for (const id of MODE_ORDER) {
    const m = MODES[id];
    const c = el("button", "mode-card" + (settings.mode === id ? " is-active" : ""),
      `<span class="mode-emoji">${m.em}</span><span class="mode-name">${m.name}</span><span class="mode-tag">${m.tag}</span>`);
    c.onclick = () => { settings.mode = id; persist(); renderHome(); };
    ml.append(c);
  }
  $("mode-desc").textContent = MODES[settings.mode].desc;

  // длина (для «Слова дня» длина задаётся датой — блок прячем)
  const lengthBlock = $("length-block");
  lengthBlock.hidden = settings.mode === "daily";
  const lr = $("length-row"); lr.innerHTML = "";
  const anyCount = meta.lengths.reduce((a, b) => a + b.count, 0);
  lr.append(makePill("any", "Любая", anyCount));
  for (const { len, count } of meta.lengths) lr.append(makePill(len, `${len}`, count));
  ensureValidLength();

  // источник буквы
  const ls = $("letter-source");
  [...ls.children].forEach((b) => b.classList.toggle("is-active", b.dataset.src === settings.letterSource));
  $("letter-block").hidden = settings.mode === "daily";
  renderLetterGrid();

  // рекорды
  const bests = store.topBests(4);
  $("best-block").hidden = bests.length === 0;
  const bl = $("best-list"); bl.innerHTML = "";
  for (const b of bests) {
    const m = MODES[b.mode] || { name: b.mode };
    const item = el("div", "best-item",
      `<div class="bi-letter">${esc(b.letter)}</div>
       <div class="bi-main">${m.name}<small>${b.length === "any" ? "любая длина" : b.length + " букв"}</small></div>
       <div class="bi-score">${b.score}</div>`);
    bl.append(item);
  }

  // уровень
  const { level, pct } = store.levelInfo(store.getStats().xp);
  $("xp-fill").style.width = pct + "%";
  $("xp-tag").textContent = "Ур. " + level;

  // подпись на кнопке старт
  const lenLabel = settings.mode === "daily" ? "сегодня" : (settings.length === "any" ? "любая длина" : settings.length + " букв");
  $("start-sub").textContent = `${MODES[settings.mode].name} · ${lenLabel}`;
}

function makePill(value, label, count) {
  const active = String(settings.length) === String(value);
  const p = el("button", "pill" + (active ? " is-active" : ""), `${label}<small>${count}</small>`);
  if (!count) p.disabled = true;
  p.onclick = () => { settings.length = value === "any" ? "any" : Number(value); persist(); renderHome(); };
  return p;
}

function ensureValidLength() {
  if (settings.length === "any") return;
  const ok = meta.lengths.some((l) => l.len === Number(settings.length) && l.count);
  if (!ok) settings.length = meta.lengths.length ? meta.lengths[Math.floor(meta.lengths.length / 2)].len : "any";
}

function lettersForLength() {
  const out = {};
  for (const letter of meta.alphabet) {
    const p = meta.pairs[letter] || {};
    const count = settings.length === "any" ? p.any : (p[String(settings.length)] || 0);
    if (count) out[letter] = count;
  }
  return out;
}

function renderLetterGrid() {
  const grid = $("letter-grid");
  if (settings.letterSource !== "pick" || settings.mode === "daily") { grid.hidden = true; grid.innerHTML = ""; return; }
  grid.hidden = false; grid.innerHTML = "";
  const avail = lettersForLength();
  const counts = Object.values(avail);
  const max = Math.max(1, ...counts);
  for (const letter of meta.alphabet) {
    const count = avail[letter] || 0;
    const k = el("button", "lkey" + (settings.pickLetter === letter ? " is-active" : ""), esc(letter));
    if (!count) k.disabled = true;
    else {
      const dots = count >= max * 0.66 ? "•••" : count >= max * 0.33 ? "••" : "•";
      k.append(el("span", "dots", dots));
      k.onclick = () => { settings.pickLetter = letter; persist(); renderLetterGrid(); };
    }
    grid.append(k);
  }
}

const persist = () => store.saveSettings(settings);

// ───────────────────────── статические обработчики ─────────────────────────
function wireStatic() {
  $("hub-settings").onclick = openSettings;
  $("back-hub").onclick = showHub;
  $("open-settings").onclick = openSettings;
  $("open-settings-2").onclick = openSettings;
  $("open-achievements").onclick = openAchievements;
  $("start-btn").onclick = startGame;
  $("back-home").onclick = () => (game && game.battle ? leaveRoom() : leaveGame());
  $("submit-btn").onclick = submitWord;
  $("hint-btn").onclick = openHint;
  $("reveal-btn").onclick = confirmReveal;
  $("finish-btn").onclick = onFinishClick;
  $("letter-tile").onclick = onLetterTileTap;
  // битва
  $("battle-btn").onclick = openBattleMenu;
  $("lobby-leave").onclick = leaveRoom;
  $("lobby-start").onclick = lobbyStart;
  $("lobby-share").onclick = shareRoom;

  $("letter-source").addEventListener("click", (e) => {
    const b = e.target.closest(".seg-btn"); if (!b) return;
    settings.letterSource = b.dataset.src; persist(); renderHome();
  });

  const input = $("word-input");
  input.addEventListener("keydown", (e) => { if (e.key === "Enter") { e.preventDefault(); submitWord(); } });
  input.addEventListener("input", () => { if (settings.inputMode !== "in_app") renderCells(); });
  document.addEventListener("keydown", onPhysicalKey);
  document.addEventListener("pointerdown", () => fx.unlockAudio(), { once: true });
}

function onPhysicalKey(e) {
  if (!game || !game.active || settings.inputMode !== "in_app") return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (sheetOpen()) return;
  if (e.key === "Backspace") { e.preventDefault(); buffer = buffer.slice(0, -1); syncInput(); }
  else if (e.key === "Enter") { e.preventDefault(); submitWord(); }
  else if (e.key.length === 1 && /\S/.test(e.key)) { if (buffer.length < maxLen()) { buffer += e.key; syncInput(); } }
}

// ───────────────────────── старт партии ─────────────────────────
async function startGame() {
  fx.unlockAudio();
  if (!meta.totalWords) { toast("Сначала добавьте слова в words.txt", "err"); return; }
  const mode = settings.mode;

  // «Слово дня»: проверим, не сыграно ли уже
  if (mode === "daily") {
    const rec = store.getDaily(localDate());
    if (rec && rec.done) {
      toast(`Сегодня уже сыграно: ${rec.score} очк.`, "warn", "📅");
    }
  }

  const payload = { strictness: settings.strictness };
  if (mode === "daily") { payload.letterSource = "daily"; payload.date = localDate(); }
  else {
    payload.length = settings.length;
    payload.letterSource = settings.letterSource;
    if (settings.letterSource === "pick") {
      const avail = lettersForLength();
      if (!settings.pickLetter || !avail[settings.pickLetter]) { toast("Выберите букву из доступных", "warn"); return; }
      payload.letter = settings.pickLetter;
    }
  }

  let r;
  try { r = await api.newGame(payload); }
  catch (e) { toast(e.message || "Ошибка старта", "err"); return; }

  game = newRound(mode, r);
  enterGame(false);
}

function newRound(mode, r) {
  const m = MODES[mode];
  const policy = effectiveHintPolicy(mode);
  return {
    mode, active: true, strictness: settings.strictness,
    letter: r.letter, length: r.length, total: r.total, seed: r.seed,
    found: [], hinted: [], nearMiss: [],
    combo: 0, maxCombo: 0, earned: 0, hintPenalty: 0, hintsUsed: 0, usedRevealWord: false, revealedAll: false,
    // подсказки
    hintsLeft: policy === "limited_3" ? 3 : Infinity, policy,
    // таймер / секундомер
    baseTime: settings.timer, timeLeft: settings.timer, timerId: null,
    swStart: 0, penaltySec: 0, targetN: m.blitz ? Math.min(10, r.total) : 0, elapsed: 0,
    // выживание
    lives: settings.lives, livesLeft: settings.lives,
    // марафон
    chainScore: 0, lettersCleared: 0,
    // битва
    battle: false, done: false, round: 0, endsAt: 0,
  };
}

function enterGame(resumed) {
  showScreen("game");
  clearInput();
  renderGame();
  buildKeyboard();
  if (game.mode === "time_attack") startTimer();
  if (game.mode === "blitz") startStopwatch();
  if (!resumed) saveRound();
  focusInput();
}

function leaveGame() {
  stopTimers();
  store.clearProgress();
  game = null;
  showScreen("home");
  renderHome();
}

// ───────────────────────── отрисовка игры ─────────────────────────
function renderGame() {
  $("letter-glyph").textContent = game.letter;
  const lenLbl = game.length === "any" ? "любая длина" : game.length + " букв";
  $("letter-hint").textContent = MODES[game.mode].chain ? lenLbl + " · тап ▸" : lenLbl;
  renderStatus();
  renderScore();
  renderFound();
  updateRing();
  // подсказки доступны всегда (платно); «показать слова» — только в одиночных не-таймерных
  const m = MODES[game.mode];
  $("hint-btn").disabled = false;
  $("hint-btn").style.display = "";
  $("reveal-btn").style.display = (m.timed || m.blitz || m.lives || game.battle) ? "none" : "";
  $("leaderboard").hidden = !game.battle;
  if (game.battle) $("finish-btn").textContent = room && room.isHost ? "🏁 Завершить раунд" : "🚪 Выйти";
  else $("finish-btn").textContent = "🏁 Завершить";
  $("word-input").maxLength = maxLen();
  renderCells();
}

function renderStatus() {
  const sb = $("status-bars"); sb.innerHTML = "";
  const m = MODES[game.mode];
  if (game.battle) {
    if (game.mode === "time_attack" && game.timer > 0) {
      const bar = el("div", "timer-bar"); bar.id = "tbar"; bar.append(el("span"));
      const num = el("span", "timer-num"); num.id = "tnum";
      sb.append(num, bar);
    } else if (game.mode === "survival") {
      const lv = el("div", "lives"); lv.id = "lives"; renderLives(lv); sb.append(lv);
    } else if (game.mode === "blitz") {
      sb.append(el("span", "chain-tag", `${game.found.length} из ${game.targetN}`));
      sb.lastChild.id = "blitz-prog";
    }
    sb.append(el("span", "chain-tag", `Раунд ${game.round || 1}`));
    return;
  }
  if (m.timed) {
    const bar = el("div", "timer-bar"); bar.id = "tbar"; bar.append(el("span"));
    const num = el("span", "timer-num"); num.id = "tnum";
    sb.append(num, bar);
    updateTimerUI();
  } else if (m.blitz) {
    sb.append(el("span", "timer-num", "0.0с"));
    sb.lastChild.id = "tnum";
    sb.append(el("span", "chain-tag", `0 из ${game.targetN}`));
    sb.lastChild.id = "blitz-prog";
  } else if (m.lives) {
    const lv = el("div", "lives"); lv.id = "lives";
    renderLives(lv);
    sb.append(lv);
  } else if (m.chain) {
    sb.append(el("span", "chain-tag", chainLabel()));
    sb.lastChild.id = "chain-tag";
  }
}
function renderLives(node) {
  node = node || $("lives"); if (!node) return;
  node.innerHTML = "";
  for (let i = 0; i < game.lives; i++) node.append(el("span", i < game.livesLeft ? "" : "dead", "❤️"));
}
const chainLabel = () => `🔗 букв: ${game.lettersCleared} · Σ ${game.chainScore + roundScore()}`;

function roundScore() { return Math.max(0, game.earned - game.hintPenalty); }
function totalScore() { return game.mode === "marathon" ? game.chainScore + roundScore() : roundScore(); }

function renderScore() {
  if (!MODES[game.mode].scoring) { $("score-row").style.display = "none"; return; }
  $("score-row").style.display = "";
  $("score-val").textContent = totalScore();
  const box = $("combo-box");
  const tier = comboTier(game.combo);
  if (tier === 0) { box.hidden = true; return; }
  box.hidden = false;
  box.className = "combo-box t" + tier + " bump";
  $("combo-val").textContent = "×" + comboMult(game.combo);
  setTimeout(() => box.classList.remove("bump"), 160);
}

function renderFound() {
  const grid = $("found-grid"); grid.innerHTML = "";
  for (const w of game.found) {
    const chip = el("div", "chip" + (game.hinted.includes(w) ? " hinted" : ""), esc(w));
    grid.append(chip);
  }
  $("found-empty").style.display = game.found.length ? "none" : "";
}

const RING_C = 2 * Math.PI * 52;
function updateRing() {
  const ring = $("ring-fg");
  ring.style.strokeDasharray = RING_C;
  if (settings.blindCount) {
    ring.style.strokeDashoffset = RING_C;
    $("found-count").textContent = game.found.length;
    $("remaining-text").textContent = "найдено";
    $("remaining-text").parentElement.parentElement.classList.remove("done");
    return;
  }
  const frac = game.total ? game.found.length / game.total : 0;
  ring.style.strokeDashoffset = RING_C * (1 - frac);
  $("found-count").textContent = game.found.length;
  const left = game.total - game.found.length;
  $("remaining-text").textContent = left > 0 ? `осталось ${left}` : "всё!";
  document.querySelector(".ring-wrap").classList.toggle("done", left <= 0 && game.total > 0);
}

// ───────────────────────── ввод ─────────────────────────
function focusInput() {
  const input = $("word-input");
  input.readOnly = settings.inputMode === "in_app";
  input.inputMode = settings.inputMode === "in_app" ? "none" : "text";
  try { input.focus({ preventScroll: true }); } catch { input.focus(); }
}
function syncInput() { $("word-input").value = buffer; renderCells(); }

// ── поле-квадратики: число клеток = длине слова (для «любой» растёт по вводу) ──
function currentValue() {
  return settings.inputMode === "in_app" ? buffer : $("word-input").value;
}
function maxLen() {
  if (game && game.length !== "any") return game.length;
  const lens = (meta.lengths || []).map((l) => l.len);
  return lens.length ? Math.max(...lens) : 8;
}
function cellCount(valLen) {
  if (game && game.length !== "any") return game.length;
  const lens = (meta.lengths || []).map((l) => l.len);
  const min = lens.length ? Math.min(...lens) : 3;
  const max = lens.length ? Math.max(...lens) : 8;
  return Math.min(max, Math.max(min, valLen + 1));   // одна пустая активная клетка в хвосте
}
function renderCells() {
  const wrap = $("cells");
  if (!wrap || !game) return;
  const chars = [...currentValue()];
  const n = cellCount(chars.length);
  if (wrap.children.length !== n) {
    wrap.innerHTML = "";
    for (let i = 0; i < n; i++) wrap.append(el("div", "cell"));
  }
  [...wrap.children].forEach((c, i) => {
    const ch = chars[i] || "";
    c.textContent = ch;
    c.classList.toggle("filled", !!ch);
    c.classList.toggle("active", i === chars.length && i < n);
  });
}

function buildKeyboard() {
  const kbd = $("kbd");
  if (settings.inputMode !== "in_app") { kbd.hidden = true; kbd.innerHTML = ""; return; }
  kbd.hidden = false; kbd.innerHTML = "";
  const present = new Set(meta.chars);
  const layout = ["йцукенгшщзхъ", "фывапролджэ", "ячсмитьбю"];
  const used = new Set();
  const rows = layout.map((row) => [...row].filter((ch) => { if (present.has(ch)) { used.add(ch); return true; } return false; }));
  const extra = meta.chars.filter((ch) => !used.has(ch));
  if (extra.length) rows.push(extra);

  rows.forEach((chars, i) => {
    const r = el("div", "kbd-row");
    chars.forEach((ch) => {
      const k = el("button", "key", esc(ch));
      k.onclick = () => { if (buffer.length < maxLen()) { buffer += ch; syncInput(); fx.sKey(); } };
      r.append(k);
    });
    if (i === rows.length - 1) {
      // акцентная «стереть» в конце нижнего ряда (справа снизу)
      const bs = el("button", "key wide act", BACKSPACE_SVG);
      bs.setAttribute("aria-label", "Стереть");
      attachBackspace(bs);
      r.append(bs);
    }
    kbd.append(r);
  });
}

const BACKSPACE_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 5H8.5a2 2 0 0 0-1.5.7L2 12l5 6.3a2 2 0 0 0 1.5.7H21a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path d="M17.5 9.5l-5 5M12.5 9.5l5 5"/></svg>';

// Удаление: тап стирает одну букву; зажатие — стирает подряд, пока не отпустим.
function attachBackspace(btn) {
  let delayTimer = null, repeatTimer = null;
  const del = () => { if (buffer) { buffer = buffer.slice(0, -1); syncInput(); } };
  const stop = () => { clearTimeout(delayTimer); clearInterval(repeatTimer); delayTimer = repeatTimer = null; };
  btn.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button > 0) return;
    fx.unlockAudio(); fx.sKey();
    del();
    delayTimer = setTimeout(() => { repeatTimer = setInterval(del, 55); }, 350);
    try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => btn.addEventListener(ev, stop));
}

function readInput() {
  const raw = settings.inputMode === "in_app" ? buffer : $("word-input").value;
  return raw.trim();
}
function clearInput() { buffer = ""; $("word-input").value = ""; renderCells(); }

// ───────────────────────── основной цикл ─────────────────────────
async function submitWord() {
  if (!game || !game.active) return;
  if (game.battle && game.eliminated) return;  // выбыл в «Выживании»
  if (game.battle && game.frozen) return;      // время вышло — ждём финиша от сервера
  const raw = readInput();
  if (!raw) return;
  fx.unlockAudio();
  // очищаем поле СРАЗУ — иначе при быстром вводе буквы следующего слова
  // дописываются в ещё не очищенный буфер, пока ждём ответ сервера.
  clearInput(); focusInput();

  const strict = game.strictness === "strict";
  const n = normalize(raw, strict);

  // повтор — определяем на клиенте (сервер stateless)
  if (game.found.includes(n)) {
    fx.sDup();
    flashDuplicate(n);
    toast("Уже есть", "warn", "↺");
    breakCombo();
    return;
  }

  let res;
  try { res = await api.validate({ letter: game.letter, length: game.length, word: raw, strictness: game.strictness }); }
  catch (e) { toast("Ошибка проверки", "err"); return; }

  if (res.correct) onCorrect(res.normalized || n);
  else onWrong(n);
}

function onCorrect(word) {
  if (game.found.includes(word)) return; // защита от гонки при быстром вводе
  game.found.push(word);
  game.combo += 1;
  game.maxCombo = Math.max(game.maxCombo, game.combo);
  // слово, открытое подсказкой «открыть слово», очков не приносит — иначе подсказка
  // окупалась бы (длинное слово / комбо давали больше, чем её цена)
  const wasHinted = game.hinted && game.hinted.includes(word);
  const pts = (MODES[game.mode].scoring && !wasHinted) ? wordPoints(word, game.combo) : 0;
  game.earned += pts;
  game.total = Math.max(game.total, game.found.length);

  const tier = comboTier(game.combo);
  fx.sCorrect(tier);
  if (tier > 0 && game.combo % 1 === 0 && (game.combo === 3 || game.combo === 6 || game.combo === 10)) fx.vCombo(); else fx.vCorrect();

  addChip(word);
  flashOk();
  renderScore();
  updateRing();
  if (MODES[game.mode].blitz) updateBlitzProgress();
  if (!game.battle && MODES[game.mode].chain) updateChainTag();
  if (!game.battle && MODES[game.mode].timed) refundTime(tier); // в битве таймер общий — не рефандим
  bumpStats(word);
  announce(`Верно. ${settings.blindCount ? game.found.length + " найдено" : "осталось " + (game.total - game.found.length)}`);

  if (!game.battle) { checkMilestones(); saveRound(); }

  // битва: своё условие завершения, без одиночного endRound
  if (game.battle) {
    persistRoom();   // сохраняем прогресс раунда для переподключения
    const target = MODES[game.mode].blitz ? game.targetN : game.total;
    if (target > 0 && game.found.length >= target) {
      game.done = true; fx.sWin(); fx.vWin(); fx.confetti(90);
      fx.banner(MODES[game.mode].blitz ? "ГОТОВО!" : "ВСЁ СОБРАНО!");
      pollRoom();
    }
    return;
  }

  if (game.total > 0 && game.found.length >= game.total) {
    if (MODES[game.mode].chain) { fx.sWin(); fx.vWin(); fx.confetti(60); offerNextLetter(); }
    else perfectClear();
    return;
  }
  if (MODES[game.mode].blitz && game.found.length >= game.targetN) endRound("blitz-done");
}

function onWrong(n) {
  breakCombo();
  const firstOk = n[0] === game.letter;
  const lenOk = game.length === "any" || n.length === game.length;

  if (MODES[game.mode].lives) {     // выживание (в т.ч. в битве)
    game.livesLeft -= 1;
    fx.sStrike(); fx.vStrike();
    flashWrong();
    if (game.battle) renderStatus(); else renderLives();
    if (game.livesLeft <= 0) {
      if (game.battle) { game.eliminated = true; game.done = true; toast("Ты выбыл 💀", "err"); pollRoom(); }
      else { toast("Жизни кончились", "err", "💀"); endRound("dead"); }
      return;
    }
    toast(`Мимо! Осталось жизней: ${game.livesLeft}`, "err");
    return;
  }
  if (!game.battle && MODES[game.mode].blitz) { game.penaltySec += 3; updateBlitzProgress(); }

  fx.sWrong(); fx.vWrong();
  flashWrong();

  if (!firstOk) toast(`Слово не на букву «${game.letter.toUpperCase()}»`, "err");
  else if (!lenOk) toast(`Нужно слово из ${game.length} букв`, "warn");
  else { toast("Нет в словаре (пока!)", "warn", "📖"); if (!game.nearMiss.includes(n)) game.nearMiss.push(n); }
}

function breakCombo() { if (game.combo) { game.combo = 0; renderScore(); } }

function bumpStats(word) {
  const s = store.getStats();
  s.wordsTotal += 1;
  s.maxCombo = Math.max(s.maxCombo, game.maxCombo);
  store.saveStats(s);
  unlockAch();
}

// ───────────────────────── анимации слова ─────────────────────────
function addChip(word) {
  $("found-empty").style.display = "none";
  const chip = el("div", "chip new", esc(word));
  $("found-grid").append(chip);
  chip.scrollIntoView({ block: "nearest" });
  chip.addEventListener("animationend", () => chip.classList.remove("new"), { once: true });
}
function flashOk() { const c = $("cells"); if (!c) return; c.classList.add("flash-ok"); setTimeout(() => c.classList.remove("flash-ok"), 250); }
function flashWrong() { const c = $("cells"); if (!c) return; c.classList.add("shake"); setTimeout(() => c.classList.remove("shake"), 400); }
function flashDuplicate(n) {
  const chips = [...$("found-grid").children];
  const idx = game.found.indexOf(n);
  if (chips[idx]) { chips[idx].classList.add("dup"); chips[idx].scrollIntoView({ block: "nearest" }); setTimeout(() => chips[idx].classList.remove("dup"), 400); }
}

// ───────────────────────── вехи / завершение ─────────────────────────
function checkMilestones() {
  if (!game.total || settings.blindCount) return;
  const frac = game.found.length / game.total;
  game._ms = game._ms || {};
  [[0.25, 0], [0.5, 1], [0.75, 2]].forEach(([thr, step]) => {
    if (frac >= thr && !game._ms[thr] && game.found.length < game.total) {
      game._ms[thr] = true; fx.sMilestone(step);
      toast(`${Math.round(thr * 100)}% собрано!`, "ok", "✨");
    }
  });
}

function perfectClear() {
  fx.sWin(); fx.vWin(); fx.confetti(110); fx.banner("ИДЕАЛЬНО!");
  const s = store.getStats();
  s.perfects += 1;
  if (game.hintsUsed === 0 && !game.usedRevealWord) s.noHintPerfects += 1;
  if (MODES[game.mode].timed) s.timeWins += 1;
  store.saveStats(s); unlockAch();
  endRound("perfect");
}

async function offerNextLetter() {
  // в марафоне даём «Дальше» через короткую карточку
  game.chainScore += roundScore();
  game.lettersCleared += 1;
  stopTimers();
  let r;
  try { r = await api.newGame({ strictness: settings.strictness, length: game.length, letterSource: "random" }); }
  catch { endRound("finish"); return; }
  await fx.slam(r.letter.toUpperCase());
  const carriedChain = game.chainScore, carriedLetters = game.lettersCleared;
  game = newRound("marathon", r);
  game.chainScore = carriedChain; game.lettersCleared = carriedLetters;
  clearInput();
  renderGame(); buildKeyboard(); focusInput(); saveRound();
}

function onLetterTileTap() {
  if (!game) return;
  const m = MODES[game.mode];
  if (m.daily) { toast("Слово дня нельзя сменить", "warn"); return; }
  if (m.chain) { offerNextLetter(); return; }
  openSheet(`<h2>Сменить букву?</h2><p class="sub">Текущий прогресс на этой букве будет потерян.</p>
    <div class="sheet-actions">
      <button class="big-btn" id="reroll">🎲 Новая случайная буква</button>
      <button class="big-btn sec" id="cancel-reroll">Отмена</button>
    </div>`);
  $("reroll").onclick = async () => { closeSheet(); await reroll(); };
  $("cancel-reroll").onclick = closeSheet;
}
async function reroll() {
  stopTimers();
  try {
    const r = await api.newGame({ strictness: settings.strictness, length: game.length, letterSource: "random" });
    game = newRound(game.mode, r);
    enterGame(false);
  } catch (e) { toast("Ошибка", "err"); }
}

// ───────────────────────── таймеры ─────────────────────────
function startTimer() {
  stopTimers();
  game.timeLeft = game.baseTime;
  game.timerId = setInterval(() => {
    game.timeLeft -= 0.25;
    if (game.timeLeft <= 10 && Math.abs(game.timeLeft % 1) < 0.25) fx.sTick();
    if (game.timeLeft <= 0) { game.timeLeft = 0; updateTimerUI(); endRound("timeup"); return; }
    updateTimerUI();
  }, 250);
}
function refundTime(tier) { game.timeLeft = Math.min(game.baseTime * 1.5, game.timeLeft + 2 + (tier >= 2 ? 1 : 0)); updateTimerUI(); }
function updateTimerUI() {
  const num = $("tnum"), bar = $("tbar");
  if (!num) return;
  num.textContent = Math.ceil(game.timeLeft) + "с";
  num.classList.toggle("crit", game.timeLeft <= 10);
  if (bar) {
    bar.firstChild.style.width = Math.max(0, (game.timeLeft / game.baseTime) * 100) + "%";
    bar.classList.toggle("warn", game.timeLeft <= 20 && game.timeLeft > 10);
    bar.classList.toggle("crit", game.timeLeft <= 10);
  }
}
function startStopwatch() {
  stopTimers();
  game.swStart = performance.now();
  game.timerId = setInterval(() => {
    game.elapsed = (performance.now() - game.swStart) / 1000;
    const num = $("tnum"); if (num) num.textContent = game.elapsed.toFixed(1) + "с";
  }, 100);
}
function updateBlitzProgress() { const p = $("blitz-prog"); if (p) p.textContent = `${game.found.length} из ${game.targetN}` + (game.penaltySec ? ` · +${game.penaltySec}с` : ""); }
function updateChainTag() { const t = $("chain-tag"); if (t) t.textContent = chainLabel(); }
function stopTimers() { if (game && game.timerId) { clearInterval(game.timerId); game.timerId = null; } }

// ───────────────────────── подсказки (платные) ─────────────────────────
const HINTS = [
  { level: "prefixes", em: "📊", title: "Какие вторые буквы", cost: 8 },
  { level: "pattern", em: "🔤", title: "Шаблон слова", cost: 12 },
  { level: "ending", em: "🔚", title: "Окончание слова", cost: 12 },
  { level: "word", em: "💡", title: "Открыть слово целиком", cost: 25 },
];
const hintsFree = () => game && game.mode === "zen";

function openHint() {
  if (!game || !game.active) return;
  if (game.battle && game.eliminated) { toast("Ты выбыл — подсказки недоступны", "warn"); return; }
  const free = hintsFree();
  const avail = roundScore();
  const rows = HINTS.map((h) => {
    const cost = free ? 0 : h.cost;
    const ok = free || avail >= cost;
    return `<button class="hint-opt" data-hint="${h.level}" data-cost="${cost}" ${ok ? "" : "disabled"}>
      <span>${h.em} ${h.title}</span><span class="hint-cost">${free ? "бесплатно" : "−" + cost}</span></button>`;
  }).join("");
  openSheet(`<h2>Подсказка 💡</h2>
    <p class="sub">Очков в запасе: <b class="hint-avail">${free ? "∞" : avail}</b>. Подсказка списывает очки — без них её не взять.</p>
    <div class="hint-out" id="hint-out">${(!free && avail === 0) ? "Сначала набери очки — подсказки покупаются за них" : "Выбери тип подсказки"}</div>
    <div class="sheet-actions">${rows}<button class="big-btn sec" id="h-close">Закрыть</button></div>`);
  const sheet = $("sheet-root").querySelector(".sheet");
  sheet.querySelectorAll("[data-hint]").forEach((b) => { b.onclick = () => doHint(b.dataset.hint, Number(b.dataset.cost)); });
  $("h-close").onclick = closeSheet;
}

function refreshHintButtons() {
  const sheet = $("sheet-root").querySelector(".sheet"); if (!sheet) return;
  const free = hintsFree(); const avail = roundScore();
  sheet.querySelectorAll("[data-hint]").forEach((b) => { b.disabled = !free && avail < Number(b.dataset.cost); });
  const av = sheet.querySelector(".hint-avail"); if (av) av.textContent = free ? "∞" : avail;
}

async function doHint(level, cost) {
  const free = hintsFree();
  cost = free ? 0 : cost;
  if (!free && roundScore() < cost) { toast("Не хватает очков на подсказку", "warn"); return; }
  let r;
  try { r = await api.hint({ letter: game.letter, length: game.length, found: game.found, level, strictness: game.strictness }); }
  catch { toast("Ошибка подсказки", "err"); return; }
  if (r.done) { $("hint-out").textContent = "Все слова уже найдены! 🎉"; return; }

  game.hintsUsed += 1;
  game.hintPenalty += cost;          // списываем очки
  renderScore();
  if (game.battle) pollRoom();       // сразу синхронизируем уменьшенный счёт
  refreshHintButtons();

  const out = $("hint-out");
  if (r.kind === "prefixes") {
    out.innerHTML = "Слова начинаются на:<br>" + r.groups.map(([p, c]) => `<b>${esc(p)}…</b> ×${c}`).join(" · ");
    announce("Подсказка по вторым буквам");
  } else if (r.kind === "pattern") {
    out.innerHTML = `<span class="hint-pattern">${esc(r.pattern)}</span>`;
    announce("Шаблон: " + r.pattern.replace(/_/g, "пропуск"));
  } else if (r.kind === "ending") {
    out.innerHTML = `<span class="hint-pattern">${esc(r.pattern)}</span>`;
    announce("Окончание: " + r.pattern.replace(/_/g, "пропуск"));
  } else if (r.kind === "word") {
    out.innerHTML = `<span class="hint-pattern">${esc(r.word)}</span>`;
    game.usedRevealWord = true;
    if (!game.hinted.includes(r.word)) game.hinted.push(r.word);
    toast("Слово открыто — впиши его", "ok", "🔑");
    announce("Слово: " + r.word);
  }
}

// ───────────────────────── показать слова ─────────────────────────
function confirmReveal() {
  openSheet(`<h2>Показать оставшиеся слова?</h2>
    <p class="sub">Раунд завершится. Заработанные очки сохранятся, но бонус за полную зачистку сгорит.</p>
    <div class="sheet-actions">
      <button class="big-btn danger" id="do-reveal">Да, показать</button>
      <button class="big-btn sec" id="no-reveal">Отмена</button>
    </div>`);
  $("do-reveal").onclick = async () => { closeSheet(); await doReveal(); };
  $("no-reveal").onclick = closeSheet;
}
async function doReveal() {
  let r;
  try { r = await api.reveal({ letter: game.letter, length: game.length, found: game.found, strictness: settings.strictness }); }
  catch { toast("Ошибка", "err"); return; }
  game.revealedAll = true;
  game._missing = r.missing;
  endRound("reveal");
}

// ───────────────────────── завершение раунда / результаты ─────────────────────────
function endRound(reason) {
  if (!game || !game.active) return;
  game.active = false;
  stopTimers();
  store.clearProgress();

  // финальный счёт
  let completion = 0, clean = 0, leftover = 0;
  const perfect = game.total > 0 && game.found.length >= game.total;
  if (MODES[game.mode].scoring) {
    if (perfect && !game.revealedAll) completion = Math.round(roundScore() * 0.5);
    if (perfect && game.hintsUsed === 0 && !game.usedRevealWord) clean = 25;
    if (MODES[game.mode].timed) leftover = Math.floor(comboMult(game.maxCombo) * game.timeLeft / 10);
  }
  let final;
  if (MODES[game.mode].blitz) {
    final = Math.max(0, Math.round(1000 - game.elapsed * 5 - game.penaltySec * 15 + game.found.length * 10));
  } else if (game.mode === "marathon") {
    final = game.chainScore + roundScore() + completion + clean;
  } else {
    final = roundScore() + completion + clean + leftover;
  }

  // статистика марафона / выживания
  const s = store.getStats();
  s.games += 1;
  if (game.mode === "marathon") s.marathonLetters = Math.max(s.marathonLetters, game.lettersCleared);
  if (game.mode === "survival") s.survivalBest = Math.max(s.survivalBest, game.found.length);
  store.saveStats(s);

  // рекорд + XP
  let isBest = false;
  if (MODES[game.mode].scoring) {
    const keyLetter = game.mode === "marathon" ? "🔗" : game.letter;
    isBest = store.setBest(game.mode, keyLetter, game.length, final);
    store.addXP(final / 10);
  }
  // «слово дня»
  if (game.mode === "daily") {
    const prev = store.getDaily(localDate());
    store.setDaily(localDate(), { done: true, score: Math.max(final, prev ? prev.score : 0), letter: game.letter, length: game.length });
  }
  unlockAch();

  showResults({ reason, final, perfect, completion, clean, leftover, isBest });
}

function showResults(r) {
  const g = game;
  const ctxLetter = g.mode === "marathon" ? `${g.lettersCleared} букв` : `буква ${esc(g.letter.toUpperCase())}`;
  const ctxLen = g.length === "any" ? "любая длина" : g.length + " букв";
  const title = r.perfect ? "Идеальная зачистка! 🏆" : r.reason === "dead" ? "Игра окончена 💀" : r.reason === "timeup" ? "Время вышло ⏱️" : "Результат";
  const streakLine = g.mode === "daily" ? `<div class="result-line">🔥 серия дней: ${store.dailyStreak(localDate())}</div>` : "";

  const stats = [];
  stats.push(`<div class="rstat"><strong>${g.found.length}${g.mode === "marathon" ? "" : "/" + g.total}</strong><span>найдено</span></div>`);
  if (g.maxCombo >= 3) stats.push(`<div class="rstat"><strong>×${comboMult(g.maxCombo)}</strong><span>макс. комбо</span></div>`);
  if (MODES[g.mode].blitz) stats.push(`<div class="rstat"><strong>${g.elapsed.toFixed(1)}с</strong><span>время</span></div>`);
  if (r.completion) stats.push(`<div class="rstat"><strong>+${r.completion}</strong><span>за зачистку</span></div>`);
  if (r.clean) stats.push(`<div class="rstat"><strong>+${r.clean}</strong><span>без подсказок</span></div>`);
  if (r.leftover) stats.push(`<div class="rstat"><strong>+${r.leftover}</strong><span>за время</span></div>`);

  const scoreHtml = MODES[g.mode].scoring
    ? `<div class="result-score"><div class="big" id="rscore">0</div></div>${r.isBest ? '<div style="text-align:center"><span class="ribbon">🎉 НОВЫЙ РЕКОРД!</span></div>' : ""}`
    : `<div class="result-score"><div class="big">${g.found.length}</div></div><div class="result-line">слов найдено в режиме Дзен</div>`;

  const near = g.nearMiss.length
    ? `<div class="set-group"><h3>Слов нет в словаре — добавить?</h3><div class="miss-list" id="near-list">${g.nearMiss.map((w) => `<span class="chip missed">${esc(w)}</span>`).join("")}</div><button class="big-btn sec" id="add-words">＋ Предложить эти слова</button></div>`
    : "";

  const dailyShare = g.mode === "daily" ? `<button class="big-btn sec" id="share-btn">📤 Поделиться результатом</button>` : "";
  const missBtn = (!r.perfect && !g.revealedAll)
    ? `<button class="big-btn sec" id="show-missed">👁 Показать пропущенные</button>` : "";

  openSheet(`<h2>${title}</h2>
    <div class="result-line">${ctxLetter} · ${ctxLen} · ${MODES[g.mode].name}</div>
    ${streakLine}
    ${scoreHtml}
    <div class="result-stats">${stats.join("")}</div>
    <div id="missed-slot"></div>
    ${near}
    <div class="sheet-actions">
      ${dailyShare}
      ${missBtn}
      <button class="big-btn" id="again">↻ Та же буква снова</button>
      <button class="big-btn sec" id="new-letter">🎲 Новая буква</button>
      <button class="big-btn sec" id="to-home">🏠 В меню</button>
    </div>`);

  if (MODES[g.mode].scoring) countUp($("rscore"), r.final);
  if (g.revealedAll && g._missing) renderMissed(g._missing);

  const add = $("add-words");
  if (add) add.onclick = () => submitSuggestions(g.nearMiss, add);
  if ($("share-btn")) $("share-btn").onclick = () => shareDaily(r.final);
  if ($("show-missed")) $("show-missed").onclick = async (e) => {
    e.target.disabled = true;
    try {
      const rr = await api.reveal({ letter: g.letter, length: g.length, found: g.found, strictness: settings.strictness });
      renderMissed(rr.missing); e.target.style.display = "none";
    } catch { toast("Ошибка", "err"); }
  };
  $("again").onclick = () => replay(false);
  $("new-letter").onclick = () => replay(true);
  $("to-home").onclick = () => { closeSheet(); leaveGame(); };
}

function renderMissed(words) {
  const slot = $("missed-slot");
  const CAP = 200; // не засыпаем DOM тысячами чипов в режиме «любая длина» на большом словаре
  const shown = words.slice(0, CAP);
  const more = words.length - shown.length;
  const note = more > 0 ? `<div class="result-line" style="margin-top:6px">…и ещё ${more}</div>` : "";
  slot.innerHTML = `<div class="set-group"><h3>Пропущенные слова (${words.length})</h3><div class="miss-list">${shown.map((w) => `<span class="chip missed">${esc(w)}</span>`).join("")}</div>${note}</div>`;
}

async function submitSuggestions(words, btn) {
  if (btn) { btn.disabled = true; btn.textContent = "Отправляю…"; }
  let added = 0, known = 0, dup = 0, failed = 0, bad = 0;
  for (const w of words) {
    try {
      const r = await api.suggest(w);
      if (r.ok) added++; else if (r.reason === "exists") known++; else dup++;
    } catch (e) {
      if (e && e.status >= 400 && e.status < 500) bad++;        // некорректное слово — отбрасываем
      else { store.addSuggestionLocal(w); failed++; }           // нет связи — сохраним и дотправим позже
    }
  }
  const parts = [];
  if (added) parts.push(`добавлено: ${added}`);
  if (known) parts.push(`уже в словаре: ${known}`);
  if (dup) parts.push(`уже предложено: ${dup}`);
  if (bad) parts.push(`некорректно: ${bad}`);
  if (failed) parts.push(`сохранено локально: ${failed}`);
  if (btn) btn.textContent = parts.length ? "✓ " + parts.join(", ") : "Готово";
  if (added) toast("Спасибо! Слова уйдут на проверку", "ok", "📝");
  else if (failed) toast("Нет связи — сохранили локально, отправим позже", "warn");
  else if (bad) toast("Некорректное слово", "warn");
  else if (known || dup) toast("Эти слова уже известны", "", "ℹ️");
  return { added, known, dup, failed, bad };
}

// при старте дотправляем слова, сохранённые офлайн (если связь появилась)
async function flushLocalSuggestions() {
  const pending = store.getSuggestionsLocal();
  if (!pending.length || !meta.totalWords) return;
  const left = [];
  for (const w of pending) {
    try { await api.suggest(w); }
    catch (e) { if (!(e && e.status >= 400 && e.status < 500)) left.push(w); }   // 4xx — выбрасываем, не копим вечно
  }
  store.setSuggestionsLocal(left);
}

function shareDaily(score) {
  const g = game;
  const blocks = Math.round((g.found.length / Math.max(1, g.total)) * 10);
  const bar = "🟩".repeat(blocks) + "⬜".repeat(10 - blocks);
  const text = `Слова на букву · ${localDate()}\nБуква ${g.letter.toUpperCase()} (${g.length} букв)\n${g.found.length}/${g.total} ${bar}\nОчки: ${score}`;
  if (navigator.share) navigator.share({ text }).catch(() => {});
  else if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Скопировано!", "ok", "📋"));
  else toast(text);
}

async function replay(newLetter) {
  closeSheet();
  const payload = { strictness: settings.strictness, length: game.length };
  if (game.mode === "daily") { payload.letterSource = "daily"; payload.date = localDate(); }
  else if (newLetter) payload.letterSource = "random";
  else { payload.letterSource = "pick"; payload.letter = game.letter; }
  try {
    const r = await api.newGame(payload);
    game = newRound(game.mode, r);
    enterGame(false);
  } catch (e) { toast("Ошибка", "err"); leaveGame(); }
}

function countUp(node, to) {
  if (settings.motion === "calm") { node.textContent = to; return; }
  const start = performance.now(), dur = 600;
  const step = (now) => {
    const t = Math.min(1, (now - start) / dur);
    node.textContent = Math.round(to * (1 - Math.pow(1 - t, 3)));
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

// ───────────────────────── авто-сохранение ─────────────────────────
function saveRound() {
  if (!game || game.battle) return; // битву и таймерные режимы не сохраняем
  const m = MODES[game.mode];
  if (m.timed || m.blitz) return;
  store.saveProgress(game);
}

// ───────────────────────── достижения / уровень ─────────────────────────
function unlockAch() {
  const fresh = store.checkAchievements();
  for (const a of fresh) { fx.banner(`${a.em} ${a.name}`); toast("Достижение: " + a.name, "ok", a.em); }
  const { level, pct } = store.levelInfo(store.getStats().xp);
  $("xp-fill").style.width = pct + "%"; $("xp-tag").textContent = "Ур. " + level;
}

function openAchievements() {
  const got = store.getUnlocked();
  const cards = store.ACHIEVEMENTS.map((a) => `<div class="ach ${got[a.id] ? "got" : ""}"><span class="ach-em">${a.em}</span><div class="ach-txt"><b>${a.name}</b><span>${a.desc}</span></div></div>`).join("");
  const s = store.getStats();
  openSheet(`<h2>Достижения 🏅</h2>
    <div class="result-stats">
      <div class="rstat"><strong>${s.wordsTotal}</strong><span>слов всего</span></div>
      <div class="rstat"><strong>${s.games}</strong><span>игр</span></div>
      <div class="rstat"><strong>${s.perfects}</strong><span>зачисток</span></div>
    </div>
    <div class="ach-grid">${cards}</div>
    <div class="sheet-actions"><button class="big-btn sec" id="ach-close">Закрыть</button></div>`);
  $("ach-close").onclick = closeSheet;
}

// ───────────────────────── настройки ─────────────────────────
function openSettings() {
  const seg = (key, opts) => `<div class="choices">${opts.map(([v, l]) => `<button class="choice ${settings[key] === v ? "is-active" : ""}" data-k="${key}" data-v="${v}">${l}</button>`).join("")}</div>`;
  const toggle = (key) => `<div class="toggle ${settings[key] ? "on" : ""}" data-toggle="${key}" role="switch" tabindex="0" aria-checked="${settings[key]}"></div>`;
  const swatches = ["indigo", "teal", "rose", "amber"].map((a) => `<div class="swatch ${settings.accent === a ? "is-active" : ""}" data-accent="${a}" role="button" tabindex="0" aria-label="Акцент ${a}" style="background:${{ indigo: "#6366f1", teal: "#14b8a6", rose: "#f43f5e", amber: "#f59e0b" }[a]}"></div>`).join("");

  openSheet(`<h2>Настройки ⚙️</h2>
    <div class="set-group"><h3>Оформление</h3>
      <div class="set-row"><div class="lbl">Тема</div>${seg("theme", [["auto", "Авто"], ["dark", "Тёмная"], ["light", "Светлая"], ["contrast", "Контраст"]])}</div>
      <div class="set-row"><div class="lbl">Акцент</div><div class="swatches">${swatches}</div></div>
      <div class="set-row"><div class="lbl">Анимации</div>${seg("motion", [["auto", "Авто"], ["full", "Все"], ["calm", "Спокойно"]])}</div>
    </div>
    <div class="set-group"><h3>Отклик</h3>
      <div class="set-row"><div class="lbl">Звук</div>${toggle("sound")}</div>
      <div class="set-row"><div class="lbl">Вибрация<small>${navigator.vibrate ? "" : "не поддерживается"}</small></div>${toggle("haptics")}</div>
    </div>
    <div class="set-group"><h3>Игра</h3>
      <div class="set-row"><div class="lbl">Клавиатура<small>экранная не переключает язык</small></div>${seg("inputMode", [["in_app", "Экранная"], ["native", "Системная"]])}</div>
      <div class="set-row"><div class="lbl">Буква ё<small>в «мягком» режиме ё = е</small></div>${seg("strictness", [["lenient", "ё = е"], ["strict", "Строго"]])}</div>
      <div class="set-row"><div class="lbl">Прятать остаток<small>не показывать, сколько осталось</small></div>${toggle("blindCount")}</div>
      <div class="set-row"><div class="lbl">Время (На время)</div>${seg("timer", [[60, "60с"], [90, "90с"], [120, "120с"]])}</div>
      <div class="set-row"><div class="lbl">Жизни (Выживание)</div>${seg("lives", [[1, "1"], [3, "3"], [5, "5"]])}</div>
    </div>
    <div class="set-group"><h3>Словарь</h3>
      <p class="sheet-note">Знаешь слово, которого нет в игре? Предложи — добавим после проверки.</p>
      <div class="suggest-row"><input id="sg-word" class="word-input bf" maxlength="40" placeholder="Слово…" autocomplete="off" autocapitalize="off"><button class="big-btn sec" id="sg-send">Предложить</button></div>
    </div>
    <div class="sheet-actions"><button class="big-btn" id="set-done">Готово</button></div>`);

  const sheet = $("sheet-root").querySelector(".sheet");
  sheet.addEventListener("click", async (e) => {
    const choice = e.target.closest(".choice");
    const tog = e.target.closest(".toggle");
    const sw = e.target.closest(".swatch");
    if (choice) {
      const k = choice.dataset.k; let v = choice.dataset.v;
      if (k === "timer" || k === "lives") v = Number(v);
      const wasStrict = settings.strictness;
      settings[k] = v; persist();
      sheet.querySelectorAll(`.choice[data-k="${k}"]`).forEach((b) => b.classList.toggle("is-active", b.dataset.v == choice.dataset.v));
      if (k === "theme" || k === "motion") applyAppearance();
      if (k === "strictness" && v !== wasStrict) { await refreshMeta(); if (!game) renderHome(); }
      if (k === "inputMode") {
        toast(v === "in_app" ? "Экранная клавиатура" : "Системная клавиатура", "", "⌨️");
        if (game) { buffer = $("word-input").value; buildKeyboard(); focusInput(); renderCells(); }
      }
    } else if (tog) {
      const k = tog.dataset.toggle; settings[k] = !settings[k]; persist();
      tog.classList.toggle("on", settings[k]); tog.setAttribute("aria-checked", settings[k]);
      applyAppearance();
      if (k === "blindCount" && game) updateRing();
    } else if (sw) {
      settings.accent = sw.dataset.accent; persist();
      sheet.querySelectorAll(".swatch").forEach((s) => s.classList.toggle("is-active", s.dataset.accent === settings.accent));
      applyAppearance();
    }
  });
  // клавиатура: Enter/Space активируют переключатели и свотчи (они не <button>)
  sheet.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" && e.key !== " ") return;
    const t = e.target.closest(".toggle, .swatch");
    if (t) { e.preventDefault(); t.click(); }
  });
  const sgBtn = $("sg-send");
  if (sgBtn) sgBtn.onclick = async () => {
    const inp = $("sg-word"); const w = (inp.value || "").trim();
    if (!w) { toast("Введите слово", "warn"); return; }
    await submitSuggestions([w], sgBtn);
    inp.value = "";
    setTimeout(() => { const b = $("sg-send"); if (b) { b.textContent = "Предложить"; b.disabled = false; } }, 2500);
  };
  $("set-done").onclick = () => { closeSheet(); if (!game) renderHome(); };
}

// ───────────────────────── листы (sheets) ─────────────────────────
function openSheet(html) {
  clearInterval(roomsListTimer); roomsListTimer = null; // любой новый лист останавливает опрос списка комнат
  const root = $("sheet-root");
  root.innerHTML = "";
  const scrim = el("div", "scrim");
  const sheet = el("div", "sheet", '<div class="sheet-grab" aria-hidden="true"></div>' + html);
  scrim.onclick = closeSheet;
  root.append(scrim, sheet);
  return sheet;
}
function closeSheet() {
  clearInterval(roomsListTimer); roomsListTimer = null;
  const root = $("sheet-root");
  [...root.children].forEach((c) => {
    c.classList.add("closing");
    setTimeout(() => c.remove(), 300);
  });
  // вернуть фокус в поле ввода, если идёт активная партия (иначе на телефоне
  // с системной клавиатурой она закроется после каждого листа)
  if (game && game.active && $("game").classList.contains("is-active")) focusInput();
}
const sheetOpen = () => $("sheet-root").children.length > 0;

// ───────────────────────── БИТВА (комнаты) ─────────────────────────
const BATTLE_POLL_MS = 1200;
const BATTLE_MODE_LIST = [
  { id: "classic", em: "🎯", name: "Зачистка" },
  { id: "time_attack", em: "⏱️", name: "На время" },
  { id: "survival", em: "❤️", name: "Выживание" },
  { id: "blitz", em: "⚡", name: "Спринт" },
];
const BATTLE_MODES_SET = new Set(BATTLE_MODE_LIST.map((m) => m.id));
const BATTLE_MODE_LABEL = Object.fromEntries(BATTLE_MODE_LIST.map((m) => [m.id, m.em + " " + m.name]));
let roomsListTimer = null;
const battleName = () => store.getName() || "";

const currentName = () => (($("b-name") && $("b-name").value) || battleName() || "").trim();
const nameField = (val) => `<div class="set-group"><h3>Твоё имя</h3><input id="b-name" class="word-input bf" maxlength="20" placeholder="Имя" value="${esc(val != null ? val : battleName())}"></div>`;

function openBattleMenu() {
  fx.unlockAudio();
  openSheet(`<h2>Битва с друзьями 🏆</h2>
    <p class="sub">Играйте вместе на своих устройствах (в одной Wi-Fi сети). Зайдите в открытую комнату или создайте свою.</p>
    ${nameField()}
    <div class="sheet-actions">
      <button class="big-btn" id="b-create">➕ Создать комнату</button>
      <button class="big-btn sec" id="b-join">🔑 Войти по коду</button>
    </div>
    <div class="set-group"><h3>Открытые комнаты</h3><div class="rooms-list" id="rooms-list">Загрузка…</div></div>`);
  $("b-create").onclick = openCreateRoom;
  $("b-join").onclick = openJoinRoom;
  refreshRoomsList();
  roomsListTimer = setInterval(refreshRoomsList, 2500);
}

async function refreshRoomsList() {
  let data;
  try { data = await api.roomsList(); } catch { return; }
  const box = $("rooms-list"); if (!box) return; // лист закрыт
  const rooms = data.rooms || [];
  if (!rooms.length) { box.innerHTML = '<div class="rooms-empty">Пока пусто — создай первую комнату!</div>'; return; }
  box.innerHTML = rooms.map((r) => {
    const lenL = r.length === "any" ? "любая" : r.length + " букв";
    const state = r.started ? `раунд ${r.round}` : "лобби";
    return `<button class="room-row" data-code="${esc(r.code)}">
      <div class="rr-main"><b>${esc(r.host)}</b><small>${BATTLE_MODE_LABEL[r.mode] || r.mode} · ${lenL} · ${state}</small></div>
      <div class="rr-side"><span class="rr-players">👥 ${r.online}/${r.players}</span><span class="rr-code">${esc(r.code)}</span></div></button>`;
  }).join("");
  box.querySelectorAll(".room-row").forEach((b) => { b.onclick = () => joinByCode(b.dataset.code); });
}

function openCreateRoom() {
  battleCfg.name = currentName();
  renderCreateSheet();
}

function renderCreateSheet() {
  const chips = (key, opts) => opts.map(([v, l]) => `<button class="choice ${String(battleCfg[key]) === String(v) ? "is-active" : ""}" data-bk="${key}" data-v="${v}">${l}</button>`).join("");
  const modeChips = BATTLE_MODE_LIST.map((m) => `<button class="choice ${battleCfg.mode === m.id ? "is-active" : ""}" data-bk="mode" data-v="${m.id}">${m.em} ${m.name}</button>`).join("");
  const lenOpts = [["any", "Любая"]].concat(meta.lengths.map((l) => [String(l.len), String(l.len)]));
  const timerRow = battleCfg.mode === "time_attack"
    ? `<div class="set-group"><h3>Таймер</h3><div class="choices">${chips("timer", [["60", "60с"], ["90", "90с"], ["120", "120с"], ["180", "180с"]])}</div></div>` : "";
  const livesRow = battleCfg.mode === "survival"
    ? `<div class="set-group"><h3>Жизни</h3><div class="choices">${chips("lives", [["1", "1"], ["2", "2"], ["3", "3"], ["5", "5"]])}</div></div>` : "";
  openSheet(`<h2>Создать комнату</h2>
    ${nameField(battleCfg.name)}
    <div class="set-group"><h3>Режим</h3><div class="choices">${modeChips}</div></div>
    <div class="set-group"><h3>Длина слова</h3><div class="choices">${chips("length", lenOpts)}</div></div>
    ${timerRow}${livesRow}
    <div class="sheet-actions"><button class="big-btn" id="b-go">Создать комнату</button><button class="big-btn sec" id="b-back">Назад</button></div>`);
  const sheet = $("sheet-root").querySelector(".sheet");
  sheet.addEventListener("click", (e) => {
    const c = e.target.closest(".choice[data-bk]"); if (!c) return;
    const k = c.dataset.bk, v = c.dataset.v;
    if (k === "mode") { battleCfg.name = currentName(); battleCfg.mode = v; renderCreateSheet(); return; }
    battleCfg[k] = k === "length" ? (v === "any" ? "any" : Number(v)) : Number(v);
    sheet.querySelectorAll(`.choice[data-bk="${k}"]`).forEach((b) => b.classList.toggle("is-active", b.dataset.v === v));
  });
  $("b-go").onclick = createRoom;
  $("b-back").onclick = openBattleMenu;
}

function openJoinRoom() {
  openSheet(`<h2>Войти по коду</h2>
    ${nameField()}
    <div class="set-group"><h3>Код комнаты</h3><input id="b-code" class="word-input bf bcode" maxlength="4" placeholder="ABCD" value="${esc(prefillCode || "")}"></div>
    <div class="sheet-actions"><button class="big-btn" id="b-go">Войти</button><button class="big-btn sec" id="b-back">Назад</button></div>`);
  $("b-go").onclick = () => joinByCode(($("b-code").value || "").trim().toUpperCase());
  $("b-back").onclick = openBattleMenu;
}

async function createRoom() {
  const name = currentName() || "Игрок";
  store.saveName(name);
  try {
    const r = await api.roomCreate({
      name, mode: battleCfg.mode, length: battleCfg.length,
      timer: battleCfg.mode === "time_attack" ? battleCfg.timer : 0,
      lives: battleCfg.lives, strictness: settings.strictness,
    });
    room = { code: r.code, pid: r.pid, isHost: true, phase: "lobby", lastRound: 0, fails: 0 };
    enterLobby(r.room);
  } catch (e) { toast(e.message || "Не удалось создать комнату", "err"); }
}

async function joinByCode(code) {
  code = (code || "").trim().toUpperCase();
  if (code.length < 4) { toast("Нужен код из 4 символов", "warn"); return; }
  const name = currentName() || "Игрок";
  store.saveName(name);
  try {
    const r = await api.roomJoin({ code, name });
    room = { code: r.code, pid: r.pid, isHost: false, phase: "lobby", lastRound: 0, fails: 0 };
    enterLobby(r.room);
  } catch (e) { toast(e.message || "Комната не найдена", "err"); }
}

function lobbyCfg(rs) {
  const mode = BATTLE_MODE_LABEL[rs.mode] || "Зачистка";
  const len = rs.length === "any" ? "любая длина" : rs.length + " букв";
  const extra = rs.mode === "time_attack" ? ` · ${rs.timer}с` : rs.mode === "survival" ? ` · ${rs.lives} жизни` : "";
  return `${mode} · ${len}${extra}`;
}

function enterLobby(rs) {
  prefillCode = "";
  closeSheet();
  room.phase = "lobby";
  room.lastRound = rs.round;
  showScreen("lobby");
  $("lobby-code").textContent = rs.code;
  renderLobby(rs);
  startRoomPoll();
  persistRoom();
}

function renderLobby(rs) {
  room.isHost = rs.hostPid === room.pid;
  $("lobby-cfg").textContent = lobbyCfg(rs);
  $("lobby-count").textContent = `(${rs.players.length})`;
  const box = $("lobby-players"); box.innerHTML = "";
  rs.players.forEach((p) => {
    const row = el("div", "lp" + (p.pid === room.pid ? " me" : ""),
      `<span class="lp-dot ${p.online ? "" : "off"}"></span><span class="lp-name">${esc(p.name)}${p.pid === room.pid ? " (ты)" : ""}</span>${p.isHost ? '<span class="lp-host">ХОСТ</span>' : ""}`);
    box.append(row);
  });
  $("lobby-start").style.display = room.isHost ? "" : "none";
  $("lobby-wait").hidden = room.isHost;
}

async function lobbyStart() {
  try { const r = await api.roomStart({ code: room.code, pid: room.pid }); startBattleRound(r.room); }
  catch (e) { toast(e.message || "Ошибка", "err"); }
}

function shareRoom() {
  const url = `${location.origin}/?room=${room.code}`;
  const text = `Заходи в битву «Слова на букву»!\nКод: ${room.code}\n${url}`;
  if (navigator.share) navigator.share({ text }).catch(() => {});
  else if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Скопировано!", "ok", "📋")).catch(() => toast(text));
  else toast(text);
}

// ── поллинг состояния комнаты ──
function startRoomPoll() { stopRoomPoll(); room.pollId = setInterval(pollRoom, BATTLE_POLL_MS); pollRoom(); }
function stopRoomPoll() { if (room && room.pollId) { clearInterval(room.pollId); room.pollId = null; } }

async function pollRoom() {
  if (!room) return;
  const body = { code: room.code, pid: room.pid };
  // прогресс шлём только во время раунда — иначе на экране итогов поллинг
  // переотправлял бы старый счёт и мешал сбросу при новом раунде
  if (room.phase === "battle" && game && game.battle) {
    body.round = game.round; body.score = totalScore(); body.found = game.found.length;
    body.combo = game.combo; body.done = !!game.done; body.words = game.found;
  }
  let rs;
  try { rs = (await api.roomSync(body)).room; }
  catch (e) {
    if (!room) return;                 // вышли из комнаты, пока ждали ответ
    room.fails = (room.fails || 0) + 1;
    if (room.fails >= 3) { toast("Комната недоступна", "warn"); leaveRoom(); }
    return;
  }
  if (!room) return;                   // leaveRoom мог обнулить room во время await
  room.fails = 0;
  onRoomState(rs);
}

function onRoomState(rs) {
  if (!room) return;
  room.isHost = rs.hostPid === room.pid;
  if (room.phase === "lobby") {
    renderLobby(rs);
    if (rs.started && rs.round > room.lastRound) startBattleRound(rs);
  } else if (room.phase === "battle" && game) {
    if (rs.round > game.round) { startBattleRound(rs); return; }
    renderLeaderboard(rs);
    if (game.timer > 0) syncBattleTimer(rs);
    if (rs.finished && game.active) endBattle(rs);
  } else if (room.phase === "results" && game) {
    if (rs.round > game.round) startBattleRound(rs);
  }
}

// ── раунд битвы ──
function startBattleRound(rs) {
  closeSheet();
  stopTimers();        // на случай, если остался таймер прошлой одиночной партии
  stopBattleTicker();
  room.phase = "battle";
  room.lastRound = rs.round;
  room.isHost = rs.hostPid === room.pid;
  const mode = BATTLE_MODES_SET.has(rs.mode) ? rs.mode : "classic";
  game = newRound(mode, { letter: rs.letter, length: rs.length, total: rs.total, seed: null });
  game.battle = true;
  game.done = false;
  game.eliminated = false;
  game.strictness = rs.strict ? "strict" : "lenient";
  game.timer = mode === "time_attack" ? (rs.timer || 0) : 0;
  game.baseTime = game.timer;
  game.lives = rs.lives || 3;
  game.livesLeft = rs.lives || 3;
  game.targetN = mode === "blitz" ? Math.min(10, rs.total) : 0;
  game.round = rs.round;
  game._scored = false;
  clearInput();
  showScreen("game");
  renderGame();
  buildKeyboard();
  renderLeaderboard(rs);
  if (game.timer > 0) syncBattleTimer(rs);
  focusInput();
  persistRoom();
}

function renderLeaderboard(rs) {
  const lb = $("leaderboard"); lb.innerHTML = "";
  const denom = rs.mode === "blitz" ? Math.min(10, rs.total || 0) : rs.total;
  rs.players.forEach((p, i) => {
    const card = el("div", "lb" + (p.pid === room.pid ? " me" : "") + (i === 0 && p.score > 0 ? " lead" : ""));
    const pct = denom ? Math.round((Math.min(p.found, denom) / denom) * 100) : 0;
    const badge = p.done ? (rs.mode === "survival" ? ' <span class="done-badge">💀</span>' : ' <span class="done-badge">✓</span>') : "";
    card.innerHTML =
      `<div class="lb-top"><span class="lb-rank">${i + 1}</span><span class="lb-name">${esc(p.name)}</span></div>
       <div class="lb-score">${p.score}</div>
       <div class="lb-bar"><span style="width:${pct}%"></span></div>
       <div class="lb-foot">${p.found}${denom ? "/" + denom : ""}${badge}</div>`;
    lb.append(card);
  });
  if (game && game.battle) $("finish-btn").textContent = room.isHost ? "🏁 Завершить раунд" : "🚪 Выйти";
}

// ── таймер битвы (синхрон по серверному времени) ──
function syncBattleTimer(rs) {
  const remaining = Math.max(0, (rs.timer || 0) - ((rs.now || 0) - (rs.startedAt || 0)));
  game.endsAt = performance.now() + remaining * 1000;
  startBattleTicker();
}
function startBattleTicker() {
  if (game && game._tick) return;
  if (!game) return;
  game._tick = setInterval(() => {
    if (!game || !game.battle) { clearInterval(game._tick); if (game) game._tick = null; return; }
    const rem = Math.max(0, (game.endsAt - performance.now()) / 1000);
    if (rem <= 0 && !game.frozen) { game.frozen = true; pollRoom(); }  // время вышло — блокируем ввод и тянем финиш
    const num = $("tnum"), bar = $("tbar");
    if (num) { num.textContent = Math.ceil(rem) + "с"; num.classList.toggle("crit", rem <= 10); }
    if (bar) { bar.firstChild.style.width = Math.max(0, (rem / (game.baseTime || 1)) * 100) + "%"; bar.classList.toggle("crit", rem <= 10); }
    if (rem <= 10 && Math.abs(rem % 1) < 0.25) fx.sTick();
  }, 250);
}
function stopBattleTicker() { if (game && game._tick) { clearInterval(game._tick); game._tick = null; } }

// ── итоги раунда ──
function endBattle(rs) {
  room.phase = "results";
  game.active = false;
  stopBattleTicker();
  if (!game._scored) {
    game._scored = true;
    const me = rs.players.find((p) => p.pid === room.pid);
    // wordsTotal уже наращивается в bumpStats при каждом слове — здесь не дублируем
    if (me) { store.addXP(me.score / 10); const s = store.getStats(); s.games += 1; store.saveStats(s); unlockAch(); }
  }
  showStandings(rs);
}

function showStandings(rs) {
  const myRank = rs.players.findIndex((p) => p.pid === room.pid) + 1;
  const medals = ["🥇", "🥈", "🥉"];
  const denom = rs.mode === "blitz" ? Math.min(10, rs.total || 0) : rs.total;
  const doneText = (p) => p.done ? (rs.mode === "survival" ? " · выбыл" : " · собрал всё") : "";
  const wordsChips = (p) => (p.words && p.words.length)
    ? `<div class="stand-words">${p.words.map((w) => `<span class="chip">${esc(w)}</span>`).join("")}</div>` : "";
  const rows = rs.players.map((p, i) =>
    `<div class="stand-item">
       <div class="stand-row ${i === 0 ? "win" : ""}"><div class="stand-rank">${medals[i] || (i + 1)}</div>
       <div class="stand-name">${esc(p.name)}${p.pid === room.pid ? " (ты)" : ""}<small>${p.found}${denom ? "/" + denom : ""} слов${doneText(p)}</small></div>
       <div class="stand-score">${p.score}</div></div>${wordsChips(p)}</div>`).join("");
  const lenLbl = rs.length === "any" ? "любая длина" : rs.length + " букв";
  openSheet(`<h2>${myRank === 1 ? "Победа! 🏆" : "Итоги раунда"}</h2>
    <div class="result-line">Буква ${esc((rs.letter || game.letter || "").toUpperCase())} · ${lenLbl} · ${BATTLE_MODE_LABEL[rs.mode] || rs.mode} · раунд ${rs.round}${myRank ? ` · ты ${myRank}-й` : ""}</div>
    <div class="stand">${rows}</div>
    <div id="missed-slot"></div>
    <div class="sheet-actions">
      <button class="big-btn sec" id="b-reveal">👁 Показать все слова на букву</button>
      ${room.isHost ? '<button class="big-btn" id="b-again">🔄 Ещё раунд</button>' : '<div class="lobby-wait">Ждём следующий раунд от хоста…</div>'}
      <button class="big-btn sec" id="b-exit">🚪 Выйти из комнаты</button>
    </div>`);
  if (myRank === 1 && rs.players[0] && rs.players[0].score > 0) { fx.sWin(); fx.vWin(); fx.confetti(120); }
  $("b-reveal").onclick = async (e) => {
    e.target.disabled = true;
    try {
      const rr = await api.reveal({ letter: rs.letter, length: rs.length, found: [], strictness: rs.strict ? "strict" : "lenient" });
      renderMissed(rr.missing); e.target.style.display = "none";
    } catch { toast("Ошибка", "err"); e.target.disabled = false; }
  };
  if ($("b-again")) $("b-again").onclick = async () => {
    try { const r = await api.roomStart({ code: room.code, pid: room.pid }); startBattleRound(r.room); }
    catch (e) { toast(e.message || "Ошибка", "err"); }
  };
  $("b-exit").onclick = () => { closeSheet(); leaveRoom(); };
}

function onFinishClick() {
  if (game && game.battle) {
    if (room && room.isHost) {
      api.roomFinish({ code: room.code, pid: room.pid }).then((r) => onRoomState(r.room)).catch((e) => toast(e.message || "Ошибка", "err"));
    } else leaveRoom();
  } else endRound("finish");
}

async function leaveRoom() {
  stopRoomPoll();
  stopBattleTicker();
  const r = room;
  room = null; game = null;
  store.clearRoom();
  closeSheet();
  showScreen("home");
  renderHome();
  if (r) { try { await api.roomLeave({ code: r.code, pid: r.pid }); } catch { /* ignore */ } }
}

// ── переподключение к комнате после перезагрузки ──
function persistRoom() {
  if (!room) { store.clearRoom(); return; }
  // во время раунда сохраняем и сам прогресс (найденные слова/счёт), иначе reconnect
  // обнулил бы счёт игрока на сервере при следующем пульсе
  const snap = (game && game.battle) ? { ...game, _tick: null } : null;
  store.saveRoom({ code: room.code, pid: room.pid, game: snap });
}

async function resumeRoom() {
  const saved = store.loadRoom();
  if (!saved || !saved.code || !saved.pid || !meta.totalWords) return false;
  let rs;
  try { rs = (await api.roomSync({ code: saved.code, pid: saved.pid })).room; }
  catch { store.clearRoom(); return false; }
  if (!rs || !rs.players.some((p) => p.pid === saved.pid)) { store.clearRoom(); return false; }
  room = { code: saved.code, pid: saved.pid, isHost: rs.hostPid === saved.pid, phase: "lobby", lastRound: rs.round, fails: 0 };
  enterWordGame();
  if (rs.started && !rs.finished) {
    if (saved.game && saved.game.round === rs.round) restoreBattleGame(saved.game, rs);
    else startBattleRound(rs);
    startRoomPoll();
  } else if (rs.started && rs.finished) {
    // раунд уже завершён — сразу показываем итоги
    room.phase = "results"; room.lastRound = rs.round;
    const mode = BATTLE_MODES_SET.has(rs.mode) ? rs.mode : "classic";
    game = (saved.game && saved.game.round === rs.round) ? saved.game
      : newRound(mode, { letter: rs.letter, length: rs.length, total: rs.total, seed: null });
    game.active = false; game._tick = null; game.battle = true; game.round = rs.round;
    showScreen("game");
    renderGame(); renderLeaderboard(rs);
    showStandings(rs);
    startRoomPoll();
  } else {
    enterLobby(rs);   // лобби / не начатая игра — enterLobby сам запускает опрос
  }
  return true;
}

function restoreBattleGame(sg, rs) {
  closeSheet();
  stopTimers(); stopBattleTicker();
  room.phase = "battle"; room.lastRound = rs.round;
  game = sg;
  game.active = true; game.battle = true; game._tick = null; game.frozen = false;
  showScreen("game");
  renderGame(); buildKeyboard(); renderLeaderboard(rs);
  if (game.timer > 0) syncBattleTimer(rs);   // таймер пересчитываем по серверным часам
  focusInput();
}

// старт
boot();
