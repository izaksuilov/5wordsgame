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
    if not n or "#" in raw or "\n" in raw or len(n) > 40 or not any(c.isalpha() for c in n):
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
            f.write(n + "\n")            # пишем нормализованную форму — единообразно со словарём
    return {"ok": True, "word": n}


# --------------------------------------------------------------------------- #
#  Режим «Битва» — комнаты для совместной игры (единственная часть с состоянием)
# --------------------------------------------------------------------------- #

_rooms = {}                 # code -> комната
_rooms_lock = threading.Lock()
ROOM_TTL = 3600             # удалять комнату без активности дольше часа
PLAYER_ONLINE = 25          # игрок считается «онлайн», если синхронизировался недавно
ROOM_STALE = 35             # игрок «отвалился»: давно не синхронизировался — не ждём его для финиша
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
            "words": [], "joinedAt": t, "lastSeen": t, "finishedAt": None}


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
            # слова игроков раскрываем только по окончании раунда — не подсматриваем по ходу
            "words": p.get("words", []) if room["finished"] else [],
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
        t = time.time()
        live = [p for p in players if t - p["lastSeen"] < ROOM_STALE]
        if live and all(p["done"] for p in live):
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
            p["words"] = []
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
        t = time.time()
        p = room["players"].get(body.get("pid"))
        if p:
            p["lastSeen"] = t
            # прогресс принимаем, только если клиент явно прислал текущий раунд. «Пустой»
            # пульс из лобби/итогов (без round) НЕ должен обнулять счёт игрока на сервере.
            if "round" in body and _int0(body.get("round")) == room["round"]:
                p["score"] = _int0(body.get("score"))
                p["found"] = _int0(body.get("found"))
                p["combo"] = _int0(body.get("combo"))
                p["done"] = bool(body.get("done"))
                words = body.get("words")
                if isinstance(words, list):
                    p["words"] = [w for w in words if isinstance(w, str)][:500]
                if p["done"] and p["finishedAt"] is None:
                    p["finishedAt"] = t
        # хост давно офлайн — передаём роль активному игроку (иначе раунд не завершить)
        host = room["players"].get(room["hostPid"])
        if not host or (t - host["lastSeen"]) > ROOM_STALE:
            live = sorted(((pl["lastSeen"], pid) for pid, pl in room["players"].items()
                           if (t - pl["lastSeen"]) < ROOM_STALE), reverse=True)
            if live:
                room["hostPid"] = live[0][1]
        room["lastActivity"] = t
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


# --------------------------------------------------------------------------- #
#  Игра «Угадай код» — дуэль 1×1. Секреты хранятся ТОЛЬКО на сервере,
#  клиенту уходят лишь «быки/коровы» — соперник не может подсмотреть код.
# --------------------------------------------------------------------------- #

_duels = {}
_duels_lock = threading.Lock()
DUEL_TTL = 3600
MAX_DUELS = 200
DUEL_STALE = 45     # сек: решивший ждёт, а соперник давно офлайн — присуждаем победу решившему
DUEL_IDLE = 90      # сек: соперник онлайн, но не делает ходов — тоже завершаем (не ждём вечно)
_DIGITS = "0123456789"
CODE_DUEL_MODES = {"speed", "attempts", "turns"}   # на время / на попытки / пошаговый


def _valid_secret(s, length):
    s = str(s or "")
    return len(s) == length and all(c in _DIGITS for c in s)


def _coerce_code_len(v):
    return max(3, min(6, _int0(v) or 4))


def score_code(secret, guess):
    """Быки — цифра на своём месте; коровы — есть в коде, но не на месте."""
    bulls = sum(1 for a, b in zip(secret, guess) if a == b)
    common = sum(min(secret.count(d), guess.count(d)) for d in _DIGITS)
    return bulls, common - bulls


def _cleanup_duels():
    t = time.time()
    for code in [c for c, d in _duels.items() if t - d["lastActivity"] > DUEL_TTL]:
        _duels.pop(code, None)


def _new_duelist(name):
    t = time.time()
    return {"name": name, "secret": None, "attempts": 0, "solved": False,
            "solvedAt": None, "guesses": [], "joinedAt": t, "lastSeen": t, "lastAction": t}


def _get_duel(code):
    d = _duels.get(str(code or "").strip().upper())
    if not d:
        raise ApiError("Дуэль не найдена", 404)
    return d


