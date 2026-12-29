// Ensemble : tous les projets sur une seule frise, une ligne par projet (blocs principaux à la suite, échéance),
// dépliable en une ligne par bloc principal, et une bande de charge (projets actifs par semaine). Lecture seule.
import { store } from './api.js';
import {
  esc, today, addDays, diffDays, minIso, maxIso, mondayOf, isoWeek, fmtShort, fmtLong, fmtRange, workDays,
} from './util.js';
import { timeAxis, shading, lanes, segments } from './gantt.js';

const ZOOM = { week: 20, month: 6, quarter: 2 };
const ZOOM_LABEL = { week: 'Semaine', month: 'Mois', quarter: 'Trimestre' };
const SCALE = { week: 'days', month: 'weeks', quarter: 'months' };
const ROW = 40;
const LANE = 16; // hauteur d'une voie de blocs sur la ligne d'un projet replié
const LOAD_H = 34;

// Projet terminé : il a des éléments à faire et ils sont tous clos (validés ou échoués). Calculé, rien en base.
export function isFinished(p) {
  const todo = store.todoOf(p.id);
  return todo.length > 0 && todo.every((t) => t.closed);
}

// Ordre : échéance la plus proche en haut, sans échéance en bas, puis par nom.
const byDeadline = (a, b) => {
  if (a.deadline !== b.deadline) {
    if (!a.deadline) return 1;
    if (!b.deadline) return -1;
    return a.deadline < b.deadline ? -1 : 1;
  }
  return a.name.localeCompare(b.name, 'fr');
};

// Tous les blocs d'un projet (sous-blocs compris, y compris ceux qui débordent de leur parent).
const nodesOf = (pid) => [...store.nodeById.values()].filter((n) => n.project_id === pid);

// Charge par semaine : projets qui ont au moins un bloc sur un jour ouvré de la semaine (lundi → vendredi).
export function weeklyLoad(projects, start, end) {
  const spans = projects.map((p) => ({ p, nodes: nodesOf(p.id) }));
  const out = [];
  for (let mon = mondayOf(start); mon <= end; mon = addDays(mon, 7)) {
    const fri = addDays(mon, 4);
    out.push({ mon, projects: spans.filter(({ nodes }) => nodes.some((n) => n.s <= fri && n.e >= mon)).map(({ p }) => p) });
  }
  return out;
}

