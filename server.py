#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
Сервер игры «Слова на букву».

Запуск:
    py server.py            # порт 8000
    py server.py 5000       # свой порт
    set WORDS_FILE=...      # свой файл словаря (по умолчанию words.txt рядом)

Особенности:
  * только стандартная библиотека Python (никаких зависимостей);
  * сервер STATELESS — состояние игры (найденные слова) хранит клиент,
    сервер лишь проверяет догадки по словарю и считает остаток;
  * алфавит, доступные длины и счётчики ВЫЧИСЛЯЮТСЯ из самого файла словаря;
  * длина слова считается по реальным символам, а не по комментариям-заголовкам;
  * полный словарь клиенту не отдаётся (защита от подглядывания);
  * файл словаря перечитывается автоматически при изменении (по mtime).
"""

import json
import os
import re
import sys
import time
import socket
import hashlib
import random
import threading
from pathlib import Path
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse, parse_qs

BASE_DIR = Path(__file__).resolve().parent
PUBLIC_DIR = BASE_DIR
WORDS_FILE = Path(os.environ.get("WORDS_FILE", BASE_DIR / "words.txt"))
SUGGEST_FILE = BASE_DIR / "suggestions.txt"

# Соль для детерминированного «Слова дня». Менять не нужно — иначе сдвинутся
# уже сыгранные ежедневные задачи.
DAILY_SALT = "slova-na-bukvu-v1"

# Какие файлы разрешено отдавать как статику. words.txt / server.py сюда НЕ входят,
# чтобы нельзя было скачать весь словарь или исходник.
STATIC_TYPES = {
    ".html": "text/html; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "text/javascript; charset=utf-8",
    ".mjs": "text/javascript; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".png": "image/png",
    ".webmanifest": "application/manifest+json",
    ".woff2": "font/woff2",
}

# Эти файлы никогда не отдаём как статику (даже если их расширение попадёт
# в STATIC_TYPES в будущем) — словарь и исходники наружу не светим.
PRIVATE_FILES = {"words.txt", "suggestions.txt", "server.py", "build_dict.py"}

_WS = re.compile(r"\s+")


class ApiError(Exception):
    def __init__(self, message, code=400):
        super().__init__(message)
        self.code = code


# --------------------------------------------------------------------------- #
#  Нормализация и разбор словаря
# --------------------------------------------------------------------------- #

def normalize(word, fold_yo=True):
    """Единая нормализация для слов файла И догадок игрока.

    Регистр и пробелы по краям/внутри убираются всегда; в «мягком» режиме
    (fold_yo=True) буква ё приравнивается к е.
    """
    w = _WS.sub(" ", str(word).strip()).casefold()
    if fold_yo:
        w = w.replace("ё", "е")
    return w


def read_raw_words():
    """Читает файл словаря: одно слово в строке, # — комментарий, пустые пропускаем."""
    if not WORDS_FILE.exists():
        return []
    # utf-8-sig снимает возможный BOM; splitlines() корректно режет CRLF/LF.
    text = WORDS_FILE.read_text(encoding="utf-8-sig")
    out = []
    for line in text.splitlines():
        s = line.strip()
        if not s or s.startswith("#"):
            continue
        out.append(s)
    return out


def build_index(fold_yo):
    """Строит индексы по нормализованному словарю (без дублей)."""
    distinct = set()
    by_ll = {}    # (буква, длина) -> set(слов)
    by_any = {}   # буква -> set(слов любой длины)
    chars = set()
    for raw in read_raw_words():
        n = normalize(raw, fold_yo)
        if not n or n in distinct:
            continue
        distinct.add(n)
        letter = n[0]
        length = len(n)
        by_ll.setdefault((letter, length), set()).add(n)
        by_any.setdefault(letter, set()).add(n)
        for ch in n:
            if ch != " ":
                chars.add(ch)
    return {
        "fold_yo": fold_yo,
        "distinct": distinct,
        "by_ll": by_ll,
        "by_any": by_any,
        "chars": sorted(chars),
    }


# Кэш разобранного словаря. Перестраивается при изменении файла (mtime) или режима.
_cache = {"mtime": object()}
_lock = threading.Lock()
_suggest_lock = threading.Lock()


def get_index(fold_yo):
    try:
        mtime = WORDS_FILE.stat().st_mtime_ns
    except FileNotFoundError:
        mtime = None
    with _lock:
        if _cache["mtime"] != mtime:
            _cache.clear()
            _cache["mtime"] = mtime
        cached = _cache.get(fold_yo)
    if cached is not None:
        return cached
    idx = build_index(fold_yo)
    with _lock:
        if _cache["mtime"] == mtime:
            _cache[fold_yo] = idx
    return idx