def _opponent(duel, pid):
    for opid, p in duel["players"].items():
        if opid != pid:
            return opid, p
    return None, None


def _maybe_start_duel(duel):
    if (not duel["started"] and len(duel["players"]) == 2
            and all(p["secret"] is not None for p in duel["players"].values())):
        duel["started"] = True
        duel["startedAt"] = time.time()
        if duel["mode"] == "turns":
            duel["turn"] = duel["hostPid"]   # хост ходит первым


def _finish_attempts(duel):
    """Режим «на попытки»: финиш, когда оба решили; победа за меньшее число попыток."""
    ps = list(duel["players"].items())
    if len(ps) == 2 and all(p["solved"] for _, p in ps):
        duel["finished"] = True
        if ps[0][1]["attempts"] == ps[1][1]["attempts"]:
            duel["draw"] = True            # одинаковое число попыток — ничья
            duel["winnerPid"] = None
        else:
            duel["winnerPid"] = min(ps, key=lambda kv: kv[1]["attempts"])[0]


def _resolve_stall(duel):
    """Один игрок разгадал и ждёт, а соперник давно офлайн — завершаем партию,
    чтобы она не зависала навсегда (у дуэлей нет таймера/кнопки завершения, как у комнат)."""
    if not duel["started"] or duel["finished"]:
        return
    ps = list(duel["players"].items())
    if len(ps) != 2:
        return
    solvers = [pid for pid, p in ps if p["solved"]]
    if len(solvers) != 1:
        return
    t = time.time()
    for pid, p in ps:
        if p["solved"]:
            continue
        offline = (t - p["lastSeen"]) > DUEL_STALE
        idle = (t - p.get("lastAction", p["lastSeen"])) > DUEL_IDLE   # онлайн, но не ходит
        if offline or idle:
            duel["finished"] = True
            if duel["winnerPid"] is None:        # если победитель уже был — сохраняем его
                duel["winnerPid"] = solvers[0]
            return


def _public_duel(duel, viewer=None):
    t = time.time()
    players = []
    for pid, p in duel["players"].items():
        players.append({
            "pid": pid, "name": p["name"], "online": (t - p["lastSeen"]) < PLAYER_ONLINE,
            "secretSet": p["secret"] is not None, "attempts": p["attempts"],
            "solved": p["solved"], "solvedAt": p["solvedAt"],
            "isHost": pid == duel["hostPid"], "isYou": pid == viewer,
            "left": bool(p.get("left")),
            # секрет раскрываем только когда дуэль окончена — до этого он скрыт
            "secret": p["secret"] if duel["finished"] else None,
        })
    you = duel["players"].get(viewer)
    return {
        "code": duel["code"], "length": duel["length"], "mode": duel["mode"],
        "started": duel["started"], "finished": duel["finished"], "winnerPid": duel["winnerPid"],
        "draw": duel.get("draw", False),
        "turn": duel.get("turn"), "startedAt": duel.get("startedAt"), "now": t,
        "hostPid": duel["hostPid"], "players": players,
        "yourGuesses": you["guesses"] if you else [],
        "yourSecretSet": (you["secret"] is not None) if you else False,
    }


def handle_duel_create(body):
    length = _coerce_code_len(body.get("length", 4))
    name = clean_name(body.get("name"))
    mode = body.get("mode", "speed")
    if mode not in CODE_DUEL_MODES:
        mode = "speed"
    with _duels_lock:
        _cleanup_duels()
        if len(_duels) >= MAX_DUELS:
            raise ApiError("Слишком много активных дуэлей", 409)
        code = _gen_code()
        while code in _duels:
            code = _gen_code()
        pid = _gen_pid()
        duel = {
            "code": code, "length": length, "mode": mode, "hostPid": pid,
            "players": {pid: _new_duelist(name)},
            "started": False, "startedAt": None, "finished": False, "winnerPid": None,
            "draw": False, "turn": None,
            "createdAt": time.time(), "lastActivity": time.time(),
        }
        _duels[code] = duel
        return {"code": code, "pid": pid, "duel": _public_duel(duel, pid)}


def handle_duel_join(body):
    name = clean_name(body.get("name"))
    with _duels_lock:
        _cleanup_duels()
        duel = _get_duel(body.get("code"))
        if len(duel["players"]) >= 2:
            raise ApiError("В дуэли уже двое игроков", 409)
        pid = _gen_pid()
        duel["players"][pid] = _new_duelist(name)
        duel["lastActivity"] = time.time()
        return {"code": duel["code"], "pid": pid, "duel": _public_duel(duel, pid)}


