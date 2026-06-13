// Эффекты: звук (WebAudio, без файлов), вибрация, конфетти, баннеры.

let cfg = { sound: true, haptics: true, motion: "auto" };
export function config(s) { cfg = { sound: s.sound, haptics: s.haptics, motion: s.motion }; }

const reduced = () =>
  cfg.motion === "calm" ||
  (cfg.motion === "auto" && matchMedia("(prefers-reduced-motion: reduce)").matches);

// ---------- звук ----------
let ac = null;
export function unlockAudio() {
  if (ac) { if (ac.state === "suspended") ac.resume(); return; }
  try { ac = new (window.AudioContext || window.webkitAudioContext)(); } catch { ac = null; }
}

function tone(freq, dur, type = "sine", gain = 0.18, delay = 0) {
  if (!cfg.sound || !ac) return;
  const t = ac.currentTime + delay;
  const osc = ac.createOscillator();
  const g = ac.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(freq, t);
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(gain, t + 0.012);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  osc.connect(g).connect(ac.destination);
  osc.start(t); osc.stop(t + dur + 0.02);
}

// высота «правильного» звука растёт со ступенью комбо — звук и есть индикатор серии
export function sCorrect(tier = 0) {
  const base = 520 + tier * 70;
  tone(base, 0.12, "triangle", 0.2);
  tone(base * 1.5, 0.14, "triangle", 0.16, 0.06);
}
export function sWrong() { tone(150, 0.18, "sawtooth", 0.16); }
export function sDup() { tone(330, 0.1, "sine", 0.12); }
export function sStrike() { tone(110, 0.3, "sawtooth", 0.2); tone(90, 0.3, "sawtooth", 0.18, 0.05); }
export function sMilestone(step = 0) {
  const notes = [523, 587, 659, 784];
  tone(notes[Math.min(step, 3)], 0.16, "triangle", 0.18);
}
export function sWin() {
  [523, 659, 784, 1047].forEach((f, i) => tone(f, 0.3, "triangle", 0.2, i * 0.1));
}
export function sTick() { tone(880, 0.05, "square", 0.06); }
export function sKey() { tone(660, 0.03, "sine", 0.05); }

// ---------- вибрация ----------
function vibe(pattern) {
  if (cfg.haptics && navigator.vibrate) { try { navigator.vibrate(pattern); } catch { /* ignore */ } }
}
export const vCorrect = () => vibe(18);
export const vCombo = () => vibe([12, 18, 12]);
export const vWrong = () => vibe(55);
export const vStrike = () => vibe(130);
export const vWin = () => vibe([40, 30, 40, 30, 90]);

// ---------- конфетти ----------
const COLORS = ["#6366f1", "#34d399", "#fbbf24", "#f43f5e", "#22d3ee", "#a855f7"];
export function confetti(count = 90) {
  if (reduced()) return;
  const root = document.getElementById("fx-root");
  const n = Math.min(count, 140);
  for (let i = 0; i < n; i++) {
    const d = document.createElement("div");
    d.className = "confetti";
    const x = Math.random() * 100;
    d.style.left = x + "vw";
    d.style.background = COLORS[(Math.random() * COLORS.length) | 0];
    d.style.transform = `rotate(${Math.random() * 360}deg)`;
    const dur = 1.6 + Math.random() * 1.4;
    const drift = (Math.random() - 0.5) * 30;
    d.style.animation = `conffall ${dur}s cubic-bezier(.3,.6,.6,1) forwards`;
    d.style.marginLeft = drift + "vw";
    if (Math.random() > 0.5) d.style.borderRadius = "50%";
    d.addEventListener("animationend", () => d.remove());
    root.appendChild(d);
  }
}

export function banner(text) {
  const b = document.createElement("div");
  b.className = "banner";
  b.textContent = text;
  document.body.appendChild(b);
  b.addEventListener("animationend", () => b.remove());
}

export function slam(letter, label = "Следующая буква") {
  return new Promise((resolve) => {
    const el = document.createElement("div");
    el.className = "slam";
    el.innerHTML = `<div class="slam-card"><div class="sl-em">${label}</div><div class="sl-letter">${letter}</div></div>`;
    document.body.appendChild(el);
    const done = () => { el.remove(); resolve(); };
    el.addEventListener("animationend", (e) => { if (e.target === el) done(); });
    setTimeout(done, 1600); // подстраховка
  });
}