def get_bucket(idx, letter, length):
    """Множество слов для (буква, длина). length может быть 'any'."""
    if length == "any":
        return idx["by_any"].get(letter, set())
    return idx["by_ll"].get((letter, int(length)), set())


def coerce_length(length):
    """Приводит длину из запроса к int или строке 'any'."""
    if length == "any" or length is None:
        return "any"
    try:
        value = int(length)
    except (ValueError, TypeError):
        raise ApiError("length должно быть числом или 'any'", 400)
    if value < 1:
        raise ApiError("length должно быть положительным", 400)
    return value


def get_found(body, fold_yo):
    """Безопасно достаёт список найденных слов из тела запроса."""
    raw = body.get("found", [])
    if not isinstance(raw, list):
        raise ApiError("found должно быть списком", 400)
    return {normalize(w, fold_yo) for w in raw if isinstance(w, str)}


# --------------------------------------------------------------------------- #
#  Обработчики API
# --------------------------------------------------------------------------- #

def build_meta(fold_yo):
    idx = get_index(fold_yo)
    by_ll, by_any = idx["by_ll"], idx["by_any"]

    len_counts = {}
    by_letter_lengths = {}
    for (letter, length), words in by_ll.items():
        len_counts[length] = len_counts.get(length, 0) + len(words)
        by_letter_lengths.setdefault(letter, {})[str(length)] = len(words)

    lengths = [{"len": L, "count": len_counts[L]} for L in sorted(len_counts)]
    alphabet = sorted(by_any.keys())
    pairs = {}
    for letter in alphabet:
        entry = {"any": len(by_any[letter])}
        entry.update(by_letter_lengths.get(letter, {}))
        pairs[letter] = entry

    return {
        "totalWords": len(idx["distinct"]),
        "lengths": lengths,
        "alphabet": alphabet,
        "pairs": pairs,
        "chars": idx["chars"],
        "strict": not fold_yo,
    }


def handle_new_game(body):
    fold_yo = body.get("strictness") != "strict"
    idx = get_index(fold_yo)
    if not idx["distinct"]:
        raise ApiError("Словарь пуст — добавьте слова в words.txt", 409)

    source = body.get("letterSource", "random")

    if source == "daily":
        date = str(body.get("date") or "")
        pairs = sorted(idx["by_ll"].keys())
        if not pairs:
            raise ApiError("Нет доступных слов", 409)
        seed = int(hashlib.sha256((date + DAILY_SALT).encode("utf-8")).hexdigest(), 16)
        letter, length = pairs[seed % len(pairs)]
        bucket = idx["by_ll"][(letter, length)]
        return {"letter": letter, "length": length, "total": len(bucket),
                "seed": seed % len(pairs), "source": "daily"}

    length = coerce_length(body.get("length", 5))

    if source == "pick":
        letter = normalize(body.get("letter", ""), fold_yo)
        bucket = get_bucket(idx, letter, length)
        if not bucket:
            raise ApiError("Для этой буквы и длины слов нет", 409)
        return {"letter": letter, "length": length, "total": len(bucket),
                "seed": None, "source": "pick"}

    # random: только буквы, у которых есть слова нужной длины
    if length == "any":
        letters = [l for l, s in idx["by_any"].items() if s]
    else:
        letters = sorted({l for (l, L) in idx["by_ll"].keys() if L == length})
    if not letters:
        raise ApiError("Нет слов такой длины", 409)
    letter = random.choice(letters)
    bucket = get_bucket(idx, letter, length)
    return {"letter": letter, "length": length, "total": len(bucket),
            "seed": None, "source": "random"}


def handle_validate(body):
    fold_yo = body.get("strictness") != "strict"
    idx = get_index(fold_yo)
    letter = normalize(body.get("letter", ""), fold_yo)
    length = coerce_length(body.get("length"))
    word = normalize(body.get("word", ""), fold_yo)
    bucket = get_bucket(idx, letter, length)
    return {"correct": word in bucket, "total": len(bucket), "normalized": word}


def _missing(idx, body, fold_yo):
    letter = normalize(body.get("letter", ""), fold_yo)
    length = coerce_length(body.get("length"))
    found = get_found(body, fold_yo)
    bucket = get_bucket(idx, letter, length)
    return bucket, sorted(bucket - found), found