def handle_duel_setcode(body):
    with _duels_lock:
        duel = _get_duel(body.get("code"))
        pid = body.get("pid")
        p = duel["players"].get(pid)
        if not p:
            raise ApiError("Игрок не в дуэли", 403)
        if duel["started"]:
            raise ApiError("Дуэль уже идёт", 409)
        secret = str(body.get("secret") or "")
        if not _valid_secret(secret, duel["length"]):
            raise ApiError("Код должен состоять из %d цифр (0–9)" % duel["length"], 400)
        p["secret"] = secret
        p["lastSeen"] = p["lastAction"] = time.time()
        duel["lastActivity"] = time.time()
        _maybe_start_duel(duel)
        return {"duel": _public_duel(duel, pid)}


def handle_duel_guess(body):
    with _duels_lock:
        duel = _get_duel(body.get("code"))
        pid = body.get("pid")
        p = duel["players"].get(pid)
        if not p:
            raise ApiError("Игрок не в дуэли", 403)
        if not duel["started"]:
            raise ApiError("Дуэль ещё не началась", 409)
        p["lastSeen"] = time.time()
        duel["lastActivity"] = time.time()
        if duel["finished"]:
            return {"finished": True, "duel": _public_duel(duel, pid)}
        if p["solved"]:
            # уже взломал свой код — ждём соперника, лишние догадки не засчитываем
            return {"solved": True, "duel": _public_duel(duel, pid)}
        # очередь обязательна только пока победитель не определён (в пошаговом режиме);
        # после того как кто-то выиграл, проигравший доигрывает свободно
        if duel["mode"] == "turns" and duel["winnerPid"] is None and duel["turn"] != pid:
            raise ApiError("Сейчас ход соперника", 409)
        opid, opp = _opponent(duel, pid)
        if not opp or opp["secret"] is None:
            raise ApiError("Соперник ещё не загадал код", 409)
        guess = str(body.get("guess") or "")
        if not _valid_secret(guess, duel["length"]):
            raise ApiError("Нужно ввести %d цифр" % duel["length"], 400)
        bulls, cows = score_code(opp["secret"], guess)
        p["attempts"] += 1
        p["lastAction"] = time.time()   # реальный ход — сбрасывает таймер простоя
        p["guesses"].append({"guess": guess, "bulls": bulls, "cows": cows})
        solved = bulls == duel["length"]
        if solved:
            p["solved"] = True
            p["solvedAt"] = time.time()
        # Победитель определяется по режиму, но партия НЕ завершается для второго:
        # проигравший доигрывает до конца, победитель ждёт. Конец — когда решили оба.
        both = len(duel["players"]) == 2 and all(pl["solved"] for pl in duel["players"].values())
        if duel["mode"] == "attempts":
            if both:
                _finish_attempts(duel)          # победа за меньшее число попыток
        else:                                   # speed / turns: первый решивший — победитель
            if solved and duel["winnerPid"] is None:
                duel["winnerPid"] = pid
            elif not solved and duel["mode"] == "turns" and duel["winnerPid"] is None:
                duel["turn"] = opid             # очередь переходит — пока победитель не определён
            if both:
                duel["finished"] = True
        return {"bulls": bulls, "cows": cows, "solved": solved, "duel": _public_duel(duel, pid)}


def handle_duel_sync(body):
    with _duels_lock:
        _cleanup_duels()
        duel = _get_duel(body.get("code"))
        p = duel["players"].get(body.get("pid"))
        if p:
            p["lastSeen"] = time.time()
        duel["lastActivity"] = time.time()
        _resolve_stall(duel)
        return {"duel": _public_duel(duel, body.get("pid"))}


def handle_duel_leave(body):
    with _duels_lock:
        duel = _duels.get(str(body.get("code") or "").strip().upper())
        if duel and body.get("pid") in duel["players"]:
            pid = body.get("pid")
            others = [opid for opid in duel["players"] if opid != pid]
            if duel["started"] and not duel["finished"] and others:
                # ушёл во время идущей дуэли — партия завершается. Если победитель ещё не
                # определён, побеждает оставшийся; если уже определён (он сдался) — победа
                # остаётся за ним. Запись ушедшего храним (left=True) для раскрытия кода.
                duel["players"][pid]["left"] = True
                duel["finished"] = True
                if duel["winnerPid"] is None:
                    duel["winnerPid"] = others[0]
                duel["lastActivity"] = time.time()
            else:
                duel["players"].pop(pid, None)
                if not duel["players"]:
                    _duels.pop(duel["code"], None)
                else:
                    if pid == duel["hostPid"]:
                        duel["hostPid"] = next(iter(duel["players"]))
                    duel["lastActivity"] = time.time()
    return {"ok": True}


