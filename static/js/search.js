// Page « Recherche » : journaux, blocs, tâches et fichiers de tous les projets (GET /api/search).
// Les filtres vivent dans l'adresse (#/recherche?q=…&p=…&k=…&du=…&au=…) : Précédent y ramène tels quels.
import { api, store } from './api.js';
import { esc, fmtShort, fmtLong, fmtSize, fileKind } from './util.js';
import { statusPill } from './ui.js';

const KINDS = [['note', 'Journal'], ['task', 'Tâches'], ['block', 'Blocs'], ['file', 'Fichiers']];
const KIND_LABEL = { note: 'Journal', task: 'Tâche', block: 'Bloc', file: 'Fichier' };
const TASK_STATE = { a_faire: '', valide: 'Validée', echoue: 'Échouée' };

export function searchHash(f) {
  const p = new URLSearchParams();
  if (f.q) p.set('q', f.q);
  if (f.project) p.set('p', f.project);
  if (f.kinds && f.kinds.length < KINDS.length) p.set('k', f.kinds.join(','));
  if (f.from) p.set('du', f.from);
  if (f.to) p.set('au', f.to);
  const s = p.toString();
  return `#/recherche${s ? `?${s}` : ''}`;
}

export function parseSearch(query) {
  const p = new URLSearchParams(query || '');
  const kinds = (p.get('k') || '').split(',').filter((k) => KINDS.some(([x]) => x === k));
  return { q: p.get('q') || '', project: p.get('p') || '', kinds: kinds.length ? kinds : KINDS.map(([k]) => k), from: p.get('du') || '', to: p.get('au') || '' };
}

// lien qui ouvre le bloc et met l'élément en évidence (voir renderBlock, paramètre focus)
const hrefOf = (it) => (it.kind === 'block' ? `#/bloc/${it.id}`
  : `#/bloc/${it.block_id}/${{ note: 'entree', task: 'tache', file: 'fichier' }[it.kind]}/${it.id}`);

const segs = (list) => list.map(([t, hit]) => (hit ? `<mark>${esc(t)}</mark>` : esc(t))).join('');

function dateText(it) {
  if (it.kind === 'block') return it.date === it.end_date ? fmtLong(it.date) : `${fmtShort(it.date)} → ${fmtLong(it.end_date)}`;
  if (it.kind === 'task') return it.date ? `Échéance ${fmtLong(it.date)}` : 'Sans échéance';
  return fmtLong(it.date);
}

function hitRow(it, oneProject) {
  const crumbs = it.path.map((p) => esc(p.title));
  const where = `${oneProject ? '' : `<span class="task-proj"><span class="proj-chip-dot" style="background:${esc(it.color)}"></span>${esc(it.project)}</span>`}${crumbs.join('<span aria-hidden="true"> › </span>')}`;
  let head;
  if (it.kind === 'note') head = `<span class="hit-title">Entrée du ${fmtLong(it.date)}</span>`;
  else if (it.kind === 'file') {
    const k = fileKind(it.title.map(([t]) => t).join(''), '');
    head = `<span class="ext" style="background:${k.bg};color:${k.fg}">${esc(k.ext)}</span><span class="hit-title">${segs(it.title)}</span>`;
  } else head = `<span class="hit-title">${segs(it.title)}</span>`;
  const extra = it.kind === 'block' ? statusPill(it.status)
    : it.kind === 'task' && TASK_STATE[it.state] ? `<span class="pill ${it.state === 'echoue' ? 'pill-fail' : 'pill-point'}">${TASK_STATE[it.state]}</span>`
      : it.kind === 'file' ? `<span class="muted small">${fmtSize(it.size || 0)}${it.in_content ? ' · trouvé dans le contenu' : ''}</span>` : '';
  return `<li><a class="hit" href="${hrefOf(it)}" data-kind="${it.kind}">
    <div class="hit-head"><span class="pill pill-kind kind-${it.kind}">${KIND_LABEL[it.kind]}</span>${head}${extra}<span class="hit-date">${dateText(it)}</span></div>
    <div class="hit-where">${where}</div>
    ${it.snippet.length ? `<div class="hit-snippet">${segs(it.snippet)}</div>` : ''}
  </a></li>`;
}

