"""Sauvegardes automatiques de la base (data/app.db) dans data/sauvegardes/.

Une copie datée à chaque lancement (nommée « avant-migration-vN » quand le lancement va migrer la base),
une à la demande, une avant chaque restauration. On garde les KEEP plus récentes.
Seule la base est copiée : les fichiers joints (data/files/) ne le sont pas. Ils sont protégés par la corbeille,
qui ne les efface du disque qu'à la purge.
La copie passe par l'API de sauvegarde de SQLite, cohérente même en mode WAL et pendant que le serveur tourne.
"""
import datetime
import os
import re
import sqlite3

import db

KEEP = 10
RE_NAME = re.compile(r"^app-(\d{8})-(\d{6})-([a-z0-9-]+?)(?:-(\d+))?\.db$")
REASONS = {
    "lancement": "Au lancement",
    "manuelle": "Manuelle",
    "avant-restauration": "Avant une restauration",
}


class BackupError(Exception):
    pass


def folder():
    return os.path.join(db.DATA_DIR, "sauvegardes")


def reason_label(reason):
    m = re.match(r"^avant-migration-v(\d+)$", reason)
    if m:
        return f"Avant la mise à jour de la base (version {m.group(1)})"
    return REASONS.get(reason, reason)


def make(reason="manuelle", prune_after=True):
    """Copie la base dans data/sauvegardes/. Renvoie le nom du fichier, ou None s'il n'y a pas encore de base."""
    if not os.path.exists(db.DB_PATH):
        return None
    os.makedirs(folder(), exist_ok=True)
    stamp = datetime.datetime.now().strftime("%Y%m%d-%H%M%S")
    name = f"app-{stamp}-{reason}.db"
    n = 2
    while os.path.exists(os.path.join(folder(), name)):
        name = f"app-{stamp}-{reason}-{n}.db"
        n += 1
    src = sqlite3.connect(db.DB_PATH)
    dst = sqlite3.connect(os.path.join(folder(), name))
    try:
        src.backup(dst)
        # la copie hérite du mode WAL de la base : on la repasse en fichier unique (pas de -wal / -shm à côté)
        dst.execute("PRAGMA journal_mode = DELETE")
    finally:
        dst.close()
        src.close()
    if prune_after:
        prune()
    return name


def at_startup():
    """Sauvegarde du lancement, avant db.init() : elle garde la base telle qu'elle était avant une éventuelle migration."""
    version = db.schema_version()
    if version is None:
        return None
    return make(f"avant-migration-v{db.SCHEMA_VERSION}" if version < db.SCHEMA_VERSION else "lancement")


def listing():
    """Sauvegardes, de la plus récente à la plus ancienne."""
    if not os.path.isdir(folder()):
        return []
    out = []
    for name in os.listdir(folder()):
        m = RE_NAME.match(name)
        if not m:
            continue
        d, t, reason = m.group(1), m.group(2), m.group(3)
        out.append({
            "name": name,
            "date": f"{d[:4]}-{d[4:6]}-{d[6:]}",
            "time": f"{t[:2]}:{t[2:4]}",
            "reason": reason,
            "label": reason_label(reason),
            "size": os.path.getsize(os.path.join(folder(), name)),
            "sort": (d, t, int(m.group(4) or 1)),
        })
    out.sort(key=lambda b: b["sort"], reverse=True)
    for b in out:
        del b["sort"]
    return out


def prune():
    for b in listing()[KEEP:]:
        for suffix in ("", "-wal", "-shm"):
            try:
                os.remove(os.path.join(folder(), b["name"] + suffix))
            except OSError:
                pass


def path_of(name):
    """Chemin d'une sauvegarde existante (nom vérifié : pas de traversée de chemin)."""
    if not isinstance(name, str) or not RE_NAME.match(name):
        raise BackupError("Sauvegarde inconnue")
    path = os.path.join(folder(), name)
    if not os.path.isfile(path):
        raise BackupError("Sauvegarde introuvable")
    return path


def restore(name):
    """Remplace la base par une sauvegarde. Une sauvegarde de l'état actuel est faite avant.
    La sauvegarde restaurée est ensuite mise à niveau (migrations) si elle est plus ancienne que l'application.
    À appeler sans autre connexion ouverte sur la base (le serveur tient DB_LOCK)."""
    path = path_of(name)
    src = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        try:
            row = src.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
            src.execute("SELECT COUNT(*) FROM project").fetchone()
        except sqlite3.Error:
            raise BackupError("Ce fichier n'est pas une sauvegarde valide de l'application.")
        version = int(row[0]) if row else 0
        if version > db.SCHEMA_VERSION:
            raise BackupError("Cette sauvegarde vient d'une version plus récente de l'application : restauration impossible.")
        before = make("avant-restauration", prune_after=False)
        dst = sqlite3.connect(db.DB_PATH)
        try:
            src.backup(dst)
        finally:
            dst.close()
    finally:
        src.close()
    db.init()  # migrations éventuelles
    prune()
    return before