def build_duels_list():
    """Открытые дуэли — ждут второго игрока, можно зайти без кода."""
    t = time.time()
    with _duels_lock:
        _cleanup_duels()
        out = []
        for code, d in _duels.items():
            if d["started"] or len(d["players"]) >= 2:
                continue
            host = d["players"].get(d["hostPid"], {})
            out.append({
                "code": code, "host": host.get("name", "—"), "mode": d["mode"],
                "length": d["length"], "online": (t - host.get("lastSeen", 0)) < PLAYER_ONLINE,
            })
        out.sort(key=lambda r: (-r["online"], r["code"]))
    return {"duels": out}


# --------------------------------------------------------------------------- #
#  Игра «Составь слова» — раскладываешь выпадающие буквы по клеткам слов.
#  Слова НЕ проверяются по словарю (игра на честность). Сервер раздаёт каждому
#  игроку свой независимый поток случайных букв и решает исход. Доску соперника
#  (собранные слова) раскрываем только по завершении партии.
# --------------------------------------------------------------------------- #

_builds = {}
_builds_lock = threading.Lock()
BUILD_TTL = 3600
MAX_BUILDS = 200
BUILD_STALE = 45      # сек: игрок собрал все слова и ждёт, а соперник давно офлайн — завершаем
BUILD_IDLE = 120      # сек: соперник онлайн, но не ходит — тоже завершаем (не ждём вечно)
BUILD_MODES = {"speed", "attempts", "turns"}   # на скорость / на попытки / пошаговый
BUILD_MAX_WORDS = 10

# Русские буквы с весами по частоте (без ё/ъ), с упором на гласные — особенно «а»,
# — чтобы из выпадающих букв реально можно было собрать слова. Доля гласных ~45%.
_BUILD_WEIGHTS = {
    "а": 15, "о": 12, "е": 10, "и": 9, "у": 5, "я": 4, "ы": 3, "ю": 2, "э": 2,
    "н": 8, "т": 7, "с": 6, "р": 6, "в": 5, "л": 5, "к": 4, "м": 4, "д": 4,
    "п": 4, "б": 3, "г": 3, "з": 3, "й": 2, "ь": 2, "ч": 2, "х": 2, "ж": 2,
    "ш": 2, "ц": 1, "щ": 1, "ф": 1,
}
_BUILD_POOL = "".join(ch * w for ch, w in _BUILD_WEIGHTS.items())


def _coerce_build_n(v):
    return max(1, min(BUILD_MAX_WORDS, _int0(v) or 4))


def _coerce_build_len(v):
    return max(3, min(5, _int0(v) or 4))


def _rand_letter():
    return random.choice(_BUILD_POOL)


def _sanitize_board(raw, n, length):
    """Приводим доску клиента к каноничному виду: n слов по length клеток.
    Слова не валидируются — клетки лишь чистим (одна буква либо пусто), а «done»
    засчитываем только для полностью заполненного слова."""
    raw = raw if isinstance(raw, list) else []
    board = []
    for i in range(n):
        w = raw[i] if i < len(raw) and isinstance(raw[i], dict) else {}
        cin = w.get("cells") if isinstance(w.get("cells"), list) else []
        cells = []
        for j in range(length):
            c = str(cin[j] if j < len(cin) else "").strip().lower()[:1]
            cells.append(c if (len(c) == 1 and c.isalpha()) else "")
        done = bool(w.get("done")) and all(cells)
        board.append({"cells": cells, "done": done})
    return board


def _words_done(p):
    return sum(1 for w in p["board"] if w["done"])


def _recompute(build, p):
    """Очки и признак «собрал все». Одна формула на клиенте и сервере:
    закрытое слово = длина×10, бонус за все слова +50, штраф за пропуск −3."""
    n, length = build["n"], build["len"]
    done = _words_done(p)
    all_done = done == n
    base = done * length * 10 + (50 if all_done else 0)
    p["score"] = max(0, base - p["skips"] * 3)
    p["finishedAll"] = all_done
    if all_done and p["finishedAt"] is None:
        p["finishedAt"] = time.time()