def mask_lead(word, lead):
    """Маска: первые `lead` букв + последняя, остальное '_'. Всё слово не раскрывает."""
    n = len(word)
    lead = max(1, min(lead, n - 1))
    cells = []
    for i, ch in enumerate(word):
        if ch == " ":
            cells.append(" ")
        elif i < lead:
            cells.append(ch)
        elif i == n - 1 and n > lead + 1:
            cells.append(ch)
        else:
            cells.append("_")
    return " ".join(cells)


def mask_end(word, tail):
    """Маска: последние `tail` букв открыты, остальное '_'."""
    n = len(word)
    tail = max(1, min(tail, n - 1))
    cells = ["_" if ch != " " else " " for ch in word]
    for i in range(n - tail, n):
        cells[i] = word[i]
    return " ".join(cells)


def handle_hint(body):
    """Платные подсказки. Тип в level: prefixes | pattern | ending | word."""
    fold_yo = body.get("strictness") != "strict"
    idx = get_index(fold_yo)
    bucket, missing, found = _missing(idx, body, fold_yo)
    if not missing:
        return {"done": True}

    level = body.get("level", "pattern")

    if level == "prefixes":
        # сколько слов начинается на каждую пару «буква+вторая буква» — направление без спойлера
        groups = {}
        for w in missing:
            key = w[:2] if len(w) >= 2 else w
            groups[key] = groups.get(key, 0) + 1
        top = sorted(groups.items(), key=lambda kv: (-kv[1], kv[0]))[:12]
        return {"kind": "prefixes", "groups": top, "done": False}

    # Цель «вращается» по мере прогресса, чтобы повторные подсказки давали разные слова.
    target = missing[len(found) % len(missing)]

    if level == "ending":
        return {"kind": "ending", "pattern": mask_end(target, 2), "wordLength": len(target), "done": False}
    if level == "word":
        return {"kind": "word", "word": target, "done": False}
    # по умолчанию — шаблон (первые буквы + последняя)
    return {"kind": "pattern", "pattern": mask_lead(target, 2), "wordLength": len(target), "done": False}


def handle_reveal(body):
    fold_yo = body.get("strictness") != "strict"
    idx = get_index(fold_yo)
    bucket, missing, _found = _missing(idx, body, fold_yo)
    return {"missing": missing, "total": len(bucket)}


def handle_suggest(body):
    """Бонус: предложить новое слово. Дописывается в suggestions.txt (НЕ в words.txt),
    чтобы потом вручную просмотреть и перенести в основной словарь."""
    raw = str(body.get("word", "")).strip()
    n = normalize(raw, True)
    if not n or "#" in raw or "\n" in raw or len(n) > 40:
        raise ApiError("Некорректное слово", 400)
    if n in get_index(True)["distinct"]:
        return {"ok": False, "reason": "exists", "word": n}

    # проверка-и-запись под блокировкой — иначе при одновременных запросах
    # одно слово может попасть в файл дважды (TOCTOU).
    with _suggest_lock:
        existing = set()
        if SUGGEST_FILE.exists():
            for line in SUGGEST_FILE.read_text(encoding="utf-8").splitlines():
                existing.add(normalize(line, True))
        if n in existing:
            return {"ok": False, "reason": "already_suggested", "word": n}
        with open(SUGGEST_FILE, "a", encoding="utf-8") as f:
            f.write(raw + "\n")
    return {"ok": True, "word": n}


# --------------------------------------------------------------------------- #
#  Режим «Битва» — комнаты для совместной игры (единственная часть с состоянием)
# --------------------------------------------------------------------------- #

_rooms = {}                 # code -> комната
_rooms_lock = threading.Lock()
ROOM_TTL = 3600             # удалять комнату без активности дольше часа
PLAYER_ONLINE = 25          # игрок считается «онлайн», если синхронизировался недавно
MAX_ROOMS = 200
MAX_PLAYERS = 16
_CODE_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"  # без похожих 0/O, 1/I


def _gen_code():
    return "".join(random.choice(_CODE_CHARS) for _ in range(4))


def _gen_pid():
    return "%08x" % random.getrandbits(32)


def clean_name(name):
    n = _WS.sub(" ", str(name or "").strip())[:20]
    return n or "Игрок"


def _int0(v):
    """Безопасно приводит значение к неотрицательному int (мусор -> 0)."""
    try:
        return max(0, int(v))
    except (ValueError, TypeError):
        return 0


