export function buildDesktopBridgePyScript(): string {
  return `#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
SMART PLAYLIST AI STUDIO — DesktopBridge Windows x64 (24/7 Offline Daemon)
Ejecuta el programador APScheduler en segundo plano aunque el navegador esté cerrado,
sin conexión a internet y con recuperación automática tras apagones o reinicios de PC.
"""

from __future__ import annotations

import datetime as dt
import json
import os
import random
import re
import sys
import threading
import time
import unicodedata
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

try:
    from apscheduler.schedulers.background import BackgroundScheduler
    from apscheduler.triggers.cron import CronTrigger
except ImportError:
    print("[ERROR] Falta la libreria APScheduler. Ejecuta: py -m pip install apscheduler")
    sys.exit(1)

try:
    import mutagen  # noqa: F401
    HAS_MUTAGEN = True
except Exception:
    HAS_MUTAGEN = False

try:
    from fastapi import FastAPI, Request, Response
    from fastapi.responses import JSONResponse
    import uvicorn
    HAS_FASTAPI = True
except Exception:
    HAS_FASTAPI = False


HOST = "127.0.0.1"
PORT = int(os.environ.get("SMARTPLAY_BRIDGE_PORT", "8765"))
BASE_DIR = Path(__file__).resolve().parent
DATA_DIR = BASE_DIR / "smartplay_bridge_data"
STATE_FILE = DATA_DIR / "bridge_state.json"
USAGE_FILE = DATA_DIR / "usage_history.json"
RUNS_FILE = DATA_DIR / "last_runs.json"
LOG_FILE = DATA_DIR / "bridge_logs.txt"

DATA_DIR.mkdir(parents=True, exist_ok=True)

START_TIME = time.time()
STATE_LOCK = threading.RLock()
SCHEDULER = BackgroundScheduler(
    job_defaults={
        "coalesce": True,
        "max_instances": 1,
        "misfire_grace_time": 3600,
    }
)


def log_event(level: str, message: str) -> None:
    stamp = dt.datetime.now().strftime("%Y-%m-%d %H:%M:%S")
    line = f"[{stamp}] [{level.upper()}] {message}"
    print(line, flush=True)
    try:
        with STATE_LOCK:
            existing = ""
            if LOG_FILE.exists():
                existing = LOG_FILE.read_text(encoding="utf-8", errors="ignore")
            lines = existing.splitlines()[-400:]
            lines.append(line)
            write_text_atomic(LOG_FILE, "\\n".join(lines) + "\\n")
    except Exception:
        pass


def write_text_atomic(target: Path, content: str, newline: str = "\\n") -> None:
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.with_name(f".{target.name}.{os.getpid()}.tmp")
    with open(tmp, "w", encoding="utf-8", newline=newline) as fh:
        fh.write(content)
    os.replace(tmp, target)


def write_json_atomic(target: Path, payload: Any) -> None:
    write_text_atomic(target, json.dumps(payload, ensure_ascii=False, indent=2))


def read_json_safe(target: Path, default: Any) -> Any:
    if not target.exists():
        return default
    try:
        return json.loads(target.read_text(encoding="utf-8"))
    except Exception:
        return default


def normalize_text(value: Any) -> str:
    s = str(value or "").strip().lower()
    s = unicodedata.normalize("NFD", s)
    s = "".join(ch for ch in s if unicodedata.category(ch) != "Mn")
    return re.sub(r"\\s+", " ", s)


def normalize_win_path(raw: str) -> str:
    s = str(raw or "").strip()
    if (s.startswith('"') and s.endswith('"')) or (s.startswith("'") and s.endswith("'")):
        s = s[1:-1].strip()
    if not s:
        return ""
    if s.startswith("/") and not s.startswith("//"):
        collapsed = re.sub(r"/+", "/", s)
        return collapsed.rstrip("/") or "/"
    s = s.replace("/", "\\\\")
    if s.startswith("\\\\\\\\"):
        s = "\\\\\\\\" + re.sub(r"\\\\+", lambda _: "\\\\", s[2:])
    else:
        s = re.sub(r"\\\\+", lambda _: "\\\\", s)
    if re.match(r"^[a-zA-Z]:\\\\?$", s):
        return s[:2] + "\\\\"
    return s.rstrip("\\\\")


def join_win_path(base: str, rel: str) -> str:
    b = normalize_win_path(base)
    r = str(rel or "").lstrip("\\\\/")
    if not b:
        return r.replace("/", "\\\\")
    if b.startswith("/") and not b.startswith("\\\\\\\\"):
        r_posix = r.replace("\\\\", "/")
        return f"/{r_posix}" if b == "/" else f"{b.rstrip('/')}/{r_posix}"
    r_win = r.replace("/", "\\\\")
    if re.match(r"^[a-zA-Z]:\\\\$", b):
        return f"{b}{r_win}"
    b_clean = b.rstrip("\\\\")
    return f"{b_clean}\\\\{r_win}"


def intensity_to_numeric(intensity: Optional[str]) -> int:
    mapping = {
        "Muy suave": 18,
        "Suave": 36,
        "Media": 55,
        "Alta": 76,
        "Muy alta": 92,
    }
    return mapping.get(intensity or "", 50)


def get_energy_metric(track: Dict[str, Any]) -> float:
    score = track.get("energyScore")
    if isinstance(score, (int, float)):
        return float(score)
    return float(intensity_to_numeric(track.get("intensity")))


def sanitize_filename_base(raw: str) -> str:
    cleaned = re.sub(r'[<>:"/\\\\|?*]+', "_", str(raw or "playlist"))
    cleaned = re.sub(r"\\.(m3u8|m3u)$", "", cleaned, flags=re.IGNORECASE).strip()
    return cleaned or "playlist"


def format_name_pattern(pattern: str, task_name: str, ref: dt.datetime) -> str:
    out = pattern or "{DD-MM-YYYY}_{NAME}"
    out = re.sub(r"\\{DD-MM-YYYY\\}", ref.strftime("%d-%m-%Y"), out, flags=re.IGNORECASE)
    out = re.sub(r"\\{YYYY-MM-DD\\}", ref.strftime("%Y-%m-%d"), out, flags=re.IGNORECASE)
    out = re.sub(r"\\{HH-MM\\}", ref.strftime("%H-%M"), out, flags=re.IGNORECASE)
    safe_task = re.sub(r"\\s+", "_", task_name.strip())
    out = re.sub(r"\\{NAME\\}", safe_task, out, flags=re.IGNORECASE)
    return out


def resolve_output_filename(job: Dict[str, Any], ref: dt.datetime) -> str:
    out_cfg = job.get("output", {})
    fmt = "m3u" if out_cfg.get("format") == "m3u" else "m3u8"
    raw_custom = str(out_cfg.get("outputFileName") or "").strip()
    pattern = str(out_cfg.get("namePattern") or "{DD-MM-YYYY}_{NAME}")
    task_name = str(job.get("name") or "Playlist")
    if raw_custom:
        raw_base = (
            format_name_pattern(raw_custom, task_name, ref)
            if "{" in raw_custom
            else raw_custom
        )
    else:
        raw_base = format_name_pattern(pattern, task_name, ref)
    clean_base = sanitize_filename_base(raw_base)
    if out_cfg.get("overwriteExisting", True) is False:
        return f"{clean_base}_{ref.strftime('%H%M%S')}.{fmt}"
    return f"{clean_base}.{fmt}"


def resolve_output_folder(job: Dict[str, Any], settings: Dict[str, Any]) -> Optional[Path]:
    out_cfg = job.get("output", {})
    candidates = [
        out_cfg.get("outputWindowsPath"),
        settings.get("schedulerOutputWindowsPath"),
    ]
    for cand in candidates:
        norm = normalize_win_path(str(cand or ""))
        if norm:
            return Path(norm)
    root = normalize_win_path(str(settings.get("storageRootPath") or ""))
    if root:
        sub = str(settings.get("defaultExportSubfolder") or "Playlists").strip("\\\\/")
        p = Path(root) / sub if sub else Path(root)
        return p
    return BASE_DIR / "Playlists_Generadas"


def resolve_genre_weight(genre: Any, weights_map: Dict[str, Any]) -> int:
    if not weights_map:
        return 3
    g_str = str(genre or "")
    if g_str in weights_map:
        return int(weights_map[g_str])
    g_norm = normalize_text(g_str)
    for k, v in weights_map.items():
        if normalize_text(k) == g_norm:
            return int(v)
    return 3


def resolve_curve_segments(criteria: Dict[str, Any], settings: Dict[str, Any]) -> List[int]:
    presets = {
        "Equilibrada": [54, 58, 56, 54],
        "Despertar": [28, 48, 68, 82],
        "Tarde": [62, 65, 64, 62],
        "Montaña": [32, 74, 92, 42],
        "Fiesta": [68, 84, 95, 86],
        "Relax": [42, 34, 28, 22],
        "Noche": [58, 44, 30, 20],
        "Ascendente": [28, 52, 76, 92],
        "Pico central": [35, 68, 92, 48],
        "Descendente": [88, 68, 46, 25],
        "Onda radial": [38, 82, 45, 86],
    }
    pc = criteria.get("progressiveCurve") or {}
    preset_name = str(pc.get("preset") or "Automática")
    if preset_name == "Automática":
        schedule = settings.get("autoCurveSchedule") or [
            {"startHour": 6, "preset": "Despertar"},
            {"startHour": 10, "preset": "Equilibrada"},
            {"startHour": 14, "preset": "Tarde"},
            {"startHour": 19, "preset": "Fiesta"},
            {"startHour": 22, "preset": "Noche"},
        ]
        hour = dt.datetime.now().hour
        sorted_slots = sorted(schedule, key=lambda x: int(x.get("startHour") or 0))
        chosen = sorted_slots[-1]
        for sl in sorted_slots:
            if hour >= int(sl.get("startHour") or 0):
                chosen = sl
        return list(presets.get(str(chosen.get("preset") or "Equilibrada"), [54, 58, 56, 54]))
    segs = pc.get("segments")
    if isinstance(segs, list) and len(segs) == 4:
        return [int(x) for x in segs]
    return list(presets.get(preset_name, [28, 48, 68, 82]))


def matches_criteria(track: Dict[str, Any], criteria: Dict[str, Any], settings: Dict[str, Any]) -> bool:
    if track.get("isSpotFolder"):
        return False
    if track.get("preference") == "never":
        return False
    if criteria.get("sourceScope") == "folder" and criteria.get("sourceFolderId"):
        if track.get("folderId") != criteria.get("sourceFolderId"):
            return False

    max_dur = criteria.get("maxTrackDurationSec")
    if max_dur is not None and float(max_dur) > 0:
        if float(track.get("duration") or 0) > float(max_dur):
            return False

    genre_norm = normalize_text(track.get("genre"))
    allowed_genres = criteria.get("allowedGenres") or []
    if allowed_genres:
        if not any(normalize_text(g) in genre_norm for g in allowed_genres):
            return False
    excluded_genres = criteria.get("excludedGenres") or []
    if excluded_genres:
        if any(normalize_text(g) in genre_norm for g in excluded_genres):
            return False

    g_weights = dict(settings.get("genreWeights") or {})
    g_weights.update(criteria.get("genreWeights") or {})
    if g_weights and resolve_genre_weight(track.get("genre"), g_weights) == 0:
        return False

    v_weights = criteria.get("voiceWeights") or {}
    v_type = track.get("voiceType")
    if v_weights and v_type in ("female", "male", "group"):
        if int(v_weights.get(v_type, 3)) == 0:
            return False

    decades = criteria.get("decades") or []
    if decades and track.get("decade") not in decades:
        return False

    years = criteria.get("years") or []
    if years and track.get("year") not in years:
        return False

    artist_norm = normalize_text(track.get("artist"))
    inc_artists = criteria.get("includedArtists") or []
    if inc_artists and not any(normalize_text(a) in artist_norm for a in inc_artists):
        return False
    exc_artists = criteria.get("excludedArtists") or []
    if exc_artists and any(normalize_text(a) in artist_norm for a in exc_artists):
        return False

    bpm = track.get("bpm")
    bpm_min = criteria.get("bpmMin")
    bpm_max = criteria.get("bpmMax")
    if bpm_min is not None and (bpm is None or bpm < bpm_min):
        return False
    if bpm_max is not None and (bpm is None or bpm > bpm_max):
        return False

    energy = get_energy_metric(track)
    if criteria.get("energyMin") is not None and energy < criteria["energyMin"]:
        return False
    if criteria.get("energyMax") is not None and energy > criteria["energyMax"]:
        return False

    energy_levels = criteria.get("energyLevels") or []
    if energy_levels and track.get("energyLevel") not in energy_levels:
        return False

    intensities = criteria.get("intensities") or []
    if intensities and track.get("intensity") not in intensities:
        return False

    moods = criteria.get("moods") or []
    if not moods and criteria.get("mood") and criteria.get("mood") != "Todos":
        moods = [criteria["mood"]]
    if moods:
        t_mood = normalize_text(track.get("mood"))
        if not any(normalize_text(m) == t_mood for m in moods):
            return False

    return True


def song_signature(track: Dict[str, Any]) -> str:
    title_norm = normalize_text(track.get("title"))
    artist_norm = normalize_text(track.get("artist"))
    if title_norm and artist_norm and artist_norm != "desconocido":
        return f"{artist_norm}::{title_norm}"
    return str(track.get("duplicateKey") or track.get("id") or "")


IGNORED_ARTISTS = {
    "",
    "desconocido",
    "unknown",
    "unknown artist",
    "varios",
    "varios artistas",
    "various",
    "various artists",
    "va",
    "sin artista",
    "-",
}
ARTIST_STOP_WORDS = {"the", "los", "las", "el", "la", "dj", "mc"}

GENERIC_EMPTY_ALBUMS = {
    "",
    "sin album",
    "desconocido",
    "unknown",
    "unknown album",
    "none",
    "null",
    "n/a",
    "na",
    "single",
    "sencillo",
    "varios",
    "varios artistas",
    "various",
    "various artists",
    "variado",
    "compilado",
    "compilacion",
    "recopilacion",
    "sin titulo",
    "untitled",
    "music",
    "musica",
    "mp3",
    "audio",
    "hits",
    "exitos",
    "track",
    "tracks",
    "-",
    ".",
}

MULTI_ARTIST_GENERIC_ALBUMS = {
    "greatest hits",
    "exitos",
    "grandes exitos",
    "mis exitos",
    "lo mejor",
    "best of",
    "the best of",
    "antologia",
    "coleccion",
    "en vivo",
    "live",
    "unplugged",
    "acustico",
    "gold",
    "platinum",
    "essentials",
    "historia",
    "remixes",
    "top hits",
    "super exitos",
    "ballads",
    "baladas",
    "romanticas",
    "classics",
    "clasicos",
}

GENERIC_BUCKET_FOLDERS = {
    "",
    "music",
    "musica",
    "mp3",
    "audio",
    "tracks",
    "songs",
    "canciones",
    "varios",
    "variado",
    "general",
    "all",
    "todos",
    "todo",
    "hits",
    "exitos",
    "mix",
    "downloads",
    "descargas",
    "nueva carpeta",
    "new folder",
}


def extract_artist_keys(artist: Any) -> List[str]:
    norm = normalize_text(artist)
    if not norm or norm in IGNORED_ARTISTS:
        return []
    parts = re.split(
        r"\\s+(?:feat\\.?|ft\\.?|featuring|with|con|vs\\.?|x|y|e)\\s+|\\s*[,;]\\s*|\\s+[&/+]\\s+",
        norm,
        flags=re.IGNORECASE,
    )
    keys: List[str] = []
    seen = set()
    for p in parts:
        clean = p.strip()
        if len(clean) >= 2 and clean not in ARTIST_STOP_WORDS and clean not in IGNORED_ARTISTS:
            if clean not in seen:
                seen.add(clean)
                keys.append(clean)
    return keys if keys else [norm]


def clean_album_title(raw_album: Any) -> str:
    norm = normalize_text(raw_album)
    if not norm or norm in GENERIC_EMPTY_ALBUMS:
        return ""
    stripped = re.sub(
        r"\\s*[\\(\\[]?\\b(?:cd|disc|disco|vol\\.?|volume|volumen|parte|part)\\s*(?:\\d+|[ivx]{1,4})\\b[\\)\\]]?",
        " ",
        norm,
        flags=re.IGNORECASE,
    )
    stripped = re.sub(
        r"\\s*[\\(\\[]\\s*(?:deluxe|remastered|remasterizado|special edition|edicion especial|bonus tracks?|expanded|anniversary)[^\\)\\]]*[\\)\\]]",
        " ",
        stripped,
        flags=re.IGNORECASE,
    )
    stripped = re.sub(r"^[\\s\\-–—:]+|[\\s\\-–—:]+$", "", stripped)
    stripped = re.sub(r"\\s+", " ", stripped).strip()
    base = stripped if len(stripped) >= 2 else norm
    return "" if base in GENERIC_EMPTY_ALBUMS else base


def build_album_key_resolver(pool: List[Dict[str, Any]]):
    album_artists: Dict[str, set] = {}
    for tr in pool:
        clean = clean_album_title(tr.get("album"))
        if not clean:
            continue
        akeys = extract_artist_keys(tr.get("artist"))
        primary = akeys[0] if akeys else (normalize_text(tr.get("artist")) or "_")
        album_artists.setdefault(clean, set()).add(primary)

    bulk_albums = set()
    if len(pool) >= 25:
        for clean, aset in album_artists.items():
            if len(aset) >= 15 and (len(aset) / len(pool)) > 0.35:
                bulk_albums.add(clean)

    def _resolve(tr: Dict[str, Any]) -> str:
        clean = clean_album_title(tr.get("album"))
        if not clean:
            return ""
        akeys = extract_artist_keys(tr.get("artist"))
        primary = akeys[0] if akeys else ""
        if clean in MULTI_ARTIST_GENERIC_ALBUMS or clean in bulk_albums:
            return f"artistAlbum:{primary}::{clean}" if primary else f"album:{clean}"
        return f"album:{clean}"

    return _resolve


def get_subfolder_production_key(tr: Dict[str, Any]) -> str:
    rel = str(tr.get("relativePath") or "").replace("\\\\", "/")
    parts = [p for p in rel.split("/") if p]
    if len(parts) < 2:
        return ""
    parent_norm = normalize_text(parts[-2])
    year_str = str(tr.get("year") or "")
    if (
        not parent_norm
        or parent_norm in GENERIC_BUCKET_FOLDERS
        or parent_norm == normalize_text(tr.get("genre"))
        or parent_norm == normalize_text(tr.get("decade"))
        or (year_str and parent_norm == year_str)
    ):
        return ""
    return f"sub:{tr.get('folderId') or ''}::{normalize_text('/'.join(parts[:-1]))}"


def generate_playlist_items(
    job: Dict[str, Any],
    tracks: List[Dict[str, Any]],
    usage_history: List[Dict[str, Any]],
    settings: Dict[str, Any],
) -> Tuple[List[Tuple[Dict[str, Any], bool]], List[str]]:
    criteria = job.get("criteria", {})
    warnings: List[str] = []

    music_only = [t for t in tracks if not t.get("isSpotFolder") and t.get("accessible", True)]
    candidates = [t for t in music_only if matches_criteria(t, criteria, settings)]

    respect_anti = bool(criteria.get("respectAntiRepeat", True))
    anti_hours = int(criteria.get("antiRepeatHours", settings.get("antiRepeatHours", 24)) or 0)
    fallback_oldest = bool(criteria.get("fallbackToOldestOnExhaust", True))

    now_ms = int(time.time() * 1000)
    recent_artist_used_at: Dict[str, int] = {}
    artist_cooldown_cutoff = now_ms - 4 * 3600 * 1000
    for u in usage_history:
        u_at = int(u.get("usedAt") or 0)
        if u_at > artist_cooldown_cutoff:
            for ak in extract_artist_keys(u.get("artistNormalized") or u.get("artist") or ""):
                if u_at > recent_artist_used_at.get(ak, 0):
                    recent_artist_used_at[ak] = u_at

    last_used_map: Dict[str, int] = {}
    cooldown_fallback: List[Dict[str, Any]] = []
    if respect_anti and anti_hours > 0:
        cutoff_ms = now_ms - anti_hours * 3600 * 1000
        recent_ids = set()
        for u in usage_history:
            u_at = int(u.get("usedAt") or 0)
            if u_at > cutoff_ms:
                tid = str(u.get("trackId") or "")
                recent_ids.add(tid)
                if u_at > last_used_map.get(tid, 0):
                    last_used_map[tid] = u_at
        fresh = [t for t in candidates if t.get("id") not in recent_ids]
        if fallback_oldest:
            cooldown_fallback = sorted(
                [t for t in candidates if t.get("id") in recent_ids],
                key=lambda t: last_used_map.get(str(t.get("id")), 0),
            )
        candidates = fresh

    fresh_shuffled = list(candidates)
    random.shuffle(fresh_shuffled)
    combined_pool = fresh_shuffled + cooldown_fallback
    if not combined_pool:
        return [], ["Ninguna cancion cumple los filtros para esta programacion."]

    get_album_key = build_album_key_resolver(combined_pool)

    target_type = criteria.get("targetType") or "duration"
    target_count = int(criteria.get("targetCount") or 18)
    target_sec = int(criteria.get("targetDurationMin") or 60) * 60
    target_bytes = max(10, int(criteria.get("targetSizeMb") or 250)) * 1024 * 1024
    enforce_no_repeat_tracks = criteria.get("noRepeatTracks", True) is not False
    enforce_no_repeat_artists = criteria.get("noRepeatArtists", True) is not False
    enforce_no_repeat_albums = criteria.get("noRepeatAlbums", True) is not False
    artist_sep = int(criteria.get("artistSeparation", settings.get("artistSeparation", 4)) or 0)
    album_sep = int(criteria.get("albumSeparation", 4) or 0)
    mode = str(criteria.get("mode") or "Combinado")
    segments = resolve_curve_segments(criteria, settings)

    g_weights = dict(settings.get("genreWeights") or {})
    g_weights.update(criteria.get("genreWeights") or {})
    v_weights = criteria.get("voiceWeights") or {"female": 3, "male": 3, "group": 3, "alternateVoices": True}
    intel = criteria.get("intelligence") or {"genreVariety": 65, "smoothTransitions": 75, "styleContrast": 35, "surpriseFactor": 25}

    selected_music: List[Dict[str, Any]] = []
    used_ids = set()
    used_sigs = set()
    artist_counts: Dict[str, int] = {}
    artist_last_idx: Dict[str, int] = {}
    production_counts: Dict[str, int] = {}
    production_last_idx: Dict[str, int] = {}
    subfolder_counts: Dict[str, int] = {}
    genre_counts: Dict[str, int] = {}
    current_sec = 0.0
    current_bytes = 0
    used_cooldown = False

    def target_reached() -> bool:
        if target_type == "count":
            return len(selected_music) >= target_count
        if target_type == "duration":
            return current_sec >= target_sec
        if target_type == "sizeMb":
            return current_bytes >= target_bytes
        return len(selected_music) >= target_count and current_sec >= target_sec

    def can_use_track(tr: Dict[str, Any], allow_reuse: bool = False) -> bool:
        tid = str(tr.get("id") or "")
        if enforce_no_repeat_tracks:
            if tid in used_ids:
                return False
            sig = song_signature(tr)
            if sig in used_sigs:
                return False
            dkey = tr.get("duplicateKey")
            if dkey and f"dup:{dkey}" in used_sigs:
                return False
            return True
        if not allow_reuse and tid in used_ids:
            return False
        if allow_reuse and len(combined_pool) > 1 and selected_music:
            if selected_music[-1].get("id") == tid:
                return False
        return True

    def can_use_artist(artist: Any) -> bool:
        keys = extract_artist_keys(artist)
        if not keys:
            return True
        if enforce_no_repeat_artists:
            return not any(artist_counts.get(k, 0) > 0 for k in keys)
        if artist_sep <= 0:
            return True
        cur_idx = len(selected_music)
        for k in keys:
            last_idx = artist_last_idx.get(k)
            if last_idx is not None and (cur_idx - last_idx) <= artist_sep:
                return False
        return True

    def can_use_production(tr: Dict[str, Any]) -> bool:
        akey = get_album_key(tr)
        if not akey:
            return True
        if enforce_no_repeat_albums:
            return production_counts.get(akey, 0) == 0
        if album_sep <= 0:
            return True
        last_idx = production_last_idx.get(akey)
        return last_idx is None or (len(selected_music) - last_idx) > album_sep

    max_iter = max(len(combined_pool) * 4, target_count + 50, 200)
    iterations = 0
    while not target_reached() and iterations < max_iter:
        iterations += 1
        if enforce_no_repeat_tracks and len(used_ids) >= len(combined_pool):
            break

        active_pool = combined_pool if used_cooldown else fresh_shuffled
        available = [
            t for t in active_pool
            if can_use_track(t, False) and can_use_artist(t.get("artist")) and can_use_production(t)
        ]
        if not available and not enforce_no_repeat_albums and album_sep > 0:
            available = [t for t in active_pool if can_use_track(t, False) and can_use_artist(t.get("artist"))]

        if not available and not used_cooldown and cooldown_fallback:
            used_cooldown = True
            available = [
                t for t in cooldown_fallback
                if can_use_track(t, False) and can_use_artist(t.get("artist")) and can_use_production(t)
            ]
            if not available and not enforce_no_repeat_albums and album_sep > 0:
                available = [
                    t for t in cooldown_fallback if can_use_track(t, False) and can_use_artist(t.get("artist"))
                ]

        if not available and not enforce_no_repeat_tracks:
            reused = list(combined_pool)
            random.shuffle(reused)
            available = [
                t for t in reused
                if can_use_track(t, True) and can_use_artist(t.get("artist")) and can_use_production(t)
            ]
            if not available and not enforce_no_repeat_albums:
                available = [t for t in reused if can_use_track(t, True) and can_use_artist(t.get("artist"))]

        if not available:
            if not enforce_no_repeat_artists and not enforce_no_repeat_albums:
                rem = [t for t in combined_pool if can_use_track(t, False)]
                if not rem and not enforce_no_repeat_tracks:
                    rem = [t for t in combined_pool if can_use_track(t, True)]
                    random.shuffle(rem)
                if rem:
                    available = rem
                else:
                    break
            else:
                break

        if target_type == "count":
            progress = len(selected_music) / max(1, target_count)
        elif target_type == "sizeMb":
            progress = min(0.99, current_bytes / max(1, target_bytes))
        else:
            progress = min(0.99, current_sec / max(1, target_sec))

        seg_idx = 0 if progress < 0.2 else 1 if progress < 0.5 else 2 if progress < 0.85 else 3
        target_e = float(segments[seg_idx])
        prev_tr = selected_music[-1] if selected_music else None
        sel_count = len(selected_music)
        alt_voices = bool(v_weights.get("alternateVoices", True))

        def score_cand(cand: Dict[str, Any]) -> float:
            sc = 0.0
            if cand.get("preference") == "favorite":
                sc += 34.0
            gw = resolve_genre_weight(cand.get("genre"), g_weights)
            sc += (gw - 3) * 10.0

            cv = cand.get("voiceType")
            if cv in ("female", "male", "group"):
                sc += (int(v_weights.get(cv, 3)) - 3) * 8.0
                if alt_voices and prev_tr and prev_tr.get("voiceType"):
                    sc += 22.0 if cv != prev_tr.get("voiceType") else -20.0

            cand_akeys = extract_artist_keys(cand.get("artist"))
            max_prior_a = 0
            min_a_dist = 9999
            recent_ext = 0
            for ak in cand_akeys:
                c = artist_counts.get(ak, 0)
                if c > max_prior_a:
                    max_prior_a = c
                lidx = artist_last_idx.get(ak)
                if lidx is not None:
                    min_a_dist = min(min_a_dist, sel_count - lidx)
                ext = recent_artist_used_at.get(ak, 0)
                if ext > recent_ext:
                    recent_ext = ext
            if max_prior_a > 0:
                sc -= max_prior_a * 160.0
                if min_a_dist <= 6:
                    sc -= (7 - min_a_dist) * 20.0
            elif cand_akeys:
                sc += 24.0 if alt_voices else 16.0

            if recent_ext > 0:
                age_h = max(0.0, (now_ms - recent_ext) / 3600000.0)
                if age_h < 3.0:
                    sc -= (1.0 - age_h / 3.0) * 24.0

            cand_album = get_album_key(cand)
            if cand_album:
                p_uses = production_counts.get(cand_album, 0)
                if p_uses > 0:
                    sc -= p_uses * 145.0
                    l_aidx = production_last_idx.get(cand_album)
                    if l_aidx is not None and (sel_count - l_aidx) <= 6:
                        sc -= (7 - (sel_count - l_aidx)) * 18.0
                else:
                    sc += 28.0 if alt_voices else 18.0

            cand_sub = get_subfolder_production_key(cand)
            if cand_sub:
                s_uses = subfolder_counts.get(cand_sub, 0)
                if s_uses > 0:
                    sc -= min(4, s_uses) * 26.0
                if prev_tr and get_subfolder_production_key(prev_tr) == cand_sub:
                    sc -= 36.0

            gv = float(intel.get("genreVariety", 65))
            if mode != "Por género" and gv > 0 and selected_music:
                c_gn = normalize_text(cand.get("genre"))
                if prev_tr and normalize_text(prev_tr.get("genre")) == c_gn:
                    sc -= 0.32 * gv
                sc -= (genre_counts.get(c_gn, 0) / max(1, len(selected_music))) * gv * 0.55

            st = float(intel.get("smoothTransitions", 75))
            c_e = get_energy_metric(cand)
            if prev_tr and st > 0:
                fac = st / 100.0
                if prev_tr.get("bpm") and cand.get("bpm"):
                    sc += (1.0 - min(1.0, abs(float(cand["bpm"]) - float(prev_tr["bpm"])) / 40.0)) * 28.0 * fac
                sc += (1.0 - min(1.0, abs(c_e - get_energy_metric(prev_tr)) / 55.0)) * 24.0 * fac

            sc -= abs(c_e - target_e) * (0.95 if mode == "Progresivo" else 0.35)
            sf = float(intel.get("surpriseFactor", 25))
            if sf > 0:
                sc += (random.random() - 0.5) * (sf * 0.45)
            return sc

        chosen = max(available, key=score_cand)

        tid = str(chosen.get("id") or "")
        chosen_idx = len(selected_music)
        used_ids.add(tid)
        if enforce_no_repeat_tracks:
            used_sigs.add(song_signature(chosen))
            if chosen.get("duplicateKey"):
                used_sigs.add(f"dup:{chosen['duplicateKey']}")
        for ak in extract_artist_keys(chosen.get("artist")):
            artist_counts[ak] = artist_counts.get(ak, 0) + 1
            artist_last_idx[ak] = chosen_idx
        c_album = get_album_key(chosen)
        if c_album:
            production_counts[c_album] = production_counts.get(c_album, 0) + 1
            production_last_idx[c_album] = chosen_idx
        c_sub = get_subfolder_production_key(chosen)
        if c_sub:
            subfolder_counts[c_sub] = subfolder_counts.get(c_sub, 0) + 1
        g_norm = normalize_text(chosen.get("genre"))
        genre_counts[g_norm] = genre_counts.get(g_norm, 0) + 1
        selected_music.append(chosen)
        dur = float(chosen.get("duration") or 0)
        current_sec += dur if dur > 0 else 180.0
        current_bytes += int(chosen.get("size") or 4 * 1024 * 1024)

    # Spots interleaving
    spots_cfg = criteria.get("spots") or {}
    spot_pool: List[Dict[str, Any]] = []
    if spots_cfg.get("enabled") and spots_cfg.get("spotFolderId"):
        spot_pool = [
            t
            for t in tracks
            if t.get("folderId") == spots_cfg["spotFolderId"] and t.get("accessible", True)
        ]

    final_items: List[Tuple[Dict[str, Any], bool]] = []
    spot_idx = 0
    last_spot_id = ""

    def pick_spot() -> Optional[Dict[str, Any]]:
        nonlocal spot_idx, last_spot_id
        if not spot_pool:
            return None
        if spots_cfg.get("rotationMode") == "sequential":
            sp = spot_pool[spot_idx % len(spot_pool)]
            spot_idx += 1
            return sp
        if len(spot_pool) == 1:
            return spot_pool[0]
        Choices = [s for s in spot_pool if s.get("id") != last_spot_id]
        picked = random.choice(Choices)
        last_spot_id = str(picked.get("id") or "")
        return picked

    if spots_cfg.get("enabled") and spot_pool and spots_cfg.get("insertIntroAtStart"):
        intro = pick_spot()
        if intro:
            final_items.append((intro, True))

    every_n = max(1, int(spots_cfg.get("everyNSongs") or 3))
    for idx, tr in enumerate(selected_music):
        final_items.append((tr, False))
        if (
            spots_cfg.get("enabled")
            and spot_pool
            and (idx + 1) % every_n == 0
            and idx < len(selected_music) - 1
        ):
            sp = pick_spot()
            if sp:
                final_items.append((sp, True))

    return final_items, warnings


def build_m3u_content(
    items: List[Tuple[Dict[str, Any], bool]],
    fmt: str,
    path_mode: str,
    folders_map: Dict[str, Dict[str, Any]],
    settings: Dict[str, Any],
) -> str:
    lines = ["#EXTM3U"]
    if fmt == "m3u8":
        lines.append("#EXTENC:UTF-8")

    fallback_prefix = str(settings.get("globalFallbackPrefix") or "D:\\\\SMART PLAYLIST AI\\\\Biblioteca")
    for tr, _is_spot in items:
        sec = max(0, int(round(float(tr.get("duration") or 180))))
        artist = str(tr.get("artist") or "Desconocido").strip()
        title = str(tr.get("title") or tr.get("fileName") or "Sin titulo").strip()
        lines.append(f"#EXTINF:{sec},{artist} - {title}")

        rel = str(tr.get("relativePath") or tr.get("fileName") or "")
        if path_mode == "relative":
            lines.append(rel.replace("/", "\\\\").lstrip("\\\\"))
        elif path_mode == "multi-drive":
            folder = folders_map.get(str(tr.get("folderId") or ""), {})
            base = str(folder.get("windowsBasePath") or fallback_prefix)
            lines.append(join_win_path(base, rel))
        else:
            lines.append(join_win_path(fallback_prefix, rel))

    return "\\r\\n".join(lines) + "\\r\\n"


def execute_job(job_id: str, reason: str = "scheduled", ref_dt: Optional[dt.datetime] = None) -> Dict[str, Any]:
    now_dt = ref_dt or dt.datetime.now()
    with STATE_LOCK:
        state = read_json_safe(STATE_FILE, {})
        bridge_cfg = state.get("bridgeConfig", {})
        tracks = state.get("tracks", [])
        settings = bridge_cfg.get("settings", {})
        folder_mappings = bridge_cfg.get("folderMappings", [])
        jobs = bridge_cfg.get("jobs", [])
        usage_history = read_json_safe(USAGE_FILE, [])
        runs_map = read_json_safe(RUNS_FILE, {})

    job = next((j for j in jobs if j.get("id") == job_id), None)
    if not job:
        return {"ok": False, "message": f"Tarea {job_id} no encontrada"}

    items, warnings = generate_playlist_items(job, tracks, usage_history, settings)
    if not items:
        msg = warnings[0] if warnings else "No se encontraron canciones elegibles."
        log_event("warning", f"{job.get('name')}: {msg}")
        return {"ok": False, "message": msg}

    folders_map = {str(f.get("folderId")): f for f in folder_mappings}
    out_cfg = job.get("output", {})
    fmt = "m3u" if out_cfg.get("format") == "m3u" else "m3u8"
    path_mode = str(out_cfg.get("pathMode") or settings.get("defaultPathMode") or "multi-drive")

    content = build_m3u_content(items, fmt, path_mode, folders_map, settings)
    out_dir = resolve_output_folder(job, settings)
    filename = resolve_output_filename(job, now_dt)
    target_path = out_dir / filename

    write_text_atomic(target_path, content, newline="")

    now_ms = int(time.time() * 1000)
    new_usage = [
        {
            "trackId": tr.get("id"),
            "artistNormalized": normalize_text(tr.get("artist")),
            "usedAt": now_ms,
            "playlistName": f"{job.get('name')} (DesktopBridge)",
        }
        for tr, is_spot in items
        if not is_spot
    ]

    with STATE_LOCK:
        current_usage = read_json_safe(USAGE_FILE, [])
        merged_usage = (current_usage + new_usage)[-12000:]
        write_json_atomic(USAGE_FILE, merged_usage)
        runs_map = read_json_safe(RUNS_FILE, {})
        runs_map[job_id] = {
            "jobName": job.get("name"),
            "lastRunAt": now_dt.isoformat(),
            "lastRunMs": now_ms,
            "file": str(target_path),
            "reason": reason,
            "itemsCount": len(items),
        }
        write_json_atomic(RUNS_FILE, runs_map)

    log_event(
        "success",
        f"[{reason}] {job.get('name')} -> {target_path} ({len(items)} pistas)",
    )
    return {
        "ok": True,
        "file": str(target_path),
        "itemsCount": len(items),
        "message": f"Playlist generada en {target_path}",
    }


def parse_dow(dow_expr: str) -> str:
    expr = str(dow_expr or "*").strip()
    return expr if expr else "*"


def register_scheduler_jobs() -> int:
    for existing in SCHEDULER.get_jobs():
        SCHEDULER.remove_job(existing.id)

    state = read_json_safe(STATE_FILE, {})
    jobs = (state.get("bridgeConfig") or {}).get("jobs") or []
    registered = 0

    for job in jobs:
        if not job.get("enabled"):
            continue
        job_id = str(job.get("id") or "")
        if not job_id:
            continue
        cron_cfg = job.get("cron") or {}
        dow = parse_dow(str(cron_cfg.get("day_of_week") or "*"))
        times = job.get("times") or []
        if not times:
            h = int(cron_cfg.get("hour") or 0)
            m = int(cron_cfg.get("minute") or 0)
            times = [f"{h:02d}:{m:02d}"]

        for t_str in times:
            parts = str(t_str).split(":")
            if len(parts) < 2:
                continue
            hh, mm = int(parts[0]), int(parts[1])
            trigger = CronTrigger(day_of_week=dow, hour=hh, minute=mm, second=0)
            SCHEDULER.add_job(
                execute_job,
                trigger=trigger,
                args=[job_id, "cron"],
                id=f"{job_id}::{hh:02d}:{mm:02d}",
                replace_existing=True,
                misfire_grace_time=3600,
                coalesce=True,
            )
            registered += 1

    return registered


def run_missed_jobs_catchup() -> int:
    """Si la PC estuvo apagada durante una tanda programada (hasta 6h), la recupera al encender."""
    state = read_json_safe(STATE_FILE, {})
    jobs = (state.get("bridgeConfig") or {}).get("jobs") or []
    runs_map = read_json_safe(RUNS_FILE, {})
    now = dt.datetime.now()
    recovered = 0
    dow_names = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"]

    for job in jobs:
        if not job.get("enabled"):
            continue
        job_id = str(job.get("id") or "")
        cron_cfg = job.get("cron") or {}
        dow_raw = parse_dow(str(cron_cfg.get("day_of_week") or "*"))
        allowed_dows = set(dow_names) if dow_raw == "*" else set(x.strip().lower() for x in dow_raw.split(","))
        times = job.get("times") or []
        last_ms = int((runs_map.get(job_id) or {}).get("lastRunMs") or 0)

        latest_due: Optional[dt.datetime] = None
        for day_offset in (0, 1):
            day_dt = now - dt.timedelta(days=day_offset)
            if dow_names[day_dt.weekday()] not in allowed_dows:
                continue
            for t_str in times:
                try:
                    hh, mm = [int(x) for x in str(t_str).split(":")[:2]]
                except Exception:
                    continue
                slot = day_dt.replace(hour=hh, minute=mm, second=0, microsecond=0)
                age_sec = (now - slot).total_seconds()
                if 0 <= age_sec <= 6 * 3600:
                    if latest_due is None or slot > latest_due:
                        latest_due = slot

        if latest_due is not None and int(latest_due.timestamp() * 1000) > last_ms:
            res = execute_job(job_id, reason="recuperacion_inicio", ref_dt=latest_due)
            if res.get("ok"):
                recovered += 1

    return recovered


def bootstrap_offline_files_if_empty() -> None:
    if STATE_FILE.exists():
        return
    # Optional offline fallback if user dropped an exported backup/config file beside desktop_bridge.py
    for candidate in sorted(BASE_DIR.glob("apscheduler_windows_x64_config*.json")):
        cfg = read_json_safe(candidate, None)
        if isinstance(cfg, dict) and "jobs" in cfg:
            write_json_atomic(STATE_FILE, {"bridgeConfig": cfg, "tracks": [], "syncedAt": time.time()})
            log_event("info", f"Configuracion APScheduler cargada desde {candidate.name}")
            break


def build_health_payload() -> Dict[str, Any]:
    state = read_json_safe(STATE_FILE, {})
    runs_map = read_json_safe(RUNS_FILE, {})
    jobs = (state.get("bridgeConfig") or {}).get("jobs") or []
    tracks = state.get("tracks") or []
    return {
        "ok": True,
        "version": "2.0.0-win64",
        "capabilities": ["APScheduler", "OfflineRecovery", "RadioBossM3U8"]
        + (["Mutagen"] if HAS_MUTAGEN else []),
        "uptimeSec": int(time.time() - START_TIME),
        "jobsCount": len([j for j in jobs if j.get("enabled")]),
        "totalJobsCount": len(jobs),
        "syncedTracksCount": len(tracks),
        "syncedAt": state.get("syncedAt"),
        "scheduledTriggersCount": len(SCHEDULER.get_jobs()),
        "recentRuns": list(runs_map.values())[-8:],
    }


def apply_sync_payload(payload: Dict[str, Any]) -> Dict[str, Any]:
    bridge_cfg = payload.get("bridgeConfig")
    if not isinstance(bridge_cfg, dict):
        return {"ok": False, "message": "Payload sin bridgeConfig"}

    tracks = payload.get("tracks") or []
    usage_history = payload.get("usageHistory") or []

    with STATE_LOCK:
        write_json_atomic(
            STATE_FILE,
            {
                "bridgeConfig": bridge_cfg,
                "tracks": tracks,
                "syncedAt": int(time.time() * 1000),
            },
        )
        if usage_history:
            existing_usage = read_json_safe(USAGE_FILE, [])
            seen = {(u.get("trackId"), u.get("usedAt")) for u in existing_usage}
            merged = list(existing_usage)
            for u in usage_history:
                key = (u.get("trackId"), u.get("usedAt"))
                if key not in seen:
                    seen.add(key)
                    merged.append(u)
            write_json_atomic(USAGE_FILE, merged[-12000:])

        triggers = register_scheduler_jobs()

    log_event(
        "info",
        f"Sincronizado desde app: {len(tracks)} pistas, {triggers} disparos APScheduler activos.",
    )
    return {
        "ok": True,
        "syncedTracksCount": len(tracks),
        "scheduledTriggersCount": triggers,
    }


def cors_headers(origin: Optional[str]) -> Dict[str, str]:
    allow_origin = origin if origin else "*"
    return {
        "Access-Control-Allow-Origin": allow_origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization",
        "Access-Control-Allow-Private-Network": "true",
        "Vary": "Origin",
    }


def start_http_server() -> None:
    if HAS_FASTAPI:
        app = FastAPI(title="SMART PLAYLIST DesktopBridge Windows")

        @app.middleware("http")
        async def add_cors_pna(request: Request, call_next):
            origin = request.headers.get("origin")
            if request.method == "OPTIONS":
                return Response(status_code=204, headers=cors_headers(origin))
            response = await call_next(request)
            for k, v in cors_headers(origin).items():
                response.headers[k] = v
            return response

        @app.get("/health")
        async def health():
            return JSONResponse(build_health_payload())

        @app.post("/sync")
        async def sync(request: Request):
            data = await request.json()
            res = apply_sync_payload(data)
            return JSONResponse(res, status_code=200 if res.get("ok") else 400)

        @app.post("/run-now/{job_id}")
        async def run_now(job_id: str):
            res = execute_job(job_id, reason="manual_bridge")
            return JSONResponse(res, status_code=200 if res.get("ok") else 400)

        uvicorn.run(app, host=HOST, port=PORT, log_level="warning")
        return

    # Built-in fallback HTTP server if fastapi/uvicorn are not installed
    class BridgeHandler(BaseHTTPRequestHandler):
        def _send_json(self, code: int, body: Any) -> None:
            raw = json.dumps(body, ensure_ascii=False).encode("utf-8")
            self.send_response(code)
            for k, v in cors_headers(self.headers.get("Origin")).items():
                self.send_header(k, v)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(raw)))
            self.end_headers()
            self.wfile.write(raw)

        def do_OPTIONS(self):
            self.send_response(204)
            for k, v in cors_headers(self.headers.get("Origin")).items():
                self.send_header(k, v)
            self.end_headers()

        def do_GET(self):
            if self.path.split("?")[0] == "/health":
                self._send_json(200, build_health_payload())
            else:
                self._send_json(404, {"ok": False, "message": "Ruta no encontrada"})

        def do_POST(self):
            length = int(self.headers.get("Content-Length") or "0")
            raw = self.rfile.read(length) if length > 0 else b"{}"
            try:
                body = json.loads(raw.decode("utf-8"))
            except Exception:
                body = {}
            path = self.path.split("?")[0]
            if path == "/sync":
                res = apply_sync_payload(body)
                self._send_json(200 if res.get("ok") else 400, res)
            elif path.startswith("/run-now/"):
                job_id = path[len("/run-now/"):]
                res = execute_job(job_id, reason="manual_bridge")
                self._send_json(200 if res.get("ok") else 400, res)
            else:
                self._send_json(404, {"ok": False, "message": "Ruta no encontrada"})

        def log_message(self, format: str, *args: Any) -> None:  # noqa: A002
            return

    server = ThreadingHTTPServer((HOST, PORT), BridgeHandler)
    server.serve_forever()


def main() -> None:
    bootstrap_offline_files_if_empty()
    SCHEDULER.start()
    count = register_scheduler_jobs()
    recovered = run_missed_jobs_catchup()
    log_event(
        "info",
        f"DesktopBridge Windows activo en http://{HOST}:{PORT} | Disparos: {count} | Recuperados al inicio: {recovered}",
    )
    try:
        start_http_server()
    except KeyboardInterrupt:
        log_event("info", "DesktopBridge detenido por el usuario.")
    finally:
        SCHEDULER.shutdown(wait=False)


if __name__ == "__main__":
    main()
`;
}

