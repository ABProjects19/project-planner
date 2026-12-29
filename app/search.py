"""Recherche plein texte (V11, PDF en V12) : journaux (HTML sans balises), noms et descriptions des blocs, tâches,
noms des fichiers et texte des Word / Excel / PowerPoint / PDF joints. Tous projets.

Principe :
- des déclencheurs SQL (SCHEMA de db.py) notent dans `search_dirty` chaque ligne écrite ou supprimée ;
- avant chaque recherche, `refresh()` remet ces lignes à jour dans l'index `search_fts` (texte extrait en Python :
  HTML du journal, contenu des fichiers Office et PDF). Les déclencheurs sont en SQL pur : toute écriture, d'où qu'elle
  vienne (API, corbeille, migration), est suivie, sans rien à appeler à la main ;
- l'index contient le texte « replié » (minuscules, sans accents, espaces simplifiés) : la recherche trouve un mot
  à l'intérieur d'un autre (« phone » dans « téléphone ») sans tenir compte des accents ni de la casse ;
- les métadonnées (projet, bloc, date) sont relues dans les tables au moment de la recherche : un élément supprimé
  (parti dans la corbeille, donc absent des tables) ne peut jamais sortir, même si l'index était en retard.

`search_fts` est une table FTS5 (trigrammes) si SQLite la propose, sinon une table ordinaire parcourue en entier.
"""
import os
import re
import sqlite3
import unicodedata
import xml.etree.ElementTree as ET
import zipfile
from html.parser import HTMLParser

import db
import pdftext

KINDS = ("note", "task", "block", "file")
MIN_TERM = 3            # au moins un mot de 3 caractères (limite des trigrammes)
MAX_RESULTS = 200
MAX_TEXT = 1_000_000    # texte gardé par élément (caractères)
MAX_MEMBER = 50 * 1024 * 1024  # taille décompressée maximale lue dans une archive Office

# stamp : « date de modification:taille » d'un fichier Office ou PDF indexé (relu s'il a changé, ex. modifié via « Ouvrir »)
FTS_SQL = "CREATE VIRTUAL TABLE search_fts USING fts5(kind UNINDEXED, ref_id UNINDEXED, title UNINDEXED, body UNINDEXED, stamp UNINDEXED, folded, tokenize='trigram')"
PLAIN_SQL = "CREATE TABLE search_fts(kind TEXT, ref_id INTEGER, title TEXT, body TEXT, stamp TEXT, folded TEXT)"


class SearchError(Exception):
    pass


# ---------- texte ----------

# caractères qui changent de longueur une fois repliés, ou qui s'écrivent autrement au clavier
_SPECIAL = {"œ": "oe", "æ": "ae", "ß": "ss", "’": "'", "‘": "'", "ʼ": "'", "«": '"', "»": '"', "“": '"', "”": '"',
            "–": "-", "—": "-", "‐": "-", "‑": "-"}


def _fold_char(c):
    c = c.lower()
    if c in _SPECIAL:
        return _SPECIAL[c]
    if c.isspace():
        return " "
    if c.isascii():
        return c
    return "".join(x for x in unicodedata.normalize("NFD", c) if not unicodedata.combining(x))


def fold_map(text):
    """(texte replié, pos) : pos[i] = position dans `text` du caractère replié i. Espaces consécutifs réduits à un."""
    out, pos = [], []
    for i, c in enumerate(text):
        f = _fold_char(c)
        for x in f:
            if x == " " and out and out[-1] == " ":
                continue
            out.append(x)
            pos.append(i)
    return "".join(out), pos


def fold(text):
    return fold_map(text or "")[0]


