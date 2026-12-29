"""Corbeille : ce qui est supprimé (projet, bloc avec tout son contenu, entrée de journal, tâche, fichier) est d'abord
copié dans la table trash (lignes en JSON), puis supprimé de la base comme avant. Les vues n'ont donc rien à filtrer.

- Les fichiers joints restent sur le disque (data/files/<id bloc>/) jusqu'à la purge.
- Restaurer recrée les lignes avec de nouveaux numéros (un numéro libéré peut avoir été réutilisé entre-temps),
  et déplace les fichiers dans le dossier du nouveau bloc.
- Purge automatique au bout de RETENTION_DAYS jours, ou à la demande (élément par élément, ou toute la corbeille).
"""
import json
import os
import shutil

import db

RETENTION_DAYS = 30
KINDS = {"project", "block", "note", "task", "attachment"}


class TrashError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def _rows(conn, sql, args=()):
    return [dict(r) for r in conn.execute(sql, args).fetchall()]


def _in(ids):
    return ",".join("?" * len(ids))


def _subtree(conn, block_ids):
    """Blocs, journal, tâches et fichiers d'un ensemble de blocs (parents avant enfants)."""
    if not block_ids:
        return {"blocks": [], "notes": [], "tasks": [], "attachments": []}
    q = _in(block_ids)
    blocks = {b["id"]: b for b in _rows(conn, f"SELECT * FROM blocks WHERE id IN ({q})", block_ids)}
    ordered = [blocks[i] for i in block_ids if i in blocks]
    return {
        "blocks": ordered,
        "notes": _rows(conn, f"SELECT * FROM notes WHERE block_id IN ({q}) ORDER BY id", block_ids),
        "tasks": _rows(conn, f"SELECT * FROM tasks WHERE block_id IN ({q}) ORDER BY id", block_ids),
        "attachments": _rows(conn, f"SELECT * FROM attachments WHERE block_id IN ({q}) ORDER BY id", block_ids),
    }


def _descendants(conn, block_id):
    return [r[0] for r in conn.execute(
        "WITH RECURSIVE t(id) AS (SELECT ?1 UNION ALL SELECT b.id FROM blocks b JOIN t ON b.parent_id = t.id)"
        " SELECT id FROM t", (block_id,))]


def _project_name(conn, pid):
    r = conn.execute("SELECT name FROM project WHERE id=?", (pid,)).fetchone()
    return r[0] if r else ""


def _block_context(conn, block_id):
    """« Projet › Bloc parent › … » pour situer un élément dans la corbeille."""
    path = []
    bid, pid = block_id, None
    while bid is not None:
        r = conn.execute("SELECT title, parent_id, project_id FROM blocks WHERE id=?", (bid,)).fetchone()
        if not r:
            break
        path.insert(0, r[0])
        bid, pid = r[1], r[2]
    return " › ".join([_project_name(conn, pid)] + path) if pid else " › ".join(path)


def _put(conn, kind, label, context, project_id, data):
    return conn.execute("INSERT INTO trash(kind, label, context, project_id, data) VALUES(?,?,?,?,?)",
                        (kind, label, context, project_id, json.dumps(data, ensure_ascii=False))).lastrowid


# ---------- mise à la corbeille (à appeler juste avant la suppression) ----------

def put_project(conn, pid):
    p = dict(conn.execute("SELECT * FROM project WHERE id=?", (pid,)).fetchone())
    ids = []
    for (rid,) in conn.execute("SELECT id FROM blocks WHERE project_id=? AND parent_id IS NULL ORDER BY id", (pid,)).fetchall():
        ids += _descendants(conn, rid)
    # blocs orphelins éventuels (ne devrait pas arriver) : gardés aussi
    ids += [r[0] for r in conn.execute("SELECT id FROM blocks WHERE project_id=?", (pid,)) if r[0] not in ids]
    data = {"project": p, **_subtree(conn, ids)}
    return _put(conn, "project", p["name"], "Projet", pid, data)


def put_block(conn, bid):
    b = conn.execute("SELECT title, parent_id, project_id FROM blocks WHERE id=?", (bid,)).fetchone()
    ctx = _block_context(conn, b[1]) if b[1] is not None else _project_name(conn, b[2])
    return _put(conn, "block", b[0], ctx, b[2], _subtree(conn, _descendants(conn, bid)))


