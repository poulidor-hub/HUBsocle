# SPDX-License-Identifier: AGPL-3.0-or-later
# Copyright (C) 2026 POULIDOR Audit & Développement (Valérian Poulidor)

"""`scripts/sync_version.py` — le badge de version du README est un dérivé
synchronisé comme les autres (régression du 24/12/2026, socle 2.52.1 :
badge resté à 2.52.0, aucun outil ne le contrôlant — porté de HUB_base).

Le badge (shields.io, en tête du README) est réécrit par `sync_readme_badge`
(appelée par `main` : modes sync et --check) et lu par
`read_readme_badge_version`. Un README sans badge n'est pas une incohérence
(convention des dérivés facultatifs) — mais la sortie le signale.
"""
import importlib.util
import sys
from pathlib import Path

import pytest

SOCLE_ROOT = Path(__file__).resolve().parents[1]


def _load_sync_version():
    """Charge scripts/sync_version.py comme module (aucun effet de bord :
    main() n'est appelé que sous `if __name__ == "__main__"`)."""
    spec = importlib.util.spec_from_file_location(
        "sync_version_socle", SOCLE_ROOT / "scripts" / "sync_version.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


sv = _load_sync_version()


BADGE = "![version](https://img.shields.io/badge/version-{}-blue)"
# Un README minimal : le badge de version, un AUTRE badge shields (qui ne
# doit jamais bouger), du texte où le numéro ne doit pas être réécrit.
README = (
    "# HUBsocle\n"
    "\n"
    + BADGE.format("2.52.0") + "\n"
    "\n"
    "![Statut](https://img.shields.io/badge/statut-2.52.0-blue)\n"
    "\n"
    "Socle applicatif. Voir la section 2.52.0 de la doc.\n"
)


def _derivats(monkeypatch, tmp_path, version, readme_badge):
    """VERSION + tous les dérivés du socle au même numéro, sauf le badge."""
    (tmp_path / "VERSION").write_text(version + "\n", encoding="utf-8")
    (tmp_path / "__version.py").write_text(
        f'__version__ = "{version}"\n', encoding="utf-8")
    (tmp_path / "package.json").write_text(
        f'{{\n  "name": "socle-frontend",\n  "version": "{version}",\n'
        f'  "private": true\n}}\n',
        encoding="utf-8")
    (tmp_path / "README.md").write_text(
        README.replace(BADGE.format("2.52.0"), BADGE.format(readme_badge)),
        encoding="utf-8")
    for attr, name in (("VERSION_FILE", "VERSION"),
                       ("PY_VERSION_FILE", "__version.py"),
                       ("PKG_JSON_FILE", "package.json"),
                       ("README_FILE", "README.md")):
        monkeypatch.setattr(sv, attr, tmp_path / name)


@pytest.fixture
def readme(monkeypatch, tmp_path):
    """README.md redirigé vers tmp_path (jamais le fichier du dépôt)."""
    path = tmp_path / "README.md"
    path.write_text(README, encoding="utf-8")
    monkeypatch.setattr(sv, "README_FILE", path)
    return path


def test_read_readme_badge_version(readme):
    assert sv.read_readme_badge_version() == "2.52.0"


def test_badge_absent_du_readme(monkeypatch, tmp_path, capsys):
    path = tmp_path / "README.md"
    path.write_text("# HUBsocle\n\nPas de badge ici.\n", encoding="utf-8")
    monkeypatch.setattr(sv, "README_FILE", path)
    assert sv.read_readme_badge_version() is None
    # Sans badge : rien à réécrire, pas d'échec (convention des dérivés
    # facultatifs) — mais la sortie le dit, et le fichier n'est pas touché.
    assert sv.sync_readme_badge("2.52.2") == (False, None)
    assert "introuvable" in capsys.readouterr().out
    assert path.read_text(encoding="utf-8") == "# HUBsocle\n\nPas de badge ici.\n"


def test_sync_readme_badge_ne_reecrit_que_le_badge(readme):
    dirty, new = sv.sync_readme_badge("2.52.2")
    assert dirty is True
    assert new is not None
    # Seul le badge de version porte la version : l'autre badge shields et
    # le texte sont intacts.
    assert new == README.replace(BADGE.format("2.52.0"), BADGE.format("2.52.2"))
    # Idempotent (déjà à jour) : fonction pure — on écrit d'abord le contenu
    # réécrit (c'est main() qui persiste), puis le badge est stable.
    readme.write_text(new, encoding="utf-8")
    assert sv.sync_readme_badge("2.52.2") == (False, new)


def test_check_sort_1_si_badge_en_derive(monkeypatch, tmp_path, capsys):
    """Badge README ≠ VERSION → --check échoue (exit 1) et le nomme."""
    _derivats(monkeypatch, tmp_path, "2.52.2", readme_badge="2.52.0")
    monkeypatch.setattr(sys, "argv", ["sync_version.py", "--check"])
    with pytest.raises(SystemExit) as excinfo:
        sv.main()
    assert excinfo.value.code == 1
    assert f"README.md (badge) -> 2.52.2" in capsys.readouterr().err


def test_sync_reecrit_le_badge(monkeypatch, tmp_path, capsys):
    """Mode sync (comme le bump, qui passe par le même chemin) réécrit le
    badge avec les autres dérivés."""
    _derivats(monkeypatch, tmp_path, "2.52.2", readme_badge="2.52.0")
    monkeypatch.setattr(sys, "argv", ["sync_version.py"])
    sv.main()
    content = (tmp_path / "README.md").read_text(encoding="utf-8")
    assert BADGE.format("2.52.2") in content
    assert BADGE.format("2.52.0") not in content
    assert (tmp_path / "__version.py").read_text(
        encoding="utf-8") == '__version__ = "2.52.2"\n'
    assert '"version": "2.52.2"' in (tmp_path / "package.json").read_text(
        encoding="utf-8")
    assert f"README.md (badge) -> 2.52.2" in capsys.readouterr().out


def test_check_passe_badge_synchronise(monkeypatch, tmp_path):
    _derivats(monkeypatch, tmp_path, "2.52.2", readme_badge="2.52.2")
    monkeypatch.setattr(sys, "argv", ["sync_version.py", "--check"])
    sv.main()  # sans SystemExit : tout est cohérent


def test_badge_du_readme_du_depot_egale_version():
    """Le dépôt lui-même : le badge du README vaut VERSION (le contrôle que
    `python3 scripts/sync_version.py --check` oppose désormais à chaque
    release)."""
    assert sv.read_readme_badge_version() == sv.read_version()
