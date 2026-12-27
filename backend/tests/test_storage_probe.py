# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""Tests de la sonde stockage — existence, écriture, lecture bornée, cache.

Cas réel du 26/12/2026 (app Rust de référence) : des fichiers existants en ``600`` d'un autre UID
dans un dossier au bon propriétaire doivent donner ``unreadable`` (lecture
réelle d'un échantillon), pas un faux ``ok`` limité au test d'écriture.
"""

import os
import time
from pathlib import Path

import pytest

from hub_socle import storage_probe as sp


def _settings(uploads: str, extra: str = ""):
    from hub_socle.config import Settings
    return Settings(UPLOADS_DIR=uploads, STORAGE_PROBE_DIRS=extra, APP_SLUG="test-socle")


def test_parse_probe_dirs_strips_and_splits():
    assert sp.parse_probe_dirs(" /a , /b ,, ") == ["/a", "/b"]
    assert sp.parse_probe_dirs("") == []


def test_probe_dir_ok(tmp_path):
    (tmp_path / "f.txt").write_text("x")
    r = sp.probe_dir(str(tmp_path))
    assert (r.writable, r.readable, r.error) == (True, True, None)


def test_probe_dir_unwritable(tmp_path):
    if os.geteuid() == 0:
        pytest.skip("root ignore les bits de permission")
    d = tmp_path / "ro"
    d.mkdir()
    d.chmod(0o555)
    r = sp.probe_dir(str(d))
    assert r.writable is False
    assert r.error is not None and "denied" in r.error.lower()


def test_probe_dir_fichier_illisible(tmp_path, monkeypatch):
    (tmp_path / "a.pdf").write_text("x")

    def _denied(_p):
        raise PermissionError(13, "Permission denied", str(tmp_path / "a.pdf"))

    monkeypatch.setattr(sp, "_read_sample", _denied)
    r = sp.probe_dir(str(tmp_path))
    assert r.writable is True and r.readable is False
    assert "Permission denied" in r.error


def test_probe_dir_absent(tmp_path):
    r = sp.probe_dir(str(tmp_path / "nope"))
    assert (r.writable, r.readable) == (None, None)
    assert r.error == "absent"


def test_storage_degraded_declared_dir(tmp_path):
    res = sp.probe_storage(_settings(str(tmp_path / "absent")))
    assert res["status"] == "absent"
    assert res["detail"] is not None and "absent" in res["detail"]
    declared = [d for d in res["dirs"] if d["path"] == str(tmp_path / "absent")]
    assert declared and declared[0]["error"] == "absent"


def test_storage_ignores_absent_candidates(tmp_path, monkeypatch):
    monkeypatch.setattr(sp, "_candidate_dirs", lambda: [str(tmp_path / "cand")])
    res = sp.probe_storage(_settings(str(tmp_path)))
    assert res["status"] == "ok"
    assert all(d["path"] != str(tmp_path / "cand") for d in res["dirs"])


def test_candidate_dirs_only_inside_container(monkeypatch):
    """Les candidats /app/* sont des chemins conteneur : hors conteneur,
    un /app parasite de l'hôte n'est jamais sondé."""
    monkeypatch.setattr(sp.Path, "cwd", classmethod(lambda cls: Path("/home/dev/projet")))
    assert sp._candidate_dirs() == []
    monkeypatch.setattr(sp.Path, "cwd", classmethod(lambda cls: Path("/app")))
    assert sp._candidate_dirs() == list(sp.CANDIDATE_DIRS)


def test_storage_read_error_reported(tmp_path, monkeypatch):
    (tmp_path / "a.pdf").write_text("x")
    monkeypatch.setattr(sp, "_read_sample", lambda p: (_ for _ in ()).throw(
        PermissionError(13, "Permission denied", p)))
    res = sp.probe_storage(_settings(str(tmp_path)))
    assert res["status"] == "unreadable"
    assert "Permission denied" in res["detail"]


def test_storage_section_is_cached(tmp_path, monkeypatch):
    calls, real = {"n": 0}, sp.probe_storage

    def counting(settings):
        calls["n"] += 1
        return real(settings)

    monkeypatch.setattr(sp, "probe_storage", counting)
    monkeypatch.setattr(sp, "_cache", None)
    s = _settings(str(tmp_path))
    sp.storage_section(s)
    sp.storage_section(s)
    assert calls["n"] == 1
    monkeypatch.setattr(sp, "_cache",
                        (time.monotonic() - sp.PROBE_CACHE_TTL_SECONDS - 1,
                         {"status": "ok", "detail": None, "dirs": []}))
    sp.storage_section(s)
    assert calls["n"] == 2


def test_probe_dir_ignore_lien_casse_et_fifo(tmp_path):
    """Un symlink cassé ou un FIFO dans un dossier de données ne doit NI
    dégrader la santé (faux unreadable sur un lien inexistant), NI bloquer
    la sonde (open() sur un FIFO attend indéfiniment — gel event loop)."""
    os.symlink(str(tmp_path / "inexistant.pdf"), tmp_path / "casse.pdf")
    os.mkfifo(tmp_path / "tube")
    r = sp.probe_dir(str(tmp_path))
    assert r.readable is not False
    assert (r.writable, r.error) == (True, None)


def test_storage_ignores_non_regular_files(tmp_path):
    os.symlink(str(tmp_path / "inexistant.pdf"), tmp_path / "casse.pdf")
    os.mkfifo(tmp_path / "tube")
    res = sp.probe_storage(_settings(str(tmp_path)))
    assert res["status"] == "ok"
    assert res["detail"] is None
    assert not [d for d in res["dirs"] if d["readable"] is False]


def test_probe_dir_libelle_os_error_compatible_rust(tmp_path):
    """M-3 : libellé aligné sur la forme Rust « strerror (os error N) »."""
    if os.geteuid() == 0:
        pytest.skip("root ignore les bits de permission")
    d = tmp_path / "ro"
    d.mkdir()
    d.chmod(0o555)
    r = sp.probe_dir(str(d))
    assert r.error == "Permission denied (os error 13)"


def test_storage_dedup_candidates_vs_declared(tmp_path, monkeypatch):
    """M-5 : un dossier à la fois DÉCLARÉ et candidat n'apparaît qu'une fois."""
    monkeypatch.setattr(sp, "CANDIDATE_DIRS", (str(tmp_path),))
    res = sp.probe_storage(_settings(str(tmp_path)))
    paths = [d["path"] for d in res["dirs"]]
    assert paths.count(str(tmp_path)) == 1


async def test_sonde_evaluee_au_boot_de_l_app(app, monkeypatch):
    """M-2 : la sonde est évaluée au démarrage (journal « au boot » de la
    conception) — le cache est alimenté dès l'ouverture du lifespan."""
    from hub_socle import storage_probe as sp2
    monkeypatch.setattr(sp2, "_cache", None)
    async with app.router.lifespan_context(app):
        assert sp2._cache is not None, "la sonde doit être évaluée au boot"


def test_probe_dir_read_only_mount_est_ok(tmp_path, monkeypatch):
    """Montage DÉCLARÉ read-only (compose rw=False — ex. le dossier DATA d'une app) :
    l'écriture échoue en EROFS — contrainte déclarée, pas une dérive → OK."""
    d = tmp_path / "data"
    d.mkdir()
    (d / "document.pdf").write_text("x")
    monkeypatch.setattr(sp, "_mount_options", lambda p: "ro" if str(p).startswith(str(tmp_path)) else "rw")
    r = sp.probe_dir(str(d))
    assert r.writable is None
    assert r.readable is not None
    assert r.error is None
    res = sp.summarize([r])
    assert res["status"] == "ok"
