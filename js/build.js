// «Составь слова» — раскладываешь выпадающие буквы по клеткам и собираешь слова.
// Слова НЕ проверяются по словарю (игра на честность). Одиночная игра — чисто на
// клиенте; совместная 1×1 — тонкий клиент над серверным состоянием (общий поток
// букв). Стиль зеркалит code.js: всё состояние — на уровне модуля, без классов.
import * as api from "./api.js";
import * as fx from "./fx.js";
import * as store from "./store.js";
import { showScreen } from "./nav.js";

// ───────────────────────── утилиты ─────────────────────────
const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function toast(msg, type = "", emoji = "") {
  const t = el("div", "toast " + type, (emoji ? `<span class="em">${emoji}</span>` : "") + `<span>${esc(msg)}</span>`);
  $("toast-root").append(t);
  setTimeout(() => t.remove(), 2100);
}

// ── буквы: взвешенный по частоте пул (совпадает с сервером), упор на гласные, без ё/ъ ──
const LT_WEIGHTS = { а: 15, о: 12, е: 10, и: 9, у: 5, я: 4, ы: 3, ю: 2, э: 2, н: 8, т: 7, с: 6, р: 6, в: 5, л: 5, к: 4, м: 4, д: 4, п: 4, б: 3, г: 3, з: 3, й: 2, ь: 2, ч: 2, х: 2, ж: 2, ш: 2, ц: 1, щ: 1, ф: 1 };
const LT_POOL = Object.entries(LT_WEIGHTS).map(([c, w]) => c.repeat(w)).join("");
function nextLetter() { return LT_POOL[Math.floor(Math.random() * LT_POOL.length)]; }

const MODE_LABEL = { speed: "⏱️ Скорость", attempts: "🔢 Ходы", turns: "🔄 Пошагово" };
const MODE_DESC = {
  speed: "Кто быстрее соберёт все слова.",
  attempts: "Победа за меньшее число ходов (потраченных букв).",
  turns: "Одна буква на двоих каждый раунд — ходите по очереди, ждёте друг друга.",
};

// ───────────────────────── настройки (персистятся) ─────────────────────────
const NKEY = "slova:buildN";
const LKEY = "slova:buildLen";
let buildN = (() => { const v = parseInt(localStorage.getItem(NKEY), 10); return v >= 1 && v <= 10 ? v : 4; })();
let buildLen = (() => { const v = parseInt(localStorage.getItem(LKEY), 10); return v >= 3 && v <= 5 ? v : 4; })();
let buildMode = "speed";   // режим создаваемой совместной игры (не персистится)
function saveCfg() { try { localStorage.setItem(NKEY, String(buildN)); localStorage.setItem(LKEY, String(buildLen)); } catch { /* приватный режим */ } }

// ───────────────────────── состояние партии ─────────────────────────
let bg = null;    // текущая партия (solo или mp-side)
let net = null;   // серверная сессия: { code, pid, isHost, state }
let pollId = null;
let timerId = null;
let _saveTick = 0;
let _awaiting = false;  // ход в полёте — глушим опрос
let _syncSeq = 0;       // растёт при каждой локальной мутации — гасит устаревшие ответы
let buildListTimer = null;

const BSOLO_KEY = "slova:buildSolo";
const BNET_KEY = "slova:buildNet";

const name = () => store.getName() || "";

// ───────────────────────── формула очков (совпадает с сервером) ─────────────────────────
function wordsDone(words) { return words.filter((w) => w.done).length; }
function calcScore(g) {
  const done = wordsDone(g.words);
  const all = done === g.n;
  return Math.max(0, done * g.len * 10 + (all ? 50 : 0) - g.skips * 3);
}
function emptyWords(n, len) {
  return Array.from({ length: n }, () => ({ cells: Array(len).fill(""), done: false }));
}
function fmtTime(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  if (sec < 60) return `${sec} с`;
  return `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, "0")}`;
}
function elapsed() { return bg && bg.startTime ? (Date.now() - bg.startTime) / 1000 : 0; }