def _new_builder(name, n, length):
    t = time.time()
    return {"name": name,
            "board": [{"cells": [""] * length, "done": False} for _ in range(n)],
            "turns": 0, "placed": 0, "skips": 0, "score": 0,
            "finishedAll": False, "finishedAt": None, "wantEnd": False,
            "letter": None, "acted": False,
            "joinedAt": t, "lastSeen": t, "lastAction": t}


def _cleanup_builds():
    t = time.time()
    for code in [c for c, b in _builds.items() if t - b["lastActivity"] > BUILD_TTL]:
        _builds.pop(code, None)


def _get_build(code):
    b = _builds.get(str(code or "").strip().upper())
    if not b:
        raise ApiError("Игра не найдена", 404)
    return b


def _build_opp(build, pid):
    for opid, p in build["players"].items():
        if opid != pid:
            return p
    return None


def _start_build(build):
    if build["started"]:
        return
    build["started"] = True
    build["startedAt"] = time.time()
    build["round"] = 0
    for p in build["players"].values():
        p["acted"] = False
        p["letter"] = _rand_letter()
        p["lastAction"] = time.time()


def _advance_round(build):
    """Пошаговый режим: когда все ещё играющие сходили — новый раунд и новые буквы."""
    active = [p for p in build["players"].values() if not p["finishedAll"]]
    if active and all(p["acted"] for p in active):
        build["round"] += 1
        for p in build["players"].values():
            p["acted"] = False
        for p in active:
            p["letter"] = _rand_letter()


def _finish_by_turns(build):
    """Режим «на попытки»: победа за меньшее число ходов (при равенстве — ничья)."""
    ps = list(build["players"].items())
    build["finished"] = True
    if len(ps) < 2:
        build["winnerPid"] = ps[0][0] if ps else None
        return
    if ps[0][1]["turns"] == ps[1][1]["turns"]:
        build["draw"] = True
        build["winnerPid"] = None
    else:
        build["winnerPid"] = min(ps, key=lambda kv: kv[1]["turns"])[0]


def _decide_by_progress(build):
    """Досрочный финиш: победа за больше слов, потом за очки, потом за меньше ходов."""
    ps = list(build["players"].items())
    if len(ps) < 2:
        build["winnerPid"] = ps[0][0] if ps else None
        return
    key = lambda kv: (_words_done(kv[1]), kv[1]["score"], -kv[1]["turns"])
    ka, kb = key(ps[0]), key(ps[1])
    if ka == kb:
        build["draw"] = True
        build["winnerPid"] = None
    else:
        build["winnerPid"] = ps[0][0] if ka > kb else ps[1][0]


def _build_decide(build):
    """Определяем победителя/финиш по режиму. Партия НЕ завершается, пока второй
    может доиграть (кооп: победитель ждёт, проигравший добирает свои слова).
    Финиш — когда собрали все оба, либо оба нажали «завершить»."""
    players = list(build["players"].items())
    if len(players) < 2:
        return
    both_done = all(p["finishedAll"] for _, p in players)
    if build["mode"] == "attempts":
        if both_done:
            _finish_by_turns(build)
    else:  # speed / turns — первый собравший все слова становится победителем
        for pid, p in players:
            if p["finishedAll"] and build["winnerPid"] is None:
                build["winnerPid"] = pid
        if both_done:
            build["finished"] = True
    if not build["finished"] and all(p["wantEnd"] for _, p in players):
        build["finished"] = True
        if build["winnerPid"] is None and not build["draw"]:
            _decide_by_progress(build)


def _resolve_build_stall(build):
    """Один собрал все слова и ждёт, а соперник давно офлайн/не ходит — завершаем."""
    if not build["started"] or build["finished"]:
        return
    ps = list(build["players"].items())
    if len(ps) != 2:
        return
    finishers = [pid for pid, p in ps if p["finishedAll"]]
    if len(finishers) != 1:
        return
    t = time.time()
    for pid, p in ps:
        if p["finishedAll"]:
            continue
        offline = (t - p["lastSeen"]) > BUILD_STALE
        idle = (t - p.get("lastAction", p["lastSeen"])) > BUILD_IDLE
        if offline or idle:
            build["finished"] = True
            if build["winnerPid"] is None:
                build["winnerPid"] = finishers[0]
            return


