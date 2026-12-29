"""Serveur local de l'application Project Planner.

Bibliothèque standard Python uniquement (aucune dépendance à installer).
Écoute uniquement sur 127.0.0.1 : l'application n'est pas joignable depuis le réseau.

Usage : python app/server.py [--port 8765] [--no-browser]
"""
import json
import mimetypes
import os
import re
import shutil
import sys
import threading
import urllib.parse
import urllib.request
import uuid
import webbrowser
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
import backup  # noqa: E402
import db  # noqa: E402
import plan  # noqa: E402
import search  # noqa: E402
import trash  # noqa: E402

APP_NAME = "retro-planning"  # identifiant technique (détection de double lancement), gardé malgré le renommage
HOST = "127.0.0.1"
DEFAULT_PORT = 8765
STATIC_DIR = os.path.join(db.ROOT, "static")
MAX_UPLOAD = 2 * 1024 * 1024 * 1024  # 2 Go

RE_DATE = re.compile(r"^\d{4}-\d{2}-\d{2}$")
RE_TIME = re.compile(r"^\d{2}:\d{2}$")
RE_COLOR = re.compile(r"^#[0-9A-Fa-f]{6}$")
STATUSES = {"a_faire", "en_cours", "valide", "echoue"}
PRIORITIES = {"haute", "normale", "basse"}
UNITS = {"days", "hours", "weeks", "months"}

# Politique de sécurité de la page : rien d'externe, aucun script écrit dans le HTML (ex. contenu collé dans le journal).
CSP = ("default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:;"
       " font-src 'self' data:; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'self'")

# Fichiers que Windows exécute (programmes, scripts, raccourcis, images disque) : jamais ouverts par l'application.
EXECUTABLE = set("""
    exe com scr pif bat cmd ps1 ps1xml ps2 psm1 psd1 psc1 vb vbs vbe js jse ws wsf wsh wsc sct hta
    msi msp mst msix msixbundle appx appxbundle appinstaller application appref-ms gadget cpl msc dll ocx sys drv
    lnk url website scf inf ins isp reg rgs job jar jnlp py pyw pyc pyz pyzw rb pl sh
    settingcontent-ms library-ms search-ms searchconnector-ms theme themepack deskthemepack diagcab chm hlp
    xll wll iso img vhd vhdx rdp
""".split())


def is_executable(name):
    """Windows ignore les points et espaces en fin de nom (« x.bat. » est créé « x.bat ») : on les retire d'abord."""
    return os.path.splitext(name.rstrip(". "))[1].lstrip(".").strip().lower() in EXECUTABLE


def mark_untrusted(path):
    """Pose le marqueur Windows « vient d'Internet » : le navigateur ne dit pas d'où vient un fichier chargé, et la copie
    perd le marqueur d'origine. Office l'ouvre alors en mode protégé. Sans effet sur un disque non NTFS."""
    if os.name != "nt":
        return
    try:
        with open(path + ":Zone.Identifier", "w", encoding="ascii", newline="") as f:
            f.write("[ZoneTransfer]\r\nZoneId=3\r\n")
    except OSError:
        pass


class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


# ---------- validation ----------

def v_str(d, key, required=False, max_len=5000, default=None):
    if key not in d or d[key] is None:
        if required:
            raise ApiError(400, f"Champ requis : {key}")
        return default
    val = d[key]
    if not isinstance(val, str):
        raise ApiError(400, f"Texte attendu : {key}")
    val = val.strip() if max_len < 100000 else val
    if required and not val:
        raise ApiError(400, f"Champ vide : {key}")
    if len(val) > max_len:
        raise ApiError(400, f"Trop long : {key}")
    return val


def v_date(d, key, required=False):
    val = v_str(d, key, required)
    if val in (None, ""):
        if required:
            raise ApiError(400, f"Date requise : {key}")
        return None
    if not RE_DATE.match(val):
        raise ApiError(400, f"Date invalide : {key}")
    return val


def v_time(d, key):
    val = v_str(d, key)
    if val in (None, ""):
        return None
    if not RE_TIME.match(val):
        raise ApiError(400, f"Heure invalide : {key}")
    return val


def v_int(d, key, required=False, default=None):
    if key not in d or d[key] is None:
        if required:
            raise ApiError(400, f"Nombre requis : {key}")
        return default
    try:
        return int(d[key])
    except (TypeError, ValueError):
        raise ApiError(400, f"Nombre invalide : {key}")


def v_enum(d, key, allowed, default=None):
    val = d.get(key, default)
    if val is None:
        return default
    if val not in allowed:
        raise ApiError(400, f"Valeur invalide : {key}")
    return val


def rows(cur):
    return [dict(r) for r in cur.fetchall()]


def one(conn, sql, args=()):
    r = conn.execute(sql, args).fetchone()
    return dict(r) if r else None


def need(conn, table, id_):
    r = one(conn, f"SELECT * FROM {table} WHERE id=?", (id_,))
    if not r:
        raise ApiError(404, "Élément introuvable")
    return r


def descendants(conn, block_id, include_self=True):
    ids = [r[0] for r in conn.execute(
        "WITH RECURSIVE t(id) AS (SELECT ?1 UNION ALL SELECT b.id FROM blocks b JOIN t ON b.parent_id = t.id)"
        " SELECT id FROM t", (block_id,))]
    return ids if include_self else [i for i in ids if i != block_id]


# ---------- handlers ----------

def project_fields(body, partial):
    f = {}
    if not partial or "name" in body:
        f["name"] = v_str(body, "name", required=True, max_len=200)
    if "description" in body:
        f["description"] = v_str(body, "description", default="", max_len=20000)
    if "start_date" in body:
        f["start_date"] = v_date(body, "start_date")
    if "deadline" in body:
        f["deadline"] = v_date(body, "deadline")
    if "color" in body:
        c = v_str(body, "color", required=True)
        if not RE_COLOR.match(c):
            raise ApiError(400, "Couleur invalide")
        f["color"] = c.upper()
    return f


def list_projects(conn, m, q, body):
    return rows(conn.execute("SELECT * FROM project ORDER BY created_at, id"))


def check_project_dates(start, deadline):
    if start and deadline and deadline < start:
        raise ApiError(400, "L'échéance doit être après la date de début.")