// ───────────────────────── листы (модалки) ─────────────────────────
function sheet(html) {
  const root = $("sheet-root");
  root.innerHTML = "";
  const scrim = el("div", "scrim");
  const s = el("div", "sheet", '<div class="sheet-grab" aria-hidden="true"></div>' + html);
  scrim.onclick = closeSheet;
  root.append(scrim, s);
  return s;
}
function closeSheet() {
  clearInterval(buildListTimer); buildListTimer = null;
  const root = $("sheet-root");
  [...root.children].forEach((c) => { c.classList.add("closing"); setTimeout(() => c.remove(), 300); });
}

// ───────────────────────── вход / меню ─────────────────────────
export function openBuild() {
  stopPoll(); stopTimer(); closeSheet();
  bg = null; net = null;
  clearSession();
  showScreen("build-home");
  renderBuildHome();
}

// deep-link ?build=КОД → меню + сразу открыть окно входа
export function openBuildInvite(codeStr) {
  stopPoll(); stopTimer(); closeSheet();
  bg = null; net = null;
  clearSession();   // как в openBuild/openDuelInvite — не тащим устаревшую сессию в переподключение
  showScreen("build-home");
  renderBuildHome();
  openDuelSheet((codeStr || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4));
}

function backToHub() { stopPoll(); stopTimer(); showScreen("hub"); }

function renderBuildHome() {
  const nrow = $("build-n-row"); nrow.innerHTML = "";
  for (let n = 1; n <= 10; n++) {
    const p = el("button", "pill" + (n === buildN ? " is-active" : ""), String(n));
    p.onclick = () => { buildN = n; saveCfg(); renderBuildHome(); };
    nrow.append(p);
  }
  const lrow = $("build-len-row"); lrow.innerHTML = "";
  [3, 4, 5].forEach((l) => {
    const p = el("button", "pill" + (l === buildLen ? " is-active" : ""), String(l));
    p.onclick = () => { buildLen = l; saveCfg(); renderBuildHome(); };
    lrow.append(p);
  });
  const rec = store.getBuildRecord(buildN, buildLen);
  $("build-solo-sub").textContent = `${buildN} слов × ${buildLen} букв` + (rec ? ` · рекорд ${rec}` : "");
  $("build-back-hub").onclick = backToHub;
  $("build-solo-btn").onclick = startSolo;
  $("build-duel-btn").onclick = () => openDuelSheet();
}

// ───────────────────────── одиночная игра ─────────────────────────
function startSolo() {
  fx.unlockAudio();
  net = null;
  bg = {
    mode: "solo", gmode: "solo", n: buildN, len: buildLen,
    words: emptyWords(buildN, buildLen),
    letter: nextLetter(), turns: 0, placed: 0, skips: 0,
    over: false, waiting: false, finishedAll: false,
    startTime: Date.now(),
  };
  $("build-oppbar").innerHTML = "";
  $("build-game-leave").onclick = leaveGame;
  showScreen("build-game");
  renderAll();
  startTimer();
  persistSolo();
}

function endSolo() {
  bg.over = true;
  stopTimer();
  bg.timeSec = Math.round(elapsed());
  bg.score = calcScore(bg);
  clearSession();
  const allDone = wordsDone(bg.words) === bg.n;
  if (allDone) { fx.sWin(); fx.vWin(); fx.confetti(); } else { fx.sMilestone(1); fx.vCorrect(); }
  const rec = store.setBuildRecord(bg.n, bg.len, bg.score);
  renderAll();
  setTimeout(() => showSoloResult(rec, allDone), 300);
}

function showSoloResult(rec, allDone) {
  const done = wordsDone(bg.words);
  const header = allDone ? "🎉 Все слова собраны!" : "🏁 Игра окончена";
  const chips = boardChips(bg.words, bg.len);
  const words = doneWordsFrom(bg.words);
  sheet(`<h2>${header}</h2>
    <div class="result-score"><div class="big">${bg.score}</div></div>
    ${rec ? `<div class="rec-wrap"><span class="ribbon">🏆 Новый рекорд!</span></div>` : ""}
    <div class="result-stats">
      <div class="rstat"><strong>${done}/${bg.n}</strong><span>слов</span></div>
      <div class="rstat"><strong>${bg.turns}</strong><span>ходов</span></div>
      <div class="rstat"><strong>${bg.skips}</strong><span>пропусков</span></div>
      <div class="rstat"><strong>${fmtTime(bg.timeSec)}</strong><span>время</span></div>
    </div>
    <div class="res-words">${chips}</div>
    ${words.length ? `<button class="ghost-btn" id="build-suggest">📝 Предложить слова в словарь</button>` : ""}
    <div class="sheet-actions">
      <button class="big-btn" id="build-again">↻ Сыграть ещё</button>
      <button class="big-btn sec" id="build-menu">В меню</button>
    </div>`);
  if (words.length) $("build-suggest").onclick = () => suggestWords(words);
  $("build-again").onclick = () => { closeSheet(); startSolo(); };
  $("build-menu").onclick = () => { closeSheet(); openBuild(); };
}

