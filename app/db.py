"""Base SQLite : schéma, création au premier lancement, données par défaut."""
import os
import sqlite3

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# RP_DATA_DIR permet aux tests d'utiliser une base temporaire sans toucher aux vraies données.
DATA_DIR = os.environ.get("RP_DATA_DIR") or os.path.join(ROOT, "data")
FILES_DIR = os.path.join(DATA_DIR, "files")
DB_PATH = os.path.join(DATA_DIR, "app.db")

SCHEMA_VERSION = 12

SCHEMA = """
CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT);

CREATE TABLE IF NOT EXISTS project (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    start_date TEXT,
    deadline TEXT,
    color TEXT NOT NULL DEFAULT '#2563EB',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS block_types (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    color TEXT NOT NULL,
    icon TEXT NOT NULL DEFAULT 'box',
    default_duration INTEGER NOT NULL DEFAULT 5,
    duration_unit TEXT NOT NULL DEFAULT 'days',
    timed INTEGER NOT NULL DEFAULT 0,
    task_template TEXT NOT NULL DEFAULT '',      -- ancien format des tâches proposées (avant V10) : conservé, plus lu
    sort INTEGER NOT NULL DEFAULT 0,
    is_sub INTEGER NOT NULL DEFAULT 0,
    detached INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS blocks (
    id INTEGER PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES project(id) ON DELETE CASCADE,
    parent_id INTEGER REFERENCES blocks(id) ON DELETE CASCADE,
    type_id INTEGER NOT NULL REFERENCES block_types(id),
    title TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    start_date TEXT NOT NULL,
    end_date TEXT NOT NULL,
    start_time TEXT,
    end_time TEXT,
    status TEXT NOT NULL DEFAULT 'a_faire',
    detached INTEGER NOT NULL DEFAULT 0,
    sort INTEGER NOT NULL DEFAULT 0,
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS notes (
    id INTEGER PRIMARY KEY,
    block_id INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    date TEXT NOT NULL,
    html TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS tasks (
    id INTEGER PRIMARY KEY,
    block_id INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    done INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    due_date TEXT,
    priority TEXT NOT NULL DEFAULT 'normale',
    sort INTEGER NOT NULL DEFAULT 0,
    point_offset INTEGER,                        -- point de contrôle (V10) : décalage depuis le début du bloc ; NULL sinon
    point_unit TEXT,                             -- cal (jours), days (jours ouvrés), weeks, months
    due_manual INTEGER NOT NULL DEFAULT 0,       -- 1 : échéance retouchée à la main, plus proposée au recalage
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- Tâches proposées par un type (V10). Avec un décalage, ce sont des points de contrôle datés depuis le début du bloc.
CREATE TABLE IF NOT EXISTS type_tasks (
    id INTEGER PRIMARY KEY,
    type_id INTEGER NOT NULL REFERENCES block_types(id) ON DELETE CASCADE,
    label TEXT NOT NULL,
    point_offset INTEGER,                        -- NULL : tâche sans date
    point_unit TEXT,                             -- cal, days, weeks, months
    sort INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS attachments (
    id INTEGER PRIMARY KEY,
    block_id INTEGER NOT NULL REFERENCES blocks(id) ON DELETE CASCADE,
    note_id INTEGER REFERENCES notes(id) ON DELETE SET NULL,
    date TEXT NOT NULL,
    original_name TEXT NOT NULL,
    stored_name TEXT NOT NULL,
    size INTEGER NOT NULL DEFAULT 0,
    mime TEXT NOT NULL DEFAULT 'application/octet-stream',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- Templates de projet (V8) : blocs principaux ordonnés, placés à la création d'un projet (app/plan.py).
CREATE TABLE IF NOT EXISTS templates (
    id INTEGER PRIMARY KEY,
    name TEXT NOT NULL,
    description TEXT NOT NULL DEFAULT '',
    created_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

CREATE TABLE IF NOT EXISTS template_items (
    id INTEGER PRIMARY KEY,
    template_id INTEGER NOT NULL REFERENCES templates(id) ON DELETE CASCADE,
    type_id INTEGER NOT NULL REFERENCES block_types(id),
    title TEXT NOT NULL,
    mode TEXT NOT NULL DEFAULT 'fixed',          -- fixed : durée fixe ; variable : comble la période
    duration INTEGER NOT NULL DEFAULT 1,         -- durée d'un bloc fixe, dans duration_unit
    duration_unit TEXT NOT NULL DEFAULT 'days',
    min_days INTEGER,                            -- minimum facultatif d'un bloc variable, en jours ouvrés
    link TEXT NOT NULL DEFAULT 'after',          -- after, same_start, overlap (lien avec le bloc précédent)
    sort INTEGER NOT NULL DEFAULT 0
);

-- Corbeille (V9) : instantané JSON de ce qui a été supprimé (app/trash.py), purgé au bout de 30 jours.
CREATE TABLE IF NOT EXISTS trash (
    id INTEGER PRIMARY KEY,
    kind TEXT NOT NULL,                          -- project, block, note, task, attachment
    label TEXT NOT NULL,                         -- nom de l'élément supprimé
    context TEXT NOT NULL DEFAULT '',            -- où il était (projet, bloc)
    project_id INTEGER,                          -- projet d'origine (sans clé étrangère : il peut avoir disparu)
    data TEXT NOT NULL,                          -- lignes supprimées, en JSON
    deleted_at TEXT NOT NULL DEFAULT (datetime('now','localtime'))
);

-- Recherche (V11, app/search.py) : éléments à réindexer, notés par les déclencheurs ci-dessous à chaque écriture.
-- L'index lui-même (search_fts, FTS5 si disponible) est créé par search.ensure().
CREATE TABLE IF NOT EXISTS search_dirty (kind TEXT NOT NULL, ref_id INTEGER NOT NULL, PRIMARY KEY(kind, ref_id)) WITHOUT ROWID;
CREATE TRIGGER IF NOT EXISTS sd_notes_i AFTER INSERT ON notes BEGIN INSERT OR IGNORE INTO search_dirty VALUES('note', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_notes_u AFTER UPDATE OF html ON notes BEGIN INSERT OR IGNORE INTO search_dirty VALUES('note', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_notes_d AFTER DELETE ON notes BEGIN INSERT OR IGNORE INTO search_dirty VALUES('note', OLD.id); END;
CREATE TRIGGER IF NOT EXISTS sd_tasks_i AFTER INSERT ON tasks BEGIN INSERT OR IGNORE INTO search_dirty VALUES('task', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_tasks_u AFTER UPDATE OF label ON tasks BEGIN INSERT OR IGNORE INTO search_dirty VALUES('task', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_tasks_d AFTER DELETE ON tasks BEGIN INSERT OR IGNORE INTO search_dirty VALUES('task', OLD.id); END;
CREATE TRIGGER IF NOT EXISTS sd_blocks_i AFTER INSERT ON blocks BEGIN INSERT OR IGNORE INTO search_dirty VALUES('block', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_blocks_u AFTER UPDATE OF title, description ON blocks BEGIN INSERT OR IGNORE INTO search_dirty VALUES('block', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_blocks_d AFTER DELETE ON blocks BEGIN INSERT OR IGNORE INTO search_dirty VALUES('block', OLD.id); END;
CREATE TRIGGER IF NOT EXISTS sd_att_i AFTER INSERT ON attachments BEGIN INSERT OR IGNORE INTO search_dirty VALUES('file', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_att_u AFTER UPDATE OF original_name, stored_name, block_id ON attachments BEGIN INSERT OR IGNORE INTO search_dirty VALUES('file', NEW.id); END;
CREATE TRIGGER IF NOT EXISTS sd_att_d AFTER DELETE ON attachments BEGIN INSERT OR IGNORE INTO search_dirty VALUES('file', OLD.id); END;

CREATE INDEX IF NOT EXISTS idx_tpl_items ON template_items(template_id);
CREATE INDEX IF NOT EXISTS idx_blocks_parent ON blocks(parent_id);
CREATE INDEX IF NOT EXISTS idx_notes_block ON notes(block_id);
CREATE INDEX IF NOT EXISTS idx_tasks_block ON tasks(block_id);
CREATE INDEX IF NOT EXISTS idx_att_block ON attachments(block_id);
CREATE INDEX IF NOT EXISTS idx_type_tasks ON type_tasks(type_id);
"""

