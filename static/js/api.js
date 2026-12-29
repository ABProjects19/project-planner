// Accès à l'API locale + état partagé (projets, types, blocs, tâches) et arbre calculé.
// Le store contient les blocs et tâches de TOUS les projets ; store.projectId désigne le projet courant (onglet Planning).
import { minIso, maxIso, STATUS } from './util.js';

async function call(method, url, body) {
  const opts = { method, headers: {} };
  if (body !== undefined) {
    opts.headers['Content-Type'] = 'application/json';
    opts.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(url, opts);
  } catch {
    throw new Error("Le serveur ne répond pas. La fenêtre de l'application est-elle toujours ouverte ?");
  }
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
  return data;
}

export const api = {
  get: (u) => call('GET', u),
  post: (u, b) => call('POST', u, b ?? {}),
  put: (u, b) => call('PUT', u, b ?? {}),
  del: (u) => call('DELETE', u),
  async upload(file, { blockId, date, noteId }) {
    const headers = { 'X-Block-Id': String(blockId), 'X-Date': date, 'X-Filename': encodeURIComponent(file.name) };
    if (noteId) headers['X-Note-Id'] = String(noteId);
    const res = await fetch('/api/attachments', { method: 'POST', headers, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data.error || `Erreur ${res.status}`);
    return data;
  },
};

export const store = {
  projects: [],
  projectId: null,
  projectById: new Map(),
  types: [],
  templates: [],
  blocks: [],
  tasks: [],
  checks: [],
  todo: [],
  typeById: new Map(),
  nodeById: new Map(),
  rootsByProject: new Map(),

  async load() {
    const [projects, types, blocks, tasks, templates] = await Promise.all([
      api.get('/api/projects'), api.get('/api/types'), api.get('/api/blocks'), api.get('/api/tasks'), api.get('/api/templates'),
    ]);
    Object.assign(this, { projects, types, blocks, tasks, templates });
    this.projectById = new Map(projects.map((p) => [p.id, p]));
    // projet courant : le dernier ouvert s'il existe encore, sinon le premier
    const saved = Number(localStorage.getItem('rp.project'));
    if (!this.projectById.has(this.projectId)) this.projectId = this.projectById.has(saved) ? saved : (projects[0]?.id ?? null);
    this.build();
  },

  get project() { return this.projectById?.get(this.projectId) || null; },
  setProject(id) {
    if (!this.projectById.has(id)) return false;
    this.projectId = id;
    localStorage.setItem('rp.project', String(id));
    return true;
  },
  // Racines (phases et blocs principaux) du projet courant.
  get roots() { return this.rootsByProject.get(this.projectId) || []; },
  projectOf(blockId) { return this.projectById.get(this.nodeById.get(blockId)?.project_id) || null; },
  tasksOf(projectId) { return this.tasks.filter((t) => this.nodeById.get(t.block_id)?.project_id === projectId); },
  // tâches + validations des blocs sans tâche d'un projet (avancement, retards, échéances)
  todoOf(projectId) { return this.todo.filter((t) => this.nodeById.get(t.block_id)?.project_id === projectId); },
  // valider un bloc sans tâche = statut « Validé » ; le dévalider le remet « En cours »
  setBlockDone(blockId, done) { return api.put(`/api/blocks/${blockId}`, { status: done ? 'valide' : 'en_cours' }); },
  // Libellé du statut d'un bloc : « Validé sous réserve de X » si un sous-bloc détaché (X) n'est pas encore clos.
  statusLabel(n) {
    if (n.status === 'valide' && n.reserves?.length) return `Validé sous réserve de ${n.reserves.map((r) => r.title).join(', ')}`;
    return STATUS[n.status]?.label || '';
  },

  // Arbre : un parent garde ses propres dates (le serveur l'élargit si un sous-bloc rattaché dépasse) ;
  // par sécurité, l'affichage englobe quand même ces sous-blocs. Un sous-bloc « détaché » (n'étend pas son parent)
  // peut déborder et ne compte pas dans le statut ni l'avancement de ses parents. Les tâches remontent aux parents.
  // Même règle que le serveur (db.task_counts) : n.done = éléments clos (validés ou échoués), n.tot, n.failed.
  build() {
    this.typeById = new Map(this.types.map((t) => [t.id, t]));
    const nodes = new Map(this.blocks.map((b) => [b.id, { ...b, children: [], type: this.typeById.get(b.type_id) }]));
    const roots = [];
    for (const n of nodes.values()) {
      const p = n.parent_id != null ? nodes.get(n.parent_id) : null;
      if (p) { n.parent = p; p.children.push(n); } else roots.push(n);
    }
    const byStart = (a, b) => (a.s < b.s ? -1 : a.s > b.s ? 1 : a.sort - b.sort || a.id - b.id);
    const ownTasks = new Map();
    for (const t of this.tasks) {
      const o = ownTasks.get(t.block_id) || { done: 0, tot: 0, failed: 0 };
      o.tot++;
      if (t.done || t.failed) o.done++;
      if (t.failed) o.failed++;
      ownTasks.set(t.block_id, o);
    }
    const closed = (n) => n.status === 'valide' || n.status === 'echoue';
    // Un bloc « feuille » (ni tâche ni sous-bloc rattaché) se valide à la main comme une tâche :
    // fait = statut « Validé » (ou « Échoué »), échéance = sa date de fin. Il compte pour lui-même et pour ses parents
    // (avancement, retards, À faire). Un bloc qui a des tâches ou des sous-blocs n'en est pas une : ce sont
    // ses éléments qui comptent, et le serveur le passe en « Validé » quand ils sont tous clos (db.sync_status).
    const checks = [];
    const agg = (n, depth) => {
      n.depth = depth;
      const own = ownTasks.get(n.id) || { done: 0, tot: 0, failed: 0 };
      n.done = own.done; n.tot = own.tot; n.failed = own.failed; n.files = n.file_count;
      n.children.forEach((c) => agg(c, depth + 1));
      n.attached = n.children.filter((c) => !c.detached);
      n.isCheck = !n.attached.length && !own.tot;
      if (n.isCheck) {
        n.tot = 1; n.done = closed(n) ? 1 : 0; n.failed = n.status === 'echoue' ? 1 : 0;
        checks.push(n);
      }
      for (const c of n.attached) {
        // contribution d'un sous-bloc : Échoué = un élément échoué ; Validé = ses éléments, tous clos ; sinon ses éléments
        if (c.isCheck || c.status === 'echoue') { n.tot++; n.done += closed(c) ? 1 : 0; n.failed += c.status === 'echoue' ? 1 : 0; }
        else { n.tot += c.tot; n.done += c.status === 'valide' ? c.tot : c.done; n.failed += c.failed; }
      }
      // éléments encore ouverts, tels que le serveur les compte pour les règles de statut (check_status)
      n.open = n.isCheck ? 0 : n.tot - n.done;
      // affichage : un bloc Échoué clôt tout son contenu, ce qui restait à faire dedans ne l'est plus
      if (n.status === 'echoue') n.done = n.tot;
      for (const c of n.children) n.files += c.files;
      // sous-blocs détachés pas encore clos : le parent « Validé » l'est « sous réserve » d'eux
      n.reserves = n.children.flatMap((c) => (c.detached ? (closed(c) ? [] : [c]) : c.reserves));
      if (n.attached.length) {
        n.kidS = n.attached.reduce((a, c) => minIso(a, c.s), n.attached[0].s);
        n.kidE = n.attached.reduce((a, c) => maxIso(a, c.e), n.attached[0].e);
        n.s = minIso(n.start_date, n.kidS);
        n.e = maxIso(n.end_date, n.kidE);
      } else {
        n.kidS = n.kidE = null;
        n.s = n.start_date; n.e = n.end_date;
      }
      n.children.sort(byStart);
    };
    roots.forEach((r) => agg(r, 0));
    // Un élément dans un bloc « Échoué » (sans franchir un sous-bloc détaché) est clos d'office : il n'est plus à faire.
    const voidedBy = (n) => {
      for (let b = n; b; b = b.parent) {
        if (b.status === 'echoue') return b;
        if (b.detached) return null;
      }
      return null;
    };
    this.checks = checks.map((n) => {
      const v = n.status === 'echoue' || n.detached ? null : voidedBy(n.parent);
      return {
        id: `b${n.id}`, isBlock: true, block_id: n.id, label: n.title,
        done: n.status === 'valide', failed: n.status === 'echoue', voided: !!v,
        closed: closed(n) || !!v, due_date: n.e, priority: 'normale',
      };
    });
    for (const t of this.tasks) {
      t.voided = !t.done && !t.failed && !!voidedBy(nodes.get(t.block_id));
      t.closed = !!(t.done || t.failed || t.voided);
    }
    // tâches réelles + validations des blocs sans tâche : c'est la liste « à faire » de toutes les vues
    // (ouvert = !closed ; clos = validé, échoué, ou dans un bloc échoué)
    this.todo = [...this.checks, ...this.tasks];
    roots.sort(byStart);
    this.nodeById = nodes;
    this.rootsByProject = new Map();
    for (const r of roots) {
      if (!this.rootsByProject.has(r.project_id)) this.rootsByProject.set(r.project_id, []);
      this.rootsByProject.get(r.project_id).push(r);
    }
  },

  descendantIds(id) {
    const out = [];
    const walk = (n) => { out.push(n.id); n.children.forEach(walk); };
    const n = this.nodeById.get(id);
    if (n) walk(n);
    return out;
  },

  path(id) {
    const out = [];
    for (let n = this.nodeById.get(id); n; n = n.parent) out.unshift(n);
    return out;
  },

  // Liste aplatie (ordre de l'arbre) des blocs d'un projet (courant par défaut), pour les menus déroulants.
  flat(filter = () => true, projectId = this.projectId) {
    const out = [];
    const walk = (n) => { if (filter(n)) out.push(n); n.children.forEach(walk); };
    (this.rootsByProject.get(projectId) || []).forEach(walk);
    return out;
  },
};