def create_project(conn, m, q, body):
    """Crée un projet. Avec template_id, ses blocs principaux sont placés entre start_date et deadline (app/plan.py),
    dans la même transaction : si le placement est impossible, rien n'est créé."""
    f = project_fields(body, partial=False)
    check_project_dates(f.get("start_date"), f.get("deadline"))
    tpl = v_int(body, "template_id")
    placed = None
    if tpl is not None:
        if not f.get("start_date") or not f.get("deadline"):
            raise ApiError(400, "Avec un template, la date de début et l'échéance sont obligatoires.")
        placed = plan_template(conn, tpl, f["start_date"], f["deadline"])["blocks"]
    f.setdefault("color", db.next_project_color(conn))
    cur = conn.execute(f"INSERT INTO project({', '.join(f)}) VALUES({','.join('?' * len(f))})", tuple(f.values()))
    pid = cur.lastrowid
    late = []
    for i, b in enumerate(placed or []):
        bid = conn.execute(
            "INSERT INTO blocks(project_id, type_id, title, start_date, end_date, start_time, end_time, status, sort)"
            " VALUES(?,?,?,?,?,?,?,'a_faire',?)",
            (pid, b["type_id"], b["title"], b["start_date"], b["end_date"], b["start_time"], b["end_time"], i)).lastrowid
        late += [f"{b['title']} : {x}" for x in add_type_tasks(conn, bid, b["type_id"])]
    if placed:
        db.sync_status(conn)
    out = need(conn, "project", pid)
    out["created_blocks"] = len(placed or [])
    out["late_points"] = late
    return out


