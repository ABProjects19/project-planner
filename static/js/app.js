// Point d'entrée : chargement des données, routage par #/..., en-tête (projet courant).
import { store } from './api.js';
import { projectDialog, toast } from './ui.js';
import { esc } from './util.js';
import { renderHome } from './home.js';
import { renderPlanning } from './planning.js';
import { renderOverview } from './overview.js';
import { renderDocuments } from './documents.js';
import { renderWeek } from './week.js';
import { renderBlock } from './block.js';
import { renderTasks } from './tasks.js';
import { renderLibrary } from './library.js';
import { renderTemplates } from './templates.js';
import { renderTrash, renderBackups } from './trash.js';
import { renderSearch, searchHash, parseSearch } from './search.js';

const view = document.getElementById('view');
let cleanup = null;
const PROJECT_VIEWS = ['#/planning', '#/documents']; // vues d'un seul projet, le projet courant

// needsProject : la vue concerne le projet courant (sélecteur de projet affiché dans l'en-tête).
const routes = [
  [/^#\/accueil$/, 'accueil', false, () => renderHome(view)],
  [/^#\/ensemble$/, 'ensemble', false, () => renderOverview(view)],
  [/^#\/planning$/, 'planning', true, () => renderPlanning(view)],
  [/^#\/documents$/, 'documents', true, () => renderDocuments(view)],
  [/^#\/semaine$/, 'semaine', false, () => renderWeek(view)],
  [/^#\/taches$/, 'taches', false, () => renderTasks(view)],
  [/^#\/bibliotheque$/, 'bibliotheque', false, () => renderLibrary(view)],
  [/^#\/bibliotheque\/templates$/, 'bibliotheque', false, () => renderTemplates(view)],
  [/^#\/corbeille$/, 'corbeille', false, () => renderTrash(view)],
  [/^#\/sauvegardes$/, 'corbeille', false, () => renderBackups(view)],
  [/^#\/recherche(?:\?(.*))?$/, 'recherche', false, (m) => renderSearch(view, m[1])],
  // #/bloc/<id>/entree|tache|fichier/<id> : ouvert depuis la recherche, l'élément est mis en évidence
  [/^#\/bloc\/(\d+)(?:\/(entree|tache|fichier)\/(\d+))?$/, 'planning', true, (m) => renderBlock(view, Number(m[1]), m[2] ? { kind: m[2], id: Number(m[3]) } : null)],
];

function header(needsProject) {
  const p = store.project;
  const sw = document.getElementById('project-switch');
  sw.hidden = !needsProject || !p;
  if (p) {
    document.getElementById('project-select').innerHTML = store.projects.map((x) =>
      `<option value="${x.id}" ${x.id === p.id ? 'selected' : ''}>${esc(x.name)}</option>`).join('');
  }
  document.title = needsProject && p ? `${p.name} · Project Planner` : 'Project Planner';
}

async function route() {
  let hash = location.hash || localStorage.getItem('rp.lastRoute') || '#/accueil';
  // #/projet/<id> : ouvrir le planning de ce projet
  const open = hash.match(/^#\/projet\/(\d+)$/);
  if (open) { store.setProject(Number(open[1])); hash = '#/planning'; }
  // la page d'un bloc fait du projet de ce bloc le projet courant
  const blk = hash.match(/^#\/bloc\/(\d+)(?:\/|$)/);
  if (blk && store.nodeById.has(Number(blk[1]))) store.setProject(store.nodeById.get(Number(blk[1])).project_id);
  // pas de projet : le planning et les documents renvoient à l'accueil
  if (PROJECT_VIEWS.includes(hash) && !store.project) hash = '#/accueil';
  if (location.hash !== hash) history.replaceState(null, '', hash);
  if (cleanup) { try { cleanup(); } catch { /* rien */ } cleanup = null; }
  for (const [rx, tab, needsProject, fn] of routes) {
    const m = hash.match(rx);
    if (m) {
      document.querySelectorAll('.tabs a').forEach((a) => {
        const on = a.dataset.tab === tab;
        a.classList.toggle('active', on);
        if (on) a.setAttribute('aria-current', 'page'); else a.removeAttribute('aria-current');
      });
      if (!hash.startsWith('#/bloc/')) localStorage.setItem('rp.lastRoute', hash);
      header(needsProject);
      view.innerHTML = '';
      cleanup = (await fn(m)) || null;
      return;
    }
  }
  location.hash = '#/accueil';
}

// Les vues appellent refresh() après une modification pour tout redessiner.
export async function refresh() {
  await store.load();
  await route();
}
window.addEventListener('rp:refresh', refresh);

document.getElementById('project-select').addEventListener('change', (e) => {
  store.setProject(Number(e.target.value));
  // on reste sur la vue du projet affichée ; depuis la page d'un bloc, on va au planning
  if (PROJECT_VIEWS.includes(location.hash)) route(); else location.hash = '#/planning';
});
document.getElementById('project-edit').addEventListener('click', async () => {
  const r = await projectDialog(store.project);
  if (r === 'deleted') location.hash = '#/accueil'; else if (r) refresh();
});
window.addEventListener('hashchange', route);

// Recherche de l'en-tête : Entrée ouvre la page de résultats (les filtres de la recherche précédente sont gardés).
const searchInput = document.getElementById('search-input');
document.getElementById('search-box').addEventListener('submit', (e) => {
  e.preventDefault();
  const q = searchInput.value.trim();
  const cur = location.hash.match(/^#\/recherche(?:\?(.*))?$/);
  const prev = cur ? parseSearch(cur[1]) : {};
  const h = searchHash({ ...prev, q });
  if (location.hash === h) route(); else location.hash = h;
});
searchInput.addEventListener('keydown', (e) => { if (e.key === 'Escape') { searchInput.value = ''; searchInput.blur(); } });
window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    e.preventDefault();
    const page = document.getElementById('s-q');
    (page || searchInput).focus();
    (page || searchInput).select();
  }
});

(async () => {
  try {
    await store.load();
  } catch (e) {
    view.innerHTML = `<div class="empty"><h2>Impossible de charger les données</h2><p>${esc(e.message)}</p></div>`;
    return;
  }
  route();
})();

window.addEventListener('unhandledrejection', (e) => toast(e.reason?.message || String(e.reason), 'error'));