export function renderOverview(view) {
  const zoomSaved = localStorage.getItem('rp.ensemble.zoom');
  const zoom = ZOOM[zoomSaved] ? zoomSaved : 'month';
  const ppd = ZOOM[zoom];
  const showDone = localStorage.getItem('rp.ensemble.done') === '1';
  const opened = new Set(JSON.parse(localStorage.getItem('rp.ensemble.open') || '[]'));
  const t0 = today();

  const all = [...store.projects].sort(byDeadline);
  const finished = new Set(all.filter(isFinished).map((p) => p.id));
  const projects = all.filter((p) => showDone || !finished.has(p.id));

  // ----- étendue de la frise : tous les projets affichés, aujourd'hui, les échéances -----
  let minD = addDays(t0, -14);
  let maxD = addDays(t0, 90);
  for (const p of projects) {
    for (const n of nodesOf(p.id)) { minD = minIso(minD, n.s); maxD = maxIso(maxD, n.e); }
    if (p.start_date) minD = minIso(minD, p.start_date);
    if (p.deadline) maxD = maxIso(maxD, p.deadline);
  }
  const start = mondayOf(addDays(minD, -7));
  let end = addDays(mondayOf(addDays(maxD, 21)), 6);
  const minDays = Math.ceil((window.innerWidth - 340) / ppd);
  if (diffDays(start, end) + 1 < minDays) end = addDays(mondayOf(addDays(start, minDays)), 6);
  const W = (diffDays(start, end) + 1) * ppd;
  const xOf = (iso) => diffDays(start, iso) * ppd;

  // ----- lignes : un projet, puis ses blocs principaux s'il est déplié -----
  const rows = [];
  let y = 0;
  for (const p of projects) {
    const roots = store.rootsByProject.get(p.id) || [];
    const open = opened.has(p.id) && roots.length > 0;
    const lane = open ? { placed: [], count: 0 } : lanes(roots);
    const h = Math.max(ROW, 8 + lane.count * LANE);
    rows.push({ kind: 'project', p, roots, open, lane, top: y, h });
    y += h;
    if (open) for (const n of roots) { rows.push({ kind: 'block', p, n, top: y, h: ROW }); y += ROW; }
  }
  const rowsH = y;
  const bodyH = Math.max(rowsH, 160) + LOAD_H;

  const tipOf = (p) => ({
    range: (c) => fmtRange(c.s, c.e),
    text: (c) => `${p.name}\n${c.title}\n${c.type?.name || ''} · ${fmtRange(c.s, c.e)} · ${workDays(c.s, c.e)} j ouvrés\n${store.statusLabel(c)}${c.tot ? ` · ${c.done}/${c.tot} tâches traitées` : ''}\n(clic : ouvrir le bloc)`,
  });
  const dlText = (p) => {
    if (!p.deadline) return '';
    const d = diffDays(t0, p.deadline);
    return d > 0 ? `J-${d}` : d === 0 ? "Aujourd'hui" : `+${-d} j`;
  };

  // ----- colonne gauche -----
  const tree = rows.map((r) => {
    if (r.kind === 'block') {
      const n = r.n;
      return `<div class="tree-row ov-sub" style="height:${r.h}px;padding-left:36px" data-id="${n.id}">
        <span class="swatch" style="background:${n.type?.color || '#999'}"></span>
        <a class="tree-title" href="#/bloc/${n.id}" title="${esc(n.title)}">${esc(n.title)}</a>
        <span class="tree-count" title="Tâches traitées / total">${n.tot ? `${n.done}/${n.tot}` : ''}</span>
      </div>`;
    }
    const { p, roots, open } = r;
    const todo = store.todoOf(p.id);
    const done = todo.filter((t) => t.closed).length;
    const late = p.deadline && p.deadline < t0 && !finished.has(p.id);
    return `<div class="tree-row is-phase ov-proj ${finished.has(p.id) ? 'ov-done' : ''}" style="height:${r.h}px;padding-left:8px" data-project="${p.id}">
      ${roots.length ? `<button type="button" class="tree-toggle" data-toggle="${p.id}" aria-expanded="${open}" aria-label="${open ? 'Replier' : 'Déplier'} ${esc(p.name)}">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true" style="transform:rotate(${open ? 90 : 0}deg)"><path d="M5 3l4 4-4 4"/></svg></button>` : '<span class="tree-spacer"></span>'}
      <span class="proj-dot" style="--c:${esc(p.color)}" aria-hidden="true"></span>
      <a class="tree-title strong" href="#/projet/${p.id}" title="${esc(p.name)} : ouvrir son planning">${esc(p.name)}</a>
      ${finished.has(p.id) ? '<span class="ov-tag">Terminé</span>' : ''}
      ${p.deadline ? `<span class="ov-dl-txt ${late ? 'late' : ''}" title="Échéance : ${fmtLong(p.deadline)}">${dlText(p)}</span>` : ''}
      <span class="tree-count" title="Tâches traitées / total">${todo.length ? `${done}/${todo.length}` : ''}</span>
    </div>`;
  }).join('');

  // ----- barres -----
  const bars = rows.map((r) => {
    if (r.kind === 'block') {
      const n = r.n;
      const t = n.type || {};
      const left = xOf(n.s);
      const width = (diffDays(n.s, n.e) + 1) * ppd;
      const pct = n.tot ? Math.round((n.done / n.tot) * 100) : 0;
      const labelIn = width >= 110;
      const reserve = n.status === 'valide' && n.reserves.length;
      return `<div class="g-row ov-sub" style="top:${r.top}px;height:${r.h}px">
        <div class="bar bar-ro ${n.children.length ? 'bar-parent' : 'bar-leaf'} st-${n.status} ${reserve ? 'reserve' : ''}" data-id="${n.id}" tabindex="0" role="button"
          aria-label="${esc(n.title)}, ${fmtRange(n.s, n.e)}" style="left:${left}px;width:${width}px;--c:${t.color || '#999'}" title="${esc(tipOf(r.p).text(n))}">
          ${labelIn ? `<span class="bar-label">${esc(n.title)}</span>` : ''}
          <span class="bar-prog" style="width:${pct}%"></span>
        </div>
        ${labelIn ? '' : `<span class="bar-out" style="left:${left + width + 6}px">${esc(n.title)}</span>`}
      </div>`;
    }
    const { p, roots, lane, h } = r;
    const nodes = nodesOf(p.id);
    const pS = [p.start_date, ...nodes.map((n) => n.s)].filter(Boolean).reduce((a, d) => (a && a < d ? a : d), null);
    const pE = [...nodes.map((n) => n.e), p.deadline].filter(Boolean).reduce((a, d) => (a && a > d ? a : d), null);
    const span = pS && pE && pS <= pE
      ? `<div class="ov-span" style="left:${xOf(pS)}px;width:${(diffDays(pS, pE) + 1) * ppd}px;--c:${esc(p.color)}" aria-hidden="true"></div>` : '';
    const segs = segments(lane.placed, { xOf, ppd, top: (h - lane.count * LANE) / 2, h: LANE, tip: tipOf(p) });
    const dl = p.deadline
      ? `<span class="ov-dl" style="left:${xOf(p.deadline) + ppd / 2 - 6}px;top:${h / 2 - 6}px" title="Échéance de ${esc(p.name)} : ${fmtLong(p.deadline)}"></span>` : '';
    const empty = roots.length ? '' : `<span class="bar-out" style="left:${xOf(pS || t0) + 6}px">Aucun bloc</span>`;
    return `<div class="g-row ov-proj ${finished.has(p.id) ? 'ov-done' : ''}" style="top:${r.top}px;height:${h}px" data-project="${p.id}">${span}${segs}${dl}${empty}</div>`;
  }).join('');

  // ----- bande de charge -----
  const load = weeklyLoad(projects, start, end);
  const maxLoad = Math.max(1, ...load.map((w) => w.projects.length));
  const loadCells = load.map(({ mon, projects: ps }) => {
    const n = ps.length;
    const a = n / maxLoad;
    const tip = `S${isoWeek(mon)} · ${fmtShort(mon)} → ${fmtShort(addDays(mon, 4))} : ${n ? `${n} projet${n > 1 ? 's' : ''} actif${n > 1 ? 's' : ''}\n${ps.map((p) => `• ${p.name}`).join('\n')}` : 'aucun projet actif'}`;
    return `<div class="ov-load-cell ${a > 0.55 ? 'dark' : ''}" data-week="${mon}" data-n="${n}" style="left:${xOf(mon)}px;width:${7 * ppd}px;--a:${a.toFixed(2)}" title="${esc(tip)}">${n && 7 * ppd >= 14 ? n : ''}</div>`;
  }).join('');

  const todayX = xOf(t0) + ppd / 2;
  const hidden = finished.size && !showDone ? finished.size : 0;

  const root = document.createElement('div');
  view.replaceChildren(root);
  root.className = 'ov';
  root.innerHTML = `
    <div class="toolbar">
      <h1 class="page-title ov-title">Ensemble des projets</h1>
      <div class="seg" role="group" aria-label="Zoom">
        ${Object.keys(ZOOM).map((z) => `<button type="button" data-zoom="${z}" aria-pressed="${z === zoom}">${ZOOM_LABEL[z]}</button>`).join('')}
      </div>
      <button type="button" class="btn" data-act="today">Aujourd'hui</button>
      <label class="check ov-done-toggle"><input type="checkbox" id="ov-show-done" ${showDone ? 'checked' : ''}>
        Afficher les projets terminés${finished.size ? ` (${finished.size})` : ''}</label>
      <button type="button" class="btn push-right" data-act="print">Imprimer / PDF</button>
    </div>
    ${projects.length ? `
    <div class="gantt card">
      <div class="gantt-tree">
        <div class="gantt-head tree-head"><span>Projets</span><span>Tâches</span></div>
        ${tree}
        <div class="ov-tree-fill" style="height:${Math.max(rowsH, 160) - rowsH}px"></div>
        <div class="tree-row ov-load-head" style="height:${LOAD_H}px" title="Nombre de projets qui ont au moins un bloc sur un jour ouvré de la semaine (projets affichés seulement)">Charge : projets actifs / semaine</div>
      </div>
      <div class="gantt-scroll" id="gantt-scroll">
        <div class="gantt-inner" style="width:${W}px">
          <div class="gantt-head tl-head">${timeAxis({ start, end, ppd, scale: SCALE[zoom] })}</div>
          <div class="gantt-body" id="gantt-body" style="height:${bodyH}px;background-size:${7 * ppd}px 100%">
            ${shading({ start, end, ppd })}${bars}
            <div class="ov-load" style="top:${bodyH - LOAD_H}px;height:${LOAD_H}px">${loadCells}</div>
            <div class="today-line" style="left:${todayX - 1}px"></div>
          </div>
        </div>
      </div>
    </div>
    <div class="legend">
      <span><i class="lg-today"></i>Aujourd'hui</span>
      <span><i class="lg-dl"></i>Échéance du projet</span>
      <span><i class="lg-span"></i>Période du projet</span>
      <span><i class="lg-valide"></i>Validé</span>
      <span><i class="lg-echoue"></i>Échoué</span>
      <span><i class="lg-load"></i>Charge (plus foncé = plus de projets en même temps)</span>
      ${hidden ? `<span class="muted">${hidden} projet${hidden > 1 ? 's' : ''} terminé${hidden > 1 ? 's' : ''} masqué${hidden > 1 ? 's' : ''}.</span>` : ''}
      <span class="muted">Clic sur un bloc : ouvrir sa page. Clic sur un projet : son planning. Chevron : ses blocs principaux, un par ligne.</span>
    </div>`
    : `<div class="empty"><h2>${store.projects.length ? 'Tous les projets sont terminés' : 'Aucun projet'}</h2>
      <p class="muted">${store.projects.length ? 'Coche « Afficher les projets terminés » pour les voir.' : 'Crée un projet depuis l\'onglet Projets.'}</p></div>`}`;

  // ----- interactions -----
  const scroll = root.querySelector('#gantt-scroll');
  if (scroll) {
    const saved = sessionStorage.getItem(`rp.scroll.ensemble.${zoom}`);
    scroll.scrollLeft = saved !== null ? Number(saved) : Math.max(0, todayX - 200);
    scroll.addEventListener('scroll', () => sessionStorage.setItem(`rp.scroll.ensemble.${zoom}`, scroll.scrollLeft), { passive: true });
  }

  root.addEventListener('change', (e) => {
    if (e.target.id !== 'ov-show-done') return;
    localStorage.setItem('rp.ensemble.done', e.target.checked ? '1' : '0');
    renderOverview(view);
  });

  root.addEventListener('click', (e) => {
    const z = e.target.closest('[data-zoom]');
    if (z) {
      // garder la même date au centre en changeant de zoom
      if (scroll) {
        const centerDate = addDays(start, Math.round((scroll.scrollLeft + scroll.clientWidth / 2) / ppd));
        sessionStorage.setItem(`rp.scroll.ensemble.${z.dataset.zoom}`, Math.max(0, diffDays(start, centerDate) * ZOOM[z.dataset.zoom] - scroll.clientWidth / 2));
      }
      localStorage.setItem('rp.ensemble.zoom', z.dataset.zoom);
      renderOverview(view);
      return;
    }
    const tg = e.target.closest('[data-toggle]');
    if (tg) {
      const id = Number(tg.dataset.toggle);
      if (opened.has(id)) opened.delete(id); else opened.add(id);
      localStorage.setItem('rp.ensemble.open', JSON.stringify([...opened]));
      renderOverview(view);
      return;
    }
    const bar = e.target.closest('.kid-seg, .bar-ro');
    if (bar) { location.hash = `#/bloc/${bar.dataset.id}`; return; }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'today' && scroll) scroll.scrollTo({ left: Math.max(0, todayX - 200), behavior: 'smooth' });
    if (act === 'print') window.print();
  });

  // Ouvrir un bloc au clavier
  root.addEventListener('keydown', (e) => {
    const bar = e.target.closest('.kid-seg, .bar-ro');
    if (bar && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); location.hash = `#/bloc/${bar.dataset.id}`; }
  });
}
