// Хранилище: настройки, рекорды, прогресс, XP и достижения — всё в localStorage.

const NS = "slova:";
const read = (k, def) => {
  try { const v = localStorage.getItem(NS + k); return v == null ? def : JSON.parse(v); }
  catch { return def; }
};
const write = (k, v) => {
  try { localStorage.setItem(NS + k, JSON.stringify(v)); } catch { /* приватный режим */ }
};

// ---------- настройки ----------
export const DEFAULTS = {
  mode: "classic",
  length: 5,
  letterSource: "random",
  strictness: "lenient",   // lenient | strict (ё=е или нет)
  inputMode: "in_app",     // in_app | native
  hintPolicy: "auto",      // auto (по режиму) | unlimited | limited_3 | disabled
  timer: 90,               // секунды для «На время»
  lives: 3,                // жизни для «Выживания»
  blindCount: false,       // прятать остаток
  theme: "auto",           // auto | dark | light | contrast
  accent: "indigo",        // indigo | teal | rose | amber
  sound: true,
  haptics: true,
  motion: "auto",          // auto | full | calm
};

export const loadSettings = () => ({ ...DEFAULTS, ...read("settings", {}) });
export const saveSettings = (s) => write("settings", s);

// имя игрока для «Битвы»
export const getName = () => read("name", "");
export const saveName = (n) => write("name", String(n || "").slice(0, 20));

// «Угадай код» — лучший результат по (режим, длина). Меньше = лучше
// (для «на попытки» — число попыток, для «на время» — секунды).
export const getCodeRecord = (mode, length) => read("codeRecords", {})[`${mode}|${length}`] || 0;
export function setCodeRecord(mode, length, value) {
  const all = read("codeRecords", {});
  const k = `${mode}|${length}`;
  if (!all[k] || value < all[k]) { all[k] = value; write("codeRecords", all); return true; }
  return false;
}

// «Составь слова» — лучший результат по (число слов, длина). Больше = лучше (очки).
export const getBuildRecord = (n, length) => read("buildRecords", {})[`${n}|${length}`] || 0;
export function setBuildRecord(n, length, value) {
  const all = read("buildRecords", {});
  const k = `${n}|${length}`;
  if (value > (all[k] || 0)) { all[k] = value; write("buildRecords", all); return true; }
  return false;
}

// ---------- рекорды ----------
const bestKey = (m, l, len) => `${m}|${l}|${len}`;
export function getBest(mode, letter, length) {
  return read("bests", {})[bestKey(mode, letter, length)] || 0;
}
export function setBest(mode, letter, length, score) {
  const bests = read("bests", {});
  const key = bestKey(mode, letter, length);
  if (score > (bests[key] || 0)) { bests[key] = score; write("bests", bests); return true; }
  return false;
}
export function topBests(n = 4) {
  const bests = read("bests", {});
  return Object.entries(bests)
    .map(([k, v]) => { const [mode, letter, length] = k.split("|"); return { mode, letter, length, score: v }; })
    .sort((a, b) => b.score - a.score).slice(0, n);
}

// ---------- авто-сохранение незавершённой партии ----------
export const saveProgress = (p) => write("progress", p);
export const loadProgress = () => read("progress", null);
export const clearProgress = () => write("progress", null);

// ---------- сессия «Битвы» (переподключение к комнате после перезагрузки) ----------
export const saveRoom = (obj) => write("room", obj);
export const loadRoom = () => read("room", null);
export const clearRoom = () => write("room", null);

// ---------- «Слово дня» ----------
export const getDaily = (date) => read("daily", {})[date] || null;
export function setDaily(date, data) {
  const all = read("daily", {}); all[date] = data; write("daily", all);
}
const fmtLocal = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
export function dailyStreak(todayStr) {
  const all = read("daily", {});
  // строим дату из числовых компонентов — однозначно локальное время,
  // совпадает с ключами от localDate(); полдень убирает риск перехода суток
  const [y, m, day] = String(todayStr).split("-").map(Number);
  const d = new Date(y, (m || 1) - 1, day || 1, 12);
  let streak = 0;
  for (;;) {
    const key = fmtLocal(d);
    if (all[key] && all[key].done) { streak++; d.setDate(d.getDate() - 1); }
    else break;
  }
  return streak;
}

// ---------- статистика и XP ----------
export const getStats = () => read("stats", {
  wordsTotal: 0, games: 0, perfects: 0, maxCombo: 0, noHintPerfects: 0,
  timeWins: 0, marathonLetters: 0, survivalBest: 0, xp: 0,
});
export const saveStats = (s) => write("stats", s);

export function addXP(amount) {
  const s = getStats(); s.xp += Math.max(0, Math.round(amount)); saveStats(s); return s.xp;
}
export function levelInfo(xp) {
  const per = 250;
  const level = Math.floor(xp / per) + 1;
  const into = xp % per;
  return { level, pct: Math.round((into / per) * 100), xp };
}

// ---------- достижения ----------
export const ACHIEVEMENTS = [
  { id: "first",      em: "🌱", name: "Первое слово",   desc: "Найди своё первое слово",        test: (s) => s.wordsTotal >= 1 },
  { id: "century",    em: "💯", name: "Сотня",          desc: "100 слов за всё время",          test: (s) => s.wordsTotal >= 100 },
  { id: "scholar",    em: "📚", name: "Эрудит",         desc: "500 слов за всё время",          test: (s) => s.wordsTotal >= 500 },
  { id: "sweep",      em: "🧹", name: "Чистильщик",     desc: "Собери все слова на букву",      test: (s) => s.perfects >= 1 },
  { id: "purist",     em: "🧠", name: "Чистая игра",    desc: "Полная зачистка без подсказок",  test: (s) => s.noHintPerfects >= 1 },
  { id: "combo",      em: "🔥", name: "В огне",         desc: "Комбо ×3 (10 подряд)",           test: (s) => s.maxCombo >= 10 },
  { id: "lightning",  em: "⚡", name: "Молния",         desc: "Победа в режиме «На время»",     test: (s) => s.timeWins >= 1 },
  { id: "marathoner", em: "🏃", name: "Марафонец",      desc: "5 букв за один марафон",         test: (s) => s.marathonLetters >= 5 },
  { id: "survivor",   em: "🛡️", name: "Выживший",       desc: "10 слов в «Выживании»",          test: (s) => s.survivalBest >= 10 },
  { id: "addict",     em: "🎯", name: "Постоянство",    desc: "1000 слов за всё время",         test: (s) => s.wordsTotal >= 1000 },
];

export const getUnlocked = () => read("ach", {});
export function checkAchievements() {
  const s = getStats(); const got = read("ach", {}); const fresh = [];
  for (const a of ACHIEVEMENTS) {
    if (!got[a.id] && a.test(s)) { got[a.id] = true; fresh.push(a); }
  }
  if (fresh.length) write("ach", got);
  return fresh;
}

// ---------- предложенные слова (если сервер недоступен — храним локально) ----------
export function addSuggestionLocal(word) {
  const list = read("suggestions", []);
  if (!list.includes(word)) { list.push(word); write("suggestions", list); }
}
export const getSuggestionsLocal = () => read("suggestions", []);
export const setSuggestionsLocal = (list) => write("suggestions", list);