// ───────────────────────── ходы (общие для solo и mp) ─────────────────────────
function canPlace() {
  if (!bg || bg.over || _awaiting) return false;
  if (bg.mode === "mp" && (bg.finishedAll || bg.waiting || !bg.letter)) return false;
  return true;
}
function canEdit() {
  if (!bg || bg.over || _awaiting) return false;
  if (bg.mode === "mp" && bg.finishedAll) return false;
  return true;
}

function onCell(i, j) {
  const w = bg.words[i];
  if (w.done) return;
  if (w.cells[j]) clearCell(i, j);
  else placeLetter(i, j);
}

function placeLetter(i, j) {
  if (!canPlace()) return;
  const w = bg.words[i];
  if (w.done || w.cells[j] || !bg.letter) return;
  w.cells[j] = bg.letter;
  fx.sKey(); fx.vCorrect();
  if (bg.mode === "solo") {
    bg.placed++; bg.turns++;
    bg.letter = nextLetter();
    renderAll(); persistSolo();
  } else {
    renderAll(); sendAct("place");
  }
}

function skipLetter() {
  if (!canPlace()) return;
  fx.sDup();
  if (bg.mode === "solo") {
    bg.skips++; bg.turns++;
    bg.letter = nextLetter();
    renderAll(); persistSolo();
  } else {
    sendAct("skip");
  }
}

function clearCell(i, j) {
  if (!canEdit()) return;
  const w = bg.words[i];
  if (w.done || !w.cells[j]) return;
  w.cells[j] = "";
  fx.sKey();
  renderAll();
  if (bg.mode === "solo") persistSolo(); else sendAct("board");
}

function confirmWord(i) {
  if (!canEdit()) return;
  const w = bg.words[i];
  if (w.done || !w.cells.every((c) => c)) return;
  w.done = true;
  fx.sMilestone(1); fx.vCombo();
  renderAll();
  if (bg.mode === "solo") {
    persistSolo();
    if (wordsDone(bg.words) === bg.n) endSolo();
  } else {
    sendAct("board");
  }
}

function finishEarly() {
  if (!bg || bg.over) return;
  if (bg.mode === "solo") endSolo();
  else doEnd();
}

// ───────────────────────── рендер игрового экрана ─────────────────────────
function renderAll() { renderStatus(); renderWords(); renderCurrent(); renderActions(); }

function renderStatus() {
  const st = $("build-status"); if (!st || !bg) return;
  const done = wordsDone(bg.words);
  const meta = (bg.mode === "solo" || bg.gmode === "speed")
    ? `⏱️ ${fmtTime(elapsed())}` : `🔢 ${bg.turns} ход.`;
  st.innerHTML = `<span class="chain-tag">${done}/${bg.n} слов · ${calcScore(bg)} очк. · ${meta}</span>`;
}

function renderWords() {
  const wrap = $("build-words"); if (!wrap || !bg) return;
  wrap.innerHTML = "";
  const order = [];
  bg.words.forEach((w, i) => { if (!w.done) order.push(i); });
  bg.words.forEach((w, i) => { if (w.done) order.push(i); });   // готовые — вниз
  const place = canPlace();
  order.forEach((i) => wrap.append(wordRow(i, place)));
}