export function buildStartBridgeBat(): string {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'title SMART PLAYLIST AI STUDIO - DesktopBridge Windows 24/7',
    'cd /d "%~dp0"',
    'echo ============================================================',
    'echo  SMART PLAYLIST AI STUDIO - PUENTE WINDOWS 24/7 (OFFLINE)',
    'echo ============================================================',
    'echo.',
    'set "PY_CMD="',
    'where py >nul 2>nul && set "PY_CMD=py"',
    'if "%PY_CMD%"=="" (where python >nul 2>nul && set "PY_CMD=python")',
    'if "%PY_CMD%"=="" (',
    '  echo [ERROR] No se encontro Python en Windows.',
    '  pause',
    '  exit /b 1',
    ')',
    'if not exist "desktop_bridge.py" (',
    '  echo [ERROR] Coloca desktop_bridge.py en esta misma carpeta: %~dp0',
    '  pause',
    '  exit /b 1',
    ')',
    '%PY_CMD% -c "import apscheduler" >nul 2>nul',
    'if errorlevel 1 (',
    '  echo Instalando dependencias necesarias...',
    '  %PY_CMD% -m pip install apscheduler fastapi uvicorn mutagen',
    ')',
    'echo Iniciando servicio local en http://127.0.0.1:8765 ...',
    'echo NO CIERRES esta ventana mientras quieras ejecucion automatica 24/7.',
    'echo.',
    '%PY_CMD% "desktop_bridge.py"',
    'pause',
    '',
  ].join('\r\n');
}

