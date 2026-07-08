// Тонкая обёртка над HTTP API сервера. Сервер stateless — клиент передаёт
// параметры партии и список найденных слов на каждый запрос.

async function post(path, body) {
  const res = await fetch(path, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(data.error || `HTTP ${res.status}`, res.status);
  return data;
}

export class ApiError extends Error {
  constructor(message, status) { super(message); this.status = status; }
}

export const getMeta = (strict) =>
  fetch("/api/meta" + (strict ? "?strict=1" : "")).then((r) => {
    if (!r.ok) throw new ApiError("HTTP " + r.status, r.status);
    return r.json();
  });

export const newGame = (p) => post("/api/new-game", p);
export const validate = (p) => post("/api/validate", p);
export const hint = (p) => post("/api/hint", p);
export const reveal = (p) => post("/api/reveal", p);
export const suggest = (word) => post("/api/suggest", { word });

// Битва (комнаты)
export const roomsList = () => fetch("/api/rooms").then((r) => r.json());
export const roomCreate = (p) => post("/api/room/create", p);
export const roomJoin = (p) => post("/api/room/join", p);
export const roomStart = (p) => post("/api/room/start", p);
export const roomFinish = (p) => post("/api/room/finish", p);
export const roomSync = (p) => post("/api/room/sync", p);
export const roomLeave = (p) => post("/api/room/leave", p);

// «Угадай код» — дуэль 1×1
export const duelsList = () => fetch("/api/duels").then((r) => r.json());
export const duelCreate = (p) => post("/api/duel/create", p);
export const duelJoin = (p) => post("/api/duel/join", p);
export const duelSetCode = (p) => post("/api/duel/setcode", p);
export const duelGuess = (p) => post("/api/duel/guess", p);
export const duelSync = (p) => post("/api/duel/sync", p);
export const duelLeave = (p) => post("/api/duel/leave", p);

// «Составь слова» — совместная игра 1×1
export const buildsList = () => fetch("/api/builds").then((r) => r.json());
export const buildCreate = (p) => post("/api/build/create", p);
export const buildJoin = (p) => post("/api/build/join", p);
export const buildStart = (p) => post("/api/build/start", p);
export const buildAct = (p) => post("/api/build/act", p);
export const buildEnd = (p) => post("/api/build/end", p);
export const buildSync = (p) => post("/api/build/sync", p);
export const buildLeave = (p) => post("/api/build/leave", p);