function wordRow(i, place) {
  const w = bg.words[i];
  const row = el("div", "bw" + (w.done ? " done" : ""));
  const cells = el("div", "bw-cells");
  const full = w.cells.every((c) => c);
  w.cells.forEach((c, j) => {
    const cls = "bcell" + (c ? " filled" : "") + (!w.done && !c && place ? " target" : "");
    const cell = el("div", cls, esc((c || "").toUpperCase()));
    if (!w.done && !bg.over) cell.onclick = () => onCell(i, j);
    cells.append(cell);
  });
  row.append(cells);
  if (w.done) {
    row.append(el("span", "bw-tag", "✓"));
  } else {
    const btn = el("button", "bw-check", "✓");
    btn.setAttribute("aria-label", "Слово готово");
    btn.disabled = !full || !canEdit();
    btn.onclick = () => confirmWord(i);
    row.append(btn);
  }
  return row;
}

function renderCurrent() {
  const wrap = $("build-current"); if (!wrap || !bg) return;
  if (bg.over) { wrap.innerHTML = ""; return; }
  if (bg.mode === "mp" && bg.finishedAll) { wrap.innerHTML = `<div class="bc-wait">✓ Все слова собраны. Ждём соперника…</div>`; return; }
  if (bg.mode === "mp" && bg.waiting) { wrap.innerHTML = `<div class="bc-wait">⏳ Ход соперника…</div>`; return; }
  const letter = (bg.letter || "").toUpperCase();
  wrap.innerHTML = `<div class="bc-label">Твоя буква — поставь в пустую клетку</div>
    <div class="bc-row">
      <div class="bc-tile">${esc(letter) || "…"}</div>
      <button class="bc-skip" id="bc-skip">Пропустить ⤼</button>
    </div>`;
  const sk = $("bc-skip"); if (sk) sk.onclick = skipLetter;
}

function renderActions() {
  const wrap = $("build-actions"); if (!wrap || !bg) return;
  wrap.innerHTML = "";
  if (bg.over) return;
  const fin = el("button", "dock-btn danger", "🏁 Завершить");
  fin.onclick = finishEarly;
  wrap.append(fin);
}

function renderOppBar(st) {
  const bar = $("build-oppbar"); if (!bar) return;
  if (!bg || bg.mode !== "mp") { bar.innerHTML = ""; return; }
  const me = st.players.find((p) => p.isYou) || {};
  const opp = st.players.find((p) => !p.isYou);
  const oppName = opp ? esc(opp.name) : "Соперник";
  const dot = opp && opp.online ? "on" : "off";
  const oppStat = !opp ? "вышел" : (opp.finishedAll ? "собрал всё ✓" : `${opp.wordsDone}/${st.n} · ${opp.score}`);
  const decided = st.winnerPid != null;
  let banner = "";
  if (!bg.over && !st.finished) {
    if (me.finishedAll) banner = `<div class="turn-banner you">✓ Готово! Ждём соперника…</div>`;
    else if (decided) banner = `<div class="turn-banner">🏁 Соперник собрал всё! Доведи свои слова.</div>`;
    else if (opp && opp.wantEnd) banner = `<div class="turn-banner">⏳ Соперник хочет завершить — нажми «Завершить», чтобы согласиться.</div>`;
    else if (st.mode === "turns") banner = bg.waiting ? `<div class="turn-banner">⏳ Ход соперника…</div>` : `<div class="turn-banner you">✍️ Твой ход</div>`;
  }
  bar.innerHTML = `<div class="opp-bar">
      <span class="opp-side"><span class="opp-dot ${dot}"></span>${oppName}: <b>${oppStat}</b></span>
      <span class="opp-side mine">ты: <b>${me.wordsDone || 0}/${st.n} · ${me.score || 0}</b></span>
    </div>${banner}`;
}

// ───────────────────────── таймер ─────────────────────────
function startTimer() {
  stopTimer();
  timerId = setInterval(() => {
    renderStatus();
    if (bg && bg.mode === "solo" && !bg.over) { _saveTick++; if (_saveTick % 8 === 0) persistSolo(); }
  }, 250);
}
function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }

// ───────────────────────── совместная игра: окно создания/входа ─────────────────────────
function openDuelSheet(prefill) {
  fx.unlockAudio();
  const chips = ["speed", "attempts", "turns"].map((m) =>
    `<button class="choice ${buildMode === m ? "is-active" : ""}" data-bmode="${m}">${MODE_LABEL[m]}</button>`).join("");
  const s = sheet(`<h2>Игра с другом 🧩</h2>
    <p class="sheet-note">У обоих одинаковые буквы. ${buildN} слов по ${buildLen} букв (меняется в меню).</p>
    <div class="set-group"><h3>Режим</h3><div class="choices" id="bd-modes">${chips}</div><p class="dmode-desc" id="bd-mode-desc">${MODE_DESC[buildMode]}</p></div>
    <div class="set-group"><h3>Твоё имя</h3><input id="bd-name" class="word-input bf" maxlength="20" placeholder="Имя" value="${esc(name())}"></div>
    <button class="big-btn" id="bd-create">Создать игру</button>
    <div class="or-split"><span>или войти по коду</span></div>
    <div class="set-group"><input id="bd-code" class="word-input bf bcode" maxlength="4" placeholder="КОД" value="${esc(prefill || "")}"></div>
    <button class="big-btn sec" id="bd-join">Войти в игру</button>
    <p class="sheet-note">Заходя по коду или из списка, играешь в режиме создателя.</p>
    <div class="set-group"><h3>Открытые игры</h3><div class="rooms-list" id="bd-list"><div class="rooms-empty">Загрузка…</div></div></div>`);
  s.querySelectorAll("[data-bmode]").forEach((b) => b.onclick = () => {
    buildMode = b.dataset.bmode;
    s.querySelectorAll("[data-bmode]").forEach((x) => x.classList.toggle("is-active", x.dataset.bmode === buildMode));
    $("bd-mode-desc").textContent = MODE_DESC[buildMode];
  });
  $("bd-create").onclick = () => createGame();
  $("bd-join").onclick = () => joinGame(($("bd-code").value || "").trim().toUpperCase());
  refreshList();
  clearInterval(buildListTimer);
  buildListTimer = setInterval(refreshList, 2500);
}

function refreshList() {
  const wrap = $("bd-list"); if (!wrap) return;
  api.buildsList().then((r) => {
    if (!$("bd-list")) return;
    const list = r.builds || [];
    if (!list.length) { wrap.innerHTML = `<div class="rooms-empty">Пока нет открытых игр — создай свою!</div>`; return; }
    wrap.innerHTML = "";
    list.forEach((d) => {
      const row = el("div", "room-row",
        `<div class="rr-main"><b>${esc(d.host)}</b><small>${esc(MODE_LABEL[d.mode] || d.mode)} · ${d.n}×${d.len}</small></div>
         <div class="rr-side"><span class="rr-code">${esc(d.code)}</span></div>`);
      row.onclick = () => joinGame(d.code);
      wrap.append(row);
    });
  }).catch(() => { /* сервер недоступен — молча */ });
}

function saveName() { const f = $("bd-name"); if (f) store.saveName(f.value.trim()); }

async function createGame() {
  saveName();
  let r;
  try { r = await api.buildCreate({ n: buildN, len: buildLen, name: name(), mode: buildMode }); }
  catch (e) { toast(e.message || "Не удалось создать", "err"); return; }
  net = { code: r.code, pid: r.pid, isHost: true, state: r.build };
  persistNet();
  closeSheet();
  enterLobby(r.build);
}

async function joinGame(codeStr) {
  if (!/^[A-Z0-9]{4}$/.test(codeStr)) { toast("Код из 4 символов", "warn"); return; }
  saveName();
  let r;
  try { r = await api.buildJoin({ code: codeStr, name: name() }); }
  catch (e) { toast(e.message || "Не удалось войти", "err"); return; }
  net = { code: r.code, pid: r.pid, isHost: false, state: r.build };
  persistNet();
  closeSheet();
  if (r.build.started) enterGame(r.build); else enterLobby(r.build);
}

// ───────────────────────── лобби ─────────────────────────
function enterLobby(st) {
  net.state = st;
  $("build-lobby-leave").onclick = leaveGame;
  showScreen("build-lobby");
  renderLobby(st);
  startPoll();
}