export function buildStartupInstallerBat(): string {
  return [
    '@echo off',
    'chcp 65001 >nul',
    'cd /d "%~dp0"',
    'set "STARTUP_DIR=%APPDATA%\\Microsoft\\Windows\\Start Menu\\Programs\\Startup"',
    'set "VBS_FILE=%STARTUP_DIR%\\SmartPlaylistDesktopBridge.vbs"',
    'echo Creando arranque automatico tras reinicio o corte de luz...',
    '(',
    '  echo Set WshShell = CreateObject^("WScript.Shell"^)',
    '  echo WshShell.CurrentDirectory = "%~dp0"',
    '  echo WshShell.Run """%~dp0Iniciar_DesktopBridge.bat""", 7, False',
    ') > "%VBS_FILE%"',
    'if exist "%VBS_FILE%" (',
    '  echo.',
    '  echo [LISTO] DesktopBridge arrancara automaticamente minimizado al encender Windows.',
    '  echo Carpeta de inicio: %STARTUP_DIR%',
    ') else (',
    '  echo [ERROR] No se pudo crear el acceso en Inicio de Windows.',
    ')',
    'pause',
    '',
  ].join('\r\n');
}

const ELECTRON_MAIN_B64 = [
  'Y29uc3QgeyBhcHAsIEJyb3dzZXJXaW5kb3csIE1lbnUsIGRpYWxvZywgcG93ZXJTYXZlQmxvY2tlciwgc2Vzc2lvbiwgc2hlbGwgfSA9IHJlcXVpcmUoJ2Vs',
  'ZWN0cm9uJyk7CmNvbnN0IGh0dHAgPSByZXF1aXJlKCdodHRwJyk7CmNvbnN0IGZzID0gcmVxdWlyZSgnZnMnKTsKY29uc3QgcGF0aCA9IHJlcXVpcmUoJ3Bh',
  'dGgnKTsKCmNvbnN0IEFQUF9QT1JUID0gNDU4MjA7CmNvbnN0IERJU1RfRElSID0gcGF0aC5qb2luKF9fZGlybmFtZSwgJy4uJywgJ2Rpc3QnKTsKY29uc3Qg',
  'Q09ORklHX0ZJTEUgPSAoKSA9PiBwYXRoLmpvaW4oYXBwLmdldFBhdGgoJ3VzZXJEYXRhJyksICdlbGVjdHJvbi1kaXNrLWNvbmZpZy5qc29uJyk7Cgpjb25z',
  'dCBBVURJT19FWFRFTlNJT05TID0gbmV3IFNldChbJy5tcDMnLCAnLmZsYWMnLCAnLndhdicsICcubTRhJywgJy5hYWMnLCAnLm9nZycsICcud21hJywgJy5v',
  'cHVzJ10pOwoKLy8gUHJldmVudCBDaHJvbWl1bS9XaW5kb3dzIGZyb20gc3VzcGVuZGluZyBXZWIgV29ya2VycyAmIHRpbWVycyB3aGVuIG1pbmltaXplZCBv',
  'ciBtb25pdG9yIHNsZWVwcwphcHAuY29tbWFuZExpbmUuYXBwZW5kU3dpdGNoKCdkaXNhYmxlLWJhY2tncm91bmQtdGltZXItdGhyb3R0bGluZycpOwphcHAu',
  'Y29tbWFuZExpbmUuYXBwZW5kU3dpdGNoKCdkaXNhYmxlLXJlbmRlcmVyLWJhY2tncm91bmRpbmcnKTsKYXBwLmNvbW1hbmRMaW5lLmFwcGVuZFN3aXRjaCgn',
  'ZGlzYWJsZS1iYWNrZ3JvdW5kaW5nLW9jY2x1ZGVkLXdpbmRvd3MnKTsKCmNvbnN0IE1JTUVfVFlQRVMgPSB7CiAgJy5odG1sJzogJ3RleHQvaHRtbDsgY2hh',
  'cnNldD11dGYtOCcsCiAgJy5qcyc6ICdhcHBsaWNhdGlvbi9qYXZhc2NyaXB0OyBjaGFyc2V0PXV0Zi04JywKICAnLm1qcyc6ICdhcHBsaWNhdGlvbi9qYXZh',
  'c2NyaXB0OyBjaGFyc2V0PXV0Zi04JywKICAnLmNzcyc6ICd0ZXh0L2NzczsgY2hhcnNldD11dGYtOCcsCiAgJy5qc29uJzogJ2FwcGxpY2F0aW9uL2pzb247',
  'IGNoYXJzZXQ9dXRmLTgnLAogICcud2VibWFuaWZlc3QnOiAnYXBwbGljYXRpb24vbWFuaWZlc3QranNvbjsgY2hhcnNldD11dGYtOCcsCiAgJy5zdmcnOiAn',
  'aW1hZ2Uvc3ZnK3htbCcsCiAgJy5wbmcnOiAnaW1hZ2UvcG5nJywKICAnLmljbyc6ICdpbWFnZS94LWljb24nLAogICcud29mZic6ICdmb250L3dvZmYnLAog',
  'ICcud29mZjInOiAnZm9udC93b2ZmMicsCiAgJy50eHQnOiAndGV4dC9wbGFpbjsgY2hhcnNldD11dGYtOCcsCn07CgpsZXQgbWFpbldpbmRvdyA9IG51bGw7',
  'CmxldCBsb2NhbFNlcnZlciA9IG51bGw7CmxldCBhY3RpdmVQb3J0ID0gQVBQX1BPUlQ7CmxldCBwb3dlckJsb2NrZXJJZCA9IG51bGw7CgpmdW5jdGlvbiBy',
  'ZWFkRGlza0NvbmZpZygpIHsKICBjb25zdCBmYWxsYmFjayA9IHsgb3V0cHV0RGlyOiAnJywgY3VzdG9tT3V0cHV0RGlyczoge30sIG11c2ljRm9sZGVyczog',
  'e30gfTsKICB0cnkgewogICAgY29uc3QgY2ZnUGF0aCA9IENPTkZJR19GSUxFKCk7CiAgICBpZiAoZnMuZXhpc3RzU3luYyhjZmdQYXRoKSkgewogICAgICBj',
  'b25zdCBwYXJzZWQgPSBKU09OLnBhcnNlKGZzLnJlYWRGaWxlU3luYyhjZmdQYXRoLCAndXRmOCcpKTsKICAgICAgaWYgKHBhcnNlZCAmJiB0eXBlb2YgcGFy',
  'c2VkID09PSAnb2JqZWN0JykgewogICAgICAgIHJldHVybiB7CiAgICAgICAgICBvdXRwdXREaXI6IHR5cGVvZiBwYXJzZWQub3V0cHV0RGlyID09PSAnc3Ry',
  'aW5nJyA/IHBhcnNlZC5vdXRwdXREaXIgOiAnJywKICAgICAgICAgIGN1c3RvbU91dHB1dERpcnM6CiAgICAgICAgICAgIHBhcnNlZC5jdXN0b21PdXRwdXRE',
  'aXJzICYmIHR5cGVvZiBwYXJzZWQuY3VzdG9tT3V0cHV0RGlycyA9PT0gJ29iamVjdCcKICAgICAgICAgICAgICA/IHBhcnNlZC5jdXN0b21PdXRwdXREaXJz',
  'CiAgICAgICAgICAgICAgOiB7fSwKICAgICAgICAgIG11c2ljRm9sZGVyczoKICAgICAgICAgICAgcGFyc2VkLm11c2ljRm9sZGVycyAmJiB0eXBlb2YgcGFy',
  'c2VkLm11c2ljRm9sZGVycyA9PT0gJ29iamVjdCcKICAgICAgICAgICAgICA/IHBhcnNlZC5tdXNpY0ZvbGRlcnMKICAgICAgICAgICAgICA6IHt9LAogICAg',
  'ICAgIH07CiAgICAgIH0KICAgIH0KICB9IGNhdGNoIHsKICAgIC8vIGlnbm9yZSBjb3JydXB0IGNvbmZpZwogIH0KICByZXR1cm4gZmFsbGJhY2s7Cn0KCmZ1',
  'bmN0aW9uIHdyaXRlRGlza0NvbmZpZyhwYXRjaCkgewogIGNvbnN0IHByZXYgPSByZWFkRGlza0NvbmZpZygpOwogIGNvbnN0IG5leHQgPSB7CiAgICBvdXRw',
  'dXREaXI6IHR5cGVvZiBwYXRjaC5vdXRwdXREaXIgPT09ICdzdHJpbmcnID8gcGF0Y2gub3V0cHV0RGlyIDogcHJldi5vdXRwdXREaXIsCiAgICBjdXN0b21P',
  'dXRwdXREaXJzOiBwYXRjaC5jdXN0b21PdXRwdXREaXJzCiAgICAgID8geyAuLi5wcmV2LmN1c3RvbU91dHB1dERpcnMsIC4uLnBhdGNoLmN1c3RvbU91dHB1',
  'dERpcnMgfQogICAgICA6IHByZXYuY3VzdG9tT3V0cHV0RGlycywKICAgIG11c2ljRm9sZGVyczogcGF0Y2gubXVzaWNGb2xkZXJzCiAgICAgID8geyAuLi5w',
  'cmV2Lm11c2ljRm9sZGVycywgLi4ucGF0Y2gubXVzaWNGb2xkZXJzIH0KICAgICAgOiBwcmV2Lm11c2ljRm9sZGVycywKICB9OwogIHRyeSB7CiAgICBmcy5t',
  'a2RpclN5bmMocGF0aC5kaXJuYW1lKENPTkZJR19GSUxFKCkpLCB7IHJlY3Vyc2l2ZTogdHJ1ZSB9KTsKICAgIGZzLndyaXRlRmlsZVN5bmMoQ09ORklHX0ZJ',
  'TEUoKSwgSlNPTi5zdHJpbmdpZnkobmV4dCwgbnVsbCwgMiksICd1dGY4Jyk7CiAgfSBjYXRjaCB7CiAgICAvLyBpZ25vcmUgZGlzayBjb25maWcgd3JpdGUg',
  'ZXJyb3JzCiAgfQogIHJldHVybiBuZXh0Owp9CgpmdW5jdGlvbiBpc1BhdGhJbnNpZGVCYXNlKGJhc2VEaXIsIHJlbFBhdGgpIHsKICBpZiAoIWJhc2VEaXIg',
  'fHwgIXJlbFBhdGgpIHJldHVybiBudWxsOwogIGNvbnN0IHJlc29sdmVkQmFzZSA9IHBhdGgucmVzb2x2ZShiYXNlRGlyKTsKICBjb25zdCBjbGVhblJlbCA9',
  'IFN0cmluZyhyZWxQYXRoKS5yZXBsYWNlKC9eW1xcL10rLywgJycpOwogIGNvbnN0IHJlc29sdmVkVGFyZ2V0ID0gcGF0aC5yZXNvbHZlKHJlc29sdmVkQmFz',
  'ZSwgY2xlYW5SZWwpOwogIGNvbnN0IHJlbENoZWNrID0gcGF0aC5yZWxhdGl2ZShyZXNvbHZlZEJhc2UsIHJlc29sdmVkVGFyZ2V0KTsKICBpZiAoIXJlbENo',
  'ZWNrIHx8IHJlbENoZWNrLnN0YXJ0c1dpdGgoJy4uJykgfHwgcGF0aC5pc0Fic29sdXRlKHJlbENoZWNrKSkgewogICAgcmV0dXJuIG51bGw7CiAgfQogIHJl',
  'dHVybiByZXNvbHZlZFRhcmdldDsKfQoKZnVuY3Rpb24gd2Fsa0F1ZGlvRGlyZWN0b3J5KHJvb3REaXIpIHsKICBjb25zdCByZXN1bHRzID0gW107CiAgY29u',
  'c3Qgc3RhY2sgPSBbeyBhYnNEaXI6IHJvb3REaXIsIHJlbFByZWZpeDogJycgfV07CgogIHdoaWxlIChzdGFjay5sZW5ndGggPiAwKSB7CiAgICBjb25zdCB7',
  'IGFic0RpciwgcmVsUHJlZml4IH0gPSBzdGFjay5wb3AoKTsKICAgIGxldCBlbnRyaWVzOwogICAgdHJ5IHsKICAgICAgZW50cmllcyA9IGZzLnJlYWRkaXJT',
  'eW5jKGFic0RpciwgeyB3aXRoRmlsZVR5cGVzOiB0cnVlIH0pOwogICAgfSBjYXRjaCB7CiAgICAgIGNvbnRpbnVlOwogICAgfQoKICAgIGZvciAoY29uc3Qg',
  'ZW50cnkgb2YgZW50cmllcykgewogICAgICBjb25zdCBuYW1lID0gZW50cnkubmFtZTsKICAgICAgY29uc3QgZnVsbFBhdGggPSBwYXRoLmpvaW4oYWJzRGly',
  'LCBuYW1lKTsKICAgICAgY29uc3QgcmVsUGF0aCA9IHJlbFByZWZpeCA/IGAke3JlbFByZWZpeH0vJHtuYW1lfWAgOiBuYW1lOwoKICAgICAgaWYgKGVudHJ5',
  'LmlzRGlyZWN0b3J5KCkpIHsKICAgICAgICBzdGFjay5wdXNoKHsgYWJzRGlyOiBmdWxsUGF0aCwgcmVsUHJlZml4OiByZWxQYXRoIH0pOwogICAgICB9IGVs',
  'c2UgaWYgKGVudHJ5LmlzRmlsZSgpKSB7CiAgICAgICAgY29uc3QgZXh0ID0gcGF0aC5leHRuYW1lKG5hbWUpLnRvTG93ZXJDYXNlKCk7CiAgICAgICAgaWYg',
  'KCFBVURJT19FWFRFTlNJT05TLmhhcyhleHQpKSBjb250aW51ZTsKICAgICAgICB0cnkgewogICAgICAgICAgY29uc3Qgc3QgPSBmcy5zdGF0U3luYyhmdWxs',
  'UGF0aCk7CiAgICAgICAgICByZXN1bHRzLnB1c2goewogICAgICAgICAgICByZWxhdGl2ZVBhdGg6IHJlbFBhdGgsCiAgICAgICAgICAgIGZpbGVOYW1lOiBu',
  'YW1lLAogICAgICAgICAgICBzaXplOiBzdC5zaXplLAogICAgICAgICAgICBsYXN0TW9kaWZpZWQ6IE1hdGgucm91bmQoc3QubXRpbWVNcyksCiAgICAgICAg',
  'ICB9KTsKICAgICAgICB9IGNhdGNoIHsKICAgICAgICAgIC8vIHNraXAgdW5yZWFkYWJsZSBmaWxlIGVudHJ5CiAgICAgICAgfQogICAgICB9CiAgICB9CiAg',
  'fQogIHJldHVybiByZXN1bHRzOwp9CgpmdW5jdGlvbiByZWFkSnNvbkJvZHkocmVxKSB7CiAgcmV0dXJuIG5ldyBQcm9taXNlKChyZXNvbHZlLCByZWplY3Qp',
  'ID0+IHsKICAgIGNvbnN0IGNodW5rcyA9IFtdOwogICAgbGV0IHNpemUgPSAwOwogICAgcmVxLm9uKCdkYXRhJywgKGNodW5rKSA9PiB7CiAgICAgIHNpemUg',
  'Kz0gY2h1bmsubGVuZ3RoOwogICAgICBpZiAoc2l6ZSA+IDIwICogMTAyNCAqIDEwMjQpIHsKICAgICAgICByZWplY3QobmV3IEVycm9yKCdQYXlsb2FkIGRl',
  'bWFzaWFkbyBncmFuZGUnKSk7CiAgICAgICAgcmVxLmRlc3Ryb3koKTsKICAgICAgICByZXR1cm47CiAgICAgIH0KICAgICAgY2h1bmtzLnB1c2goY2h1bmsp',
  'OwogICAgfSk7CiAgICByZXEub24oJ2VuZCcsICgpID0+IHsKICAgICAgdHJ5IHsKICAgICAgICBjb25zdCByYXcgPSBCdWZmZXIuY29uY2F0KGNodW5rcyku',
  'dG9TdHJpbmcoJ3V0ZjgnKTsKICAgICAgICByZXNvbHZlKHJhdyA/IEpTT04ucGFyc2UocmF3KSA6IHt9KTsKICAgICAgfSBjYXRjaCAoZXJyKSB7CiAgICAg',
  'ICAgcmVqZWN0KGVycik7CiAgICAgIH0KICAgIH0pOwogICAgcmVxLm9uKCdlcnJvcicsIHJlamVjdCk7CiAgfSk7Cn0KCmZ1bmN0aW9uIHNlbmRKc29uKHJl',
  'cywgc3RhdHVzLCBkYXRhKSB7CiAgY29uc3QgYm9keSA9IEpTT04uc3RyaW5naWZ5KGRhdGEpOwogIHJlcy53cml0ZUhlYWQoc3RhdHVzLCB7CiAgICAnQ29u',
  'dGVudC1UeXBlJzogJ2FwcGxpY2F0aW9uL2pzb247IGNoYXJzZXQ9dXRmLTgnLAogICAgJ0NhY2hlLUNvbnRyb2wnOiAnbm8tc3RvcmUnLAogIH0pOwogIHJl',
  'cy5lbmQoYm9keSk7Cn0KCmFzeW5jIGZ1bmN0aW9uIGhhbmRsZU5hdGl2ZURpc2tBcGkocmVxLCByZXMsIHBhdGhuYW1lLCByZXFVcmwpIHsKICBjb25zdCBo',
  'b3N0SGVhZGVyID0gU3RyaW5nKHJlcS5oZWFkZXJzLmhvc3QgfHwgJycpOwogIGlmICghaG9zdEhlYWRlci5zdGFydHNXaXRoKCcxMjcuMC4wLjE6JykgJiYg',
  'IWhvc3RIZWFkZXIuc3RhcnRzV2l0aCgnbG9jYWxob3N0OicpKSB7CiAgICBzZW5kSnNvbihyZXMsIDQwMywgeyBvazogZmFsc2UsIGVycm9yOiAnQWNjZXNv',
  'IGRlbmVnYWRvJyB9KTsKICAgIHJldHVybjsKICB9CgogIGlmIChwYXRobmFtZSA9PT0gJy9fX2VsZWN0cm9uLWRpc2svc3RhdHVzJyAmJiByZXEubWV0aG9k',
  'ID09PSAnR0VUJykgewogICAgY29uc3QgY2ZnID0gcmVhZERpc2tDb25maWcoKTsKICAgIGNvbnN0IGV4aXN0cyA9IEJvb2xlYW4oY2ZnLm91dHB1dERpciAm',
  'JiBmcy5leGlzdHNTeW5jKGNmZy5vdXRwdXREaXIpKTsKICAgIHNlbmRKc29uKHJlcywgMjAwLCB7CiAgICAgIG9rOiB0cnVlLAogICAgICBpc0VsZWN0cm9u',
  'OiB0cnVlLAogICAgICBvdXRwdXREaXI6IGNmZy5vdXRwdXREaXIsCiAgICAgIGZvbGRlck5hbWU6IGNmZy5vdXRwdXREaXIgPyBwYXRoLmJhc2VuYW1lKGNm',
  'Zy5vdXRwdXREaXIpIHx8IGNmZy5vdXRwdXREaXIgOiAnJywKICAgICAgZXhpc3RzLAogICAgICBjdXN0b21PdXRwdXREaXJzOiBjZmcuY3VzdG9tT3V0cHV0',
  'RGlycywKICAgICAgbXVzaWNGb2xkZXJzOiBjZmcubXVzaWNGb2xkZXJzLAogICAgfSk7CiAgICByZXR1cm47CiAgfQoKICBpZiAocGF0aG5hbWUgPT09ICcv',
  'X19lbGVjdHJvbi1kaXNrL3BpY2stZm9sZGVyJyAmJiByZXEubWV0aG9kID09PSAnUE9TVCcpIHsKICAgIGNvbnN0IGJvZHkgPSBhd2FpdCByZWFkSnNvbkJv',
  'ZHkocmVxKTsKICAgIGNvbnN0IHNjb3BlID0gYm9keS5zY29wZSA9PT0gJ3Rhc2snIHx8IGJvZHkuc2NvcGUgPT09ICdtdXNpYycgPyBib2R5LnNjb3BlIDog',
  'J2dsb2JhbCc7CiAgICBjb25zdCB0YXNrSWQgPSB0eXBlb2YgYm9keS50YXNrSWQgPT09ICdzdHJpbmcnID8gYm9keS50YXNrSWQudHJpbSgpIDogJyc7CiAg',
  'ICBjb25zdCBmb2xkZXJJZCA9IHR5cGVvZiBib2R5LmZvbGRlcklkID09PSAnc3RyaW5nJyA/IGJvZHkuZm9sZGVySWQudHJpbSgpIDogJyc7CiAgICBjb25z',
  'dCByb2xlID0gYm9keS5yb2xlID09PSAnc3BvdHMnID8gJ3Nwb3RzJyA6ICdtdXNpYyc7CgogICAgY29uc3QgY2ZnID0gcmVhZERpc2tDb25maWcoKTsKICAg',
  'IGxldCBkZWZhdWx0RGlyID0gYXBwLmdldFBhdGgoJ211c2ljJyk7CiAgICBpZiAoc2NvcGUgPT09ICd0YXNrJyAmJiB0YXNrSWQgJiYgY2ZnLmN1c3RvbU91',
  'dHB1dERpcnNbdGFza0lkXSAmJiBmcy5leGlzdHNTeW5jKGNmZy5jdXN0b21PdXRwdXREaXJzW3Rhc2tJZF0pKSB7CiAgICAgIGRlZmF1bHREaXIgPSBjZmcu',
  'Y3VzdG9tT3V0cHV0RGlyc1t0YXNrSWRdOwogICAgfSBlbHNlIGlmIChzY29wZSA9PT0gJ2dsb2JhbCcgJiYgY2ZnLm91dHB1dERpciAmJiBmcy5leGlzdHNT',
  'eW5jKGNmZy5vdXRwdXREaXIpKSB7CiAgICAgIGRlZmF1bHREaXIgPSBjZmcub3V0cHV0RGlyOwogICAgfSBlbHNlIGlmIChzY29wZSA9PT0gJ211c2ljJyAm',
  'JiBmb2xkZXJJZCAmJiBjZmcubXVzaWNGb2xkZXJzW2ZvbGRlcklkXT8ucGF0aCAmJiBmcy5leGlzdHNTeW5jKGNmZy5tdXNpY0ZvbGRlcnNbZm9sZGVySWRd',
  'LnBhdGgpKSB7CiAgICAgIGRlZmF1bHREaXIgPSBjZmcubXVzaWNGb2xkZXJzW2ZvbGRlcklkXS5wYXRoOwogICAgfQoKICAgIGNvbnN0IHJlc3VsdCA9IGF3',
  'YWl0IGRpYWxvZy5zaG93T3BlbkRpYWxvZyhtYWluV2luZG93IHx8IHVuZGVmaW5lZCwgewogICAgICB0aXRsZToKICAgICAgICBzY29wZSA9PT0gJ211c2lj',
  'JwogICAgICAgICAgPyByb2xlID09PSAnc3BvdHMnCiAgICAgICAgICAgID8gJ1NlbGVjY2lvbmFyIGNhcnBldGEgcGVybWFuZW50ZSBkZSBTcG90cyAvIFBp',
  'c2Fkb3JlcycKICAgICAgICAgICAgOiAnU2VsZWNjaW9uYXIgY2FycGV0YSBwZXJtYW5lbnRlIGRlIE3DunNpY2EnCiAgICAgICAgICA6ICdTZWxlY2Npb25h',
  'ciBjYXJwZXRhIHBlcm1hbmVudGUgZGUgc2FsaWRhIHBhcmEgcGxheWxpc3RzJywKICAgICAgZGVmYXVsdFBhdGg6IGRlZmF1bHREaXIsCiAgICAgIHByb3Bl',
  'cnRpZXM6IHNjb3BlID09PSAnbXVzaWMnID8gWydvcGVuRGlyZWN0b3J5J10gOiBbJ29wZW5EaXJlY3RvcnknLCAnY3JlYXRlRGlyZWN0b3J5J10sCiAgICB9',
  'KTsKCiAgICBpZiAocmVzdWx0LmNhbmNlbGVkIHx8ICFyZXN1bHQuZmlsZVBhdGhzIHx8IHJlc3VsdC5maWxlUGF0aHMubGVuZ3RoID09PSAwKSB7CiAgICAg',
  'IHNlbmRKc29uKHJlcywgMjAwLCB7IG9rOiBmYWxzZSwgY2FuY2VsZWQ6IHRydWUgfSk7CiAgICAgIHJldHVybjsKICAgIH0KCiAgICBjb25zdCBjaG9zZW5E',
  'aXIgPSByZXN1bHQuZmlsZVBhdGhzWzBdOwogICAgY29uc3QgZm9sZGVyTGFiZWwgPSBwYXRoLmJhc2VuYW1lKGNob3NlbkRpcikgfHwgY2hvc2VuRGlyOwoK',
  'ICAgIGlmIChzY29wZSA9PT0gJ3Rhc2snICYmIHRhc2tJZCkgewogICAgICB3cml0ZURpc2tDb25maWcoeyBjdXN0b21PdXRwdXREaXJzOiB7IFt0YXNrSWRd',
  'OiBjaG9zZW5EaXIgfSB9KTsKICAgIH0gZWxzZSBpZiAoc2NvcGUgPT09ICdtdXNpYycpIHsKICAgICAgY29uc3QgYXNzaWduZWRJZCA9IGZvbGRlcklkIHx8',
  'IGBmc18ke2ZvbGRlckxhYmVsLnJlcGxhY2UoL1teYS16QS1aMC05Xy1dL2csICdfJyl9XyR7RGF0ZS5ub3coKS50b1N0cmluZygzNil9YDsKICAgICAgd3Jp',
  'dGVEaXNrQ29uZmlnKHsKICAgICAgICBtdXNpY0ZvbGRlcnM6IHsKICAgICAgICAgIFthc3NpZ25lZElkXTogeyBwYXRoOiBjaG9zZW5EaXIsIG5hbWU6IGZv',
  'bGRlckxhYmVsLCByb2xlIH0sCiAgICAgICAgfSwKICAgICAgfSk7CiAgICAgIHNlbmRKc29uKHJlcywgMjAwLCB7CiAgICAgICAgb2s6IHRydWUsCiAgICAg',
  'ICAgZm9sZGVySWQ6IGFzc2lnbmVkSWQsCiAgICAgICAgb3V0cHV0RGlyOiBjaG9zZW5EaXIsCiAgICAgICAgZm9sZGVyTmFtZTogZm9sZGVyTGFiZWwsCiAg',
  'ICAgIH0pOwogICAgICByZXR1cm47CiAgICB9IGVsc2UgewogICAgICB3cml0ZURpc2tDb25maWcoeyBvdXRwdXREaXI6IGNob3NlbkRpciB9KTsKICAgIH0K',
  'CiAgICBzZW5kSnNvbihyZXMsIDIwMCwgewogICAgICBvazogdHJ1ZSwKICAgICAgb3V0cHV0RGlyOiBjaG9zZW5EaXIsCiAgICAgIGZvbGRlck5hbWU6IGZv',
  'bGRlckxhYmVsLAogICAgfSk7CiAgICByZXR1cm47CiAgfQoKICBpZiAocGF0aG5hbWUgPT09ICcvX19lbGVjdHJvbi1kaXNrL3NldC1mb2xkZXInICYmIHJl',
  'cS5tZXRob2QgPT09ICdQT1NUJykgewogICAgY29uc3QgYm9keSA9IGF3YWl0IHJlYWRKc29uQm9keShyZXEpOwogICAgY29uc3QgZGlyUGF0aCA9IHR5cGVv',
  'ZiBib2R5Lm91dHB1dERpciA9PT0gJ3N0cmluZycgPyBib2R5Lm91dHB1dERpci50cmltKCkgOiAnJzsKICAgIGNvbnN0IHNjb3BlID0gYm9keS5zY29wZSA9',
  'PT0gJ3Rhc2snIHx8IGJvZHkuc2NvcGUgPT09ICdtdXNpYycgPyBib2R5LnNjb3BlIDogJ2dsb2JhbCc7CiAgICBjb25zdCB0YXNrSWQgPSB0eXBlb2YgYm9k',
  'eS50YXNrSWQgPT09ICdzdHJpbmcnID8gYm9keS50YXNrSWQudHJpbSgpIDogJyc7CiAgICBjb25zdCBmb2xkZXJJZCA9IHR5cGVvZiBib2R5LmZvbGRlcklk',
  'ID09PSAnc3RyaW5nJyA/IGJvZHkuZm9sZGVySWQudHJpbSgpIDogJyc7CiAgICBjb25zdCByb2xlID0gYm9keS5yb2xlID09PSAnc3BvdHMnID8gJ3Nwb3Rz',
  'JyA6ICdtdXNpYyc7CgogICAgaWYgKCFkaXJQYXRoKSB7CiAgICAgIHNlbmRKc29uKHJlcywgNDAwLCB7IG9rOiBmYWxzZSwgZXJyb3I6ICdSdXRhIHZhY8Ot',
  'YScgfSk7CiAgICAgIHJldHVybjsKICAgIH0KCiAgICB0cnkgewogICAgICBpZiAoc2NvcGUgPT09ICdtdXNpYycpIHsKICAgICAgICBpZiAoIWZzLmV4aXN0',
  'c1N5bmMoZGlyUGF0aCkgfHwgIWZzLnN0YXRTeW5jKGRpclBhdGgpLmlzRGlyZWN0b3J5KCkpIHsKICAgICAgICAgIHNlbmRKc29uKHJlcywgNDAwLCB7IG9r',
  'OiBmYWxzZSwgZXJyb3I6ICdMYSBjYXJwZXRhIGluZGljYWRhIG5vIGV4aXN0ZSBlbiBkaXNjby4nIH0pOwogICAgICAgICAgcmV0dXJuOwogICAgICAgIH0K',
  'ICAgICAgICBpZiAoZm9sZGVySWQpIHsKICAgICAgICAgIGNvbnN0IGZvbGRlckxhYmVsID0KICAgICAgICAgICAgKHR5cGVvZiBib2R5Lm5hbWUgPT09ICdz',
  'dHJpbmcnICYmIGJvZHkubmFtZS50cmltKCkpIHx8IHBhdGguYmFzZW5hbWUoZGlyUGF0aCkgfHwgZGlyUGF0aDsKICAgICAgICAgIHdyaXRlRGlza0NvbmZp',
  'Zyh7CiAgICAgICAgICAgIG11c2ljRm9sZGVyczogewogICAgICAgICAgICAgIFtmb2xkZXJJZF06IHsgcGF0aDogZGlyUGF0aCwgbmFtZTogZm9sZGVyTGFi',
  'ZWwsIHJvbGUgfSwKICAgICAgICAgICAgfSwKICAgICAgICAgIH0pOwogICAgICAgIH0KICAgICAgfSBlbHNlIHsKICAgICAgICBmcy5ta2RpclN5bmMoZGly',
  'UGF0aCwgeyByZWN1cnNpdmU6IHRydWUgfSk7CiAgICAgICAgaWYgKHNjb3BlID09PSAndGFzaycgJiYgdGFza0lkKSB7CiAgICAgICAgICB3cml0ZURpc2tD',
  'b25maWcoeyBjdXN0b21PdXRwdXREaXJzOiB7IFt0YXNrSWRdOiBkaXJQYXRoIH0gfSk7CiAgICAgICAgfSBlbHNlIHsKICAgICAgICAgIHdyaXRlRGlza0Nv',
  'bmZpZyh7IG91dHB1dERpcjogZGlyUGF0aCB9KTsKICAgICAgICB9CiAgICAgIH0KICAgICAgc2VuZEpzb24ocmVzLCAyMDAsIHsKICAgICAgICBvazogdHJ1',
  'ZSwKICAgICAgICBvdXRwdXREaXI6IGRpclBhdGgsCiAgICAgICAgZm9sZGVyTmFtZTogcGF0aC5iYXNlbmFtZShkaXJQYXRoKSB8fCBkaXJQYXRoLAogICAg',
  'ICB9KTsKICAgIH0gY2F0Y2ggKGVycikgewogICAgICBzZW5kSnNvbihyZXMsIDQwMCwgewogICAgICAgIG9rOiBmYWxzZSwKICAgICAgICBlcnJvcjogZXJy',
  'ICYmIGVyci5tZXNzYWdlID8gZXJyLm1lc3NhZ2UgOiAnTm8gc2UgcHVkbyBhY2NlZGVyIGEgbGEgY2FycGV0YSBpbmRpY2FkYS4nLAogICAgICB9KTsKICAg',
  'IH0KICAgIHJldHVybjsKICB9CgogIGlmIChwYXRobmFtZSA9PT0gJy9fX2VsZWN0cm9uLWRpc2svc2Nhbi1mb2xkZXInICYmIHJlcS5tZXRob2QgPT09ICdQ',
  'T1NUJykgewogICAgY29uc3QgYm9keSA9IGF3YWl0IHJlYWRKc29uQm9keShyZXEpOwogICAgY29uc3QgZGlyUGF0aCA9IHR5cGVvZiBib2R5LmRpclBhdGgg',
  'PT09ICdzdHJpbmcnID8gYm9keS5kaXJQYXRoLnRyaW0oKSA6ICcnOwogICAgaWYgKCFkaXJQYXRoIHx8ICFmcy5leGlzdHNTeW5jKGRpclBhdGgpIHx8ICFm',
  'cy5zdGF0U3luYyhkaXJQYXRoKS5pc0RpcmVjdG9yeSgpKSB7CiAgICAgIHNlbmRKc29uKHJlcywgNDAwLCB7IG9rOiBmYWxzZSwgZXJyb3I6ICdMYSBjYXJw',
  'ZXRhIG5vIGV4aXN0ZSBvIG5vIGVzIGFjY2VzaWJsZS4nIH0pOwogICAgICByZXR1cm47CiAgICB9CiAgICBjb25zdCBmaWxlcyA9IHdhbGtBdWRpb0RpcmVj',
  'dG9yeShkaXJQYXRoKTsKICAgIHNlbmRKc29uKHJlcywgMjAwLCB7CiAgICAgIG9rOiB0cnVlLAogICAgICBiYXNlUGF0aDogZGlyUGF0aCwKICAgICAgZm9s',
  'ZGVyTmFtZTogcGF0aC5iYXNlbmFtZShkaXJQYXRoKSB8fCBkaXJQYXRoLAogICAgICBmaWxlcywKICAgIH0pOwogICAgcmV0dXJuOwogIH0KCiAgaWYgKHBh',
  'dGhuYW1lID09PSAnL19fZWxlY3Ryb24tZGlzay9jaGVjay1maWxlcycgJiYgcmVxLm1ldGhvZCA9PT0gJ1BPU1QnKSB7CiAgICBjb25zdCBib2R5ID0gYXdh',
  'aXQgcmVhZEpzb25Cb2R5KHJlcSk7CiAgICBjb25zdCBiYXNlUGF0aCA9IHR5cGVvZiBib2R5LmJhc2VQYXRoID09PSAnc3RyaW5nJyA/IGJvZHkuYmFzZVBh',
  'dGgudHJpbSgpIDogJyc7CiAgICBjb25zdCByZWxhdGl2ZVBhdGhzID0gQXJyYXkuaXNBcnJheShib2R5LnJlbGF0aXZlUGF0aHMpID8gYm9keS5yZWxhdGl2',
  'ZVBhdGhzIDogW107CiAgICBjb25zdCByb290RXhpc3RzID0gQm9vbGVhbihiYXNlUGF0aCAmJiBmcy5leGlzdHNTeW5jKGJhc2VQYXRoKSAmJiBmcy5zdGF0',
  'U3luYyhiYXNlUGF0aCkuaXNEaXJlY3RvcnkoKSk7CiAgICBjb25zdCByZXN1bHRzID0ge307CiAgICBpZiAocm9vdEV4aXN0cykgewogICAgICBmb3IgKGNv',
  'bnN0IHJlbCBvZiByZWxhdGl2ZVBhdGhzKSB7CiAgICAgICAgaWYgKHR5cGVvZiByZWwgIT09ICdzdHJpbmcnKSBjb250aW51ZTsKICAgICAgICBjb25zdCBy',
  'ZXNvbHZlZCA9IGlzUGF0aEluc2lkZUJhc2UoYmFzZVBhdGgsIHJlbCk7CiAgICAgICAgcmVzdWx0c1tyZWxdID0gQm9vbGVhbihyZXNvbHZlZCAmJiBmcy5l',
  'eGlzdHNTeW5jKHJlc29sdmVkKSAmJiBmcy5zdGF0U3luYyhyZXNvbHZlZCkuaXNGaWxlKCkpOwogICAgICB9CiAgICB9CiAgICBzZW5kSnNvbihyZXMsIDIw',
  'MCwgeyBvazogdHJ1ZSwgcm9vdEV4aXN0cywgcmVzdWx0cyB9KTsKICAgIHJldHVybjsKICB9CgogIGlmIChwYXRobmFtZSA9PT0gJy9fX2VsZWN0cm9uLWRp',
  'c2svcmVhZC1maWxlJyAmJiByZXEubWV0aG9kID09PSAnR0VUJykgewogICAgY29uc3QgYmFzZVBhdGggPSByZXFVcmwuc2VhcmNoUGFyYW1zLmdldCgnYmFz',
  'ZVBhdGgnKSB8fCAnJzsKICAgIGNvbnN0IGZvbGRlcklkID0gcmVxVXJsLnNlYXJjaFBhcmFtcy5nZXQoJ2ZvbGRlcklkJykgfHwgJyc7CiAgICBjb25zdCBy',
  'ZWwgPSByZXFVcmwuc2VhcmNoUGFyYW1zLmdldCgncmVsJykgfHwgJyc7CiAgICBjb25zdCBjZmcgPSByZWFkRGlza0NvbmZpZygpOwoKICAgIGNvbnN0IGVm',
  'ZmVjdGl2ZUJhc2UgPSBiYXNlUGF0aCB8fCAoZm9sZGVySWQgJiYgY2ZnLm11c2ljRm9sZGVyc1tmb2xkZXJJZF0/LnBhdGgpIHx8ICcnOwogICAgY29uc3Qg',
  'cmVzb2x2ZWRUYXJnZXQgPSBpc1BhdGhJbnNpZGVCYXNlKGVmZmVjdGl2ZUJhc2UsIHJlbCk7CiAgICBpZiAoIXJlc29sdmVkVGFyZ2V0IHx8ICFmcy5leGlz',
  'dHNTeW5jKHJlc29sdmVkVGFyZ2V0KSB8fCAhZnMuc3RhdFN5bmMocmVzb2x2ZWRUYXJnZXQpLmlzRmlsZSgpKSB7CiAgICAgIHNlbmRKc29uKHJlcywgNDA0',
  'LCB7IG9rOiBmYWxzZSwgZXJyb3I6ICdBcmNoaXZvIG5vIGVuY29udHJhZG8gZW4gZGlzY28uJyB9KTsKICAgICAgcmV0dXJuOwogICAgfQoKICAgIHRyeSB7',
  'CiAgICAgIGNvbnN0IGV4dCA9IHBhdGguZXh0bmFtZShyZXNvbHZlZFRhcmdldCkudG9Mb3dlckNhc2UoKTsKICAgICAgaWYgKCFBVURJT19FWFRFTlNJT05T',
  'LmhhcyhleHQpKSB7CiAgICAgICAgc2VuZEpzb24ocmVzLCA0MDMsIHsgb2s6IGZhbHNlLCBlcnJvcjogJ0V4dGVuc2nDs24gbm8gcGVybWl0aWRhLicgfSk7',
  'CiAgICAgICAgcmV0dXJuOwogICAgICB9CiAgICAgIGNvbnN0IHN0ID0gYXdhaXQgZnMucHJvbWlzZXMuc3RhdChyZXNvbHZlZFRhcmdldCk7CiAgICAgIHJl',
  'cy53cml0ZUhlYWQoMjAwLCB7CiAgICAgICAgJ0NvbnRlbnQtVHlwZSc6ICdhcHBsaWNhdGlvbi9vY3RldC1zdHJlYW0nLAogICAgICAgICdDb250ZW50LUxl',
  'bmd0aCc6IHN0LnNpemUsCiAgICAgICAgJ1gtRmlsZS1TaXplJzogU3RyaW5nKHN0LnNpemUpLAogICAgICAgICdYLUZpbGUtTXRpbWUnOiBTdHJpbmcoTWF0',
  'aC5yb3VuZChzdC5tdGltZU1zKSksCiAgICAgICAgJ0NhY2hlLUNvbnRyb2wnOiAnbm8tc3RvcmUnLAogICAgICB9KTsKICAgICAgY29uc3Qgc3RyZWFtID0g',
  'ZnMuY3JlYXRlUmVhZFN0cmVhbShyZXNvbHZlZFRhcmdldCk7CiAgICAgIHN0cmVhbS5vbignZXJyb3InLCAoKSA9PiB7CiAgICAgICAgaWYgKCFyZXMuaGVh',
  'ZGVyc1NlbnQpIHsKICAgICAgICAgIHNlbmRKc29uKHJlcywgNTAwLCB7IG9rOiBmYWxzZSwgZXJyb3I6ICdFcnJvciBsZXllbmRvIGFyY2hpdm8gZGUgYXVk',
  'aW8uJyB9KTsKICAgICAgICB9IGVsc2UgewogICAgICAgICAgcmVzLmRlc3Ryb3koKTsKICAgICAgICB9CiAgICAgIH0pOwogICAgICBzdHJlYW0ucGlwZShy',
  'ZXMpOwogICAgfSBjYXRjaCAoZXJyKSB7CiAgICAgIHNlbmRKc29uKHJlcywgNTAwLCB7CiAgICAgICAgb2s6IGZhbHNlLAogICAgICAgIGVycm9yOiBlcnIg',
  'JiYgZXJyLm1lc3NhZ2UgPyBlcnIubWVzc2FnZSA6ICdFcnJvciBsZXllbmRvIGFyY2hpdm8gZGUgYXVkaW8uJywKICAgICAgfSk7CiAgICB9CiAgICByZXR1',
  'cm47CiAgfQoKICBpZiAocGF0aG5hbWUgPT09ICcvX19lbGVjdHJvbi1kaXNrL3dyaXRlLWZpbGUnICYmIHJlcS5tZXRob2QgPT09ICdQT1NUJykgewogICAg',
  'Y29uc3QgYm9keSA9IGF3YWl0IHJlYWRKc29uQm9keShyZXEpOwogICAgY29uc3QgY2ZnID0gcmVhZERpc2tDb25maWcoKTsKICAgIGNvbnN0IHRhc2tJZCA9',
  'IHR5cGVvZiBib2R5LnRhc2tJZCA9PT0gJ3N0cmluZycgPyBib2R5LnRhc2tJZC50cmltKCkgOiAnJzsKICAgIGNvbnN0IHJlcXVlc3RlZERpciA9IHR5cGVv',
  'ZiBib2R5LnRhcmdldERpciA9PT0gJ3N0cmluZycgPyBib2R5LnRhcmdldERpci50cmltKCkgOiAnJzsKICAgIGNvbnN0IGN1c3RvbURpciA9IHRhc2tJZCAm',
  'JiBjZmcuY3VzdG9tT3V0cHV0RGlyc1t0YXNrSWRdID8gY2ZnLmN1c3RvbU91dHB1dERpcnNbdGFza0lkXSA6ICcnOwogICAgY29uc3QgdGFyZ2V0RGlyID0g',
  'cmVxdWVzdGVkRGlyIHx8IGN1c3RvbURpciB8fCBjZmcub3V0cHV0RGlyOwogICAgY29uc3QgcmF3TmFtZSA9IHR5cGVvZiBib2R5LmZpbGVOYW1lID09PSAn',
  'c3RyaW5nJyA/IGJvZHkuZmlsZU5hbWUudHJpbSgpIDogJyc7CiAgICBjb25zdCBzYWZlTmFtZSA9IHBhdGguYmFzZW5hbWUocmF3TmFtZSk7CiAgICBjb25z',
  'dCBjb250ZW50ID0gdHlwZW9mIGJvZHkuY29udGVudCA9PT0gJ3N0cmluZycgPyBib2R5LmNvbnRlbnQgOiAnJzsKCiAgICBpZiAoIXRhcmdldERpcikgewog',
  'ICAgICBzZW5kSnNvbihyZXMsIDQwMCwgeyBvazogZmFsc2UsIGNvZGU6ICdOT19GT0xERVInLCBlcnJvcjogJ05vIGhheSBjYXJwZXRhIGNvbmZpZ3VyYWRh',
  'IGVuIGRpc2NvLicgfSk7CiAgICAgIHJldHVybjsKICAgIH0KICAgIGlmICghc2FmZU5hbWUpIHsKICAgICAgc2VuZEpzb24ocmVzLCA0MDAsIHsgb2s6IGZh',
  'bHNlLCBlcnJvcjogJ05vbWJyZSBkZSBhcmNoaXZvIGludsOhbGlkby4nIH0pOwogICAgICByZXR1cm47CiAgICB9CgogICAgdHJ5IHsKICAgICAgZnMubWtk',
  'aXJTeW5jKHRhcmdldERpciwgeyByZWN1cnNpdmU6IHRydWUgfSk7CiAgICAgIGNvbnN0IHRhcmdldFBhdGggPSBwYXRoLmpvaW4odGFyZ2V0RGlyLCBzYWZl',
  'TmFtZSk7CiAgICAgIGNvbnN0IHRlbXBQYXRoID0gcGF0aC5qb2luKHRhcmdldERpciwgYC4ke3NhZmVOYW1lfS4ke0RhdGUubm93KCl9LnRtcGApOwogICAg',
  'ICBmcy53cml0ZUZpbGVTeW5jKHRlbXBQYXRoLCBjb250ZW50LCAndXRmOCcpOwogICAgICBmcy5yZW5hbWVTeW5jKHRlbXBQYXRoLCB0YXJnZXRQYXRoKTsK',
  'ICAgICAgaWYgKHJlcXVlc3RlZERpciAmJiAhdGFza0lkICYmIHJlcXVlc3RlZERpciAhPT0gY2ZnLm91dHB1dERpcikgewogICAgICAgIHdyaXRlRGlza0Nv',
  'bmZpZyh7IG91dHB1dERpcjogcmVxdWVzdGVkRGlyIH0pOwogICAgICB9CiAgICAgIHNlbmRKc29uKHJlcywgMjAwLCB7CiAgICAgICAgb2s6IHRydWUsCiAg',
  'ICAgICAgZmlsZVBhdGg6IHRhcmdldFBhdGgsCiAgICAgICAgZm9sZGVyTmFtZTogcGF0aC5iYXNlbmFtZSh0YXJnZXREaXIpIHx8IHRhcmdldERpciwKICAg',
  'ICAgfSk7CiAgICB9IGNhdGNoIChlcnIpIHsKICAgICAgc2VuZEpzb24ocmVzLCA1MDAsIHsKICAgICAgICBvazogZmFsc2UsCiAgICAgICAgZXJyb3I6IGVy',
  'ciAmJiBlcnIubWVzc2FnZSA/IGVyci5tZXNzYWdlIDogJ0Vycm9yIGVzY3JpYmllbmRvIGFyY2hpdm8gZW4gZGlzY28uJywKICAgICAgfSk7CiAgICB9CiAg',
  'ICByZXR1cm47CiAgfQoKICBzZW5kSnNvbihyZXMsIDQwNCwgeyBvazogZmFsc2UsIGVycm9yOiAnRW5kcG9pbnQgbm8gZW5jb250cmFkbycgfSk7Cn0KCmNv',
  'bnN0IHN0YXRpY0Fzc2V0Q2FjaGUgPSBuZXcgTWFwKCk7CmNvbnN0IFNUQVRJQ19DQUNIRV9NQVhfQllURVMgPSAyICogMTAyNCAqIDEwMjQ7CmNvbnN0IFNU',
  'QVRJQ19DQUNIRV9NQVhfRU5UUklFUyA9IDY0OwoKZnVuY3Rpb24gc3RhcnRMb2NhbERpc3RTZXJ2ZXIoKSB7CiAgcmV0dXJuIG5ldyBQcm9taXNlKChyZXNv',
  'bHZlLCByZWplY3QpID0+IHsKICAgIGNvbnN0IHNlcnZlciA9IGh0dHAuY3JlYXRlU2VydmVyKGFzeW5jIChyZXEsIHJlcykgPT4gewogICAgICB0cnkgewog',
  'ICAgICAgIGNvbnN0IHJlcVVybCA9IG5ldyBVUkwocmVxLnVybCB8fCAnLycsIGBodHRwOi8vMTI3LjAuMC4xOiR7QVBQX1BPUlR9YCk7CiAgICAgICAgY29u',
  'c3QgcGF0aG5hbWUgPSBkZWNvZGVVUklDb21wb25lbnQocmVxVXJsLnBhdGhuYW1lIHx8ICcvJyk7CgogICAgICAgIGlmIChwYXRobmFtZS5zdGFydHNXaXRo',
  'KCcvX19lbGVjdHJvbi1kaXNrLycpKSB7CiAgICAgICAgICBhd2FpdCBoYW5kbGVOYXRpdmVEaXNrQXBpKHJlcSwgcmVzLCBwYXRobmFtZSwgcmVxVXJsKTsK',
  'ICAgICAgICAgIHJldHVybjsKICAgICAgICB9CgogICAgICAgIGxldCByZWxQYXRoID0gcGF0aG5hbWU7CiAgICAgICAgaWYgKHJlbFBhdGggPT09ICcvJyB8',
  'fCAhcmVsUGF0aCkgcmVsUGF0aCA9ICcvaW5kZXguaHRtbCc7CgogICAgICAgIGNvbnN0IHNhZmVQYXRoID0gcGF0aC5ub3JtYWxpemUocmVsUGF0aCkucmVw',
  'bGFjZSgvXihcLlwuKFwvfFxcfCQpKSsvLCAnJyk7CiAgICAgICAgbGV0IGZpbGVQYXRoID0gcGF0aC5qb2luKERJU1RfRElSLCBzYWZlUGF0aCk7CgogICAg',
  'ICAgIGlmICghZmlsZVBhdGguc3RhcnRzV2l0aChESVNUX0RJUikgfHwgIWZzLmV4aXN0c1N5bmMoZmlsZVBhdGgpIHx8IGZzLnN0YXRTeW5jKGZpbGVQYXRo',
  'KS5pc0RpcmVjdG9yeSgpKSB7CiAgICAgICAgICBmaWxlUGF0aCA9IHBhdGguam9pbihESVNUX0RJUiwgJ2luZGV4Lmh0bWwnKTsKICAgICAgICB9CgogICAg',
  'ICAgIGNvbnN0IGV4dCA9IHBhdGguZXh0bmFtZShmaWxlUGF0aCkudG9Mb3dlckNhc2UoKTsKICAgICAgICBjb25zdCBjb250ZW50VHlwZSA9IE1JTUVfVFlQ',
  'RVNbZXh0XSB8fCAnYXBwbGljYXRpb24vb2N0ZXQtc3RyZWFtJzsKICAgICAgICBjb25zdCBpc0h0bWwgPSBleHQgPT09ICcuaHRtbCc7CgogICAgICAgIGxl',
  'dCBidWZmZXIgPSAhaXNIdG1sID8gc3RhdGljQXNzZXRDYWNoZS5nZXQoZmlsZVBhdGgpIDogdW5kZWZpbmVkOwogICAgICAgIGlmICghYnVmZmVyKSB7CiAg',
  'ICAgICAgICBidWZmZXIgPSBhd2FpdCBmcy5wcm9taXNlcy5yZWFkRmlsZShmaWxlUGF0aCk7CiAgICAgICAgICBpZiAoIWlzSHRtbCAmJiBidWZmZXIubGVu',
  'Z3RoIDw9IFNUQVRJQ19DQUNIRV9NQVhfQllURVMpIHsKICAgICAgICAgICAgaWYgKHN0YXRpY0Fzc2V0Q2FjaGUuc2l6ZSA+PSBTVEFUSUNfQ0FDSEVfTUFY',
  'X0VOVFJJRVMpIHsKICAgICAgICAgICAgICBjb25zdCBmaXJzdEtleSA9IHN0YXRpY0Fzc2V0Q2FjaGUua2V5cygpLm5leHQoKS52YWx1ZTsKICAgICAgICAg',
  'ICAgICBpZiAoZmlyc3RLZXkpIHN0YXRpY0Fzc2V0Q2FjaGUuZGVsZXRlKGZpcnN0S2V5KTsKICAgICAgICAgICAgfQogICAgICAgICAgICBzdGF0aWNBc3Nl',
  'dENhY2hlLnNldChmaWxlUGF0aCwgYnVmZmVyKTsKICAgICAgICAgIH0KICAgICAgICB9CgogICAgICAgIHJlcy53cml0ZUhlYWQoMjAwLCB7CiAgICAgICAg',
  'ICAnQ29udGVudC1UeXBlJzogY29udGVudFR5cGUsCiAgICAgICAgICAnQ29udGVudC1MZW5ndGgnOiBidWZmZXIubGVuZ3RoLAogICAgICAgICAgJ0NhY2hl',
  'LUNvbnRyb2wnOiBpc0h0bWwgPyAnbm8tY2FjaGUsIG5vLXN0b3JlLCBtdXN0LXJldmFsaWRhdGUnIDogJ3B1YmxpYywgbWF4LWFnZT0zMTUzNjAwMCwgaW1t',
  'dXRhYmxlJywKICAgICAgICB9KTsKICAgICAgICByZXMuZW5kKGJ1ZmZlcik7CiAgICAgIH0gY2F0Y2ggKGVycikgewogICAgICAgIHJlcy53cml0ZUhlYWQo',
  'NTAwLCB7ICdDb250ZW50LVR5cGUnOiAndGV4dC9wbGFpbjsgY2hhcnNldD11dGYtOCcgfSk7CiAgICAgICAgcmVzLmVuZChlcnIgJiYgZXJyLm1lc3NhZ2Ug',
  'PyBgSW50ZXJuYWwgZXJyb3I6ICR7ZXJyLm1lc3NhZ2V9YCA6ICdJbnRlcm5hbCBlcnJvcicpOwogICAgICB9CiAgICB9KTsKCiAgICBsZXQgcG9ydFJldHJp',
  'ZXMgPSAwOwogICAgc2VydmVyLm9uKCdlcnJvcicsIChlcnIpID0+IHsKICAgICAgaWYgKGVyciAmJiBlcnIuY29kZSA9PT0gJ0VBRERSSU5VU0UnKSB7CiAg',
  'ICAgICAgaWYgKHBvcnRSZXRyaWVzIDwgOCkgewogICAgICAgICAgcG9ydFJldHJpZXMrKzsKICAgICAgICAgIHNldFRpbWVvdXQoKCkgPT4gewogICAgICAg',
  'ICAgICBzZXJ2ZXIubGlzdGVuKEFQUF9QT1JULCAnMTI3LjAuMC4xJyk7CiAgICAgICAgICB9LCAxNTApOwogICAgICAgICAgcmV0dXJuOwogICAgICAgIH0K',
  'ICAgICAgICBzZXJ2ZXIubGlzdGVuKDAsICcxMjcuMC4wLjEnLCAoKSA9PiB7CiAgICAgICAgICBjb25zdCBhZGRyID0gc2VydmVyLmFkZHJlc3MoKTsKICAg',
  'ICAgICAgIHJlc29sdmUoeyBzZXJ2ZXIsIHBvcnQ6IHR5cGVvZiBhZGRyID09PSAnb2JqZWN0JyAmJiBhZGRyID8gYWRkci5wb3J0IDogQVBQX1BPUlQgfSk7',
  'CiAgICAgICAgfSk7CiAgICAgIH0gZWxzZSB7CiAgICAgICAgcmVqZWN0KGVycik7CiAgICAgIH0KICAgIH0pOwoKICAgIHNlcnZlci5saXN0ZW4oQVBQX1BP',
  'UlQsICcxMjcuMC4wLjEnLCAoKSA9PiB7CiAgICAgIHJlc29sdmUoeyBzZXJ2ZXIsIHBvcnQ6IEFQUF9QT1JUIH0pOwogICAgfSk7CiAgfSk7Cn0KCmZ1bmN0',
  'aW9uIGNyZWF0ZVdpbmRvdyhwb3J0KSB7CiAgaWYgKG1haW5XaW5kb3cgJiYgIW1haW5XaW5kb3cuaXNEZXN0cm95ZWQoKSkgewogICAgaWYgKG1haW5XaW5k',
  'b3cuaXNNaW5pbWl6ZWQoKSkgbWFpbldpbmRvdy5yZXN0b3JlKCk7CiAgICBtYWluV2luZG93LnNob3coKTsKICAgIG1haW5XaW5kb3cuZm9jdXMoKTsKICAg',
  'IHJldHVybjsKICB9CgogIGNvbnN0IGljb25QYXRoID0gcGF0aC5qb2luKERJU1RfRElSLCAncHdhLTUxMng1MTIucG5nJyk7CiAgbWFpbldpbmRvdyA9IG5l',
  'dyBCcm93c2VyV2luZG93KHsKICAgIHdpZHRoOiAxMzYwLAogICAgaGVpZ2h0OiA4NjAsCiAgICBtaW5XaWR0aDogMTAyNCwKICAgIG1pbkhlaWdodDogNjgw',
  'LAogICAgc2hvdzogZmFsc2UsCiAgICB0aXRsZTogJ1NNQVJUIFBMQVlMSVNUIEFJIFNUVURJTycsCiAgICBiYWNrZ3JvdW5kQ29sb3I6ICcjMDkwZDE2JywK',
  'ICAgIGljb246IGZzLmV4aXN0c1N5bmMoaWNvblBhdGgpID8gaWNvblBhdGggOiB1bmRlZmluZWQsCiAgICBhdXRvSGlkZU1lbnVCYXI6IHRydWUsCiAgICB3',
  'ZWJQcmVmZXJlbmNlczogewogICAgICBjb250ZXh0SXNvbGF0aW9uOiB0cnVlLAogICAgICBub2RlSW50ZWdyYXRpb246IGZhbHNlLAogICAgICBiYWNrZ3Jv',
  'dW5kVGhyb3R0bGluZzogZmFsc2UsCiAgICAgIHNwZWxsY2hlY2s6IGZhbHNlLAogICAgfSwKICB9KTsKCiAgTWVudS5zZXRBcHBsaWNhdGlvbk1lbnUobnVs',
  'bCk7CgogIGxldCB3aW5kb3dTaG93biA9IGZhbHNlOwogIGNvbnN0IHJldmVhbFdpbmRvdyA9ICgpID0+IHsKICAgIGlmICh3aW5kb3dTaG93biB8fCAhbWFp',
  'bldpbmRvdyB8fCBtYWluV2luZG93LmlzRGVzdHJveWVkKCkpIHJldHVybjsKICAgIHdpbmRvd1Nob3duID0gdHJ1ZTsKICAgIG1haW5XaW5kb3cuc2hvdygp',
  'OwogICAgbWFpbldpbmRvdy5mb2N1cygpOwogIH07CiAgbWFpbldpbmRvdy5vbmNlKCdyZWFkeS10by1zaG93JywgcmV2ZWFsV2luZG93KTsKICBjb25zdCBz',
  'aG93RmFsbGJhY2tUaW1lciA9IHNldFRpbWVvdXQocmV2ZWFsV2luZG93LCAyMjAwKTsKCiAgY29uc3QgbG9jYWxPcmlnaW5QcmVmaXggPSBgaHR0cDovLzEy',
  'Ny4wLjAuMToke3BvcnR9YDsKICBtYWluV2luZG93LndlYkNvbnRlbnRzLnNldFdpbmRvd09wZW5IYW5kbGVyKCh7IHVybCB9KSA9PiB7CiAgICBpZiAodXJs',
  'LnN0YXJ0c1dpdGgoJ2h0dHA6Ly8xMjcuMC4wLjEnKSB8fCB1cmwuc3RhcnRzV2l0aCgnaHR0cDovL2xvY2FsaG9zdCcpKSB7CiAgICAgIHJldHVybiB7IGFj',
  'dGlvbjogJ2FsbG93JyB9OwogICAgfQogICAgc2hlbGwub3BlbkV4dGVybmFsKHVybCk7CiAgICByZXR1cm4geyBhY3Rpb246ICdkZW55JyB9OwogIH0pOwoK',
  'ICBtYWluV2luZG93LndlYkNvbnRlbnRzLm9uKCd3aWxsLW5hdmlnYXRlJywgKGV2ZW50LCB1cmwpID0+IHsKICAgIGlmICghdXJsLnN0YXJ0c1dpdGgobG9j',
  'YWxPcmlnaW5QcmVmaXgpICYmICF1cmwuc3RhcnRzV2l0aChgaHR0cDovL2xvY2FsaG9zdDoke3BvcnR9YCkpIHsKICAgICAgZXZlbnQucHJldmVudERlZmF1',
  'bHQoKTsKICAgICAgaWYgKC9eaHR0cHM/OlwvXC8vaS50ZXN0KHVybCkpIHsKICAgICAgICBzaGVsbC5vcGVuRXh0ZXJuYWwodXJsKTsKICAgICAgfQogICAg',
  'fQogIH0pOwoKICBsZXQgbG9hZFJldHJpZXMgPSAwOwogIG1haW5XaW5kb3cud2ViQ29udGVudHMub24oJ2RpZC1mYWlsLWxvYWQnLCAoKSA9PiB7CiAgICBp',
  'ZiAobWFpbldpbmRvdyAmJiAhbWFpbldpbmRvdy5pc0Rlc3Ryb3llZCgpICYmIGxvYWRSZXRyaWVzIDwgNSkgewogICAgICBsb2FkUmV0cmllcysrOwogICAg',
  'ICBzZXRUaW1lb3V0KCgpID0+IHsKICAgICAgICBpZiAobWFpbldpbmRvdyAmJiAhbWFpbldpbmRvdy5pc0Rlc3Ryb3llZCgpKSB7CiAgICAgICAgICBtYWlu',
  'V2luZG93LmxvYWRVUkwoYCR7bG9jYWxPcmlnaW5QcmVmaXh9L2ApOwogICAgICAgIH0KICAgICAgfSwgNDAwKTsKICAgIH0KICB9KTsKCiAgbWFpbldpbmRv',
  'dy5sb2FkVVJMKGAke2xvY2FsT3JpZ2luUHJlZml4fS9gKTsKCiAgbWFpbldpbmRvdy5vbignY2xvc2VkJywgKCkgPT4gewogICAgY2xlYXJUaW1lb3V0KHNo',
  'b3dGYWxsYmFja1RpbWVyKTsKICAgIG1haW5XaW5kb3cgPSBudWxsOwogIH0pOwp9Cgpjb25zdCBnb3RMb2NrID0gYXBwLnJlcXVlc3RTaW5nbGVJbnN0YW5j',
  'ZUxvY2soKTsKaWYgKCFnb3RMb2NrKSB7CiAgYXBwLnF1aXQoKTsKfSBlbHNlIHsKICBhcHAub24oJ3NlY29uZC1pbnN0YW5jZScsICgpID0+IHsKICAgIGlm',
  'IChtYWluV2luZG93ICYmICFtYWluV2luZG93LmlzRGVzdHJveWVkKCkpIHsKICAgICAgaWYgKG1haW5XaW5kb3cuaXNNaW5pbWl6ZWQoKSkgbWFpbldpbmRv',
  'dy5yZXN0b3JlKCk7CiAgICAgIG1haW5XaW5kb3cuc2hvdygpOwogICAgICBtYWluV2luZG93LmZvY3VzKCk7CiAgICB9IGVsc2UgaWYgKGxvY2FsU2VydmVy',
  'KSB7CiAgICAgIGNyZWF0ZVdpbmRvdyhhY3RpdmVQb3J0KTsKICAgIH0KICB9KTsKCiAgYXBwLndoZW5SZWFkeSgpCiAgICAudGhlbihhc3luYyAoKSA9PiB7',
  'CiAgICAgIHRyeSB7CiAgICAgICAgc2Vzc2lvbi5kZWZhdWx0U2Vzc2lvbi5zZXRQZXJtaXNzaW9uQ2hlY2tIYW5kbGVyKCgpID0+IHRydWUpOwogICAgICAg',
  'IHNlc3Npb24uZGVmYXVsdFNlc3Npb24uc2V0UGVybWlzc2lvblJlcXVlc3RIYW5kbGVyKChfd2MsIF9wZXJtLCBjYWxsYmFjaykgPT4gewogICAgICAgICAg',
  'Y2FsbGJhY2sodHJ1ZSk7CiAgICAgICAgfSk7CiAgICAgIH0gY2F0Y2ggewogICAgICAgIC8vIGlnbm9yZSBwZXJtaXNzaW9uIGhhbmRsZXIgZmFsbGJhY2sK',
  'ICAgICAgfQoKICAgICAgdHJ5IHsKICAgICAgICBwb3dlckJsb2NrZXJJZCA9IHBvd2VyU2F2ZUJsb2NrZXIuc3RhcnQoJ3ByZXZlbnQtYXBwLXN1c3BlbnNp',
  'b24nKTsKICAgICAgfSBjYXRjaCB7CiAgICAgICAgLy8gaWdub3JlIHBvd2VyU2F2ZUJsb2NrZXIgZmFsbGJhY2sKICAgICAgfQoKICAgICAgY29uc3QgeyBz',
  'ZXJ2ZXIsIHBvcnQgfSA9IGF3YWl0IHN0YXJ0TG9jYWxEaXN0U2VydmVyKCk7CiAgICAgIGxvY2FsU2VydmVyID0gc2VydmVyOwogICAgICBhY3RpdmVQb3J0',
  'ID0gcG9ydDsKICAgICAgY3JlYXRlV2luZG93KHBvcnQpOwoKICAgICAgYXBwLm9uKCdhY3RpdmF0ZScsICgpID0+IHsKICAgICAgICBpZiAoQnJvd3Nlcldp',
  'bmRvdy5nZXRBbGxXaW5kb3dzKCkubGVuZ3RoID09PSAwKSB7CiAgICAgICAgICBjcmVhdGVXaW5kb3coYWN0aXZlUG9ydCk7CiAgICAgICAgfQogICAgICB9',
  'KTsKICAgIH0pCiAgICAuY2F0Y2goKGVycikgPT4gewogICAgICBkaWFsb2cuc2hvd0Vycm9yQm94KAogICAgICAgICdFcnJvciBhbCBpbmljaWFyIFNNQVJU',
  'IFBMQVlMSVNUIEFJIFNUVURJTycsCiAgICAgICAgZXJyICYmIGVyci5tZXNzYWdlID8gZXJyLm1lc3NhZ2UgOiAnTm8gc2UgcHVkbyBpbmljaWFyIGVsIHNl',
  'cnZpZG9yIGxvY2FsLicKICAgICAgKTsKICAgICAgYXBwLmV4aXQoMSk7CiAgICB9KTsKCiAgYXBwLm9uKCd3aW5kb3ctYWxsLWNsb3NlZCcsICgpID0+IHsK',
  'ICAgIGlmIChwb3dlckJsb2NrZXJJZCAhPT0gbnVsbCkgewogICAgICB0cnkgewogICAgICAgIGlmIChwb3dlclNhdmVCbG9ja2VyLmlzU3RhcnRlZChwb3dl',
  'ckJsb2NrZXJJZCkpIHsKICAgICAgICAgIHBvd2VyU2F2ZUJsb2NrZXIuc3RvcChwb3dlckJsb2NrZXJJZCk7CiAgICAgICAgfQogICAgICB9IGNhdGNoIHsK',
  'ICAgICAgICAvLyBpZ25vcmUKICAgICAgfQogICAgICBwb3dlckJsb2NrZXJJZCA9IG51bGw7CiAgICB9CiAgICBpZiAobG9jYWxTZXJ2ZXIpIHsKICAgICAg',
  'dHJ5IHsKICAgICAgICBpZiAodHlwZW9mIGxvY2FsU2VydmVyLmNsb3NlQWxsQ29ubmVjdGlvbnMgPT09ICdmdW5jdGlvbicpIHsKICAgICAgICAgIGxvY2Fs',
  'U2VydmVyLmNsb3NlQWxsQ29ubmVjdGlvbnMoKTsKICAgICAgICB9CiAgICAgICAgbG9jYWxTZXJ2ZXIuY2xvc2UoKTsKICAgICAgfSBjYXRjaCB7CiAgICAg',
  'ICAgLy8gaWdub3JlCiAgICAgIH0KICAgICAgbG9jYWxTZXJ2ZXIgPSBudWxsOwogICAgfQogICAgaWYgKHByb2Nlc3MucGxhdGZvcm0gIT09ICdkYXJ3aW4n',
  'KSB7CiAgICAgIGFwcC5xdWl0KCk7CiAgICAgIHNldFRpbWVvdXQoKCkgPT4gYXBwLmV4aXQoMCksIDI1MCk7CiAgICB9CiAgfSk7Cn0K',
].join('');

