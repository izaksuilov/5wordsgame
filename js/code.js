// Игра «Угадай код» (быки и коровы). Одиночная игра — целиком на клиенте;
// дуэль 1×1 — через сервер (секреты соперников хранятся только на сервере).
import * as api from "./api.js";
import * as fx from "./fx.js";
import * as store from "./store.js";
import { showScreen } from "./nav.js";

const $ = (id) => document.getElementById(id);
const el = (tag, cls, html) => { const e = document.createElement(tag); if (cls) e.className = cls; if (html != null) e.innerHTML = html; return e; };
const esc = (s) => String(s).replace(/[&<>]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;" }[c]));

function toast(msg, type = "", emoji = "") {
  const t = el("div", "toast " + type, (emoji ? `<span class="em">${emoji}</span>` : "") + `<span>${esc(msg)}</span>`);
  $("toast-root").append(t);
  setTimeout(() => t.remove(), 2100);
}

const DEL_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 5H8.5a2 2 0 0 0-1.5.7L2 12l5 6.3a2 2 0 0 0 1.5.7H21a1 1 0 0 0 1-1V6a1 1 0 0 0-1-1z"/><path d="M17.5 9.5l-5 5M12.5 9.5l5 5"/></svg>';
const OK_SVG = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg>';

// ───────────────────────── состояние ─────────────────────────
const LEN_KEY = "slova:codeLen";
let codeLen = (() => { const v = parseInt(localStorage.getItem(LEN_KEY), 10); return v >= 3 && v <= 6 ? v : 4; })();
function setCodeLen(n) { codeLen = n; try { localStorage.setItem(LEN_KEY, String(n)); } catch { /* ignore */ } }

const SMODE_KEY = "slova:codeSmode";
let soloMode = (() => { const v = localStorage.getItem(SMODE_KEY); return (v === "speed" || v === "attempts") ? v : "attempts"; })();
function setSoloMode(m) { soloMode = m; try { localStorage.setItem(SMODE_KEY, m); } catch { /* ignore */ } }
let duelMode = "speed";   // режим, выбранный при создании дуэли

const MODE_LABEL = { speed: "⏱️ На время", attempts: "🔢 На попытки", turns: "🔄 Пошаговый" };
const MODE_DESC = {
  speed: "Кто быстрее взломает код. В одиночной — побей свой рекорд времени.",
  attempts: "Победа за меньшее число попыток. В дуэли ждём, пока решат оба, и сравниваем.",
  turns: "Только в дуэли: ходите по очереди, ждёте друг друга. Побеждает меньшее число попыток.",
};

// таймер (режим «на время»)
let timerId = null;
function fmtTime(sec) { const m = Math.floor(sec / 60), s = Math.floor(sec % 60); return m ? `${m}:${String(s).padStart(2, "0")}` : `${s} с`; }
function elapsed() { return cg && cg.startTime ? (Date.now() - cg.startTime) / 1000 : 0; }
let _saveTick = 0;
function startTimer() { stopTimer(); if (cg && cg.gmode === "speed") timerId = setInterval(tickTimer, 250); }
function stopTimer() { if (timerId) { clearInterval(timerId); timerId = null; } }
function tickTimer() {
  const e = $("code-timer"); if (e && cg && !cg.over) e.textContent = fmtTime(elapsed());
  if (cg && cg.mode === "solo" && !cg.over && (++_saveTick % 8 === 0)) persistSolo();   // ~каждые 2с, чтобы reload не «отматывал» таймер
}

let cg = null;     // текущая партия: { mode, length, secret?, guesses[], attempts, over, hintUsed{}, reveals[] }
let duel = null;   // дуэль: { code, pid, isHost, length, state }
let pollId = null;

// ── сохранение сессии (восстановление при перезагрузке) ──
const DUEL_KEY = "slova:codeDuel";
const SOLO_KEY = "slova:codeSolo";
let duelListTimer = null;   // опрос списка открытых дуэлей, пока открыт лист
function persistDuel() {
  try { if (duel && duel.code) localStorage.setItem(DUEL_KEY, JSON.stringify({ code: duel.code, pid: duel.pid })); else localStorage.removeItem(DUEL_KEY); } catch { /* ignore */ }
}
function persistSolo() {
  try {
    if (cg && cg.mode === "solo" && !cg.over) localStorage.setItem(SOLO_KEY, JSON.stringify({ ...cg, savedElapsed: elapsed(), active: true }));
    else localStorage.removeItem(SOLO_KEY);
  } catch { /* ignore */ }
}
function clearSession() { try { localStorage.removeItem(DUEL_KEY); localStorage.removeItem(SOLO_KEY); } catch { /* ignore */ } }

// ───────────────────────── логика быков/коров ─────────────────────────
function scoreGuess(secret, guess) {
  let bulls = 0;
  for (let i = 0; i < secret.length; i++) if (secret[i] === guess[i]) bulls++;
  let common = 0;
  for (let d = 0; d <= 9; d++) {
    const ds = String(d);
    const a = [...secret].filter((c) => c === ds).length;
    const b = [...guess].filter((c) => c === ds).length;
    common += Math.min(a, b);
  }
  return { bulls, cows: common - bulls };
}
function randomSecret(len) {
  let s = ""; for (let i = 0; i < len; i++) s += Math.floor(Math.random() * 10); return s;
}

// ───────────────────────── вход / навигация ─────────────────────────
export function openCode() {
  stopPoll(); stopTimer(); leaveServerDuel(); clearSession(); duel = null; cg = null; pad = null;
  showScreen("code-home");
  renderCodeHome();
}

// Восстановление сессии при перезагрузке: возвращаем игрока в дуэль или одиночную партию.
export async function resumeCode() {
  let dv = null;
  try { dv = JSON.parse(localStorage.getItem(DUEL_KEY) || "null"); } catch { /* ignore */ }
  if (dv && dv.code && dv.pid) {
    try {
      const r = await api.duelSync({ code: dv.code, pid: dv.pid });
      const d = r.duel;
      if (d && d.players.some((p) => p.isYou)) {
        duel = { code: dv.code, pid: dv.pid, isHost: d.hostPid === dv.pid, length: d.length, state: d };
        if (d.finished) { enterDuelGame(d); }              // покажем результат
        else if (d.started) { enterDuelGame(d); startPoll(); }
        else { enterLobby(); }                              // лобби сам запускает опрос
        return true;
      }
    } catch { /* дуэль мертва — продолжаем */ }
    try { localStorage.removeItem(DUEL_KEY); } catch { /* ignore */ }
  }
  let sv = null;
  try { sv = JSON.parse(localStorage.getItem(SOLO_KEY) || "null"); } catch { /* ignore */ }
  if (sv && sv.active && !sv.over && sv.secret) {
    cg = sv;
    cg.startTime = Date.now() - (sv.savedElapsed || 0) * 1000;   // таймер продолжается, пауза за время простоя
    showScreen("code-game"); renderCodeGame(); startTimer();
    return true;
  }
  return false;
}

// ?duel=КОД — сразу открыть вход в дуэль
export function openDuelInvite(codeStr) {
  stopPoll(); stopTimer(); leaveServerDuel(); clearSession(); duel = null; cg = null; pad = null;
  showScreen("code-home"); renderCodeHome();
  openDuelSheet((codeStr || "").toUpperCase().replace(/[^A-Z0-9]/g, "").slice(0, 4));
}

function backToHub() { stopPoll(); showScreen("hub"); }

function renderCodeHome() {
  // режим (в одиночной — «на время» и «на попытки»)
  const mr = $("code-mode-row"); mr.innerHTML = "";
  [["speed", MODE_LABEL.speed], ["attempts", MODE_LABEL.attempts]].forEach(([m, label]) => {
    const p = el("button", "pill" + (soloMode === m ? " is-active" : ""), label);
    p.onclick = () => { setSoloMode(m); renderCodeHome(); };
    mr.append(p);
  });
  $("code-mode-desc").textContent = MODE_DESC[soloMode];
  // длина
  const row = $("code-length-row"); row.innerHTML = "";
  for (let n = 3; n <= 6; n++) {
    const p = el("button", "pill" + (codeLen === n ? " is-active" : ""), `${n}<small>цифр</small>`);
    p.onclick = () => { setCodeLen(n); renderCodeHome(); };
    row.append(p);
  }
  const rec = store.getCodeRecord(soloMode, codeLen);
  const recTxt = rec ? (soloMode === "speed" ? ` · рекорд ${fmtTime(rec)}` : ` · рекорд ${rec}`) : "";
  $("code-solo-sub").textContent = `${MODE_LABEL[soloMode]} · ${codeLen} цифр${recTxt}`;
  $("code-back-hub").onclick = backToHub;
  $("code-solo-btn").onclick = startSolo;
  $("code-duel-btn").onclick = () => openDuelSheet("");
  $("code-game-leave").onclick = leaveGame;
  $("code-lobby-leave").onclick = leaveGame;
}

// ───────────────────────── клавиатура-нампад ─────────────────────────
let pad = null;  // { buf, length, cellsEl, onSubmit, locked }

function mountPad({ cellsEl, padEl, length, onSubmit, submitLabel, marks }) {
  pad = { buf: "", length, cellsEl, onSubmit, locked: false, padEl, marks: !!marks };
  renderPadCells();
  buildNumpad(padEl, submitLabel);
  if (marks) refreshNumpadMarks();
}
function renderPadCells() {
  if (!pad || !pad.cellsEl) return;
  pad.cellsEl.innerHTML = "";
  for (let i = 0; i < pad.length; i++) {
    const ch = pad.buf[i] || "";
    pad.cellsEl.append(el("div", "code-cell" + (ch ? " filled" : "") + (i === pad.buf.length ? " active" : ""), esc(ch)));
  }
}
function padInput(d) {
  if (!pad || pad.locked || pad.buf.length >= pad.length) return;
  pad.buf += d; fx.sKey(); renderPadCells();
}
function padDel() { if (pad && !pad.locked && pad.buf.length) { pad.buf = pad.buf.slice(0, -1); renderPadCells(); } }
function padSubmit() {
  if (!pad || pad.locked) return;
  if (pad.buf.length !== pad.length) { toast(`Нужно ${pad.length} цифр`, "warn"); padShake(); return; }
  pad.onSubmit(pad.buf);
}
function padReset() { if (pad) { pad.buf = ""; renderPadCells(); } }
function lockPad() { if (pad) pad.locked = true; }
function padShake() { if (pad && pad.cellsEl) { pad.cellsEl.classList.add("shake"); setTimeout(() => pad.cellsEl.classList.remove("shake"), 400); } }

function buildNumpad(padEl, submitLabel) {
  padEl.innerHTML = "";
  [["1", "2", "3"], ["4", "5", "6"], ["7", "8", "9"]].forEach((r) => {
    const row = el("div", "np-row");
    r.forEach((d) => { const k = el("button", "np-key", d); k.dataset.digit = d; k.onclick = () => padInput(d); row.append(k); });
    padEl.append(row);
  });
  const last = el("div", "np-row");
  const del = el("button", "np-key np-del", DEL_SVG); del.setAttribute("aria-label", "Стереть"); attachHold(del, padDel);
  const zero = el("button", "np-key", "0"); zero.dataset.digit = "0"; zero.onclick = () => padInput("0");
  const ok = el("button", "np-key np-ok", submitLabel); ok.setAttribute("aria-label", "Ввод"); ok.onclick = padSubmit;
  last.append(del, zero, ok);
  padEl.append(last);
}

function attachHold(btn, fn) {
  let delay = null, rep = null;
  const stop = () => { clearTimeout(delay); clearInterval(rep); delay = rep = null; };
  btn.addEventListener("pointerdown", (e) => {
    if (e.button != null && e.button > 0) return;
    fx.unlockAudio(); fn();
    delay = setTimeout(() => { rep = setInterval(fn, 55); }, 350);
    try { btn.setPointerCapture(e.pointerId); } catch { /* ignore */ }
  });
  ["pointerup", "pointercancel", "pointerleave"].forEach((ev) => btn.addEventListener(ev, stop));
}

// физическая клавиатура — цифры/Backspace/Enter, когда активен экран кода
document.addEventListener("keydown", (e) => {
  const active = $("code-game").classList.contains("is-active") || $("code-lobby").classList.contains("is-active");
  if (!active || !pad || sheetOpen()) return;
  if (e.metaKey || e.ctrlKey || e.altKey) return;
  if (e.key >= "0" && e.key <= "9") { e.preventDefault(); padInput(e.key); }
  else if (e.key === "Backspace") { e.preventDefault(); padDel(); }
  else if (e.key === "Enter") { e.preventDefault(); padSubmit(); }
});

// ───────────────────────── одиночная игра ─────────────────────────
function startSolo() {
  fx.unlockAudio();
  cg = { mode: "solo", gmode: soloMode, length: codeLen, secret: randomSecret(codeLen), guesses: [], attempts: 0, over: false, hintUsed: {}, reveals: [], marks: {}, note: "", startTime: Date.now() };
  showScreen("code-game");
  renderCodeGame();
  startTimer();
  persistSolo();
}

function soloGuess(guess) {
  if (cg.over) return;
  const { bulls, cows } = scoreGuess(cg.secret, guess);
  cg.guesses.push({ guess, bulls, cows });
  cg.attempts = cg.guesses.length;
  padReset(); renderHistory(true);
  if (bulls === cg.length) {
    stopTimer();
    fx.sWin(); fx.vWin(); fx.confetti();
    cg.over = true; lockPad();
    cg.timeSec = Math.round(elapsed());                       // время уже включает штраф за подсказки
    cg.finalAttempts = cg.attempts + (cg.hintPenAtt || 0);    // попытки + штраф
    const recValue = cg.gmode === "speed" ? cg.timeSec : cg.finalAttempts;
    const record = store.setCodeRecord(cg.gmode, cg.length, recValue);
    setTimeout(() => showSoloResult(record), 350);
  } else {
    if (bulls > 0) fx.sMilestone(Math.min(bulls - 1, 3)); else fx.sDup();
    fx.vCorrect();
  }
  persistSolo();   // сохраняем партию (на победе over=true → запись удаляется)
}

function showSoloResult(record) {
  const hinted = Object.keys(cg.hintUsed).length > 0;
  const penAtt = cg.hintPenAtt || 0;
  const finAtt = cg.finalAttempts != null ? cg.finalAttempts : cg.attempts;
  const metric = cg.gmode === "speed"
    ? `Время: <b>${fmtTime(cg.timeSec)}</b> · попыток: <b>${cg.attempts}</b>`
    : `Попыток: <b>${finAtt}</b>${penAtt ? ` (${cg.attempts} + ${penAtt} за подсказки)` : ""}`;
  sheet(`<h2>🎉 Код взломан!</h2>
    <p class="code-result-line">Код: <b class="code-secret">${esc(cg.secret)}</b></p>
    <p class="code-result-line">${metric}${record ? ' <span class="rec-badge">рекорд!</span>' : ""}${hinted ? " · с подсказками" : ""}</p>
    <div class="sheet-actions">
      <button class="big-btn" id="code-again">↻ Сыграть ещё</button>
      <button class="big-btn sec" id="code-menu">В меню</button>
    </div>`);
  $("code-again").onclick = () => { closeSheet(); startSolo(); };
  $("code-menu").onclick = () => { closeSheet(); backToHub(); };
}

// ───────────────────────── подсказки (одиночная) ─────────────────────────
function openCodeHint() {
  if (!cg || cg.over || cg.mode !== "solo") return;
  const u = cg.hintUsed;
  const costLbl = cg.gmode === "speed" ? "+10 с" : "+2 попытки";
  const opt = (id, em, title, sub) =>
    `<button class="hint-opt" data-h="${id}" ${u[id] ? "disabled" : ""}><span class="ho-em">${em}</span><span class="ho-main"><b>${title}</b><small>${u[id] ? "уже использована" : sub + " · " + costLbl}</small></span></button>`;
  const s = sheet(`<h2>Подсказка 💡</h2>
    <p class="sheet-note">Каждая подсказка добавляет штраф к результату (${costLbl}).</p>
    <div class="hint-list">
      ${opt("digit", "🎯", "Открыть одну цифру", "показать цифру на случайной позиции")}
      ${opt("sum", "➕", "Сумма цифр", "узнать сумму всех цифр кода")}
      ${opt("even", "⚖️", "Сколько чётных", "количество чётных цифр в коде")}
    </div>`);
  s.querySelectorAll(".hint-opt").forEach((b) => { if (!b.disabled) b.onclick = () => doCodeHint(b.dataset.h); });
}

function doCodeHint(id) {
  if (cg.hintUsed[id]) return;
  cg.hintUsed[id] = true;
  // штраф, чтобы у подсказки была реальная цена: время в «на время», попытки в «на попытки»
  if (cg.gmode === "speed") cg.startTime -= 10000;
  else cg.hintPenAtt = (cg.hintPenAtt || 0) + 2;
  if (id === "digit") {
    const taken = new Set(cg.reveals.map((r) => r.pos));
    const free = [...cg.secret].map((_, i) => i).filter((i) => !taken.has(i));
    const pos = free[Math.floor(Math.random() * free.length)];
    cg.reveals.push({ pos, d: cg.secret[pos] });
    toast(`Позиция ${pos + 1} — это ${cg.secret[pos]}`, "ok", "🎯");
  } else if (id === "sum") {
    const sum = [...cg.secret].reduce((a, c) => a + Number(c), 0);
    toast(`Сумма всех цифр = ${sum}`, "ok", "➕");
  } else if (id === "even") {
    const ev = [...cg.secret].filter((c) => Number(c) % 2 === 0).length;
    toast(`Чётных цифр: ${ev} из ${cg.length}`, "ok", "⚖️");
  }
  fx.sTick();
  closeSheet();
  renderInfo();
  persistSolo();   // подсказка влияет на рекорд — сохраняем сразу
}

// ───────────────────────── отрисовка игрового экрана ─────────────────────────
function renderCodeGame() {
  $("code-status").innerHTML = cg.mode === "duel"
    ? `<span class="chain-tag">${MODE_LABEL[cg.gmode]} · ${cg.length} цифр</span>`
    : cg.gmode === "speed"
      ? `<span class="chain-tag">${cg.length} цифр · ⏱️ <span id="code-timer">${fmtTime(elapsed())}</span></span>`
      : `<span class="chain-tag">Код из ${cg.length} цифр</span>`;
  $("code-game-leave").onclick = leaveGame;
  // действия
  const act = $("code-actions"); act.innerHTML = "";
  if (cg.mode === "solo") { const h = el("button", "dock-btn", "💡 Подсказка"); h.onclick = openCodeHint; act.append(h); }
  const nt = el("button", "dock-btn", "📝 Заметки"); nt.onclick = openNotes; act.append(nt);
  if (cg.mode === "solo") { const nw = el("button", "dock-btn", "🎲 Новый код"); nw.onclick = startSolo; act.append(nw); }
  mountPad({
    cellsEl: $("code-cells"), padEl: $("code-numpad"), length: cg.length,
    onSubmit: cg.mode === "duel" ? duelGuess : soloGuess, submitLabel: OK_SVG, marks: true,
  });
  renderInfo();
  renderTrack();
  renderHistory(true);
}

// ───────────────────────── пометки по цифрам / заметки ─────────────────────────
function cycleMark(d) {
  const cur = cg.marks[d];
  if (!cur) cg.marks[d] = "yes";
  else if (cur === "yes") cg.marks[d] = "no";
  else delete cg.marks[d];
  applyMarks();
}
// синхронизируем пометки на трёх поверхностях: полоса, клавиатура, попытки
function applyMarks() { renderTrack(); refreshNumpadMarks(); renderHistory(); }

function renderTrack() {
  const wrap = $("code-track"); if (!wrap || !cg) return;
  wrap.innerHTML = `<div class="trk-head"><span>Пометки · тап: ✓ есть → ✗ нет</span><button class="trk-reset" id="trk-reset" aria-label="Сбросить пометки">↺</button></div><div class="trk-row" id="trk-row"></div>`;
  const row = $("trk-row");
  for (let d = 0; d <= 9; d++) {
    const st = cg.marks[d];
    const chip = el("button", "trk" + (st ? " " + st : ""), String(d));
    chip.onclick = () => cycleMark(d);
    row.append(chip);
  }
  $("trk-reset").onclick = () => { cg.marks = {}; applyMarks(); };
}

function refreshNumpadMarks() {
  if (!pad || !pad.marks || !pad.padEl) return;
  pad.padEl.querySelectorAll(".np-key[data-digit]").forEach((k) => {
    const d = k.dataset.digit;
    k.classList.toggle("mark-no", cg.marks[d] === "no");
    k.classList.toggle("mark-yes", cg.marks[d] === "yes");
  });
}

function openNotes() {
  if (!cg) return;
  sheet(`<h2>Заметки 📝</h2>
    <p class="sheet-note">Свободные заметки по этому коду — видны только тебе и сбрасываются при новой игре.</p>
    <textarea id="note-area" class="note-area" placeholder="Например: 2-я цифра не 5; точно есть 7; в начале чётная…">${esc(cg.note || "")}</textarea>
    <div class="sheet-actions">
      <button class="big-btn sec" id="note-clear-marks">Сбросить пометки цифр</button>
      <button class="big-btn" id="note-done">Готово</button>
    </div>`);
  const ta = $("note-area");
  ta.addEventListener("input", () => { cg.note = ta.value; });
  $("note-clear-marks").onclick = () => { cg.marks = {}; applyMarks(); toast("Пометки цифр сброшены", "ok"); };
  $("note-done").onclick = () => { cg.note = ta.value; closeSheet(); };
}

function renderHistory(scroll) {
  const wrap = $("code-history"); wrap.innerHTML = "";
  cg.guesses.forEach((g, i) => {
    const digits = [...g.guess].map((d) => {
      const m = cg.marks[d];
      const c = m === "no" ? ' class="dno"' : m === "yes" ? ' class="dyes"' : "";
      return `<b${c}>${esc(d)}</b>`;
    }).join("");
    const row = el("div", "ch-row" + (g.bulls === cg.length ? " solved" : ""),
      `<span class="ch-num">${i + 1}</span>
       <span class="ch-digits">${digits}</span>
       <span class="ch-fb"><span class="ch-bulls">🎯 ${g.bulls}</span><span class="ch-cows">🔢 ${g.cows}</span></span>`);
    wrap.append(row);
  });
  $("code-history-empty").hidden = cg.guesses.length > 0;
  if (scroll) { const sc = wrap.closest(".code-scroll"); if (sc) sc.scrollTop = sc.scrollHeight; }
}

// верхняя строка: в дуэли — соперник, в одиночной — открытые подсказкой цифры
function renderInfo() {
  const bar = $("code-oppbar");
  if (cg.mode === "duel") { applyDuelMode(duel.state); return; }
  if (cg.reveals.length) {
    bar.innerHTML = `<div class="code-hints-info">${cg.reveals.map((r) => `<span class="hint-chip">поз. ${r.pos + 1} = ${r.d}</span>`).join("")}</div>`;
  } else bar.innerHTML = "";
}

// ───────────────────────── дуэль 1×1 ─────────────────────────
const name = () => store.getName() || "";

function openDuelSheet(prefill) {
  fx.unlockAudio();
  const chips = ["speed", "attempts", "turns"].map((m) =>
    `<button class="choice ${duelMode === m ? "is-active" : ""}" data-dmode="${m}">${MODE_LABEL[m]}</button>`).join("");
  const s = sheet(`<h2>Дуэль кодов ⚔️</h2>
    <p class="sheet-note">Каждый загадывает код из ${codeLen} цифр сопернику (длину выбери в меню «Угадай код»).</p>
    <div class="set-group"><h3>Режим</h3><div class="choices" id="d-modes">${chips}</div><p class="dmode-desc" id="d-mode-desc">${MODE_DESC[duelMode]}</p></div>
    <div class="set-group"><h3>Твоё имя</h3><input id="d-name" class="word-input bf" maxlength="20" placeholder="Имя" value="${esc(name())}"></div>
    <button class="big-btn" id="d-create">Создать дуэль</button>
    <div class="or-split"><span>или войти по коду</span></div>
    <div class="set-group"><input id="d-code" class="word-input bf bcode" maxlength="4" placeholder="КОД" value="${esc(prefill || "")}"></div>
    <button class="big-btn sec" id="d-join">Войти в дуэль</button>
    <p class="sheet-note">Заходя по коду или из списка, ты играешь в режиме, который выбрал создатель.</p>
    <div class="set-group"><h3>Открытые дуэли</h3><div class="rooms-list" id="d-list"><div class="rooms-empty">Загрузка…</div></div></div>`);
  s.querySelectorAll("[data-dmode]").forEach((b) => b.onclick = () => {
    duelMode = b.dataset.dmode;
    s.querySelectorAll("[data-dmode]").forEach((x) => x.classList.toggle("is-active", x.dataset.dmode === duelMode));
    $("d-mode-desc").textContent = MODE_DESC[duelMode];
  });
  $("d-create").onclick = () => duelCreate();
  $("d-join").onclick = () => duelJoin(($("d-code").value || "").trim().toUpperCase());
  refreshDuelList();
  clearInterval(duelListTimer);
  duelListTimer = setInterval(refreshDuelList, 2500);
}

async function refreshDuelList() {
  const wrap = $("d-list"); if (!wrap) return;
  let r;
  try { r = await api.duelsList(); } catch { return; }
  if (!$("d-list")) return;
  const duels = r.duels || [];
  if (!duels.length) { wrap.innerHTML = `<div class="rooms-empty">Пока нет открытых дуэлей — создай свою!</div>`; return; }
  wrap.innerHTML = "";
  duels.forEach((d) => {
    const row = el("div", "room-row",
      `<div class="rr-main"><b>${esc(d.host)}</b><small>${esc(MODE_LABEL[d.mode] || d.mode)} · ${d.length} цифр</small></div>
       <div class="rr-side"><span class="rr-code">${esc(d.code)}</span></div>`);
    row.onclick = () => duelJoin(d.code);
    wrap.append(row);
  });
}

function saveName() { const f = $("d-name"); if (f) store.saveName(f.value.trim()); }

async function duelCreate() {
  saveName();
  let r;
  try { r = await api.duelCreate({ length: codeLen, name: name(), mode: duelMode }); }
  catch (e) { toast(e.message || "Не удалось создать", "err"); return; }
  duel = { code: r.code, pid: r.pid, isHost: true, length: r.duel.length, state: r.duel };
  persistDuel();
  closeSheet();
  enterLobby();
}

async function duelJoin(codeStr) {
  if (!/^[A-Z0-9]{4}$/.test(codeStr)) { toast("Код из 4 символов", "warn"); return; }
  saveName();
  let r;
  try { r = await api.duelJoin({ code: codeStr, name: name() }); }
  catch (e) { toast(e.message || "Не удалось войти", "err"); return; }
  duel = { code: r.code, pid: r.pid, isHost: false, length: r.duel.length, state: r.duel };
  persistDuel();
  closeSheet();
  if (r.duel.started) { enterDuelGame(r.duel); startPoll(); } else { enterLobby(); }
}

function enterLobby() {
  showScreen("code-lobby");
  renderLobby();
  startPoll();
}

function renderLobby() {
  const d = duel.state;
  $("code-lobby-body").innerHTML = `
    <p class="lobby-code-label">Код дуэли — позови друга</p>
    <div class="lobby-code">${esc(duel.code)}</div>
    <button class="ghost-btn" id="code-share">📋 Скопировать код и ссылку</button>
    <p class="lobby-cfg">Код из ${duel.length} цифр</p>
    <div id="code-lobby-status"></div>`;
  $("code-share").onclick = shareDuel;
  $("code-lobby-leave").onclick = leaveGame;
  renderLobbyStatus(d);
  renderLobbyDock();
}

function renderLobbyStatus(d) {
  const st = $("code-lobby-status"); if (!st) return;
  const you = d.players.find((p) => p.isYou);
  const opp = d.players.find((p) => !p.isYou);
  const youTxt = you && you.secretSet ? "✓ Твой код загадан" : "✍️ Загадай свой код ниже";
  const oppTxt = !opp ? "⏳ Ждём, когда соперник зайдёт…"
    : opp.secretSet ? `✓ ${esc(opp.name)} загадал код` : `${esc(opp.name)} выбирает код…`;
  st.innerHTML = `<h2 class="block-title">Игроки</h2>
    <div class="lobby-players"><div class="lp me">${youTxt}</div><div class="lp">${oppTxt}</div></div>`;
}

function renderLobbyDock() {
  const dock = $("code-lobby-dock");
  if (duel.state.yourSecretSet) {
    dock.innerHTML = `<div class="lobby-wait">✓ Код загадан. Ждём соперника…</div>`;
    pad = null;
    return;
  }
  dock.innerHTML = `<p class="dock-hint">Введи свой секретный код (${duel.length} цифр):</p>
    <div class="code-input-row"><div id="code-secret-cells" class="code-cells"></div></div>
    <div id="code-secret-pad" class="numpad"></div>`;
  mountPad({ cellsEl: $("code-secret-cells"), padEl: $("code-secret-pad"), length: duel.length, onSubmit: submitSecret, submitLabel: "Готово" });
}

async function submitSecret(secret) {
  _syncSeq++;
  let r;
  try { r = await api.duelSetCode({ code: duel.code, pid: duel.pid, secret }); }
  catch (e) { if (duel) toast(e.message || "Ошибка", "err"); return; }
  if (!duel) return;   // вышел из лобби, пока код отправлялся
  duel.state = r.duel;
  fx.sCorrect(); fx.vCorrect();
  if (r.duel.started) { enterDuelGame(r.duel); } else { renderLobby(); }
}

function shareDuel() {
  const url = `${location.origin}/?duel=${duel.code}`;
  const text = `Дуэль «Угадай код»!\nКод: ${duel.code}\n${url}`;
  if (navigator.share) navigator.share({ text }).catch(() => {});
  else if (navigator.clipboard) navigator.clipboard.writeText(text).then(() => toast("Скопировано!", "ok", "📋")).catch(() => toast(text));
  else toast(text);
}

function enterDuelGame(d) {
  duel.state = d;
  if ($("code-game").classList.contains("is-active")) {
    // уже в игре (опрос мог войти первым) — просто обновляем, не пересобираем
    applyDuelMode(d);
    if (d.finished && cg && !cg.over) endDuel(d);
    return;
  }
  // таймер «на время» привязываем к общим серверным часам, чтобы у обоих совпадал
  let startTime = Date.now();
  if (d.mode === "speed" && d.startedAt && d.now) startTime = Date.now() - (d.now - d.startedAt) * 1000;
  cg = {
    mode: "duel", gmode: d.mode, length: d.length, over: !!d.finished, hintUsed: {}, reveals: [], marks: {}, note: "",
    startTime,
    guesses: (d.yourGuesses || []).map((g) => ({ guess: g.guess, bulls: g.bulls, cows: g.cows })),
  };
  cg.attempts = cg.guesses.length;
  showScreen("code-game");
  renderCodeGame();
  startTimer();
  if (d.finished) endDuel(d);
}

async function duelGuess(guess) {
  if (cg.over) return;
  _syncSeq++;
  lockPadTemporarily(true);
  let r;
  try { r = await api.duelGuess({ code: duel.code, pid: duel.pid, guess }); }
  catch (e) { lockPadTemporarily(false); if (cg && duel) { toast(e.message || "Ошибка", "err"); applyDuelMode(duel.state); } return; }
  lockPadTemporarily(false);
  if (!cg || !duel) return;   // игрок вышел / вкладка закрыта, пока ход был в полёте
  if (r.duel) duel.state = r.duel;
  if (typeof r.bulls === "number") {
    cg.guesses.push({ guess, bulls: r.bulls, cows: r.cows });
    cg.attempts = cg.guesses.length;
    padReset(); renderHistory(true);
    if (r.bulls === cg.length) { fx.sMilestone(3); } else if (r.bulls > 0) { fx.sMilestone(Math.min(r.bulls - 1, 3)); fx.vCorrect(); } else { fx.sDup(); fx.vCorrect(); }
  }
  applyDuelMode(duel.state);
  if (duel.state.finished) endDuel(duel.state);
}

let _awaiting = false;
let _syncSeq = 0;   // растёт при каждой локальной мутации — гасит устаревшие ответы опроса
function lockPadTemporarily(on) { _awaiting = on; if (pad) pad.locked = on; }

function renderOppBar(d) {
  const bar = $("code-oppbar"); if (!bar) return;
  const me = d.players.find((p) => p.isYou) || { attempts: cg ? cg.attempts : 0 };
  const opp = d.players.find((p) => !p.isYou);
  const oppName = opp ? esc(opp.name) : "Соперник";
  const oppStat = !opp ? "вышел" : (opp.solved ? "взломал ✓" : `${opp.attempts} поп.`);
  const dot = opp && opp.online ? "on" : "off";
  const decided = d.winnerPid != null;
  let banner = "";
  if (!cg.over && !d.finished) {
    if (me.solved) {
      // я взломал — жду, пока соперник доиграет
      banner = `<div class="turn-banner you">✓ Готово за ${me.attempts}. Ждём соперника…</div>`;
    } else if (decided) {
      // соперник уже взломал — догоняй до конца
      banner = `<div class="turn-banner">🏁 Соперник взломал! Доберись до кода (он: ${opp ? opp.attempts : "?"} поп.)</div>`;
    } else if (d.mode === "turns") {
      banner = d.turn === duel.pid
        ? `<div class="turn-banner you">✍️ Твой ход</div>`
        : `<div class="turn-banner">⏳ Ход соперника…</div>`;
    } else if (d.mode === "speed") {
      banner = `<div class="turn-banner">⏱️ <span id="code-timer">${fmtTime(elapsed())}</span></div>`;
    }
  }
  bar.innerHTML = `<div class="opp-bar">
      <span class="opp-side"><span class="opp-dot ${dot}"></span>${oppName}: <b>${oppStat}</b></span>
      <span class="opp-side mine">ты: <b>${me.attempts} поп.</b></span>
    </div>${banner}`;
}

// единая точка: обновить строку соперника и выставить блокировку ввода по режиму.
// После победы одного игрока второй продолжает (input открыт), решивший — заблокирован.
function applyDuelMode(d) {
  renderOppBar(d);
  if (!pad) return;
  const me = d.players.find((p) => p.isYou) || {};
  const decided = d.winnerPid != null;
  if (cg.over || d.finished || me.solved) pad.locked = true;     // я решил / партия окончена
  else if (decided) pad.locked = false;                          // проигравший догоняет свободно
  else if (d.mode === "turns") pad.locked = d.turn !== duel.pid; // очередь — пока победитель не ясен
  else pad.locked = false;
  if (pad.padEl) pad.padEl.classList.toggle("locked", pad.locked);
}

function endDuel(d) {
  if (cg) { cg.over = true; }
  lockPad();
  stopPoll();
  stopTimer();
  try { localStorage.removeItem(DUEL_KEY); } catch { /* ignore */ }   // партия окончена — не восстанавливаем
  const youWon = d.winnerPid === duel.pid;
  const draw = !!d.draw;
  duel = null;   // партия окончена — чтобы выход из результата не слал лишний leave
  if (youWon) { fx.sWin(); fx.vWin(); fx.confetti(); } else if (draw) { fx.sMilestone(2); fx.vCorrect(); } else { fx.sStrike(); fx.vStrike(); }
  const me = d.players.find((p) => p.isYou) || {};
  const opp = d.players.find((p) => !p.isYou);
  const oppCode = opp && opp.secret ? opp.secret : null;
  const myCode = me.secret || null;
  const oppName = opp ? esc(opp.name) : "Соперник";
  const myAtt = me.attempts || (cg ? cg.attempts : 0);
  const oppAtt = opp ? opp.attempts : 0;
  const counts = `Ты — ${myAtt} ${declPop(myAtt)}, ${oppName} — ${oppAtt} ${declPop(oppAtt)}.`;
  const header = draw ? "🤝 Ничья" : youWon ? "🏆 Победа!" : "😔 Поражение";
  let line;
  if (opp && opp.left) line = youWon ? `${oppName} вышел — победа за тобой!` : `${oppName} взломал код и вышел.`;
  else if (d.mode === "speed") line = (youWon ? "Ты взломал код первым! " : `${oppName} взломал первым. `) + counts;
  else line = counts;   // attempts + turns (+ ничья)
  setTimeout(() => {
    if (!cg || !cg.over || !$("code-game").classList.contains("is-active")) return;  // ушли за эти 400мс
    sheet(`<h2>${header}</h2>
      <p class="code-result-line">${line}</p>
      ${myCode ? `<p class="code-result-line">Твой код: <b class="code-secret">${esc(myCode)}</b></p>` : ""}
      ${oppCode ? `<p class="code-result-line">Код соперника: <b class="code-secret">${esc(oppCode)}</b></p>` : ""}
      <div class="sheet-actions"><button class="big-btn" id="code-menu">В меню</button></div>`);
    $("code-menu").onclick = () => { closeSheet(); openCode(); };
  }, 400);
}

function declPop(n) {
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return "попытку";
  if (a >= 2 && a <= 4 && (b < 10 || b >= 20)) return "попытки";
  return "попыток";
}

// ───────────────────────── поллинг дуэли ─────────────────────────
function startPoll() {
  stopPoll();
  pollId = setInterval(syncDuel, 1500);
}
function stopPoll() { if (pollId) { clearInterval(pollId); pollId = null; } }

async function syncDuel() {
  if (!duel || _awaiting) return;
  const seq = _syncSeq;
  let r;
  try { r = await api.duelSync({ code: duel.code, pid: duel.pid }); }
  catch (e) { return; }   // дуэль могла исчезнуть — игнор
  if (!duel || _awaiting || seq !== _syncSeq) return;  // устаревший ответ (был ход) — отбрасываем
  duel.state = r.duel;
  if ($("code-lobby").classList.contains("is-active")) {
    renderLobbyStatus(r.duel);
    if (r.duel.started) enterDuelGame(r.duel);
  } else if ($("code-game").classList.contains("is-active")) {
    applyDuelMode(r.duel);
    if (r.duel.finished && cg && !cg.over) endDuel(r.duel);
  }
}

function leaveServerDuel() {
  if (!duel || !duel.code) return;
  const payload = JSON.stringify({ code: duel.code, pid: duel.pid });
  // sendBeacon переживает закрытие вкладки (обычный fetch браузер обрывает)
  if (navigator.sendBeacon) {
    try { navigator.sendBeacon("/api/duel/leave", new Blob([payload], { type: "application/json" })); return; }
    catch { /* падаем в fetch */ }
  }
  api.duelLeave({ code: duel.code, pid: duel.pid }).catch(() => {});
}

function leaveGame() {
  stopPoll();
  stopTimer();
  closeSheet();
  if (duel) { leaveServerDuel(); duel = null; }
  cg = null; pad = null;
  clearSession();
  showScreen("code-home");
  renderCodeHome();
}

// ───────────────────────── лист (модалка) ─────────────────────────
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
  clearInterval(duelListTimer); duelListTimer = null;
  const root = $("sheet-root");
  [...root.children].forEach((c) => { c.classList.add("closing"); setTimeout(() => c.remove(), 300); });
}
function sheetOpen() { return $("sheet-root").children.length > 0; }

// Закрытие вкладки НЕ выводит из дуэли намеренно — иначе перезагрузка теряла бы сессию.
// Реальный уход обрабатывается оффлайн-детектом на сервере (_resolve_stall) и кнопкой «Выйти».