def _public_build(build, viewer=None):
    t = time.time()
    finished = build["finished"]
    players = []
    for pid, p in build["players"].items():
        players.append({
            "pid": pid, "name": p["name"], "online": (t - p["lastSeen"]) < PLAYER_ONLINE,
            "isHost": pid == build["hostPid"], "isYou": pid == viewer,
            "turns": p["turns"], "placed": p["placed"], "skips": p["skips"],
            "score": p["score"], "wordsDone": _words_done(p),
            "finishedAll": p["finishedAll"], "wantEnd": p["wantEnd"],
            "left": bool(p.get("left")),
            # доску (собранные слова) соперника раскрываем только по завершении
            "board": p["board"] if (finished or pid == viewer) else None,
        })
    you = build["players"].get(viewer)
    letter, your_acted = None, False
    if you and build["started"] and not finished and not you["finishedAll"]:
        letter = you.get("letter")
        if build["mode"] == "turns":
            your_acted = you["acted"]
    return {
        "code": build["code"], "n": build["n"], "len": build["len"], "mode": build["mode"],
        "started": build["started"], "finished": finished,
        "winnerPid": build["winnerPid"], "draw": build.get("draw", False),
        "startedAt": build.get("startedAt"), "now": t, "round": build["round"],
        "hostPid": build["hostPid"], "players": players,
        "yourLetter": letter, "yourActed": your_acted,
    }


def handle_build_create(body):
    n = _coerce_build_n(body.get("n", 4))
    length = _coerce_build_len(body.get("len", 4))
    name = clean_name(body.get("name"))
    mode = body.get("mode", "speed")
    if mode not in BUILD_MODES:
        mode = "speed"
    with _builds_lock:
        _cleanup_builds()
        if len(_builds) >= MAX_BUILDS:
            raise ApiError("Слишком много активных игр", 409)
        code = _gen_code()
        while code in _builds:
            code = _gen_code()
        pid = _gen_pid()
        build = {
            "code": code, "n": n, "len": length, "mode": mode, "hostPid": pid,
            "players": {pid: _new_builder(name, n, length)},
            "started": False, "startedAt": None, "finished": False,
            "winnerPid": None, "draw": False, "turn": None,
            "round": 0,
            "createdAt": time.time(), "lastActivity": time.time(),
        }
        _builds[code] = build
        return {"code": code, "pid": pid, "build": _public_build(build, pid)}


def handle_build_join(body):
    name = clean_name(body.get("name"))
    with _builds_lock:
        _cleanup_builds()
        build = _get_build(body.get("code"))
        if build["started"]:
            raise ApiError("Игра уже началась", 409)
        if len(build["players"]) >= 2:
            raise ApiError("В игре уже двое игроков", 409)
        pid = _gen_pid()
        build["players"][pid] = _new_builder(name, build["n"], build["len"])
        build["lastActivity"] = time.time()
        return {"code": build["code"], "pid": pid, "build": _public_build(build, pid)}


def handle_build_start(body):
    with _builds_lock:
        build = _get_build(body.get("code"))
        pid = body.get("pid")
        if pid != build["hostPid"]:
            raise ApiError("Начать может только создатель", 403)
        if len(build["players"]) < 2:
            raise ApiError("Ждём второго игрока", 409)
        _start_build(build)
        build["lastActivity"] = time.time()
        return {"build": _public_build(build, pid)}


def handle_build_act(body):
    with _builds_lock:
        build = _get_build(body.get("code"))
        pid = body.get("pid")
        p = build["players"].get(pid)
        if not p:
            raise ApiError("Игрок не в игре", 403)
        p["lastSeen"] = time.time()
        build["lastActivity"] = time.time()
        if not build["started"]:
            raise ApiError("Игра ещё не началась", 409)
        if build["finished"] or p["finishedAll"]:
            return {"build": _public_build(build, pid)}
        act = body.get("act")
        if act not in ("place", "skip", "board"):
            raise ApiError("Неизвестное действие", 400)
        opp = _build_opp(build, pid)
        opp_done = bool(opp and opp["finishedAll"])
        # ход, тратящий букву (place/skip): в пошаговом режиме — по одному на общий
        # раунд, ждём друг друга. «board» — правка доски (закрыл слово / очистил
        # клетку): буква не тратится, очередь не проверяется.
        if act in ("place", "skip") and build["mode"] == "turns" and not opp_done and p["acted"]:
            raise ApiError("Ждём хода соперника", 409)
        # доску обновляем только если клиент прислал корректный список — иначе
        # сохраняем прежнюю (как в handle_room_sync), чтобы кривой запрос не стёр прогресс
        raw_board = body.get("board")
        if isinstance(raw_board, list):
            p["board"] = _sanitize_board(raw_board, build["n"], build["len"])
        p["lastAction"] = time.time()
        if act == "place":
            p["placed"] += 1
        if act in ("place", "skip"):
            p["turns"] += 1
            if act == "skip":
                p["skips"] += 1
            if build["mode"] == "turns" and not opp_done:
                p["letter"] = None       # буква истрачена — ждём соперника, новую дадим в новом раунде
                p["acted"] = True
                _advance_round(build)
            else:
                p["letter"] = _rand_letter()   # свой независимый поток букв
        _recompute(build, p)
        _build_decide(build)
        return {"build": _public_build(build, pid)}