def update_project(conn, m, q, body):
    pid = int(m.group(1))
    cur = need(conn, "project", pid)
    f = project_fields(body, partial=True)
    check_project_dates(f.get("start_date", cur["start_date"]), f.get("deadline", cur["deadline"]))
    if f:
        conn.execute(f"UPDATE project SET {', '.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), pid))
    return need(conn, "project", pid)


def delete_project(conn, m, q, body):
    """Met le projet à la corbeille avec tous ses blocs (journal, tâches, fichiers compris).
    Les fichiers restent sur le disque jusqu'à la purge de la corbeille."""
    pid = int(m.group(1))
    need(conn, "project", pid)
    n = conn.execute("SELECT COUNT(*) FROM blocks WHERE project_id=?", (pid,)).fetchone()[0]
    tid = trash.put_project(conn, pid)
    conn.execute("DELETE FROM project WHERE id=?", (pid,))
    return {"ok": True, "deleted_blocks": n, "trash_id": tid}


def type_fields(body, partial):
    f = {}
    if not partial or "name" in body:
        f["name"] = v_str(body, "name", required=True, max_len=100)
    if not partial or "color" in body:
        c = v_str(body, "color", required=True)
        if not RE_COLOR.match(c):
            raise ApiError(400, "Couleur invalide")
        f["color"] = c
    if "icon" in body:
        f["icon"] = v_str(body, "icon", max_len=40) or "box"
    if "default_duration" in body:
        dur = v_int(body, "default_duration", default=1)
        f["default_duration"] = max(1, min(dur, 3650))
    if "duration_unit" in body:
        f["duration_unit"] = v_enum(body, "duration_unit", UNITS, "days")
    if "timed" in body:
        f["timed"] = 1 if body.get("timed") else 0
    if "is_sub" in body:
        f["is_sub"] = 1 if body.get("is_sub") else 0
    if "detached" in body:
        f["detached"] = 1 if body.get("detached") else 0
    return f


def type_task_items(body):
    """Tâches proposées d'un type : [{label, offset, unit}] (offset vide = tâche sans date, sinon point de contrôle
    daté depuis le début du bloc). Ancien format accepté : task_template, une tâche sans date par ligne. None : inchangé."""
    if "tasks" in body:
        items = body.get("tasks")
        if not isinstance(items, list):
            raise ApiError(400, "Liste de tâches proposées invalide")
    elif "task_template" in body:
        items = [{"label": x} for x in (v_str(body, "task_template", default="", max_len=5000) or "").splitlines()]
    else:
        return None
    if len(items) > 100:
        raise ApiError(400, "Trop de tâches proposées (100 au plus).")
    out = []
    for it in items:
        if not isinstance(it, dict):
            raise ApiError(400, "Tâche proposée invalide")
        label = v_str(it, "label", max_len=500)
        if not label:
            continue
        off = v_int(it, "offset")
        if off is None:
            out.append((label, None, None))
            continue
        if not 0 <= off <= 3650:
            raise ApiError(400, f"Décalage invalide pour « {label} » : entre 0 et 3650.")
        out.append((label, off, v_enum(it, "unit", plan.POINT_UNITS, "cal")))
    return out


def save_type_tasks(conn, tid, items):
    if items is None:
        return
    conn.execute("DELETE FROM type_tasks WHERE type_id=?", (tid,))
    for k, (label, off, unit) in enumerate(items):
        conn.execute("INSERT INTO type_tasks(type_id, label, point_offset, point_unit, sort) VALUES(?,?,?,?,?)",
                     (tid, label, off, unit, k))


def type_tasks_of(conn, tid):
    return [{"label": r[0], "offset": r[1], "unit": r[2]} for r in conn.execute(
        "SELECT label, point_offset, point_unit FROM type_tasks WHERE type_id=? ORDER BY sort, id", (tid,))]


def with_tasks(conn, t):
    t.pop("task_template", None)  # ancien format, plus lu
    t["tasks"] = type_tasks_of(conn, t["id"])
    return t


def list_types(conn, m, q, body):
    return [with_tasks(conn, t) for t in rows(conn.execute(
        "SELECT t.*, (SELECT COUNT(*) FROM blocks b WHERE b.type_id=t.id) AS uses,"
        " (SELECT COUNT(DISTINCT i.template_id) FROM template_items i WHERE i.type_id=t.id) AS tpl_uses"
        " FROM block_types t ORDER BY sort, id"))]


def create_type(conn, m, q, body):
    f = type_fields(body, partial=False)
    items = type_task_items(body)
    f["sort"] = conn.execute("SELECT COALESCE(MAX(sort),0)+1 FROM block_types").fetchone()[0]
    cols = ", ".join(f)
    cur = conn.execute(f"INSERT INTO block_types({cols}) VALUES({','.join('?' * len(f))})", tuple(f.values()))
    save_type_tasks(conn, cur.lastrowid, items)
    return with_tasks(conn, need(conn, "block_types", cur.lastrowid))


def update_type(conn, m, q, body):
    tid = int(m.group(1))
    need(conn, "block_types", tid)
    f = type_fields(body, partial=True)
    items = type_task_items(body)
    if f:
        conn.execute(f"UPDATE block_types SET {', '.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), tid))
    save_type_tasks(conn, tid, items)
    return with_tasks(conn, need(conn, "block_types", tid))


def delete_type(conn, m, q, body):
    tid = int(m.group(1))
    need(conn, "block_types", tid)
    used = conn.execute("SELECT COUNT(*) FROM blocks WHERE type_id=?", (tid,)).fetchone()[0]
    if used:
        raise ApiError(409, f"Ce type est utilisé par {used} bloc(s) : suppression impossible.")
    used = conn.execute("SELECT COUNT(DISTINCT template_id) FROM template_items WHERE type_id=?", (tid,)).fetchone()[0]
    if used:
        raise ApiError(409, f"Ce type est utilisé dans {used} template(s) : suppression impossible.")
    conn.execute("DELETE FROM block_types WHERE id=?", (tid,))
    return {"ok": True}


# ---------- templates de projet ----------

def template_items(body, conn):
    """Valide la liste ordonnée des blocs d'un template."""
    items = body.get("items")
    if not isinstance(items, list) or not items:
        raise ApiError(400, "Un template contient au moins un bloc.")
    if len(items) > 200:
        raise ApiError(400, "Trop de blocs dans le template (200 au plus).")
    out = []
    for k, it in enumerate(items):
        if not isinstance(it, dict):
            raise ApiError(400, "Bloc de template invalide")
        tid = v_int(it, "type_id", required=True)
        t = one(conn, "SELECT name FROM block_types WHERE id=?", (tid,))
        if not t:
            raise ApiError(400, f"Type de bloc introuvable (bloc {k + 1} du template)")
        mode = v_enum(it, "mode", plan.MODES, "fixed")
        row = {
            "type_id": tid,
            "title": v_str(it, "title", max_len=300) or t["name"],
            "mode": mode,
            "duration": max(1, min(v_int(it, "duration", default=1), 3650)),
            "duration_unit": v_enum(it, "duration_unit", UNITS, "days"),
            "min_days": None,
            "link": "after" if k == 0 else v_enum(it, "link", plan.LINKS, "after"),
            "sort": k,
        }
        if mode == "variable":
            mn = v_int(it, "min_days")
            row["min_days"] = max(1, min(mn, 3650)) if mn else None
        out.append(row)
    return out


def template_with_items(conn, tid):
    t = need(conn, "templates", tid)
    t["items"] = rows(conn.execute("SELECT * FROM template_items WHERE template_id=? ORDER BY sort, id", (tid,)))
    return t


def list_templates(conn, m, q, body):
    return [template_with_items(conn, r["id"]) for r in rows(conn.execute("SELECT id FROM templates ORDER BY name COLLATE NOCASE, id"))]


def save_template_items(conn, tid, items):
    conn.execute("DELETE FROM template_items WHERE template_id=?", (tid,))
    for it in items:
        conn.execute(f"INSERT INTO template_items(template_id, {', '.join(it)}) VALUES(?, {','.join('?' * len(it))})",
                     (tid, *it.values()))


def create_template(conn, m, q, body):
    name = v_str(body, "name", required=True, max_len=200)
    desc = v_str(body, "description", default="", max_len=20000)
    items = template_items(body, conn)
    tid = conn.execute("INSERT INTO templates(name, description) VALUES(?,?)", (name, desc)).lastrowid
    save_template_items(conn, tid, items)
    return template_with_items(conn, tid)


def update_template(conn, m, q, body):
    tid = int(m.group(1))
    need(conn, "templates", tid)
    f = {}
    if "name" in body:
        f["name"] = v_str(body, "name", required=True, max_len=200)
    if "description" in body:
        f["description"] = v_str(body, "description", default="", max_len=20000)
    if f:
        conn.execute(f"UPDATE templates SET {', '.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), tid))
    if "items" in body:
        save_template_items(conn, tid, template_items(body, conn))
    return template_with_items(conn, tid)


def delete_template(conn, m, q, body):
    """Supprime le template. Les projets déjà créés avec lui ne changent pas."""
    tid = int(m.group(1))
    need(conn, "templates", tid)
    conn.execute("DELETE FROM templates WHERE id=?", (tid,))
    return {"ok": True}


def plan_template(conn, tid, start, deadline):
    t = template_with_items(conn, tid)
    types = {r["id"]: r for r in rows(conn.execute("SELECT id, timed FROM block_types"))}
    try:
        return plan.compute(t["items"], types, start, deadline)
    except plan.PlanError as e:
        raise ApiError(400, str(e))


def preview_template(conn, m, q, body):
    """Aperçu du placement, sans rien créer. Accepte des blocs non enregistrés (items) pour l'éditeur."""
    start = v_date(body, "start_date", required=True)
    deadline = v_date(body, "deadline", required=True)
    tid = int(m.group(1)) if m.group(1) else None
    if "items" in body:
        items = template_items(body, conn)
        types = {r["id"]: r for r in rows(conn.execute("SELECT id, timed FROM block_types"))}
        try:
            return plan.compute(items, types, start, deadline)
        except plan.PlanError as e:
            raise ApiError(400, str(e))
    if tid is None:
        raise ApiError(400, "Template requis")
    return plan_template(conn, tid, start, deadline)


def list_blocks(conn, m, q, body):
    """Blocs de tous les projets, ou d'un seul avec ?project_id=N."""
    where, args = "", ()
    if "project_id" in q:
        where, args = " WHERE b.project_id=?", (v_int({"p": q["project_id"][0]}, "p"),)
    return rows(conn.execute(
        "SELECT b.*,"
        " (SELECT COUNT(*) FROM tasks t WHERE t.block_id=b.id) AS task_total,"
        " (SELECT COUNT(*) FROM tasks t WHERE t.block_id=b.id AND t.done=1) AS task_done,"
        " (SELECT COUNT(*) FROM attachments a WHERE a.block_id=b.id) AS file_count,"
        " (SELECT COUNT(*) FROM notes n WHERE n.block_id=b.id) AS note_count"
        f" FROM blocks b{where} ORDER BY b.sort, b.start_date, b.id", args))


def block_fields(conn, body, partial):
    f = {}
    if not partial or "title" in body:
        f["title"] = v_str(body, "title", required=True, max_len=300)
    if not partial or "type_id" in body:
        tid = v_int(body, "type_id", required=True)
        need(conn, "block_types", tid)
        f["type_id"] = tid
    if not partial or "start_date" in body:
        f["start_date"] = v_date(body, "start_date", required=True)
    if not partial or "end_date" in body:
        f["end_date"] = v_date(body, "end_date", required=True)
    if "description" in body:
        f["description"] = v_str(body, "description", default="", max_len=20000)
    if "start_time" in body:
        f["start_time"] = v_time(body, "start_time")
    if "end_time" in body:
        f["end_time"] = v_time(body, "end_time")
    if "status" in body:
        f["status"] = v_enum(body, "status", STATUSES, "a_faire")
    if "detached" in body:
        f["detached"] = 1 if body.get("detached") else 0
    if "sort" in body:
        f["sort"] = v_int(body, "sort", default=0)
    return f


def check_dates(conn, f, block_id=None):
    s = f.get("start_date")
    e = f.get("end_date")
    if block_id is not None and (s is None or e is None):
        cur = need(conn, "blocks", block_id)
        s = s or cur["start_date"]
        e = e or cur["end_date"]
    if s and e and e < s:
        raise ApiError(400, "La date de fin est avant la date de début.")
    if block_id is not None and s and e and ("start_date" in f or "end_date" in f):
        # un parent peut être redimensionné, mais pas en dessous de la période occupée par ses sous-blocs
        # (sauf ceux qui n'étendent pas leur parent : ils peuvent déborder)
        ids = attached_descendants(conn, block_id)
        if ids:
            r = conn.execute(f"SELECT MIN(start_date), MAX(end_date) FROM blocks WHERE id IN ({','.join('?' * len(ids))})",
                             ids).fetchone()
            if s > r[0] or e < r[1]:
                raise ApiError(400, f"Les dates doivent englober les sous-blocs (du {fr_date(r[0])} au {fr_date(r[1])}).")


def attached_descendants(conn, block_id):
    """Sous-blocs qui doivent tenir dans la période du bloc : tous ses descendants, sauf les détachés et leur contenu."""
    return [r[0] for r in conn.execute(
        "WITH RECURSIVE t(id) AS (SELECT ?1 UNION ALL SELECT b.id FROM blocks b JOIN t ON b.parent_id = t.id WHERE b.detached = 0)"
        " SELECT id FROM t WHERE id <> ?1", (block_id,))]


def fr_date(iso):
    y, m, d = iso.split("-")
    return f"{d}/{m}/{y}"


def create_block(conn, m, q, body):
    f = block_fields(conn, body, partial=False)
    check_dates(conn, f)
    parent = v_int(body, "parent_id")
    pid = v_int(body, "project_id")
    if parent is not None:
        # un sous-bloc appartient toujours au projet de son parent
        ppid = need(conn, "blocks", parent)["project_id"]
        if pid is not None and pid != ppid:
            raise ApiError(400, "Le bloc parent appartient à un autre projet.")
        pid = ppid
    if pid is None:
        raise ApiError(400, "Champ requis : project_id")
    need(conn, "project", pid)
    f["parent_id"] = parent
    f["project_id"] = pid
    f.setdefault("status", "a_faire")  # les bases antérieures à la V7 gardent l'ancien défaut de colonne
    if parent is None:
        f["detached"] = 0  # un bloc racine n'a pas de parent à étendre
    elif "detached" not in f:
        # par défaut, l'option du type (Bibliothèque)
        f["detached"] = conn.execute("SELECT detached FROM block_types WHERE id=?", (f["type_id"],)).fetchone()[0]
    cur = conn.execute(f"INSERT INTO blocks({', '.join(f)}) VALUES({','.join('?' * len(f))})", tuple(f.values()))
    bid = cur.lastrowid
    late = add_type_tasks(conn, bid, f["type_id"]) if body.get("with_template", True) else []
    db.extend_parents(conn)
    db.sync_status(conn)
    out = need(conn, "blocks", bid)
    out["late_points"] = late
    return out


def add_type_tasks(conn, bid, type_id):
    """Crée dans le bloc les tâches proposées par son type (Bibliothèque). Un point de contrôle reçoit son échéance,
    calculée depuis le début du bloc (plan.point_date). Renvoie les libellés des points qui tombent après la fin du bloc :
    ils sont créés quand même, l'interface le signale."""
    b = need(conn, "blocks", bid)
    late = []
    for i, t in enumerate(type_tasks_of(conn, type_id)):
        due = plan.point_date_iso(b["start_date"], t["offset"], t["unit"]) if t["offset"] is not None else None
        conn.execute("INSERT INTO tasks(block_id, label, sort, due_date, point_offset, point_unit) VALUES(?,?,?,?,?,?)",
                     (bid, t["label"], i, due, t["offset"], t["unit"]))
        if due and due > b["end_date"]:
            late.append(t["label"])
    return late


def point_target(start_iso, task):
    return plan.point_date_iso(start_iso, task["point_offset"], task["point_unit"])


def recal_tasks(conn, bid):
    """Tâches d'un bloc à recaler sur son début actuel : points de contrôle ouverts (ni validés ni échoués), dont
    l'échéance n'a pas été retouchée à la main et ne tombe plus sur la date calculée."""
    b = need(conn, "blocks", bid)
    out = []
    for t in rows(conn.execute(
            "SELECT id, label, due_date, point_offset, point_unit FROM tasks WHERE block_id=? AND point_offset IS NOT NULL"
            " AND done=0 AND failed=0 AND due_manual=0 ORDER BY sort, id", (bid,))):
        new = point_target(b["start_date"], t)
        if new != t["due_date"]:
            out.append({"id": t["id"], "label": t["label"], "old": t["due_date"], "new": new, "late": new > b["end_date"]})
    return out


def starts(conn, project_id):
    return dict(conn.execute("SELECT id, start_date FROM blocks WHERE project_id=?", (project_id,)).fetchall())


def recal_proposals(conn, before):
    """Après un déplacement : pour chaque bloc dont le début a changé (lui, ses sous-blocs emmenés, un parent élargi),
    les échéances de points de contrôle à recaler. L'interface pose la question bloc par bloc (POST /api/blocks/{id}/recal)."""
    out = []
    for bid, s in before.items():
        b = one(conn, "SELECT id, title, start_date FROM blocks WHERE id=?", (bid,))
        if b and b["start_date"] != s:
            tasks = recal_tasks(conn, bid)
            if tasks:
                out.append({"block_id": bid, "title": b["title"], "old_start": s, "new_start": b["start_date"], "tasks": tasks})
    out.sort(key=lambda x: (x["new_start"], x["block_id"]))
    return out


def recal_block(conn, m, q, body):
    """Recale les points de contrôle ouverts et non retouchés d'un bloc sur son début actuel."""
    bid = int(m.group(1))
    tasks = recal_tasks(conn, bid)
    for t in tasks:
        conn.execute("UPDATE tasks SET due_date=? WHERE id=?", (t["new"], t["id"]))
    return {"ok": True, "updated": len(tasks), "late": [t["label"] for t in tasks if t["late"]]}


def check_status(conn, f, block_id):
    """Un bloc qui a des éléments à faire (tâches, sous-blocs) a un statut calculé : on refuse un statut qui contredit
    ses éléments. « Échoué » est toujours permis : c'est une décision de l'utilisateur."""
    if "status" not in f or f["status"] == "echoue":
        return
    closed, tot, _ = db.task_counts(conn).get(block_id, (0, 0, 0))
    if not tot:
        return
    if f["status"] == "valide" and closed < tot:
        n = tot - closed
        raise ApiError(400, f"Il reste {n} élément{'s' if n > 1 else ''} à faire (tâches ou sous-blocs) : le bloc passera en « Validé » quand tout sera validé ou échoué.")
    if f["status"] != "valide" and closed == tot:
        raise ApiError(400, "Tout est clos dans ce bloc (tâches et sous-blocs validés ou échoués), il est donc validé. Rouvre une tâche ou un sous-bloc pour le rouvrir, ou choisis « Échoué ».")


def update_block(conn, m, q, body):
    bid = int(m.group(1))
    before = starts(conn, need(conn, "blocks", bid)["project_id"])
    f = block_fields(conn, body, partial=True)
    check_dates(conn, f, bid)
    check_status(conn, f, bid)
    if "parent_id" in body:
        parent = v_int(body, "parent_id")
        if parent is None:
            f["detached"] = 0
        else:
            if need(conn, "blocks", parent)["project_id"] != need(conn, "blocks", bid)["project_id"]:
                raise ApiError(400, "Un bloc ne peut pas être rangé dans un bloc d'un autre projet.")
            if parent in descendants(conn, bid):
                raise ApiError(400, "Un bloc ne peut pas être rangé dans lui-même ou dans un de ses sous-blocs.")
        f["parent_id"] = parent
    if f:
        conn.execute(f"UPDATE blocks SET {', '.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), bid))
        db.extend_parents(conn)
        db.sync_status(conn)  # un bloc rangé ailleurs change les tâches de ses anciens et nouveaux parents
    out = need(conn, "blocks", bid)
    out["recal"] = recal_proposals(conn, before)
    return out


def shift_block(conn, m, q, body):
    """Décale un bloc et tous ses descendants de N jours. Les échéances des points de contrôle ne bougent pas :
    « recal » liste, bloc par bloc, celles que l'interface propose de recaler."""
    bid = int(m.group(1))
    before = starts(conn, need(conn, "blocks", bid)["project_id"])
    days = v_int(body, "days", required=True)
    if days:
        ids = descendants(conn, bid)
        mod = f"{days:+d} days"
        conn.execute(
            f"UPDATE blocks SET start_date=date(start_date, ?), end_date=date(end_date, ?)"
            f" WHERE id IN ({','.join('?' * len(ids))})", (mod, mod, *ids))
        db.extend_parents(conn)
    return {"ok": True, "recal": recal_proposals(conn, before)}


def delete_block(conn, m, q, body):
    bid = int(m.group(1))
    need(conn, "blocks", bid)
    ids = descendants(conn, bid)
    tid = trash.put_block(conn, bid)  # fichiers gardés sur le disque jusqu'à la purge de la corbeille
    conn.execute("DELETE FROM blocks WHERE id=?", (bid,))
    db.sync_status(conn)  # le parent peut n'avoir plus que des tâches faites
    return {"ok": True, "deleted": ids, "trash_id": tid}


def ids_param(q):
    raw = q.get("block_ids", [""])[0]
    try:
        return [int(x) for x in raw.split(",") if x.strip()]
    except ValueError:
        raise ApiError(400, "block_ids invalide")


def in_clause(ids):
    return ",".join("?" * len(ids))


def list_notes(conn, m, q, body):
    ids = ids_param(q)
    if not ids:
        return []
    return rows(conn.execute(
        f"SELECT * FROM notes WHERE block_id IN ({in_clause(ids)}) ORDER BY date DESC, id DESC", ids))


def create_note(conn, m, q, body):
    bid = v_int(body, "block_id", required=True)
    need(conn, "blocks", bid)
    date = v_date(body, "date", required=True)
    html = v_str(body, "html", default="", max_len=5_000_000)
    cur = conn.execute("INSERT INTO notes(block_id, date, html) VALUES(?,?,?)", (bid, date, html))
    return need(conn, "notes", cur.lastrowid)


def update_note(conn, m, q, body):
    nid = int(m.group(1))
    need(conn, "notes", nid)
    f = {}
    if "date" in body:
        f["date"] = v_date(body, "date", required=True)
    if "html" in body:
        f["html"] = v_str(body, "html", default="", max_len=5_000_000)
    if f:
        conn.execute(f"UPDATE notes SET {', '.join(k + '=?' for k in f)}, updated_at=datetime('now','localtime')"
                     f" WHERE id=?", (*f.values(), nid))
    return need(conn, "notes", nid)


def delete_note(conn, m, q, body):
    nid = int(m.group(1))
    need(conn, "notes", nid)
    tid = trash.put_note(conn, nid)
    conn.execute("DELETE FROM notes WHERE id=?", (nid,))
    return {"ok": True, "trash_id": tid}


def list_tasks(conn, m, q, body):
    ids = ids_param(q) if "block_ids" in q else None
    if ids is None:
        return rows(conn.execute(
            "SELECT t.*, b.project_id FROM tasks t JOIN blocks b ON b.id=t.block_id"
            " ORDER BY t.done, t.due_date IS NULL, t.due_date, t.sort, t.id"))
    if not ids:
        return []
    return rows(conn.execute(
        f"SELECT * FROM tasks WHERE block_id IN ({in_clause(ids)})"
        f" ORDER BY done, due_date IS NULL, due_date, sort, id", ids))


def task_fields(body, partial):
    f = {}
    if not partial or "label" in body:
        f["label"] = v_str(body, "label", required=True, max_len=500)
    if "done" in body:
        f["done"] = 1 if body.get("done") else 0
    if "failed" in body:
        f["failed"] = 1 if body.get("failed") else 0
    # une tâche est à faire, validée (done) ou échouée (failed) : valider efface l'échec et inversement
    if f.get("done") and f.get("failed"):
        raise ApiError(400, "Une tâche ne peut pas être à la fois validée et échouée.")
    if f.get("done"):
        f["failed"] = 0
    if f.get("failed"):
        f["done"] = 0
    if "due_date" in body:
        f["due_date"] = v_date(body, "due_date")
    if "priority" in body:
        f["priority"] = v_enum(body, "priority", PRIORITIES, "normale")
    return f


def create_task(conn, m, q, body):
    bid = v_int(body, "block_id", required=True)
    need(conn, "blocks", bid)
    f = task_fields(body, partial=False)
    f["block_id"] = bid
    f["sort"] = conn.execute("SELECT COALESCE(MAX(sort),0)+1 FROM tasks WHERE block_id=?", (bid,)).fetchone()[0]
    cur = conn.execute(f"INSERT INTO tasks({', '.join(f)}) VALUES({','.join('?' * len(f))})", tuple(f.values()))
    db.sync_status(conn)
    return need(conn, "tasks", cur.lastrowid)


def update_task(conn, m, q, body):
    tid = int(m.group(1))
    cur = need(conn, "tasks", tid)
    f = task_fields(body, partial=True)
    if "block_id" in body:
        bid = v_int(body, "block_id", required=True)
        need(conn, "blocks", bid)
        f["block_id"] = bid
    if cur["point_offset"] is not None:
        if f.get("block_id", cur["block_id"]) != cur["block_id"]:
            # rangé dans un autre bloc : ce n'est plus un point de contrôle de ce bloc, son échéance devient libre
            f.update(point_offset=None, point_unit=None, due_manual=0)
        elif "due_date" in f and f["due_date"] != cur["due_date"]:
            # échéance changée à la main : plus proposée au recalage, sauf si on la remet sur la date calculée
            start = need(conn, "blocks", cur["block_id"])["start_date"]
            f["due_manual"] = 0 if f["due_date"] == point_target(start, cur) else 1
    if f:
        conn.execute(f"UPDATE tasks SET {', '.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), tid))
        db.sync_status(conn)
    return need(conn, "tasks", tid)


def delete_task(conn, m, q, body):
    tid = int(m.group(1))
    need(conn, "tasks", tid)
    trash_id = trash.put_task(conn, tid)
    conn.execute("DELETE FROM tasks WHERE id=?", (tid,))
    db.sync_status(conn)
    return {"ok": True, "trash_id": trash_id}


def list_attachments(conn, m, q, body):
    ids = ids_param(q)
    if not ids:
        return []
    return rows(conn.execute(
        f"SELECT * FROM attachments WHERE block_id IN ({in_clause(ids)}) ORDER BY date DESC, id DESC", ids))


def update_attachment(conn, m, q, body):
    aid = int(m.group(1))
    need(conn, "attachments", aid)
    f = {}
    if "date" in body:
        f["date"] = v_date(body, "date", required=True)
    if "note_id" in body:
        nid = v_int(body, "note_id")
        if nid is not None:
            need(conn, "notes", nid)
        f["note_id"] = nid
    if f:
        conn.execute(f"UPDATE attachments SET {', '.join(k + '=?' for k in f)} WHERE id=?", (*f.values(), aid))
    return need(conn, "attachments", aid)


def attachment_path(att):
    path = os.path.join(db.FILES_DIR, str(att["block_id"]), att["stored_name"])
    real = os.path.realpath(path)
    if not real.startswith(os.path.realpath(db.FILES_DIR) + os.sep):
        raise ApiError(400, "Chemin invalide")
    return real


def delete_attachment(conn, m, q, body):
    aid = int(m.group(1))
    need(conn, "attachments", aid)
    tid = trash.put_attachment(conn, aid)  # le fichier reste sur le disque jusqu'à la purge de la corbeille
    conn.execute("DELETE FROM attachments WHERE id=?", (aid,))
    return {"ok": True, "trash_id": tid}


def open_attachment(conn, m, q, body):
    """Ouvre le fichier dans l'application Windows associée (Excel, Word...)."""
    att = need(conn, "attachments", int(m.group(1)))
    path = attachment_path(att)
    if not os.path.exists(path):
        raise ApiError(404, "Fichier absent du disque")
    if is_executable(path) or is_executable(att["original_name"]):
        raise ApiError(403, "Par sécurité, l'application n'ouvre pas les programmes, scripts et raccourcis. Télécharge le fichier si tu en connais l'origine.")
    if not hasattr(os, "startfile"):
        raise ApiError(501, "Ouverture directe disponible uniquement sous Windows")
    os.startfile(path)  # noqa: S606 (fichier local géré par l'application)
    return {"ok": True}


# ---------- corbeille et sauvegardes ----------

def trash_call(fn, *args):
    try:
        return fn(*args)
    except trash.TrashError as e:
        raise ApiError(e.status, e.message)


def list_trash(conn, m, q, body):
    return {"items": trash.listing(conn), "retention_days": trash.RETENTION_DAYS}


def restore_trash(conn, m, q, body):
    return trash_call(trash.restore, conn, int(m.group(1)))


def purge_trash(conn, m, q, body):
    trash_call(trash.purge, conn, int(m.group(1)))
    return {"ok": True}


def empty_trash(conn, m, q, body):
    return {"ok": True, "purged": trash.purge_all(conn)}


def list_backups(conn, m, q, body):
    return {"items": backup.listing(), "keep": backup.KEEP, "folder": backup.folder()}


def create_backup(conn, m, q, body):
    return {"name": backup.make("manuelle")}


def restore_backup(conn, m, q, body):
    """Remplace la base par une sauvegarde (l'état actuel est sauvegardé avant). DB_LOCK est tenu par api()."""
    name = v_str(body, "name", required=True, max_len=200)
    # conn n'a lancé aucune requête : elle ne tient aucun verrou pendant la copie
    try:
        before = backup.restore(name)
    except backup.BackupError as e:
        raise ApiError(400, str(e))
    return {"ok": True, "before": before}


# ---------- recherche ----------

def search_all(conn, m, q, body):
    """GET /api/search?q=…&project_id=…&kinds=note,task,block,file&from=AAAA-MM-JJ&to=AAAA-MM-JJ"""
    one_ = lambda k: (q.get(k) or [""])[0].strip()
    text = one_("q")
    if len(text) > 200:
        raise ApiError(400, "Recherche trop longue (200 caractères au plus)")
    pid = one_("project_id")
    if pid and not pid.isdigit():
        raise ApiError(400, "project_id invalide")
    kinds = [k for k in one_("kinds").split(",") if k] or list(search.KINDS)
    if any(k not in search.KINDS for k in kinds):
        raise ApiError(400, "kinds invalide (note, task, block, file)")
    dates = {}
    for k in ("from", "to"):
        v = one_(k)
        if v and not RE_DATE.match(v):
            raise ApiError(400, f"Date invalide : {k}")
        dates[k] = v or None
    try:
        return search.search(conn, text, int(pid) if pid else None, kinds, dates["from"], dates["to"])
    except search.SearchError as e:
        raise ApiError(500, str(e))


def ping(conn, m, q, body):
    return {"app": APP_NAME}


ROUTES = [
    ("GET", r"/api/ping", ping),
    ("GET", r"/api/projects", list_projects),
    ("POST", r"/api/projects", create_project),
    ("PUT", r"/api/projects/(\d+)", update_project),
    ("DELETE", r"/api/projects/(\d+)", delete_project),
    ("GET", r"/api/types", list_types),
    ("POST", r"/api/types", create_type),
    ("PUT", r"/api/types/(\d+)", update_type),
    ("DELETE", r"/api/types/(\d+)", delete_type),
    ("GET", r"/api/templates", list_templates),
    ("POST", r"/api/templates", create_template),
    ("PUT", r"/api/templates/(\d+)", update_template),
    ("DELETE", r"/api/templates/(\d+)", delete_template),
    ("POST", r"/api/templates/(?:(\d+)/)?plan", preview_template),
    ("GET", r"/api/blocks", list_blocks),
    ("POST", r"/api/blocks", create_block),
    ("PUT", r"/api/blocks/(\d+)", update_block),
    ("POST", r"/api/blocks/(\d+)/shift", shift_block),
    ("POST", r"/api/blocks/(\d+)/recal", recal_block),
    ("DELETE", r"/api/blocks/(\d+)", delete_block),
    ("GET", r"/api/notes", list_notes),
    ("POST", r"/api/notes", create_note),
    ("PUT", r"/api/notes/(\d+)", update_note),
    ("DELETE", r"/api/notes/(\d+)", delete_note),
    ("GET", r"/api/tasks", list_tasks),
    ("POST", r"/api/tasks", create_task),
    ("PUT", r"/api/tasks/(\d+)", update_task),
    ("DELETE", r"/api/tasks/(\d+)", delete_task),
    ("GET", r"/api/attachments", list_attachments),
    ("PUT", r"/api/attachments/(\d+)", update_attachment),
    ("DELETE", r"/api/attachments/(\d+)", delete_attachment),
    ("POST", r"/api/attachments/(\d+)/open", open_attachment),
    ("GET", r"/api/trash", list_trash),
    ("DELETE", r"/api/trash", empty_trash),
    ("POST", r"/api/trash/(\d+)/restore", restore_trash),
    ("DELETE", r"/api/trash/(\d+)", purge_trash),
    ("GET", r"/api/search", search_all),
    ("GET", r"/api/backups", list_backups),
    ("POST", r"/api/backups", create_backup),
    ("POST", r"/api/backups/restore", restore_backup),
]
ROUTES = [(meth, re.compile("^" + pat + "$"), fn) for meth, pat, fn in ROUTES]

DB_LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    server_version = "RetroPlanning/1.0"

    def log_message(self, fmt, *args):  # console plus calme
        if os.environ.get("RP_DEBUG"):
            super().log_message(fmt, *args)

    # ----- réponses -----
    def send_json(self, status, payload):
        data = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(data)))
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.end_headers()
        self.wfile.write(data)

    def send_error_json(self, status, message):
        self.send_json(status, {"error": message})

    def local_hosts(self):
        port = self.server.server_address[1]
        return (f"127.0.0.1:{port}", f"localhost:{port}")

    def check_host(self):
        """Refuse toute requête, lecture comprise, adressée à un autre nom que ce PC. Sinon un site pourrait faire
        pointer son nom de domaine vers 127.0.0.1 et lire ou modifier les données (DNS rebinding)."""
        return self.headers.get("Host", "").strip().lower() in self.local_hosts()

    def check_origin(self):
        """Refuse les requêtes d'écriture venant d'une autre page web que l'application."""
        origin = self.headers.get("Origin")
        return origin is None or origin in [f"http://{h}" for h in self.local_hosts()]

    # ----- dispatch -----
    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PUT(self):
        self.dispatch("PUT")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def dispatch(self, method):
        parsed = urllib.parse.urlsplit(self.path)
        path = parsed.path
        query = urllib.parse.parse_qs(parsed.query)
        try:
            if not self.check_host():
                raise ApiError(403, "Adresse refusée")
            if method != "GET" and not self.check_origin():
                raise ApiError(403, "Origine refusée")
            if path == "/api/attachments" and method == "POST":
                return self.upload()
            m = re.match(r"^/api/attachments/(\d+)/raw$", path)
            if m and method == "GET":
                return self.serve_attachment(int(m.group(1)), query)
            if path.startswith("/api/"):
                return self.api(method, path, query)
            if method != "GET":
                raise ApiError(405, "Méthode non autorisée")
            return self.serve_static(path)
        except ApiError as e:
            self.send_error_json(e.status, e.message)
        except Exception as e:  # erreur inattendue : on la montre dans la console
            import traceback
            traceback.print_exc()
            self.send_error_json(500, f"Erreur interne : {e}")

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length > 20 * 1024 * 1024:
            raise ApiError(413, "Requête trop volumineuse")
        if not length:
            return {}
        try:
            data = json.loads(self.rfile.read(length).decode("utf-8"))
        except (ValueError, UnicodeDecodeError):
            raise ApiError(400, "JSON invalide")
        if not isinstance(data, dict):
            raise ApiError(400, "Objet JSON attendu")
        return data

    def api(self, method, path, query):
        for meth, rx, fn in ROUTES:
            if meth != method:
                continue
            m = rx.match(path)
            if m:
                body = self.read_json() if method in ("POST", "PUT") else {}
                with DB_LOCK:
                    conn = db.connect()
                    try:
                        result = fn(conn, m, query, body)
                        conn.commit()
                    except Exception:
                        conn.rollback()
                        raise
                    finally:
                        conn.close()
                status = 201 if method == "POST" and not path.endswith(("/shift", "/recal", "/open", "/plan", "/restore")) else 200
                return self.send_json(status, result)
        raise ApiError(404, "Route inconnue")

    # ----- fichiers -----
    def upload(self):
        h = self.headers
        try:
            block_id = int(h.get("X-Block-Id", ""))
        except ValueError:
            raise ApiError(400, "X-Block-Id manquant")
        date = h.get("X-Date", "")
        if not RE_DATE.match(date):
            raise ApiError(400, "X-Date invalide")
        note_id = h.get("X-Note-Id") or None
        name = urllib.parse.unquote(h.get("X-Filename", "")).strip()
        name = os.path.basename(name.replace("\\", "/"))
        if not name:
            raise ApiError(400, "Nom de fichier manquant")
        length = int(h.get("Content-Length") or 0)
        if length > MAX_UPLOAD:
            raise ApiError(413, "Fichier trop volumineux (2 Go max)")

        with DB_LOCK:
            conn = db.connect()
            try:
                need(conn, "blocks", block_id)
                if note_id is not None:
                    note_id = int(note_id)
                    need(conn, "notes", note_id)
            finally:
                conn.close()

        safe = re.sub(r"[^\w.\- ]", "_", name)[:120].rstrip(". ") or "fichier"
        stored = f"{uuid.uuid4().hex[:12]}_{safe}"
        folder = os.path.join(db.FILES_DIR, str(block_id))
        os.makedirs(folder, exist_ok=True)
        dest = os.path.join(folder, stored)
        remaining = length
        with open(dest, "wb") as out:
            while remaining > 0:
                chunk = self.rfile.read(min(1024 * 1024, remaining))
                if not chunk:
                    break
                out.write(chunk)
                remaining -= len(chunk)
        if remaining:
            os.remove(dest)
            raise ApiError(400, "Transfert interrompu")
        mark_untrusted(dest)
        mime = mimetypes.guess_type(name)[0] or "application/octet-stream"
        with DB_LOCK:
            conn = db.connect()
            try:
                cur = conn.execute(
                    "INSERT INTO attachments(block_id, note_id, date, original_name, stored_name, size, mime)"
                    " VALUES(?,?,?,?,?,?,?)", (block_id, note_id, date, name, stored, length, mime))
                conn.commit()
                att = need(conn, "attachments", cur.lastrowid)
            finally:
                conn.close()
        self.send_json(201, att)

    def serve_attachment(self, aid, query):
        with DB_LOCK:
            conn = db.connect()
            try:
                att = need(conn, "attachments", aid)
            finally:
                conn.close()
        path = attachment_path(att)
        if not os.path.exists(path):
            raise ApiError(404, "Fichier absent du disque")
        mime = att["mime"]
        # Aperçu dans le navigateur uniquement pour les PDF et images ; le reste est téléchargé.
        previewable = mime == "application/pdf" or (mime.startswith("image/") and mime != "image/svg+xml")
        disp = "inline" if previewable and not query.get("download") else "attachment"
        fname = urllib.parse.quote(att["original_name"])
        self.send_file(path, mime, extra={
            "Content-Disposition": f"{disp}; filename*=UTF-8''{fname}",
            "X-Content-Type-Options": "nosniff",
        })

    def serve_static(self, path):
        if path in ("/", ""):
            path = "/index.html"
        rel = urllib.parse.unquote(path).lstrip("/")
        full = os.path.realpath(os.path.join(STATIC_DIR, rel))
        if not full.startswith(os.path.realpath(STATIC_DIR) + os.sep) or not os.path.isfile(full):
            raise ApiError(404, "Introuvable")
        ctype = mimetypes.guess_type(full)[0] or "application/octet-stream"
        if ctype.startswith("text/") or ctype in ("application/javascript",):
            ctype += "; charset=utf-8"
        self.send_file(full, ctype, extra={
            "Cache-Control": "no-cache", "Content-Security-Policy": CSP, "X-Content-Type-Options": "nosniff"})

    def send_file(self, path, ctype, extra=None):
        size = os.path.getsize(path)
        self.send_response(HTTPStatus.OK)
        self.send_header("Content-Type", ctype)
        self.send_header("Content-Length", str(size))
        for k, v in (extra or {}).items():
            self.send_header(k, v)
        self.end_headers()
        with open(path, "rb") as f:
            shutil.copyfileobj(f, self.wfile, 1024 * 1024)


def already_running(port):
    try:
        with urllib.request.urlopen(f"http://{HOST}:{port}/api/ping", timeout=1) as r:
            return json.loads(r.read().decode()).get("app") == APP_NAME
    except Exception:
        return False


def main():
    args = sys.argv[1:]
    port = DEFAULT_PORT
    if "--port" in args:
        port = int(args[args.index("--port") + 1])
    open_browser = "--no-browser" not in args

    mimetypes.add_type("application/javascript", ".js")
    mimetypes.add_type("text/css", ".css")

    if already_running(port):
        print(f"L'application tourne déjà : http://{HOST}:{port}")
        if open_browser:
            webbrowser.open(f"http://{HOST}:{port}/")
        return

    saved = backup.at_startup()  # avant db.init() : garde la base telle qu'elle était avant une migration
    db.init()
    conn = db.connect()
    try:
        purged = trash.purge_expired(conn)
        conn.commit()
    finally:
        conn.close()
    httpd = None
    for p in range(port, port + 20):
        try:
            httpd = ThreadingHTTPServer((HOST, p), Handler)
            port = p
            break
        except OSError:
            continue
    if httpd is None:
        print("Impossible de trouver un port libre.")
        sys.exit(1)

    url = f"http://{HOST}:{port}/"
    print("=" * 60)
    print(" Project Planner est lancé")
    print(f" Adresse : {url}")
    print(f" Données : {db.DATA_DIR}")
    if saved:
        print(f" Sauvegarde de la base : sauvegardes/{saved}")
    if purged:
        print(f" Corbeille : {purged} élément(s) de plus de {trash.RETENTION_DAYS} jours supprimé(s) définitivement")
    print(" Laisse cette fenêtre ouverte. Ferme-la pour arrêter l'application.")
    print("=" * 60)
    if open_browser:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        pass
    finally:
        httpd.server_close()


if __name__ == "__main__":
    main()