export function buildExeInstallerBat(): string {
  const b64EchoLines: string[] = [];
  for (let i = 0; i < ELECTRON_MAIN_B64.length; i += 900) {
    const chunk = ELECTRON_MAIN_B64.slice(i, i + 900);
    b64EchoLines.push(`${i === 0 ? '>' : '>>'} ".electron_main.b64" echo ${chunk}`);
  }

  const pkgSetupScript =
    "const fs=require('fs');if(!fs.existsSync('package.json')){console.error('Coloca este archivo dentro de la carpeta del proyecto descomprimido.');process.exit(1);}fs.mkdirSync('electron',{recursive:true});const b64=fs.readFileSync('.electron_main.b64','utf8').replace(/\\s+/g,'');fs.writeFileSync('electron/main.cjs',Buffer.from(b64,'base64').toString('utf8'));try{fs.unlinkSync('.electron_main.b64');}catch{}const p=JSON.parse(fs.readFileSync('package.json','utf8'));p.name='smart-playlist-ai-studio';p.version=(p.version&&p.version!=='1.0.0')?p.version:'1.1.0';p.description='PWA profesional de analisis DSP de audio, generacion inteligente de playlists y exportacion compatible con RadioBOSS.';p.author='SMART PLAYLIST AI STUDIO';p.main='electron/main.cjs';p.scripts=p.scripts||{};p.scripts['dist:exe']='npm run build && electron-builder --win nsis';p.build={appId:'com.smartplaylist.aistudio',productName:'SMART PLAYLIST AI STUDIO',directories:{output:'dist-electron'},files:['dist/**/*','electron/**/*'],win:{target:[{target:'nsis',arch:['x64']}],icon:'public/pwa-512x512.png',signAndEditExecutable:false},nsis:{oneClick:false,allowToChangeInstallationDirectory:true,createDesktopShortcut:true,createStartMenuShortcut:true,shortcutName:'SMART PLAYLIST AI STUDIO'}};fs.writeFileSync('package.json',JSON.stringify(p,null,2)+'\\n');";

  return [
    '@echo off',
    'chcp 65001 >nul',
    'title Crear Instalador EXE - SMART PLAYLIST AI STUDIO',
    'cd /d "%~dp0"',
    '',
    'echo ======================================================================',
    'echo   CREADOR AUTOMATICO DE INSTALADOR WINDOWS (.EXE)',
    'echo   SMART PLAYLIST AI STUDIO',
    'echo ======================================================================',
    'echo.',
    '',
    'where node >nul 2>nul',
    'if errorlevel 1 (',
    '  echo [ERROR] Node.js no esta instalado en este equipo.',
    '  echo.',
    '  echo 1. Abre https://nodejs.org en tu navegador',
    '  echo 2. Descarga el boton verde que dice "LTS"',
    '  echo 3. Instala Node.js haciendo clic en Siguiente ^> Siguiente ^> Finalizar',
    '  echo 4. Reinicia esta ventana y vuelve a hacer doble clic aqui.',
    '  echo.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo [1/5] Node.js y version detectados:',
    'node -v',
    'node -e "try{console.log(\'Version del proyecto:\',require(\'./package.json\').version);}catch{}"',
    'echo.',
    '',
    'echo [2/5] Preparando archivos, cerrando instancias previas y limpiando build...',
    'taskkill /f /im "SMART PLAYLIST AI STUDIO.exe" >nul 2>nul',
    'if exist "dist" rmdir /s /q "dist"',
    'if exist "dist-electron" rmdir /s /q "dist-electron"',
    ...b64EchoLines,
    `node -e "${pkgSetupScript}"`,
    'if errorlevel 1 (',
    '  if exist ".electron_main.b64" del /q ".electron_main.b64" >nul 2>nul',
    '  echo [ERROR] Asegurate de ejecutar este archivo dentro de la carpeta donde esta package.json.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'set "NODE_ENV=development"',
    'set "npm_config_omit="',
    'set "npm_config_production=false"',
    '',
    'echo [3/5] Instalando dependencias actualizadas del proyecto (puede tardar 1-2 minutos)...',
    'call npm install --include=dev --legacy-peer-deps',
    'if errorlevel 1 (',
    '  echo [ERROR] Fallo al instalar dependencias base. Verifica tu conexion a internet.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo.',
    'echo [4/5] Verificando empaquetador Electron para Windows...',
    'call npm install -D --include=dev --legacy-peer-deps electron electron-builder',
    'if errorlevel 1 (',
    '  echo [ERROR] Fallo al instalar Electron / electron-builder.',
    '  pause',
    '  exit /b 1',
    ')',
    'if not exist "node_modules\\electron-builder\\package.json" (',
    '  call npm install --no-save --include=dev --legacy-peer-deps electron electron-builder',
    ')',
    '',
    'echo.',
    'echo [5/5] Compilando interfaz actualizada y generando instalador .EXE de Windows...',
    'set "CSC_IDENTITY_AUTO_DISCOVERY=false"',
    'call npm run build',
    'if errorlevel 1 (',
    '  echo [ERROR] No se pudo compilar la aplicacion web.',
    '  pause',
    '  exit /b 1',
    ')',
    'if exist "node_modules\\.bin\\electron-builder.cmd" (',
    '  call "node_modules\\.bin\\electron-builder.cmd" --win nsis',
    ') else (',
    '  call npx --yes electron-builder --win nsis',
    ')',
    'if errorlevel 1 (',
    '  echo [ERROR] No se pudo generar el instalador .EXE.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    'echo.',
    'echo ======================================================================',
    'echo   [LISTO] INSTALADOR .EXE ACTUALIZADO GENERADO CON EXITO!',
    'echo   Carpeta de salida: %~dp0dist-electron',
    'echo   Ejecuta el Setup .exe dentro de dist-electron para actualizar Windows.',
    'echo ======================================================================',
    'if exist "%~dp0dist-electron" start "" "%~dp0dist-electron"',
    'pause',
    '',
  ].join('\r\n');
}