def pick_random_letter(idx, length):
    if length == "any":
        letters = [l for l, s in idx["by_any"].items() if s]
    else:
        letters = sorted({l for (l, L) in idx["by_ll"].keys() if L == length})
    return random.choice(letters) if letters else None


def _new_player(name):
    t = time.time()
    return {"name": name, "score": 0, "found": 0, "combo": 0, "done": False,
            "joinedAt": t, "lastSeen": t, "finishedAt": None}


def _cleanup_rooms():
    t = time.time()
    for code in [c for c, r in _rooms.items() if t - r["lastActivity"] > ROOM_TTL]:
        _rooms.pop(code, None)


def _public_room(room):
    t = time.time()
    players = []
    for pid, p in room["players"].items():
        players.append({
            "pid": pid, "name": p["name"], "score": p["score"], "found": p["found"],
            "combo": p["combo"], "done": p["done"], "online": (t - p["lastSeen"]) < PLAYER_ONLINE,
            "isHost": pid == room["hostPid"], "finishedAt": p["finishedAt"],
        })
    # ранжирование: больше очков -> больше слов -> кто раньше финишировал
    players.sort(key=lambda x: (-x["score"], -x["found"], x["finishedAt"] or 9e18))
    return {
        "code": room["code"], "round": room["round"], "started": room["started"],
        "finished": room["finished"], "letter": room["letter"] if room["started"] else None,
        "mode": room["mode"], "length": room["length"], "total": room["total"],
        "timer": room["timer"], "lives": room["lives"],
        "startedAt": room["startedAt"], "now": t, "strict": not room["fold_yo"],
        "hostPid": room["hostPid"], "players": players,
    }


def _get_room(code):
    room = _rooms.get(str(code or "").strip().upper())
    if not room:
        raise ApiError("Комната не найдена", 404)
    return room


def build_rooms_list():
    """Публичный список открытых комнат — можно зайти без кода."""
    t = time.time()
    with _rooms_lock:
        _cleanup_rooms()
        out = []
        for code, room in _rooms.items():
            online = sum(1 for p in room["players"].values() if t - p["lastSeen"] < PLAYER_ONLINE)
            host = room["players"].get(room["hostPid"], {}).get("name", "—")
            out.append({
                "code": code, "host": host, "mode": room["mode"], "length": room["length"],
                "timer": room["timer"], "lives": room["lives"], "players": len(room["players"]),
                "online": online, "started": room["started"], "round": room["round"],
            })
        out.sort(key=lambda r: (-r["online"], -r["players"], r["code"]))
    return {"rooms": out}


def _refresh_finished(room):
    if not room["started"] or room["finished"]:
        return
    mode = room["mode"]
    players = room["players"].values()
    # таймерный режим — финиш по истечении времени (или явному room.timer)
    if room["timer"] > 0 and room["startedAt"] and time.time() - room["startedAt"] >= room["timer"]:
        room["finished"] = True
        return
    if mode == "blitz":
        target = min(10, room["total"]) if room["total"] else 0
        if target and any(p["found"] >= target for p in players):
            room["finished"] = True
    elif mode == "survival":
        if players and all(p["done"] for p in players):
            room["finished"] = True
    else:  # classic / time_attack без таймера
        if room["total"] > 0 and any(p["found"] >= room["total"] for p in players):
            room["finished"] = True


BATTLE_MODES = {"classic", "time_attack", "survival", "blitz"}


def handle_room_create(body):
    fold_yo = body.get("strictness") != "strict"
    length = coerce_length(body.get("length", 5))
    timer = _int0(body.get("timer", 0))
    lives = min(5, max(1, _int0(body.get("lives", 3)) or 3))
    mode = body.get("mode", "classic")
    if mode not in BATTLE_MODES:
        mode = "classic"
    name = clean_name(body.get("name"))
    with _rooms_lock:
        _cleanup_rooms()
        if len(_rooms) >= MAX_ROOMS:
            raise ApiError("Слишком много активных комнат", 409)
        code = _gen_code()
        while code in _rooms:
            code = _gen_code()
        pid = _gen_pid()
        room = {
            "code": code, "fold_yo": fold_yo, "mode": mode, "length": length,
            "timer": timer, "lives": lives,
            "round": 0, "started": False, "finished": False, "letter": None, "total": 0,
            "startedAt": None, "createdAt": time.time(), "lastActivity": time.time(),
            "hostPid": pid, "players": {pid: _new_player(name)},
        }
        _rooms[code] = room
        return {"code": code, "pid": pid, "room": _public_room(room)}