# Couleurs proposées automatiquement aux nouveaux projets (vue Semaine : une couleur par projet).
PROJECT_COLORS = ["#2563EB", "#B45309", "#7C3AED", "#0E7490", "#B42318", "#4D7C0F", "#9F1239", "#0E6E66", "#334155", "#6B7079"]


def next_project_color(conn):
    """Première couleur de la palette la moins utilisée par les projets existants."""
    used = [r[0].upper() for r in conn.execute("SELECT color FROM project")]
    return min(PROJECT_COLORS, key=lambda c: (used.count(c), PROJECT_COLORS.index(c)))


# Tâches proposées : un libellé seul (sans date) ou (libellé, décalage, unité) pour un point de contrôle.
DEFAULT_TYPES = [
    ("Phase", "#334155", "flag", 20, "days", 0, []),
    ("Réalisation", "#2563EB", "box", 10, "days", 0,
     ["Préparer le travail", "Faire valider le résultat", "Rédiger la synthèse"]),
    ("Réunion", "#B45309", "people", 1, "hours", 1,
     ["Envoyer l'ordre du jour", "Compte rendu"]),
    ("Tests", "#7C3AED", "star", 20, "days", 0,
     ["Préparer les tests", "Faire le bilan"]),
    ("Contrôle", "#0E7490", "gauge", 5, "days", 0, []),
    ("Suivi", "#4D7C0F", "clock", 3, "months", 0,
     [("Point de départ", 0, "cal"), ("Point à 1 mois", 1, "months"), ("Point à 2 mois", 2, "months"), ("Point à 3 mois", 3, "months")]),
    ("Livrable", "#6B7079", "doc", 3, "days", 0, []),
]