export function buildStandaloneWindowBat(appUrl: string): string {
  let safeUrl = '';
  try {
    const parsed = new URL((appUrl || '').trim());
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      safeUrl = parsed.origin + '/';
    }
  } catch {
    safeUrl = '';
  }
  // Strip any cmd.exe metacharacters defensively
  safeUrl = safeUrl.replace(/["%&|<>^;\r\n\t ]/g, '');

  return [
    '@echo off',
    'chcp 65001 >nul',
    'title SMART PLAYLIST AI STUDIO - Inicio Independiente',
    '',
    ':: 1. Si el instalador nativo Windows (.EXE) esta instalado, abrirlo directamente (100% autonomo y offline)',
    'if exist "%LOCALAPPDATA%\\Programs\\SMART PLAYLIST AI STUDIO\\SMART PLAYLIST AI STUDIO.exe" (',
    '  start "" "%LOCALAPPDATA%\\Programs\\SMART PLAYLIST AI STUDIO\\SMART PLAYLIST AI STUDIO.exe"',
    '  exit /b 0',
    ')',
    'if exist "%ProgramFiles%\\SMART PLAYLIST AI STUDIO\\SMART PLAYLIST AI STUDIO.exe" (',
    '  start "" "%ProgramFiles%\\SMART PLAYLIST AI STUDIO\\SMART PLAYLIST AI STUDIO.exe"',
    '  exit /b 0',
    ')',
    'if exist "%ProgramFiles(x86)%\\SMART PLAYLIST AI STUDIO\\SMART PLAYLIST AI STUDIO.exe" (',
    '  start "" "%ProgramFiles(x86)%\\SMART PLAYLIST AI STUDIO\\SMART PLAYLIST AI STUDIO.exe"',
    '  exit /b 0',
    ')',
    '',
    safeUrl
      ? `set "APP_URL=${safeUrl}"`
      : 'set /p "APP_URL=Pega la direccion de tu app publicada (https://...): "',
    'if "%APP_URL%"=="" (',
    '  echo [ERROR] No se indico la direccion de la aplicacion.',
    '  pause',
    '  exit /b 1',
    ')',
    '',
    ':: 2. Abrir en ventana dedicada independiente (sin pestanas ni barras, sin abrir Google AI Studio)',
    'set "EDGE_EXE=%ProgramFiles(x86)%\\Microsoft\\Edge\\Application\\msedge.exe"',
    'if not exist "%EDGE_EXE%" set "EDGE_EXE=%ProgramFiles%\\Microsoft\\Edge\\Application\\msedge.exe"',
    'set "CHROME_EXE=%ProgramFiles%\\Google\\Chrome\\Application\\chrome.exe"',
    'if not exist "%CHROME_EXE%" set "CHROME_EXE=%ProgramFiles(x86)%\\Google\\Chrome\\Application\\chrome.exe"',
    'if not exist "%CHROME_EXE%" set "CHROME_EXE=%LOCALAPPDATA%\\Google\\Chrome\\Application\\chrome.exe"',
    '',
    'if exist "%EDGE_EXE%" (',
    '  start "" "%EDGE_EXE%" --app=%APP_URL% --start-maximized',
    '  exit /b 0',
    ')',
    'if exist "%CHROME_EXE%" (',
    '  start "" "%CHROME_EXE%" --app=%APP_URL% --start-maximized',
    '  exit /b 0',
    ')',
    '',
    'start "" "%APP_URL%"',
    'exit /b 0',
    '',
  ].join('\r\n');
}