class _HtmlText(HTMLParser):
    BLOCK = {"p", "div", "br", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6", "table", "ul", "ol", "blockquote", "pre", "hr"}
    CELL = {"td", "th"}
    SKIP = {"script", "style"}

    def __init__(self):
        super().__init__(convert_charrefs=True)
        self.parts = []
        self.skip = 0

    def handle_starttag(self, tag, attrs):
        if tag in self.SKIP:
            self.skip += 1
        elif tag in self.BLOCK:
            self.parts.append("\n")
        elif tag in self.CELL:
            self.parts.append(" \t ")

    def handle_endtag(self, tag):
        if tag in self.SKIP:
            self.skip = max(0, self.skip - 1)
        elif tag in self.BLOCK:
            self.parts.append("\n")

    def handle_data(self, data):
        if not self.skip:
            self.parts.append(data)


def html_text(html):
    """Texte d'une entrée du journal, sans balises (les images collées en base64 sont dans des attributs : ignorées)."""
    p = _HtmlText()
    try:
        p.feed(html or "")
        p.close()
    except Exception:  # HTML très abîmé : on garde ce qui a été lu
        pass
    lines = (re.sub(r"[ \t ]+", " ", x).strip() for x in "".join(p.parts).split("\n"))
    return "\n".join(x for x in lines if x)[:MAX_TEXT]


# ---------- fichiers Office (archives ZIP de XML : bibliothèque standard) ----------

OFFICE = {
    "docx": "word", "docm": "word", "dotx": "word", "dotm": "word",
    "xlsx": "excel", "xlsm": "excel", "xltx": "excel", "xltm": "excel",
    "pptx": "powerpoint", "pptm": "powerpoint", "potx": "powerpoint", "ppsx": "powerpoint",
}


def _members(kind, names):
    if kind == "word":
        rx = r"word/(document|footnotes|endnotes|comments|header\d*|footer\d*)\.xml"
    elif kind == "excel":
        rx = r"xl/(sharedStrings|worksheets/sheet\d+)\.xml"
    else:
        rx = r"ppt/(slides/slide\d+|notesSlides/notesSlide\d+)\.xml"

    def key(n):  # slide2 avant slide10
        return [int(x) if x.isdigit() else x for x in re.split(r"(\d+)", n)]
    return sorted((n for n in names if re.fullmatch(rx, n)), key=key)


def _xml_text(data):
    """Texte des éléments <t> (w:t, a:t, t), un paragraphe (w:p, a:p, si, c) par ligne."""
    out = []
    for el in ET.fromstring(data).iter():
        tag = el.tag.rsplit("}", 1)[-1]
        if tag == "t" and el.text:
            out.append(el.text)
        elif tag in ("p", "si", "c", "tab", "br"):
            out.append("\n" if tag in ("p", "si", "br") else " ")
    return "".join(out)


def office_text(path, name):
    """Texte d'un .docx / .xlsx / .pptx (et variantes), ou '' pour tout autre fichier ou en cas d'erreur."""
    kind = OFFICE.get(name.rsplit(".", 1)[-1].lower()) if "." in name else None
    if not kind or not os.path.isfile(path):
        return ""
    parts, size = [], 0
    try:
        with zipfile.ZipFile(path) as z:
            infos = {i.filename: i for i in z.infolist()}
            for n in _members(kind, infos):
                if infos[n].file_size > MAX_MEMBER:
                    continue
                parts.append(_xml_text(z.read(n)))
                size += len(parts[-1])
                if size > MAX_TEXT:
                    break
    except Exception:  # fichier abîmé, protégé par mot de passe, pas vraiment un ZIP...
        return ""
    lines = (re.sub(r"\s+", " ", x).strip() for x in "\n".join(parts).split("\n"))
    return "\n".join(x for x in lines if x)[:MAX_TEXT]


# ---------- index ----------

def is_fts(conn):
    row = conn.execute("SELECT sql FROM sqlite_master WHERE name='search_fts'").fetchone()
    return bool(row and "fts5" in row[0].lower())


def ensure(conn):
    """Crée l'index s'il manque : FTS5 si disponible, sinon table ordinaire (recherche par parcours complet)."""
    if conn.execute("SELECT 1 FROM sqlite_master WHERE name='search_fts'").fetchone():
        return
    try:
        conn.execute(FTS_SQL)
    except sqlite3.OperationalError:  # SQLite sans FTS5 (Python du PC, par exemple)
        conn.execute(PLAIN_SQL)
        conn.execute("CREATE INDEX IF NOT EXISTS idx_search_ref ON search_fts(kind, ref_id)")
    mark_all(conn)


def mark_all(conn):
    """Tout réindexer à la prochaine recherche (création de l'index, migration)."""
    for kind, table in (("note", "notes"), ("task", "tasks"), ("block", "blocks"), ("file", "attachments")):
        conn.execute(f"INSERT OR IGNORE INTO search_dirty(kind, ref_id) SELECT '{kind}', id FROM {table}")


def _file_path(block_id, stored_name):
    path = os.path.realpath(os.path.join(db.FILES_DIR, str(block_id), stored_name))
    return path if path.startswith(os.path.realpath(db.FILES_DIR) + os.sep) else None


def _ext(name):
    return name.rsplit(".", 1)[-1].lower() if "." in name else ""


def file_text(path, name):
    """Texte d'un fichier joint : Office ou PDF ; '' pour les autres (cherchés par leur nom seulement)."""
    if _ext(name) == "pdf":
        return pdftext.pdf_text(path, MAX_TEXT) if os.path.isfile(path) else ""
    return office_text(path, name)


def _stamp(path, name):
    """Empreinte d'un fichier Office ou PDF (date de modification et taille) ; '' pour les autres fichiers."""
    if not path or (_ext(name) not in OFFICE and _ext(name) != "pdf"):
        return ""
    try:
        st = os.stat(path)
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return "absent"


def _source(conn, kind, rid):
    """(titre, corps, empreinte) à indexer pour un élément, ou None s'il n'existe plus."""
    if kind == "note":
        r = conn.execute("SELECT html FROM notes WHERE id=?", (rid,)).fetchone()
        return r and ("", html_text(r[0]), "")
    if kind == "task":
        r = conn.execute("SELECT label FROM tasks WHERE id=?", (rid,)).fetchone()
        return r and (r[0], "", "")
    if kind == "block":
        r = conn.execute("SELECT title, description FROM blocks WHERE id=?", (rid,)).fetchone()
        return r and (r[0], r[1] or "", "")
    r = conn.execute("SELECT block_id, original_name, stored_name FROM attachments WHERE id=?", (rid,)).fetchone()
    if not r:
        return None
    path = _file_path(r[0], r[2])
    return (r[1], file_text(path, r[1]) if path else "", _stamp(path, r[1]))


def _changed_files(conn):
    """Fichiers Office ou PDF modifiés sur le disque depuis leur indexation (ouverts dans Word depuis l'application, par exemple)."""
    out = []
    for rid, stamp, block_id, name, stored in conn.execute(
            "SELECT f.ref_id, f.stamp, a.block_id, a.original_name, a.stored_name FROM search_fts f"
            " JOIN attachments a ON a.id = f.ref_id WHERE f.kind = 'file' AND f.stamp != ''").fetchall():
        if _stamp(_file_path(block_id, stored), name) != stamp:
            out.append(rid)
    return out


def refresh(conn):
    """Remet à jour dans l'index les éléments notés par les déclencheurs. Renvoie le nombre traité."""
    ensure(conn)
    fts = is_fts(conn)
    for rid in _changed_files(conn):
        conn.execute("INSERT OR IGNORE INTO search_dirty(kind, ref_id) VALUES('file', ?)", (rid,))
    todo = conn.execute("SELECT kind, ref_id FROM search_dirty").fetchall()
    for kind, rid in todo:
        if fts:
            conn.execute("DELETE FROM search_fts WHERE rowid IN (SELECT rowid FROM search_fts WHERE kind=? AND ref_id=?)", (kind, rid))
        else:
            conn.execute("DELETE FROM search_fts WHERE kind=? AND ref_id=?", (kind, rid))
        src = _source(conn, kind, rid)
        if src:
            title, body, stamp = src
            conn.execute("INSERT INTO search_fts(kind, ref_id, title, body, stamp, folded) VALUES(?,?,?,?,?,?)",
                         (kind, rid, title, body, stamp, fold(title) + "\n" + fold(body)))
        conn.execute("DELETE FROM search_dirty WHERE kind=? AND ref_id=?", (kind, rid))
    return len(todo)


# ---------- requête ----------

def terms_of(q):
    """Mots de la requête, repliés. Une expression entre guillemets compte pour un seul terme."""
    out = []
    for phrase, word in re.findall(r'"([^"]*)"|(\S+)', q or ""):
        t = fold(phrase or word).strip()
        if t and t not in out:
            out.append(t)
    return out


def _segments(text, terms, window=None):
    """Découpe `text` en [[morceau, surligné]], les termes surlignés. Avec window=(avant, après) : extrait autour
    du premier terme trouvé, avec « … » aux coupures."""
    folded, pos = fold_map(text)
    spans = []
    for t in terms:
        i = folded.find(t)
        while i >= 0:
            spans.append((pos[i], pos[i + len(t) - 1] + 1))
            i = folded.find(t, i + 1)
    spans.sort()
    merged = []
    for s, e in spans:
        if merged and s <= merged[-1][1]:
            merged[-1][1] = max(merged[-1][1], e)
        else:
            merged.append([s, e])
    a, b = 0, len(text)
    if window:
        before, after = window
        first = merged[0][0] if merged else 0
        a = max(0, first - before)
        b = min(len(text), max(first, merged[0][1] if merged else 0) + after)
        if a > 0:  # couper sur un espace
            sp = text.find(" ", a, first)
            a = sp + 1 if sp >= 0 else a
        if b < len(text):
            sp = text.rfind(" ", max(first, a), b)
            b = sp if sp > first else b
    segs, cur = [], a
    for s, e in merged:
        if e <= a or s >= b:
            continue
        s, e = max(s, a), min(e, b)
        if s > cur:
            segs.append([text[cur:s], False])
        segs.append([text[s:e], True])
        cur = e
    if cur < b:
        segs.append([text[cur:b], False])
    segs = [[re.sub(r"\s+", " ", x), h] for x, h in segs]
    if window and a > 0 and segs:
        segs[0][0] = "… " + segs[0][0].lstrip()
    if window and b < len(text) and segs:
        segs[-1][0] = segs[-1][0].rstrip() + " …"
    return segs


def search(conn, q, project_id=None, kinds=None, date_from=None, date_to=None):
    """Résultats triés du plus récent au plus ancien (date de l'élément), MAX_RESULTS au plus."""
    terms = terms_of(q)
    if not any(len(t) >= MIN_TERM for t in terms):
        return {"items": [], "total": 0, "too_short": True, "terms": terms}
    kinds = [k for k in (kinds or KINDS) if k in KINDS]
    try:
        refresh(conn)
        args = []
        if is_fts(conn):
            long_terms = [t for t in terms if len(t) >= MIN_TERM]
            where = "search_fts MATCH ?"
            args.append(" AND ".join('"' + t.replace('"', '""') + '"' for t in long_terms))
        else:
            where = " AND ".join("instr(folded, ?) > 0" for _ in terms)
            args += terms
        where += f" AND kind IN ({','.join('?' * len(kinds))})"
        args += kinds
        hits = conn.execute(f"SELECT kind, ref_id, title, body, folded FROM search_fts WHERE {where}", args).fetchall()
    except sqlite3.OperationalError as e:
        raise SearchError(f"Recherche indisponible : {e}")
    # contrôle final en Python (termes courts, ordre des mots d'une expression)
    hits = [h for h in hits if all(t in h[4] for t in terms)]

    blocks = {r[0]: r for r in conn.execute(
        "SELECT b.id, b.parent_id, b.title, b.project_id, b.start_date, b.end_date, b.status, p.name, p.color"
        " FROM blocks b JOIN project p ON p.id = b.project_id")}

    def path(bid):
        out, seen = [], set()
        while bid in blocks and bid not in seen:
            seen.add(bid)
            out.append({"id": bid, "title": blocks[bid][2]})
            bid = blocks[bid][1]
        return out[::-1]

    by_kind = {}
    for h in hits:
        by_kind.setdefault(h[0], {})[int(h[1])] = h

    def live(sql, ids):
        if not ids:
            return []
        return conn.execute(sql.format(",".join("?" * len(ids))), list(ids)).fetchall()

    items = []

    def add(kind, rid, block_id, date, extra):
        b = blocks.get(block_id)
        if not b or (project_id and b[3] != project_id):
            return
        h = by_kind[kind][rid]
        items.append({"kind": kind, "id": rid, "block_id": block_id, "project_id": b[3], "project": b[7],
                      "color": b[8], "path": path(block_id), "date": date, **extra, "_h": h})

    for r in live("SELECT id, block_id, date FROM notes WHERE id IN ({})", by_kind.get("note", {})):
        add("note", r[0], r[1], r[2], {})
    for r in live("SELECT id, block_id, due_date, done, failed FROM tasks WHERE id IN ({})", by_kind.get("task", {})):
        add("task", r[0], r[1], r[2], {"state": "echoue" if r[4] else "valide" if r[3] else "a_faire"})
    for rid in by_kind.get("block", {}):
        if rid in blocks:
            add("block", rid, rid, blocks[rid][4], {"end_date": blocks[rid][5], "status": blocks[rid][6]})
    for r in live("SELECT id, block_id, date, size FROM attachments WHERE id IN ({})", by_kind.get("file", {})):
        add("file", r[0], r[1], r[2], {"size": r[3]})

    # période : chevauchement pour un bloc, date de l'élément sinon (une tâche sans échéance est alors écartée)
    if date_from or date_to:
        def in_range(it):
            s = it["date"]
            e = it.get("end_date") or s
            if not s:
                return False
            return (not date_from or e >= date_from) and (not date_to or s <= date_to)
        items = [it for it in items if in_range(it)]

    order = {"note": 0, "file": 1, "task": 2, "block": 3}
    items.sort(key=lambda it: (it["date"] or "", -order[it["kind"]], it["id"]), reverse=True)
    total = len(items)
    items = items[:MAX_RESULTS]
    for it in items:
        _, _, title, body, _ = it.pop("_h")
        title_terms_hit = any(t in fold(title) for t in terms)
        it["title"] = _segments(title, terms) if title else []
        body_hit = body and any(t in fold(body) for t in terms)
        it["snippet"] = _segments(body, terms, (80, 180)) if body_hit else (
            _segments(body, [], (0, 180)) if body and not title_terms_hit else [])
        it["in_content"] = bool(body_hit) and it["kind"] == "file"
    return {"items": items, "total": total, "too_short": False, "terms": terms}
