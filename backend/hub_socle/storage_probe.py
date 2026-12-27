# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Sonde stockage — existence, écriture, lecture bornée par dossier déclaré.

Cas déclencheur (26/12/2026, app GED de référence) : des fichiers existants
en ``600`` d'un autre UID dans un dossier au bon propriétaire — un test
d'écriture seul ne voit rien ; la sonde ouvre un échantillon de fichiers
existants. Toute déclaration en échec → ``status != ok``, la route
``/api/health`` répond 503 ``degraded`` (voir routes/core.py).
"""

from __future__ import annotations

import logging
import os
import tempfile
import time
from dataclasses import asdict, dataclass
from pathlib import Path

from hub_socle.config import Settings, get_settings

logger = logging.getLogger(__name__)

PROBE_CACHE_TTL_SECONDS: float = 10.0
MAX_SAMPLE_FILES: int = 5
MAX_WALK_DEPTH: int = 2

# Candidats socle (sondés seulement s'ils existent — même liste que
# l'entrypoint opt-in, backend/hub_socle/entrypoint.sh).
CANDIDATE_DIRS: tuple[str, ...] = (
    "/app/storage", "/app/uploads", "/app/data", "/app/certs", "/app/DATA")

_cache: tuple[float, dict] | None = None
_last_result: dict | None = None


def _candidate_dirs() -> list[str]:
    """Candidats = chemins **conteneur** : sondés seulement quand l'app
    tourne dans son conteneur (cwd = /app). Sur un hôte de dev, des
    ``/app`` parasites ne doivent pas dégrader la santé des tests."""
    if Path.cwd() == Path("/app"):
        return list(CANDIDATE_DIRS)
    return []


@dataclass(frozen=True)
class DirProbe:
    path: str
    writable: bool | None
    readable: bool | None
    error: str | None


def parse_probe_dirs(raw: str | None) -> list[str]:
    if not raw:
        return []
    out: list[str] = []
    for part in raw.split(","):
        n = part.strip().rstrip("/")
        if n and n not in out:
            out.append(n)
    return out


def declared_dirs(settings: Settings) -> list[str]:
    """Dossiers obligatoires : UPLOADS_DIR + STORAGE_PROBE_DIRS."""
    out: list[str] = []
    for dest in (settings.UPLOADS_DIR, *parse_probe_dirs(settings.STORAGE_PROBE_DIRS)):
        n = dest.rstrip("/") or "/"
        if n not in out:
            out.append(n)
    return out


def _read_sample(path: Path) -> None:
    """Ouvre un fichier en lecture binaire (seam de test)."""
    with open(path, "rb"):
        pass


def _os_error_label(exc: OSError) -> str:
    """Libellé aligné sur la forme Rust ``strerror (os error N)``."""
    if exc.errno is not None and exc.strerror:
        return f"{exc.strerror} (os error {exc.errno})"
    return str(exc)


def _mount_options(path: Path) -> str:
    """Options du montage couvrant ``path`` (point de montage le plus long
    de /proc/mounts préfixant le chemin) — vide si introuvable."""
    best_path = ""
    best_opts = ""
    try:
        with open("/proc/mounts") as handle:
            for line in handle:
                parts = line.split()
                if len(parts) < 4:
                    continue
                mount_point = parts[1]
                if path.is_relative_to(mount_point) and len(mount_point) > len(best_path):
                    best_path = mount_point
                    best_opts = parts[3]
    except OSError:
        return ""
    return best_opts


def _mount_is_ro(path: Path) -> bool:
    return "ro" in _mount_options(path).split(",")


def probe_dir(path: str) -> DirProbe:
    """Diagnostic d'un dossier : existence, écriture (fichier temporaire
    créé puis supprimé, sans créer le dossier), lecture d'un échantillon."""
    p = Path(path)
    if not p.is_dir():
        return DirProbe(path=path, writable=None, readable=None, error="absent")
    ro_declared = _mount_is_ro(p)
    try:
        with tempfile.NamedTemporaryFile(dir=p, prefix=".storage_probe_") as handle:
            pass
        writable = True
        write_error: str | None = None
    except OSError as exc:
        writable = False
        write_error = _os_error_label(exc)
    if ro_declared:
        # Montage DÉCLARÉ read-only (compose rw=False — ex. le dossier DATA d'une app)
        # : l'écriture échouerait en EROFS par contrainte déclarée — pas une
        # dérive. La lecture reste testée (échantillon).
        readable: bool | None = None
        read_error: str | None = None
        sampled = 0
        root_depth = len(p.parts)
        for current, _dirs, files in os.walk(p):
            depth = len(Path(current).parts) - root_depth
            if depth > MAX_WALK_DEPTH:
                continue
            for name in files:
                file_path = Path(current) / name
                if not file_path.is_file():
                    continue
                try:
                    _read_sample(file_path)
                    readable = True
                    sampled += 1
                except OSError as exc:
                    readable = False
                    read_error = _os_error_label(exc)
                if sampled >= MAX_SAMPLE_FILES or readable is False:
                    break
            if sampled >= MAX_SAMPLE_FILES or readable is False:
                break
        if readable is False:
            return DirProbe(path=path, writable=None, readable=False,
                            error=read_error)
        return DirProbe(path=path, writable=None, readable=readable, error=None)
    if writable:
        readable: bool | None = None
        read_error: str | None = None
        sampled = 0
        root_depth = len(p.parts)
        for current, _dirs, files in os.walk(p):
            depth = len(Path(current).parts) - root_depth
            if depth > MAX_WALK_DEPTH:
                continue
            for name in files:
                file_path = Path(current) / name
                # Fichiers RÉGULIERS seulement (parité sonde Rust) : un lien
                # cassé donnerait un faux unreadable, un FIFO/socket bloquerait
                # open() indéfiniment (gel de l'event loop).
                if not file_path.is_file():
                    continue
                try:
                    _read_sample(file_path)
                    readable = True
                    sampled += 1
                except OSError as exc:
                    readable = False
                    read_error = _os_error_label(exc)
                if sampled >= MAX_SAMPLE_FILES or readable is False:
                    break
            if sampled >= MAX_SAMPLE_FILES or readable is False:
                break
        if readable is False:
            return DirProbe(path=path, writable=True, readable=False,
                            error=read_error)
        return DirProbe(path=path, writable=True, readable=readable, error=None)
    return DirProbe(path=path, writable=False, readable=None, error=write_error)