function renderLobby(st) {
  net.state = st;
  net.isHost = st.hostPid === net.pid;   // хост мог смениться на сервере (создатель вышел) — подхватываем
  const you = st.players.find((p) => p.isYou);
  const opp = st.players.find((p) => !p.isYou);
  $("build-lobby-body").innerHTML = `
    <p class="lobby-code-label">Код игры — позови друга</p>
    <div class="lobby-code">${esc(net.code)}</div>
    <button class="ghost-btn" id="build-share">📋 Скопировать код и ссылку</button>
    <p class="lobby-cfg">${MODE_LABEL[st.mode]} · ${st.n} слов по ${st.len} букв</p>
    <h2 class="block-title">Игроки</h2>
    <div class="lobby-players">
      <div class="lp me">👤 ${esc(you ? you.name : "Ты")}${net.isHost ? " · создатель" : ""}</div>
      <div class="lp">${opp ? "👤 " + esc(opp.name) : "⏳ Ждём второго игрока…"}</div>
    </div>`;
  $("build-share").onclick = shareGame;
  renderLobbyDock(st);
}

function renderLobbyDock(st) {
  const dock = $("build-lobby-dock");
  const opp = st.players.find((p) => !p.isYou);
  if (net.isHost) {
    dock.innerHTML = `<button class="big-btn" id="build-start" ${opp ? "" : "disabled"}>${opp ? "Начать игру" : "Ждём соперника…"}</button>`;
    const b = $("build-start"); if (b) b.onclick = startGameHost;
  } else {
    dock.innerHTML = `<div class="lobby-wait">Ждём, пока создатель начнёт игру…</div>`;
  }
}

async function startGameHost() {
  _syncSeq++;
  let r;
  try { r = await api.buildStart({ code: net.code, pid: net.pid }); }
  catch (e) { toast(e.message || "Ошибка", "err"); return; }
  if (!net) return;
  enterGame(r.build);
}

function shareGame() {
  const url = `${location.origin}/?build=${net.code}`;
  const text = `Играем «Составь слова»!\nКод: ${net.code}\n${url}`;
  if (navigator.share) navigator.share({ text }).catch(() => {});
  else if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Скопировано!", "ok", "📋")).catch(() => toast(text));
  else toast(text);
}

// ───────────────────────── совместная игра: игровой экран ─────────────────────────
function enterGame(st) {
  net.state = st;
  if ($("build-game").classList.contains("is-active")) { applyState(st); return; }
  let startTime = Date.now();
  if (st.startedAt && st.now) startTime = Date.now() - (st.now - st.startedAt) * 1000;
  const me = st.players.find((p) => p.isYou) || {};
  bg = {
    mode: "mp", gmode: st.mode, n: st.n, len: st.len,
    words: (me.board || emptyWords(st.n, st.len)).map((w) => ({ cells: (w.cells || []).slice(), done: !!w.done })),
    letter: st.yourLetter || null, turns: me.turns || 0, placed: me.placed || 0, skips: me.skips || 0,
    over: !!st.finished, waiting: !!st.yourActed, finishedAll: !!me.finishedAll,
    startTime,
  };
  $("build-game-leave").onclick = leaveGame;
  showScreen("build-game");
  renderAll();
  renderOppBar(st);
  startTimer();
  startPoll();
  if (st.finished) endGame(st);
}

// приводим доску клиента к серверной картине (единый источник правды в mp)
function applyState(st) {
  if (!bg || !net) return;
  net.state = st;
  const me = st.players.find((p) => p.isYou) || {};
  if (me.board) bg.words = me.board.map((w) => ({ cells: (w.cells || []).slice(), done: !!w.done }));
  bg.turns = me.turns || 0; bg.placed = me.placed || 0; bg.skips = me.skips || 0;
  bg.finishedAll = !!me.finishedAll;
  bg.letter = st.yourLetter || null;
  bg.waiting = !!st.yourActed;
  renderAll();
  renderOppBar(st);
  if (st.finished && !bg.over) endGame(st);
}

function boardPayload() { return bg.words.map((w) => ({ cells: w.cells.slice(), done: w.done })); }

async function sendAct(act) {
  if (!net) return;
  _syncSeq++; _awaiting = true;
  renderAll();
  let r;
  try { r = await api.buildAct({ code: net.code, pid: net.pid, act, board: boardPayload() }); }
  catch (e) {
    _awaiting = false;
    if (net) { toast(e.message || "Ошибка", "err"); applyState(net.state); }   // откат к серверной картине
    return;
  }
  _awaiting = false;
  if (!net) return;
  applyState(r.build);
}