def connect():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA foreign_keys = ON")
    return conn


def extend_parents(conn):
    """Élargit chaque parent juste assez pour englober ses sous-blocs (jamais de rétrécissement).
    Un sous-bloc « détaché » (option « ne pas étendre le bloc parent », blocks.detached) n'élargit pas son parent.
    Répété jusqu'à stabilité pour propager l'élargissement vers le haut de l'arbre."""
    for _ in range(100):
        cur = conn.execute("""
            UPDATE blocks SET
              start_date = min(start_date, (SELECT MIN(c.start_date) FROM blocks c WHERE c.parent_id = blocks.id AND c.detached = 0)),
              end_date = max(end_date, (SELECT MAX(c.end_date) FROM blocks c WHERE c.parent_id = blocks.id AND c.detached = 0))
            WHERE EXISTS (SELECT 1 FROM blocks c WHERE c.parent_id = blocks.id AND c.detached = 0
                          AND (c.start_date < blocks.start_date OR c.end_date > blocks.end_date))""")
        if cur.rowcount == 0:
            break


CLOSED = ("valide", "echoue")  # statuts d'un bloc clos : il ne reste plus rien à y faire


def task_counts(conn):
    """{id bloc: (clos, total, échecs)} des éléments « à faire » qui décident du statut d'un bloc.

    Éléments d'un bloc : ses tâches (closes si validées ou échouées), plus la contribution de chacun de ses
    sous-blocs rattachés. Un sous-bloc détaché (blocks.detached) ne compte pas pour ses parents.
    Contribution d'un sous-bloc rattaché :
    - feuille (ni tâche ni sous-bloc rattaché) : 1 élément, validé à la main, clos s'il est Validé ou Échoué ;
    - Échoué : 1 élément clos et échoué (son contenu ne compte plus) ;
    - Validé : ses éléments, tous clos ;
    - sinon : ses éléments.
    Une feuille a un total de 0 pour elle-même : son statut reste manuel."""
    blocks = {r[0]: (r[1], r[2], r[3]) for r in conn.execute("SELECT id, parent_id, status, detached FROM blocks")}
    kids = {}
    for bid, (pid, _, detached) in blocks.items():
        if pid in blocks and not detached:
            kids.setdefault(pid, []).append(bid)
    own = {}
    for bid, done, failed in conn.execute("SELECT block_id, done, failed FROM tasks"):
        c = own.setdefault(bid, [0, 0, 0])
        c[0] += 1 if (done or failed) else 0
        c[1] += 1
        c[2] += 1 if failed else 0
    counts = {}

    def count(b, path):
        if b not in counts:
            c = list(own.get(b, (0, 0, 0)))
            for k in kids.get(b, ()):
                if k in path:  # garde-fou contre une boucle dans l'arbre
                    continue
                kc = count(k, path | {k})
                st = blocks[k][1]
                if not kc[1] or st == "echoue":
                    c[0] += 1 if st in CLOSED else 0
                    c[1] += 1
                    c[2] += 1 if st == "echoue" else 0
                elif st == "valide":
                    c[0] += kc[1]
                    c[1] += kc[1]
                    c[2] += kc[2]
                else:
                    c[0] += kc[0]
                    c[1] += kc[1]
                    c[2] += kc[2]
            counts[b] = tuple(c)
        return counts[b]

    for b in blocks:
        count(b, frozenset({b}))
    return counts