def handle_room_join(body):
    name = clean_name(body.get("name"))
    with _rooms_lock:
        _cleanup_rooms()
        room = _get_room(body.get("code"))
        if len(room["players"]) >= MAX_PLAYERS:
            raise ApiError("В комнате уже максимум игроков", 409)
        pid = _gen_pid()
        room["players"][pid] = _new_player(name)
        room["lastActivity"] = time.time()
        return {"code": room["code"], "pid": pid, "room": _public_room(room)}


def handle_room_start(body):
    """Хост запускает новый раунд: общая буква для всех, сброс прогресса."""
    with _rooms_lock:
        room = _get_room(body.get("code"))
        if body.get("pid") != room["hostPid"]:
            raise ApiError("Запускать раунд может только хост", 403)
        idx = get_index(room["fold_yo"])
        letter = pick_random_letter(idx, room["length"])
        if not letter:
            raise ApiError("Нет слов такой длины", 409)
        room["letter"] = letter
        room["total"] = len(get_bucket(idx, letter, room["length"]))
        room["round"] += 1
        room["started"] = True
        room["finished"] = False
        room["startedAt"] = time.time()
        room["lastActivity"] = time.time()
        for p in room["players"].values():
            p["score"] = p["found"] = p["combo"] = 0
            p["done"] = False
            p["finishedAt"] = None
        return {"room": _public_room(room)}


def handle_room_finish(body):
    with _rooms_lock:
        room = _get_room(body.get("code"))
        if body.get("pid") != room["hostPid"]:
            raise ApiError("Завершить раунд может только хост", 403)
        room["finished"] = True
        room["lastActivity"] = time.time()
        return {"room": _public_room(room)}


def handle_room_sync(body):
    """Пульс игрока: обновляет его прогресс и возвращает состояние комнаты."""
    with _rooms_lock:
        _cleanup_rooms()
        room = _get_room(body.get("code"))
        p = room["players"].get(body.get("pid"))
        if p:
            p["score"] = _int0(body.get("score"))
            p["found"] = _int0(body.get("found"))
            p["combo"] = _int0(body.get("combo"))
            p["done"] = bool(body.get("done"))
            p["lastSeen"] = time.time()
            if p["done"] and p["finishedAt"] is None:
                p["finishedAt"] = time.time()
        room["lastActivity"] = time.time()
        _refresh_finished(room)
        return {"room": _public_room(room)}


def handle_room_leave(body):
    with _rooms_lock:
        room = _rooms.get(str(body.get("code") or "").strip().upper())
        if room:
            pid = body.get("pid")
            room["players"].pop(pid, None)
            if pid == room["hostPid"] and room["players"]:
                room["hostPid"] = next(iter(room["players"]))  # передаём хоста
            if not room["players"]:
                _rooms.pop(room["code"], None)
            else:
                room["lastActivity"] = time.time()
    return {"ok": True}


POST_ROUTES = {
    "/api/new-game": handle_new_game,
    "/api/validate": handle_validate,
    "/api/hint": handle_hint,
    "/api/reveal": handle_reveal,
    "/api/suggest": handle_suggest,
    "/api/room/create": handle_room_create,
    "/api/room/join": handle_room_join,
    "/api/room/start": handle_room_start,
    "/api/room/finish": handle_room_finish,
    "/api/room/sync": handle_room_sync,
    "/api/room/leave": handle_room_leave,
}


# --------------------------------------------------------------------------- #
#  HTTP
# --------------------------------------------------------------------------- #