def handle_build_end(body):
    """Кнопка досрочного завершения. Партия закрывается, когда оба нажали (или
    если игрок остался один)."""
    with _builds_lock:
        build = _get_build(body.get("code"))
        pid = body.get("pid")
        p = build["players"].get(pid)
        if not p:
            raise ApiError("Игрок не в игре", 403)
        p["lastSeen"] = time.time()
        build["lastActivity"] = time.time()
        if build["started"] and not build["finished"]:
            p["wantEnd"] = True
            if len(build["players"]) < 2:
                build["finished"] = True
                _decide_by_progress(build)
            else:
                _build_decide(build)
        return {"build": _public_build(build, pid)}


def handle_build_sync(body):
    with _builds_lock:
        _cleanup_builds()
        build = _get_build(body.get("code"))
        p = build["players"].get(body.get("pid"))
        if p:
            p["lastSeen"] = time.time()
        build["lastActivity"] = time.time()
        _resolve_build_stall(build)
        return {"build": _public_build(build, body.get("pid"))}


def handle_build_leave(body):
    with _builds_lock:
        build = _builds.get(str(body.get("code") or "").strip().upper())
        if build and body.get("pid") in build["players"]:
            pid = body.get("pid")
            others = [opid for opid in build["players"] if opid != pid]
            if build["started"] and not build["finished"] and others:
                # ушёл во время партии — она завершается; оставшийся побеждает,
                # если победитель ещё не определён. Запись ушедшего храним (left=True).
                build["players"][pid]["left"] = True
                build["finished"] = True
                if build["winnerPid"] is None:
                    build["winnerPid"] = others[0]
                build["lastActivity"] = time.time()
            else:
                build["players"].pop(pid, None)
                if not build["players"]:
                    _builds.pop(build["code"], None)
                else:
                    if pid == build["hostPid"]:
                        build["hostPid"] = next(iter(build["players"]))
                    build["lastActivity"] = time.time()
    return {"ok": True}


def build_builds_list():
    """Открытые игры «Составь слова» — ждут второго игрока, можно зайти без кода."""
    t = time.time()
    with _builds_lock:
        _cleanup_builds()
        out = []
        for code, b in _builds.items():
            if b["started"] or len(b["players"]) >= 2:
                continue
            host = b["players"].get(b["hostPid"], {})
            out.append({
                "code": code, "host": host.get("name", "—"), "mode": b["mode"],
                "n": b["n"], "len": b["len"],
                "online": (t - host.get("lastSeen", 0)) < PLAYER_ONLINE,
            })
        out.sort(key=lambda r: (-r["online"], r["code"]))
    return {"builds": out}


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
    "/api/duel/create": handle_duel_create,
    "/api/duel/join": handle_duel_join,
    "/api/duel/setcode": handle_duel_setcode,
    "/api/duel/guess": handle_duel_guess,
    "/api/duel/sync": handle_duel_sync,
    "/api/duel/leave": handle_duel_leave,
    "/api/build/create": handle_build_create,
    "/api/build/join": handle_build_join,
    "/api/build/start": handle_build_start,
    "/api/build/act": handle_build_act,
    "/api/build/end": handle_build_end,
    "/api/build/sync": handle_build_sync,
    "/api/build/leave": handle_build_leave,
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
        if parsed.path == "/api/duels":
            self._json(build_duels_list())
            return
        if parsed.path == "/api/builds":
            self._json(build_builds_list())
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