async function doEnd() {
  if (!net) return;
  _syncSeq++; _awaiting = true;   // как в sendAct — сериализуем с ходами и опросом
  renderAll();
  let r;
  try { r = await api.buildEnd({ code: net.code, pid: net.pid }); }
  catch (e) { _awaiting = false; if (net) toast(e.message || "Ошибка", "err"); return; }
  _awaiting = false;
  if (!net) return;
  applyState(r.build);
  if (net && r.build && !r.build.finished) toast("Ждём, пока соперник тоже завершит", "", "⏳");
}

function endGame(st) {
  if (!bg) return;
  bg.over = true;
  stopPoll(); stopTimer();
  try { localStorage.removeItem(BNET_KEY); } catch { /* ignore */ }
  const myPid = net ? net.pid : null;
  const meWon = st.winnerPid === myPid;
  const draw = !!st.draw;
  if (meWon) { fx.sWin(); fx.vWin(); fx.confetti(); }
  else if (draw) { fx.sMilestone(2); fx.vCorrect(); }
  else { fx.sStrike(); fx.vStrike(); }
  renderAll();
  renderOppBar(st);
  net = null;   // выход из результата не должен слать лишний leave
  setTimeout(() => {
    if (!bg || !bg.over || !$("build-game").classList.contains("is-active")) return;
    showMpResult(st, meWon, draw, myPid);
  }, 350);
}

function showMpResult(st, meWon, draw, myPid) {
  const me = st.players.find((p) => p.pid === myPid) || {};
  const opp = st.players.find((p) => p.pid !== myPid);
  const oppName = opp ? esc(opp.name) : "Соперник";
  const header = draw ? "🤝 Ничья" : meWon ? "🏆 Победа!" : "😔 Поражение";
  let line;
  if (opp && opp.left) line = meWon ? `${oppName} вышел — победа за тобой.` : `${oppName} вышел из игры.`;
  else if (st.mode === "attempts") line = "Побеждает меньшее число ходов.";
  else if (st.mode === "speed") line = meWon ? "Ты собрал все слова первым!" : (draw ? "" : `${oppName} собрал все слова первым.`);
  else line = "";
  const ordered = [...st.players].sort((a, b) => {
    if (st.winnerPid) return a.pid === st.winnerPid ? -1 : b.pid === st.winnerPid ? 1 : 0;
    return (b.score || 0) - (a.score || 0);
  });
  const rows = ordered.map((p) => {
    const win = st.winnerPid === p.pid;
    const medal = win ? "🥇" : draw ? "🤝" : "🥈";
    return `<div class="stand-item">
      <div class="stand-row ${win ? "win" : ""}">
        <span class="stand-rank">${medal}</span>
        <span class="stand-name">${esc(p.name)}${p.isYou ? " (ты)" : ""}<small>${p.wordsDone}/${st.n} слов · ${p.turns} ходов · ${p.skips} проп.</small></span>
        <span class="stand-score">${p.score}</span>
      </div>
      <div class="res-words">${boardChips(p.board, st.len)}</div>
    </div>`;
  }).join("");
  const myWords = doneWordsFrom(me.board);
  sheet(`<h2>${header}</h2>
    ${line ? `<p class="result-line">${line}</p>` : ""}
    <div class="stand">${rows}</div>
    ${myWords.length ? `<button class="ghost-btn" id="build-suggest">📝 Предложить мои слова в словарь</button>` : ""}
    <div class="sheet-actions"><button class="big-btn" id="build-menu">В меню</button></div>`);
  if (myWords.length) $("build-suggest").onclick = () => suggestWords(myWords);
  $("build-menu").onclick = () => { closeSheet(); openBuild(); };
}

// ───────────────────────── результаты: слова-чипы и предложения ─────────────────────────
function boardChips(words, len) {
  if (!words) return "";
  return words.map((w) => {
    const word = (w.cells || []).join("");
    if (w.done && word) return `<span class="res-word done">${esc(word.toUpperCase())}</span>`;
    return `<span class="res-word">${esc(word ? word.toUpperCase() : "—")}</span>`;
  }).join("");
}
function doneWordsFrom(words) {
  if (!words) return [];
  return [...new Set(words.filter((w) => w.done).map((w) => (w.cells || []).join("").toLowerCase()).filter((x) => x.length >= 3))];
}

