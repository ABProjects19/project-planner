// Vue semaine, tous projets confondus : 7 colonnes, une barre par bloc sur ses jours. Pas d'heures :
// un bloc avec horaire est une barre comme les autres, son horaire est dans l'infobulle.
// Couleurs : tous projets affichés → une par projet (tous les blocs d'un projet ont la couleur du projet) ;
// un seul projet filtré → la couleur du type de chaque bloc, comme dans le Planning.
import { store } from './api.js';
import { esc, today, addDays, mondayOf, isoWeek, parse, fmtShort, fmtLong, maxIso, minIso, diffDays, isWeekend, holidayName, DAYS_SHORT } from './util.js';
import { blockDialog } from './ui.js';

const refresh = () => window.dispatchEvent(new Event('rp:refresh'));

export function renderWeek(view) {
  const t0 = today();
  let ws = localStorage.getItem('rp.weekStart') || mondayOf(t0);
  ws = mondayOf(ws);
  const we = addDays(ws, 6);
  let proj = localStorage.getItem('rp.weekProject') || 'all';
  if (proj !== 'all' && !store.projectById.has(Number(proj))) proj = 'all';
  const colorOf = (n) => (proj === 'all' ? store.projectById.get(n.project_id)?.color : n.type?.color) || '#999';
  const projName = (n) => store.projectById.get(n.project_id)?.name || '';

  const leaves = [...store.nodeById.values()].filter((n) =>
    n.children.length === 0 && (proj === 'all' || n.project_id === Number(proj)) && n.s <= we && n.e >= ws);
  // les plus tôt commencés d'abord, puis les plus longs, puis par horaire
  leaves.sort((a, b) => a.s.localeCompare(b.s) || diffDays(b.s, b.e) - diffDays(a.s, a.e) || (a.start_time || '').localeCompare(b.start_time || ''));

  // répartition en lignes sans chevauchement
  const lanes = [];
  const band = leaves.map((n) => {
    const s = maxIso(n.s, ws);
    const e = minIso(n.e, we);
    let lane = lanes.findIndex((end) => end < s);
    if (lane === -1) { lane = lanes.length; lanes.push(e); } else lanes[lane] = e;
    const col = diffDays(ws, s) + 1;
    const span = diffDays(s, e) + 1;
    const c = colorOf(n);
    const cont = `${n.s < ws ? '‹ ' : ''}${esc(n.title)}${n.e > we ? ' ›' : ''}`;
    return `<a href="#/bloc/${n.id}" class="band-item" data-id="${n.id}" style="grid-column:${col} / span ${span};grid-row:${lane + 1};--c:${c}" title="${esc(projName(n))}\n${esc(n.title)} · ${fmtShort(n.s)} → ${fmtShort(n.e)}${n.start_time ? ` · ${n.start_time}${n.end_time ? ` – ${n.end_time}` : ''}` : ''}">${cont}</a>`;
  }).join('');

  const days = [];
  for (let i = 0; i < 7; i++) {
    const d = addDays(ws, i);
    days.push({ d, hol: holidayName(d), we: isWeekend(d) });
  }

  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    <div class="toolbar">
      <div class="nav-arrows">
        <button type="button" class="icon-btn bordered" data-nav="-7" aria-label="Semaine précédente"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M9 3L5 7l4 4"/></svg></button>
        <button type="button" class="icon-btn bordered" data-nav="7" aria-label="Semaine suivante"><svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true"><path d="M5 3l4 4-4 4"/></svg></button>
      </div>
      <h1 class="page-title">Semaine ${isoWeek(ws)} · ${fmtShort(ws)} → ${fmtLong(we)}</h1>
      <button type="button" class="btn" data-nav="today">Aujourd'hui</button>
      <div class="chips push-right" role="group" aria-label="Filtrer par projet">
        <span class="muted">Projet :</span>
        <button type="button" class="fchip" data-proj="all" aria-pressed="${proj === 'all'}">Tous</button>
        ${store.projects.map((p) => `<button type="button" class="fchip" data-proj="${p.id}" aria-pressed="${String(p.id) === proj}"><span class="proj-chip-dot" style="background:${esc(p.color)}"></span>${esc(p.name)}</button>`).join('')}
      </div>
    </div>
    <div class="card week-card">
      <div class="week-inner">
        <div class="wk-grid wk-head">
          ${days.map(({ d, hol, we: w }) => `<div class="wk-day-head ${d === t0 ? 'today' : ''} ${w || hol ? 'off' : ''}" ${hol ? `title="${esc(hol)}"` : ''}>
            <div class="wk-dname">${DAYS_SHORT[parse(d).getDay()]}${hol ? ' · férié' : ''}</div><div class="wk-dnum">${parse(d).getDate()}</div></div>`).join('')}
        </div>
        <div class="wk-grid wk-body" style="grid-template-rows:repeat(${Math.max(1, lanes.length)}, 32px) minmax(48px, 1fr)">
          ${days.map(({ d, hol, we: w }, i) => `<div class="wk-col ${d === t0 ? 'today' : ''} ${w || hol ? 'off' : ''}" data-date="${d}" style="grid-column:${i + 1}"></div>`).join('')}
          ${band || '<div class="wk-empty">Aucun bloc cette semaine.</div>'}
        </div>
      </div>
    </div>
    <p class="muted page-note">Clic sur un bloc pour l'ouvrir. Double-clic dans la colonne d'un jour pour créer un bloc ce jour-là.</p>`;

  root.addEventListener('click', (e) => {
    const nav = e.target.closest('[data-nav]');
    if (nav) {
      const v = nav.dataset.nav;
      localStorage.setItem('rp.weekStart', v === 'today' ? mondayOf(t0) : addDays(ws, Number(v)));
      renderWeek(view);
      return;
    }
    const pj = e.target.closest('[data-proj]');
    if (pj) { localStorage.setItem('rp.weekProject', pj.dataset.proj); renderWeek(view); }
  });
  root.addEventListener('dblclick', async (e) => {
    const col = e.target.closest('.wk-col');
    if (!col) return;
    const projectId = proj !== 'all' ? Number(proj) : store.projectId;
    if (await blockDialog({ typeId: store.types[1]?.id, start: col.dataset.date, projectId })) refresh();
  });
}