def sync_status(conn):
    """Le statut d'un bloc qui a des éléments à faire (voir task_counts) les suit :
    tous clos (validés ou échoués) -> « Validé » ; un élément rouvert alors qu'il était validé -> « En cours ».
    « À faire » et « En cours » restent manuels tant qu'il reste à faire. « Échoué » est toujours manuel :
    l'application ne le change jamais. Une feuille (aucun élément) n'est pas touchée : elle se valide à la main.
    Répété jusqu'à stabilité : le statut d'un sous-bloc change la contribution qu'il apporte à son parent."""
    for _ in range(50):
        counts = task_counts(conn)
        changed = False
        for bid, status in conn.execute("SELECT id, status FROM blocks").fetchall():
            closed, tot, _ = counts.get(bid, (0, 0, 0))
            if not tot or status == "echoue":
                continue
            target = "valide" if closed == tot else ("en_cours" if status == "valide" else status)
            if target != status:
                conn.execute("UPDATE blocks SET status=? WHERE id=?", (target, bid))
                changed = True
        if not changed:
            break


def add_column(conn, table, col, ddl):
    if col not in {r[1] for r in conn.execute(f"PRAGMA table_info({table})")}:
        conn.execute(f"ALTER TABLE {table} ADD COLUMN {col} {ddl}")


def migrate(conn, version):
    """Met à niveau une base existante, sans jamais perdre de données. Une étape par version."""
    if version < 7:
        # Colonnes V7 ajoutées en premier : les fonctions métier utilisées par les étapes (extend_parents, sync_status) s'en servent.
        add_column(conn, "blocks", "detached", "INTEGER NOT NULL DEFAULT 0")
        add_column(conn, "block_types", "detached", "INTEGER NOT NULL DEFAULT 0")
        add_column(conn, "tasks", "failed", "INTEGER NOT NULL DEFAULT 0")
    if version < 2:
        # V2 : un type peut être marqué « sous-bloc » (masqué de la palette du planning). Tous les types existants restent des blocs.
        cols = {r[1] for r in conn.execute("PRAGMA table_info(block_types)")}
        if "is_sub" not in cols:
            conn.execute("ALTER TABLE block_types ADD COLUMN is_sub INTEGER NOT NULL DEFAULT 0")
    if version < 3:
        # V3 : un parent garde ses propres dates (il n'est plus recalculé sur ses enfants). On l'élargit une fois
        # pour qu'il englobe ses sous-blocs, comme il s'affichait jusque-là. Rien n'est rétréci.
        extend_parents(conn)
    if version < 4:
        # V4 : plusieurs projets, chacun avec sa couleur. Les projets existants reçoivent chacun une couleur de la palette.
        cols = {r[1] for r in conn.execute("PRAGMA table_info(project)")}
        if "color" not in cols:
            conn.execute("ALTER TABLE project ADD COLUMN color TEXT NOT NULL DEFAULT ''")
            for i, (pid,) in enumerate(conn.execute("SELECT id FROM project ORDER BY id").fetchall()):
                conn.execute("UPDATE project SET color=? WHERE id=?", (PROJECT_COLORS[i % len(PROJECT_COLORS)], pid))
    if version < 7:
        # V7 : les statuts deviennent À faire, En cours, Validé, Échoué (« Bloqué » disparaît et passe « En cours »).
        # Ajouts : sous-bloc détaché (n'étend pas son parent), tâche échouée (colonnes ajoutées plus haut, à 0).
        conn.execute("""UPDATE blocks SET status = CASE status WHEN 'a_venir' THEN 'a_faire' WHEN 'termine' THEN 'valide'
                        WHEN 'bloque' THEN 'en_cours' ELSE status END""")
        # V5 et V6 alignaient déjà les statuts sur les éléments à faire ; un seul passage, avec la règle en vigueur, suffit
        # pour toutes les bases antérieures (seuls les statuts changent).
        sync_status(conn)
    if version < 8:
        # V8 : date de début des projets (vide pour les projets existants) et templates de projet
        # (tables créées par SCHEMA, vides). Rien d'autre ne change.
        add_column(conn, "project", "start_date", "TEXT")
    # V9 : corbeille (table trash créée vide par SCHEMA). Rien d'autre ne change.
    if version < 10:
        # V10 : points de contrôle. Les tâches proposées passent du texte (une par ligne) à la table type_tasks, sans
        # décalage : elles restent sans date, comme avant. Colonnes ajoutées aux tâches existantes (aucune n'est un point).
        add_column(conn, "tasks", "point_offset", "INTEGER")
        add_column(conn, "tasks", "point_unit", "TEXT")
        add_column(conn, "tasks", "due_manual", "INTEGER NOT NULL DEFAULT 0")
        if not conn.execute("SELECT 1 FROM type_tasks LIMIT 1").fetchone():
            for tid, tpl in conn.execute("SELECT id, task_template FROM block_types").fetchall():
                for i, line in enumerate(x.strip() for x in (tpl or "").splitlines() if x.strip()):
                    conn.execute("INSERT INTO type_tasks(type_id, label, sort) VALUES(?,?,?)", (tid, line, i))
    if version < 11:
        # V11 : recherche. Table search_dirty et déclencheurs créés par SCHEMA ; l'index (search_fts) est créé par
        # search.ensure() dans init(), qui marque toutes les lignes existantes à indexer à la première recherche.
        # Les données ne changent pas.
        pass
    if version < 12:
        # V12 : texte des PDF joints. Les PDF déjà indexés l'ont été par leur nom seulement : on les note à réindexer
        # (search_dirty, créée par SCHEMA ; search_fts peut ne pas exister encore, ensure() la crée ensuite).
        # Les données ne changent pas.
        conn.execute("INSERT OR IGNORE INTO search_dirty(kind, ref_id) SELECT 'file', id FROM attachments"
                     " WHERE lower(original_name) LIKE '%.pdf'")
    if version < SCHEMA_VERSION:
        conn.execute("UPDATE meta SET value=? WHERE key='schema_version'", (str(SCHEMA_VERSION),))