def put_note(conn, nid):
    n = dict(conn.execute("SELECT * FROM notes WHERE id=?", (nid,)).fetchone())
    relink = [r[0] for r in conn.execute("SELECT id FROM attachments WHERE note_id=?", (nid,))]
    pid = conn.execute("SELECT project_id FROM blocks WHERE id=?", (n["block_id"],)).fetchone()[0]
    d = n["date"].split("-")
    return _put(conn, "note", f"Entrée de journal du {d[2]}/{d[1]}/{d[0]}", _block_context(conn, n["block_id"]), pid,
                {"notes": [n], "relink": relink})


def put_task(conn, tid):
    t = dict(conn.execute("SELECT * FROM tasks WHERE id=?", (tid,)).fetchone())
    pid = conn.execute("SELECT project_id FROM blocks WHERE id=?", (t["block_id"],)).fetchone()[0]
    return _put(conn, "task", t["label"], _block_context(conn, t["block_id"]), pid, {"tasks": [t]})


def put_attachment(conn, aid):
    a = dict(conn.execute("SELECT * FROM attachments WHERE id=?", (aid,)).fetchone())
    pid = conn.execute("SELECT project_id FROM blocks WHERE id=?", (a["block_id"],)).fetchone()[0]
    return _put(conn, "attachment", a["original_name"], _block_context(conn, a["block_id"]), pid, {"attachments": [a]})


# ---------- liste ----------

def summary(data):
    """Ce que contient un élément de la corbeille (blocs, tâches, entrées, fichiers)."""
    return {k: len(data.get(k) or []) for k in ("blocks", "tasks", "notes", "attachments")}


def listing(conn):
    purge_expired(conn)
    out = []
    for r in _rows(conn, "SELECT *, date(deleted_at, ?) AS purge_on FROM trash ORDER BY deleted_at DESC, id DESC",
                   (f"+{RETENTION_DAYS} days",)):
        data = json.loads(r.pop("data"))
        r["counts"] = summary(data)
        r["size"] = sum(a.get("size") or 0 for a in data.get("attachments") or [])
        out.append(r)
    return out


# ---------- restauration ----------

def _cols(conn, table):
    return {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}


def _insert(conn, table, row, cols):
    """Insère une ligne de l'instantané avec un nouveau numéro. Les colonnes disparues du schéma sont ignorées,
    les colonnes ajoutées depuis prennent leur valeur par défaut."""
    f = {k: v for k, v in row.items() if k != "id" and k in cols}
    return conn.execute(f"INSERT INTO {table}({', '.join(f)}) VALUES({_in(f)})", tuple(f.values())).lastrowid


def _exists(conn, table, id_):
    return id_ is not None and conn.execute(f"SELECT 1 FROM {table} WHERE id=?", (id_,)).fetchone() is not None


def _file(block_id, stored_name):
    """Chemin d'un fichier joint, contrôlé pour rester dans data/files/."""
    path = os.path.realpath(os.path.join(db.FILES_DIR, str(block_id), stored_name))
    if not path.startswith(os.path.realpath(db.FILES_DIR) + os.sep):
        raise TrashError(400, "Chemin invalide")
    return path