class Handler(BaseHTTPRequestHandler):
    server_version = "SlovaGame/1.0"

    def log_message(self, *args):
        pass  # тихий лог, чтобы не засорять консоль

    def _send(self, code, payload, ctype):
        self.send_response(code)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-cache")
        self.end_headers()
        try:
            self.wfile.write(payload)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, obj, code=200):
        self._send(code, json.dumps(obj, ensure_ascii=False).encode("utf-8"),
                   "application/json; charset=utf-8")

    def do_GET(self):
        parsed = urlparse(self.path)
        if parsed.path == "/api/meta":
            qs = parse_qs(parsed.query)
            fold_yo = qs.get("strict", ["0"])[0] not in ("1", "true")
            self._json(build_meta(fold_yo))
            return
        if parsed.path == "/api/rooms":
            self._json(build_rooms_list())
            return
        self.serve_static(parsed.path)

    def do_POST(self):
        path = urlparse(self.path).path
        handler = POST_ROUTES.get(path)
        if handler is None:
            self._json({"error": "not found"}, 404)
            return
        try:
            size = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            size = 0
        raw = self.rfile.read(size) if size else b""
        try:
            body = json.loads(raw.decode("utf-8")) if raw else {}
            if not isinstance(body, dict):
                raise ValueError
        except (ValueError, UnicodeDecodeError):
            self._json({"error": "bad json"}, 400)
            return
        try:
            self._json(handler(body))
        except ApiError as e:
            self._json({"error": str(e)}, e.code)
        except Exception as e:  # noqa: BLE001 — на локалхосте полезно вернуть текст
            self._json({"error": "server error: %s" % e}, 500)

    def serve_static(self, path):
        rel = "index.html" if path in ("/", "") else path.lstrip("/")
        target = (PUBLIC_DIR / rel).resolve()
        root = PUBLIC_DIR.resolve()
        if root != target and root not in target.parents:
            self._send(403, b"forbidden", "text/plain; charset=utf-8")
            return
        if target.name.lower() in PRIVATE_FILES:
            self._send(403, b"forbidden", "text/plain; charset=utf-8")
            return
        ctype = STATIC_TYPES.get(target.suffix.lower())
        if ctype is None or not target.is_file():
            self._send(404, b"404 not found", "text/plain; charset=utf-8")
            return
        self._send(200, target.read_bytes(), ctype)


# --------------------------------------------------------------------------- #
#  Запуск
# --------------------------------------------------------------------------- #

def list_lan_ips():
    """Все приватные IPv4 хоста — чтобы пользователь выбрал нужный для телефона."""
    ips = set()
    try:
        for info in socket.getaddrinfo(socket.gethostname(), None, socket.AF_INET):
            ips.add(info[4][0])
    except socket.gaierror:
        pass
    try:
        s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
        s.connect(("8.8.8.8", 80))
        ips.add(s.getsockname()[0])
        s.close()
    except OSError:
        pass

    def is_private(ip):
        return (ip.startswith("192.168.")
                or ip.startswith("10.")
                or any(ip.startswith("172.%d." % o) for o in range(16, 32)))

    return sorted(ip for ip in ips if is_private(ip) and not ip.startswith("127."))


FALLBACK_PORTS = [8080, 8090, 8123, 5000, 5050, 3000, 8765, 9000, 8000]


def main():
    requested = None
    if len(sys.argv) > 1:
        try:
            requested = int(sys.argv[1])
        except ValueError:
            pass
    env_port = os.environ.get("PORT")
    if env_port:
        try:
            requested = int(env_port)
        except ValueError:
            pass

    candidates = ([requested] if requested else []) + [p for p in FALLBACK_PORTS if p != requested]

    meta = build_meta(True)
    httpd = None
    for port in candidates:
        try:
            httpd = ThreadingHTTPServer(("0.0.0.0", port), Handler)
            break
        except OSError as e:
            print("  Порт %d недоступен (%s) — пробую следующий…" % (port, e))
    if httpd is None:
        print("Не удалось занять ни один порт. Закройте лишние программы или укажите свой: py server.py 8085")
        return
    port = httpd.server_address[1]

    line = "=" * 56
    print(line)
    print("  ИГРА «СЛОВА НА БУКВУ» запущена")
    print(line)
    print("  Слов в словаре: %d  |  длины: %s"
          % (meta["totalWords"], ", ".join(str(x["len"]) for x in meta["lengths"]) or "—"))
    print("  Файл словаря:   %s" % WORDS_FILE)
    print(line)
    print("  На этом компьютере:")
    print("    http://localhost:%d" % port)
    lan = list_lan_ips()
    if lan:
        print("  С телефона в той же Wi-Fi сети (попробуйте по очереди):")
        for ip in lan:
            tag = "  <- обычно это Wi-Fi" if ip.startswith("192.168.") else ""
            print("    http://%s:%d%s" % (ip, port, tag))
        print("  (адреса 10.x / 172.x обычно это VPN — если телефон")
        print("   не подключается, отключите VPN или разрешите ему LAN.)")
    print("  Если телефон не открывает страницу — разрешите Python в")
    print("  брандмауэре Windows (Частные сети) и проверьте, что оба")
    print("  устройства в одной Wi-Fi сети.")
    print(line)
    print("  Остановить: Ctrl+C")
    print(line)

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nОстановлено.")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