def schema_version():
    """Version du schéma de la base sur le disque, ou None si la base n'existe pas encore."""
    if not os.path.exists(DB_PATH):
        return None
    conn = sqlite3.connect(DB_PATH)
    try:
        row = conn.execute("SELECT value FROM meta WHERE key='schema_version'").fetchone()
        return int(row[0]) if row else None
    except sqlite3.Error:
        return None
    finally:
        conn.close()


def init():
    os.makedirs(FILES_DIR, exist_ok=True)
    conn = connect()
    try:
        conn.executescript(SCHEMA)
        conn.execute("PRAGMA journal_mode = WAL")
        cur = conn.execute("SELECT value FROM meta WHERE key='schema_version'")
        row = cur.fetchone()
        if row is None:
            conn.execute("INSERT INTO meta(key, value) VALUES('schema_version', ?)", (str(SCHEMA_VERSION),))
            # base neuve : un premier projet pour démarrer (ensuite, supprimer tous les projets est permis)
            conn.execute("INSERT INTO project(name, color) VALUES('Mon projet', ?)", (PROJECT_COLORS[0],))
        else:
            migrate(conn, int(row[0]))
        if conn.execute("SELECT COUNT(*) FROM block_types").fetchone()[0] == 0:
            for i, (*t, tasks) in enumerate(DEFAULT_TYPES):
                tid = conn.execute(
                    "INSERT INTO block_types(name, color, icon, default_duration, duration_unit, timed, sort)"
                    " VALUES(?,?,?,?,?,?,?)", (*t, i)).lastrowid
                for k, x in enumerate(tasks):
                    label, off, unit = (x, None, None) if isinstance(x, str) else x
                    conn.execute("INSERT INTO type_tasks(type_id, label, point_offset, point_unit, sort) VALUES(?,?,?,?,?)",
                                 (tid, label, off, unit, k))
        import search  # ici : search importe db
        search.ensure(conn)
        conn.commit()
    finally:
        conn.close()