def restore(conn, tid):
    """Remet l'élément en place. Renvoie {kind, project_id, block_id, root_moved} ; refuse (409) si sa place n'existe plus."""
    entry = conn.execute("SELECT * FROM trash WHERE id=?", (tid,)).fetchone()
    if not entry:
        raise TrashError(404, "Élément introuvable dans la corbeille")
    entry = dict(entry)
    data = json.loads(entry["data"])
    bmap, nmap = {}, {}
    moves = []
    root_moved = False

    pid = None
    if data.get("project"):
        pid = _insert(conn, "project", data["project"], _cols(conn, "project"))

    blocks = data.get("blocks") or []
    if blocks:
        bcols = _cols(conn, "blocks")
        ids = {b["id"] for b in blocks}
        pending = list(blocks)
        while pending:  # parents d'abord
            ready = [b for b in pending if b["parent_id"] not in ids or b["parent_id"] in bmap]
            if not ready:
                ready = pending[:1]
            for b in ready:
                pending.remove(b)
                row = dict(b)
                if pid is not None:
                    row["project_id"] = pid
                elif not _exists(conn, "project", row["project_id"]):
                    raise TrashError(409, "Le projet de ce bloc n'existe plus. S'il est dans la corbeille, restaure-le d'abord.")
                if not _exists(conn, "block_types", row["type_id"]):
                    raise TrashError(409, f"Le type du bloc « {row['title']} » a été supprimé de la Bibliothèque : recrée un type, puis réessaie.")
                if row["parent_id"] in bmap:
                    row["parent_id"] = bmap[row["parent_id"]]
                elif row["parent_id"] is not None:
                    par = conn.execute("SELECT project_id FROM blocks WHERE id=?", (row["parent_id"],)).fetchone()
                    if not par or par[0] != row["project_id"]:
                        # le bloc qui le rangeait a disparu : il revient à la racine de son projet
                        row["parent_id"] = None
                        row["detached"] = 0
                        root_moved = True
                bmap[b["id"]] = _insert(conn, "blocks", row, bcols)

    def block_of(old):
        if old in bmap:
            return bmap[old]
        if _exists(conn, "blocks", old):
            return old
        raise TrashError(409, "Le bloc qui contenait cet élément n'existe plus. S'il est dans la corbeille, restaure-le d'abord.")

    ncols = _cols(conn, "notes")
    for n in data.get("notes") or []:
        nmap[n["id"]] = _insert(conn, "notes", {**n, "block_id": block_of(n["block_id"])}, ncols)
    tcols = _cols(conn, "tasks")
    for t in data.get("tasks") or []:
        _insert(conn, "tasks", {**t, "block_id": block_of(t["block_id"])}, tcols)
    acols = _cols(conn, "attachments")
    for a in data.get("attachments") or []:
        nb = block_of(a["block_id"])
        note = nmap.get(a["note_id"]) or (a["note_id"] if _exists(conn, "notes", a["note_id"]) else None)
        _insert(conn, "attachments", {**a, "block_id": nb, "note_id": note}, acols)
        if nb != a["block_id"]:
            moves.append((_file(a["block_id"], a["stored_name"]), _file(nb, a["stored_name"])))
    # entrée de journal : ses fichiers joints (restés dans la liste des fichiers) lui sont rattachés de nouveau
    relink = data.get("relink") or []
    if relink and nmap:
        new_note = next(iter(nmap.values()))
        conn.execute(f"UPDATE attachments SET note_id=? WHERE note_id IS NULL AND id IN ({_in(relink)})", (new_note, *relink))

    conn.execute("DELETE FROM trash WHERE id=?", (tid,))
    db.extend_parents(conn)
    db.sync_status(conn)
    # fichiers déplacés en dernier : une erreur plus haut ne laisse rien à moitié fait sur le disque
    for src, dst in moves:
        if os.path.exists(src):
            os.makedirs(os.path.dirname(dst), exist_ok=True)
            shutil.move(src, dst)
            _rmdir_if_empty(os.path.dirname(src))
    top = blocks[0]["id"] if blocks else (data.get("notes") or data.get("tasks") or data.get("attachments") or [{}])[0].get("block_id")
    top_block = bmap.get(top, top)
    project_id = pid or (conn.execute("SELECT project_id FROM blocks WHERE id=?", (top_block,)).fetchone() or [None])[0]
    return {"kind": entry["kind"], "label": entry["label"], "project_id": project_id, "block_id": top_block, "root_moved": root_moved}


# ---------- purge ----------

def _rmdir_if_empty(path):
    try:
        os.rmdir(path)
    except OSError:
        pass


def _purge_entry(conn, entry):
    data = json.loads(entry["data"])
    for a in data.get("attachments") or []:
        try:
            path = _file(a["block_id"], a["stored_name"])
        except TrashError:
            continue
        # le fichier n'est effacé que si aucune pièce jointe ne s'en sert (même nom dans le même dossier)
        used = conn.execute("SELECT 1 FROM attachments WHERE block_id=? AND stored_name=?", (a["block_id"], a["stored_name"])).fetchone()
        if not used:
            try:
                os.remove(path)
            except OSError:
                pass
            _rmdir_if_empty(os.path.dirname(path))
    conn.execute("DELETE FROM trash WHERE id=?", (entry["id"],))


def purge(conn, tid):
    entry = conn.execute("SELECT * FROM trash WHERE id=?", (tid,)).fetchone()
    if not entry:
        raise TrashError(404, "Élément introuvable dans la corbeille")
    _purge_entry(conn, dict(entry))


def purge_all(conn):
    entries = conn.execute("SELECT * FROM trash").fetchall()
    for e in entries:
        _purge_entry(conn, dict(e))
    return len(entries)


def purge_expired(conn):
    entries = conn.execute("SELECT * FROM trash WHERE deleted_at < datetime('now','localtime', ?)",
                           (f"-{RETENTION_DAYS} days",)).fetchall()
    for e in entries:
        _purge_entry(conn, dict(e))
    return len(entries)