def summarize(dirs: list[DirProbe]) -> dict:
    """Statut agrégé : ``absent`` > ``unwritable`` > ``unreadable`` sur le
    premier dossier en échec, ``ok`` sinon."""
    status = "ok"
    detail: str | None = None
    for d in dirs:
        if d.error == "absent":
            status, detail = "absent", f"{d.path}: absent"
            break
        if d.writable is False:
            status, detail = "unwritable", f"{d.path}: {d.error}"
            break
        if d.readable is False:
            status, detail = "unreadable", f"{d.path}: {d.error}"
            break
    return {"status": status, "detail": detail,
            "dirs": [asdict(d) for d in dirs]}


def probe_storage(settings: Settings) -> dict:
    dirs = [probe_dir(d) for d in declared_dirs(settings)]
    # candidats existants (jamais créés, jamais obligatoires) — dédupliqués
    # contre les déclarés (UPLOADS_DIR = /app/uploads est déjà couvert)
    declared = {d.path for d in dirs}
    for cand in _candidate_dirs():
        if os.path.isdir(cand) and cand not in declared:
            dirs.append(probe_dir(cand))
    return summarize(dirs)


def storage_section(settings: Settings | None = None) -> dict:
    """Section ``storage`` pour les routes health — cache 10 s, journal au
    premier calcul et à chaque changement de statut."""
    global _cache, _last_result
    settings = settings or get_settings()
    now = time.monotonic()
    if _cache is not None and (now - _cache[0]) < PROBE_CACHE_TTL_SECONDS:
        return _cache[1]
    result = probe_storage(settings)
    _cache = (now, result)
    # Journal au premier calcul et à chaque changement du RÉSULTAT complet
    # (statut, détail, dossiers — parité sonde Rust).
    if _last_result is None:
        if result["status"] == "ok":
            logger.info("✅ Stockage sain (%d dossier(s) sondé(s))", len(result["dirs"]))
        else:
            logger.warning("⚠️ Stockage dégradé : %s", result["detail"])
    elif _last_result != result:
        if result["status"] == "ok":
            logger.info("✅ Stockage de nouveau sain")
        else:
            logger.warning("⚠️ État du stockage modifié : %s (%s)",
                           result["status"], result["detail"])
    _last_result = result
    return result