async function suggestWords(words) {
  if (!words.length) { toast("Нет собранных слов", "warn"); return; }
  const btn = $("build-suggest"); if (btn) btn.disabled = true;
  let added = 0, known = 0;
  for (const w of words) {
    try { const r = await api.suggest(w); if (r && r.ok) added++; else known++; }
    catch { /* некорректное слово — пропускаем */ }
  }
  if (btn) btn.textContent = "📝 Отправлено, спасибо!";
  toast(`Отправлено: +${added} новых${known ? `, ${known} уже есть` : ""}`, "ok", "📝");
}

// ───────────────────────── опрос сервера ─────────────────────────
function startPoll() { stopPoll(); pollId = setInterval(syncBuild, 1500); }
function stopPoll() { if (pollId) { clearInterval(pollId); pollId = null; } }

async function syncBuild() {
  if (!net || _awaiting) return;
  const seq = _syncSeq;
  let r;
  try { r = await api.buildSync({ code: net.code, pid: net.pid }); }
  catch { return; }
  if (!net || _awaiting || seq !== _syncSeq) return;   // устаревший ответ — отбрасываем
  net.state = r.build;
  if ($("build-lobby").classList.contains("is-active")) {
    renderLobby(r.build);
    if (r.build.started) enterGame(r.build);
  } else if ($("build-game").classList.contains("is-active")) {
    applyState(r.build);
  }
}

// ───────────────────────── выход ─────────────────────────
function leaveServer() {
  if (!net || !net.code) return;
  const payload = JSON.stringify({ code: net.code, pid: net.pid });
  if (navigator.sendBeacon) {
    try { navigator.sendBeacon("/api/build/leave", new Blob([payload], { type: "application/json" })); return; } catch { /* ignore */ }
  }
  api.buildLeave({ code: net.code, pid: net.pid }).catch(() => {});
}

function leaveGame() {
  stopPoll(); stopTimer(); closeSheet();
  if (net) { leaveServer(); net = null; }
  bg = null;
  clearSession();
  showScreen("build-home");
  renderBuildHome();
}

// ───────────────────────── сессии (переподключение) ─────────────────────────
function persistSolo() {
  try {
    if (bg && bg.mode === "solo" && !bg.over)
      localStorage.setItem(BSOLO_KEY, JSON.stringify({ ...bg, savedElapsed: elapsed(), active: true }));
    else localStorage.removeItem(BSOLO_KEY);
  } catch { /* ignore */ }
}
function persistNet() {
  try { if (net && net.code) localStorage.setItem(BNET_KEY, JSON.stringify({ code: net.code, pid: net.pid })); else localStorage.removeItem(BNET_KEY); } catch { /* ignore */ }
}
function clearSession() { try { localStorage.removeItem(BSOLO_KEY); localStorage.removeItem(BNET_KEY); } catch { /* ignore */ } }

// Восстановление при перезагрузке: сначала совместная игра (проверяем на сервере),
// затем одиночная (чисто из localStorage). Возвращает true, если что-то восстановили.
export async function resumeBuild() {
  let nv = null;
  try { nv = JSON.parse(localStorage.getItem(BNET_KEY) || "null"); } catch { /* ignore */ }
  if (nv && nv.code && nv.pid) {
    try {
      const r = await api.buildSync({ code: nv.code, pid: nv.pid });
      const st = r.build;
      if (st && st.players.some((p) => p.isYou)) {
        net = { code: nv.code, pid: nv.pid, isHost: st.hostPid === nv.pid, state: st };
        if (st.started || st.finished) enterGame(st); else enterLobby(st);
        return true;
      }
    } catch { /* игра мертва — продолжаем */ }
    try { localStorage.removeItem(BNET_KEY); } catch { /* ignore */ }
  }
  let sv = null;
  try { sv = JSON.parse(localStorage.getItem(BSOLO_KEY) || "null"); } catch { /* ignore */ }
  if (sv && sv.active && !sv.over && sv.words) {
    bg = sv;
    net = null;
    bg.startTime = Date.now() - (sv.savedElapsed || 0) * 1000;
    $("build-oppbar").innerHTML = "";
    $("build-game-leave").onclick = leaveGame;
    showScreen("build-game");
    renderAll();
    startTimer();
    return true;
  }
  return false;
}