export function renderSearch(view, query) {
  const f = parseSearch(query);
  if (f.project && !store.projectById.has(Number(f.project))) f.project = '';
  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    <div class="page narrow">
      <div class="page-head search-head">
        <div><h1 class="page-title">Recherche</h1>
          <p class="muted">Journaux, noms et descriptions des blocs, tâches, noms des fichiers et texte des Word, Excel, PowerPoint et PDF, dans tous les projets. Accents et majuscules ignorés ; des guillemets cherchent une expression exacte.</p></div>
      </div>
      <form class="search-form card" id="s-form" role="search">
        <label class="sr-only" for="s-q">Rechercher</label>
        <input type="search" id="s-q" class="search-big" value="${esc(f.q)}" placeholder="Ex. : photographe, « cahier des charges », V2…" autocomplete="off" maxlength="200">
        <div class="search-filters">
          <label class="field">Projet<select id="s-project"><option value="">Tous les projets</option>
            ${store.projects.map((p) => `<option value="${p.id}" ${String(p.id) === f.project ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
          <fieldset class="search-kinds"><legend class="sr-only">Chercher dans</legend>
            ${KINDS.map(([k, l]) => `<label class="check"><input type="checkbox" name="kind" value="${k}" ${f.kinds.includes(k) ? 'checked' : ''}> ${l}</label>`).join('')}</fieldset>
          <label class="field">Du<input type="date" id="s-from" value="${esc(f.from)}"></label>
          <label class="field">Au<input type="date" id="s-to" value="${esc(f.to)}"></label>
          <button type="button" class="link-btn" id="s-reset">Effacer les filtres</button>
        </div>
      </form>
      <p class="muted" id="s-count" aria-live="polite"></p>
      <ul class="hits" id="s-hits"></ul>
    </div>`;

  const $ = (s) => root.querySelector(s);
  const read = () => ({
    q: $('#s-q').value.trim(),
    project: $('#s-project').value,
    kinds: [...root.querySelectorAll('[name=kind]:checked')].map((x) => x.value),
    from: $('#s-from').value,
    to: $('#s-to').value,
  });
  let seq = 0;
  let timer = null;

  const run = async () => {
    const cur = read();
    // l'adresse suit la recherche sans créer une entrée d'historique par frappe
    const h = searchHash(cur);
    if (location.hash !== h) history.replaceState(null, '', h);
    try { localStorage.setItem('rp.lastRoute', h); } catch { /* rien */ }
    const head = document.getElementById('search-input');
    if (head && document.activeElement !== head) head.value = cur.q;
    const count = $('#s-count');
    const list = $('#s-hits');
    if (!cur.q) { count.textContent = ''; list.innerHTML = '<li class="empty-hit muted">Tape un mot (3 caractères au moins) pour chercher dans tous tes projets.</li>'; return; }
    if (!cur.kinds.length) { count.textContent = ''; list.innerHTML = '<li class="empty-hit muted">Coche au moins une case : Journal, Tâches, Blocs ou Fichiers.</li>'; return; }
    const p = new URLSearchParams({ q: cur.q });
    if (cur.project) p.set('project_id', cur.project);
    if (cur.kinds.length < KINDS.length) p.set('kinds', cur.kinds.join(','));
    if (cur.from) p.set('from', cur.from);
    if (cur.to) p.set('to', cur.to);
    const my = ++seq;
    let r;
    try { r = await api.get(`/api/search?${p}`); } catch (e) {
      if (my === seq) { count.textContent = ''; list.innerHTML = `<li class="empty-hit error-text">${esc(e.message)}</li>`; }
      return;
    }
    if (my !== seq) return; // une recherche plus récente est partie entre-temps
    if (r.too_short) { count.textContent = ''; list.innerHTML = '<li class="empty-hit muted">Tape au moins 3 caractères (un mot de 3 lettres ou plus).</li>'; return; }
    count.textContent = r.total
      ? `${r.total} résultat${r.total > 1 ? 's' : ''}${r.total > r.items.length ? `, les ${r.items.length} plus récents affichés : précise la recherche ou filtre` : ''}, du plus récent au plus ancien.`
      : '';
    list.innerHTML = r.items.length ? r.items.map((it) => hitRow(it, !!cur.project)).join('')
      : '<li class="empty-hit"><strong>Aucun résultat.</strong> <span class="muted">Vérifie l\'orthographe, essaie un morceau de mot, ou retire des filtres.</span></li>';
  };
  const later = () => { clearTimeout(timer); timer = setTimeout(run, 250); };

  $('#s-form').addEventListener('submit', (e) => { e.preventDefault(); clearTimeout(timer); run(); });
  $('#s-q').addEventListener('input', later);
  root.addEventListener('change', (e) => { if (e.target.closest('.search-filters')) { clearTimeout(timer); run(); } });
  $('#s-reset').addEventListener('click', () => {
    $('#s-project').value = '';
    root.querySelectorAll('[name=kind]').forEach((x) => { x.checked = true; });
    $('#s-from').value = '';
    $('#s-to').value = '';
    run();
  });
  run();
  if (!f.q) $('#s-q').focus();
  return () => clearTimeout(timer);
}
