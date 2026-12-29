// Planning du projet courant : tableau de bord + frise Gantt hiérarchique (glisser, étirer, créer depuis la palette).
import { api, store } from './api.js';
import {
  esc, today, addDays, diffDays, minIso, maxIso, mondayOf, fmtShort, fmtLong, fmtRange, workDays,
} from './util.js';
import { timeAxis, shading, lanes, segments } from './gantt.js';
import { blockDialog, projectDialog, guard, askRecal } from './ui.js';

const ZOOM = { day: 36, week: 20, month: 6 };
const ROW = 40;
const refresh = () => window.dispatchEvent(new Event('rp:refresh'));

function dashboard() {
  const t0 = today();
  const p = store.project;
  const tasks = store.todoOf(p.id);
  // avancement : éléments traités (validés ou échoués) sur le total
  const done = tasks.filter((t) => t.closed).length;
  const failed = tasks.filter((t) => t.failed).length;
  const tot = tasks.length;
  const pct = tot ? Math.round((done / tot) * 100) : 0;
  const open = tasks.filter((t) => !t.closed);
  const late = open.filter((t) => t.due_date && t.due_date < t0);
  const next = open.filter((t) => t.due_date && t.due_date >= t0).sort((a, b) => (a.due_date < b.due_date ? -1 : 1)).slice(0, 3);
  const dl = p.deadline
    ? `<div class="kpi-value">${fmtLong(p.deadline)}</div><div class="kpi-sub">${(() => {
      const d = diffDays(t0, p.deadline);
      return d > 0 ? `J-${d} · ${workDays(addDays(t0, 1), p.deadline)} j ouvrés restants` : d === 0 ? "C'est aujourd'hui" : `Dépassée de ${-d} j`;
    })()}</div>`
    : `<div class="kpi-value kpi-muted">Non définie</div><button type="button" class="link-btn" data-act="project">Définir l'échéance</button>`;
  return `
  <section class="kpis" aria-label="Tableau de bord">
    <div class="card kpi"><div class="kpi-label">Avancement global</div>
      <div class="kpi-value">${pct} %</div>
      <div class="meter"><div style="width:${pct}%"></div></div>
      <div class="kpi-sub">${done} tâche${done > 1 ? 's' : ''} traitée${done > 1 ? 's' : ''} sur ${tot}${failed ? ` <span class="fail-count">(${failed} échec${failed > 1 ? 's' : ''})</span>` : ''}</div></div>
    <div class="card kpi"><div class="kpi-label">Échéance du projet</div>${dl}</div>
    <div class="card kpi"><div class="kpi-label">Tâches en retard</div>
      <div class="kpi-value ${late.length ? 'kpi-danger' : ''}">${late.length}</div>
      <a href="#/taches" class="kpi-link" data-act="tasks">Voir la liste À faire</a></div>
    <div class="card kpi"><div class="kpi-label">Prochaines échéances</div>
      ${next.length ? `<ul class="next-list">${next.map((t) => {
        const n = store.nodeById.get(t.block_id);
        return `<li><span class="next-date">${fmtShort(t.due_date)}</span><a href="#/bloc/${t.block_id}" title="${esc(n ? n.title : '')}">${esc(t.label)}</a></li>`;
      }).join('')}</ul>` : '<div class="kpi-sub">Aucune tâche datée à venir.</div>'}</div>
  </section>`;
}

export function renderPlanning(view) {
  const zoom = ZOOM[localStorage.getItem('rp.zoom')] ? localStorage.getItem('rp.zoom') : 'week';
  const ppd = ZOOM[zoom];
  const collapsed = new Set(JSON.parse(localStorage.getItem('rp.collapsed') || '[]'));
  // blocs affichés en compact : leurs sous-blocs sont dessinés à la suite, dans la barre du parent
  const compact = new Set(JSON.parse(localStorage.getItem('rp.compact') || '[]'));
  const t0 = today();
  const p = store.project;

  // ----- étendue de la frise -----
  let minD = addDays(t0, -14);
  let maxD = addDays(t0, 60);
  for (const n of store.nodeById.values()) if (n.project_id === p.id) { minD = minIso(minD, n.s); maxD = maxIso(maxD, n.e); }
  if (p.deadline) maxD = maxIso(maxD, p.deadline);
  const start = mondayOf(addDays(minD, -7));
  let end = addDays(mondayOf(addDays(maxD, 21)), 6);
  // la frise remplit au moins la largeur de l'écran
  const minDays = Math.ceil((window.innerWidth - 340) / ppd);
  if (diffDays(start, end) + 1 < minDays) end = addDays(mondayOf(addDays(start, minDays)), 6);
  const N = diffDays(start, end) + 1;
  const W = N * ppd;
  const xOf = (iso) => diffDays(start, iso) * ppd;

  // ----- lignes visibles -----
  const rows = [];
  const walk = (n) => {
    rows.push(n);
    if (n.children.length && !collapsed.has(n.id) && !compact.has(n.id)) n.children.forEach(walk);
  };
  store.roots.forEach(walk);
  const bodyH = Math.max(rows.length * ROW, 240);

  // ----- en-tête temporel et fond (week-ends, fériés) : communs avec la frise Ensemble (gantt.js) -----
  const axis = timeAxis({ start, end, ppd, scale: zoom === 'month' ? 'weeks' : 'days' });
  const shade = shading({ start, end, ppd });

  // Sous-blocs d'un parent compact : segments à la suite dans sa barre. Ceux qui se chevauchent passent sur une voie de plus.
  const segTip = {
    range: (c) => fmtRange(c.s, c.e),
    text: (c) => `${c.title}\n${c.type?.name || ''} · ${fmtRange(c.s, c.e)} · ${workDays(c.s, c.e)} j ouvrés\n${store.statusLabel(c)}${c.children.length ? `\n${c.children.length} sous-bloc${c.children.length > 1 ? 's' : ''}` : ''}${c.detached ? "\nN'étend pas son bloc parent" : ''}`,
  };
  const kidSegments = (n, left) => {
    const { placed, count } = lanes(n.children);
    return segments(placed, { xOf, ppd, left, top: 2, h: 26 / count, tip: segTip });
  };

  // ----- arbre (colonne gauche) + barres -----
  const tree = rows.map((n) => {
    const t = n.type || {};
    const kids = n.children.length > 0;
    const isCompact = kids && compact.has(n.id);
    const open = !collapsed.has(n.id) && !isCompact;
    return `<div class="tree-row ${n.depth === 0 && kids ? 'is-phase' : ''}" style="padding-left:${8 + n.depth * 20}px" data-id="${n.id}">
      ${kids ? `<button type="button" class="tree-toggle" data-toggle="${n.id}" aria-expanded="${open}" aria-label="${open ? 'Replier' : 'Déplier'} ${esc(n.title)}">
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none" stroke="currentColor" stroke-width="1.8" aria-hidden="true" style="transform:rotate(${open ? 90 : 0}deg)"><path d="M5 3l4 4-4 4"/></svg></button>` : '<span class="tree-spacer"></span>'}
      <span class="swatch" style="background:${t.color || '#999'}"></span>
      <a class="tree-title ${kids ? 'strong' : ''}" href="#/bloc/${n.id}" title="${esc(n.title)}">${esc(n.title)}</a>
      ${kids ? `<button type="button" class="tree-compact" data-compact="${n.id}" aria-pressed="${isCompact}"
        aria-label="${isCompact ? 'Une ligne par sous-bloc' : 'Sous-blocs à la suite dans la barre'} : ${esc(n.title)}"
        title="${isCompact ? 'Afficher une ligne par sous-bloc' : 'Afficher les sous-blocs à la suite, dans la barre'}">
        <svg width="16" height="14" viewBox="0 0 16 14" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><rect x="1" y="4" width="4" height="6" rx="1"/><rect x="6" y="4" width="3" height="6" rx="1"/><rect x="10" y="4" width="5" height="6" rx="1"/></svg></button>` : ''}
      <button type="button" class="tree-add" data-add="${n.id}" aria-label="Ajouter un sous-bloc dans ${esc(n.title)}" title="Ajouter un sous-bloc">+</button>
      <span class="tree-count" title="Tâches faites / total">${n.tot ? `${n.done}/${n.tot}` : ''}</span>
    </div>`;
  }).join('');

  const bars = rows.map((n, i) => {
    const t = n.type || {};
    const kids = n.children.length > 0;
    const kind = kids ? 'parent' : 'leaf';
    const isCompact = kids && compact.has(n.id);
    const left = xOf(n.s);
    const width = (diffDays(n.s, n.e) + 1) * ppd;
    const pct = n.tot ? Math.round((n.done / n.tot) * 100) : 0;
    const tip = `${n.title}\n${t.name || ''} · ${fmtRange(n.s, n.e)} · ${workDays(n.s, n.e)} j ouvrés${n.start_time ? ` · ${n.start_time}–${n.end_time || ''}` : ''}\n${store.statusLabel(n)}${n.tot ? ` · ${n.done}/${n.tot} tâches traitées` : ''}${n.failed ? ` · ${n.failed} échec${n.failed > 1 ? 's' : ''}` : ''}${n.files ? ` · ${n.files} fichier${n.files > 1 ? 's' : ''}` : ''}${n.detached ? "\nN'étend pas son bloc parent" : ''}${kids ? '\n(glisser déplace aussi les sous-blocs)' : ''}`;
    const labelIn = !isCompact && width >= 110;
    // en compact, un sous-bloc détaché peut dépasser de la barre : le nom se place après lui
    const outRight = isCompact ? n.children.reduce((a, c) => Math.max(a, xOf(c.e) + ppd), left + width) : left + width;
    const reserve = n.status === 'valide' && n.reserves.length;
    return `<div class="g-row" style="top:${i * ROW}px" data-row="${i}">
      <div class="bar bar-${kind} ${isCompact ? 'bar-compact' : ''} st-${n.status} ${reserve ? 'reserve' : ''} ${n.detached ? 'detached' : ''}" data-id="${n.id}" tabindex="0" role="button" aria-label="${esc(n.title)}, ${fmtRange(n.s, n.e)}"
        style="left:${left}px;width:${width}px;--c:${t.color || '#999'}" title="${esc(tip)}">
        ${labelIn ? `<span class="bar-label">${esc(n.title)}</span>` : ''}
        <span class="bar-prog" style="width:${pct}%"></span>
        ${isCompact ? kidSegments(n, left) : ''}
        <span class="h h-l" aria-hidden="true"></span><span class="h h-r" aria-hidden="true"></span>
      </div>
      ${!labelIn ? `<span class="bar-out" style="left:${outRight + 6}px">${esc(n.title)}</span>` : ''}
    </div>`;
  }).join('');

  const todayX = xOf(t0) + ppd / 2;
  const dlX = p.deadline ? xOf(p.deadline) + ppd / 2 : null;

  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    ${dashboard()}
    <div class="toolbar">
      <div class="seg" role="group" aria-label="Zoom">
        ${Object.keys(ZOOM).map((z) => `<button type="button" data-zoom="${z}" aria-pressed="${z === zoom}">${{ day: 'Jour', week: 'Semaine', month: 'Mois' }[z]}</button>`).join('')}
      </div>
      <button type="button" class="btn" data-act="today">Aujourd'hui</button>
      <button type="button" class="btn btn-primary" data-act="new">+ Nouveau bloc</button>
      <div class="palette">
        <span class="muted">Glisser sur la frise :</span>
        ${store.types.filter((t) => !t.is_sub).map((t) => `<span class="chip" draggable="true" data-type="${t.id}" title="Glisser sur une ligne pour créer un « ${esc(t.name)} » dedans"><span class="swatch" style="background:${t.color}"></span>${esc(t.name)}</span>`).join('')}
        <a href="#/bibliotheque" class="small-link">+ Nouveau type</a>
      </div>
      <button type="button" class="btn push-right" data-act="print">Imprimer / PDF</button>
    </div>
    <div class="gantt card">
      <div class="gantt-tree">
        <div class="gantt-head tree-head"><span>Phases et blocs</span><span>Tâches</span></div>
        ${tree || '<div class="tree-empty">Aucun bloc pour l\'instant.</div>'}
      </div>
      <div class="gantt-scroll" id="gantt-scroll">
        <div class="gantt-inner" style="width:${W}px">
          <div class="gantt-head tl-head">${axis}</div>
          <div class="gantt-body" id="gantt-body" style="height:${bodyH}px;background-size:${7 * ppd}px 100%">
            ${shade}${bars}
            <div class="today-line" style="left:${todayX - 1}px"></div>
            ${dlX !== null ? `<div class="dl-line" style="left:${dlX - 1}px"></div><div class="dl-diamond" style="left:${dlX - 6}px" title="Échéance du projet : ${fmtLong(p.deadline)}"></div>` : ''}
            ${rows.length ? '' : `<div class="gantt-empty" style="left:${Math.max(todayX - 200, 20)}px">Glisse un type de bloc depuis la palette jusqu'ici,<br>ou clique sur « + Nouveau bloc ».</div>`}
            <div class="drop-hint" id="drop-hint" hidden></div>
          </div>
        </div>
      </div>
    </div>
    <div class="legend">
      <span><i class="lg-today"></i>Aujourd'hui</span>
      <span><i class="lg-dl"></i>Échéance projet</span>
      <span><i class="lg-we"></i>Week-end</span>
      <span><i class="lg-hol"></i>Jour férié</span>
      <span><i class="lg-prog"></i>Tâches traitées</span>
      <span><i class="lg-valide"></i>Validé</span>
      <span><i class="lg-echoue"></i>Échoué</span>
      <span class="muted">Astuce : glisser une barre pour la déplacer, tirer ses bords pour changer ses dates, double-cliquer sur une ligne vide pour créer.</span>
    </div>`;

  // ----- interactions -----
  const scroll = root.querySelector('#gantt-scroll');
  const body = root.querySelector('#gantt-body');
  const saved = sessionStorage.getItem(`rp.scroll.${zoom}`);
  // par défaut : aujourd'hui, ou le début du projet si aujourd'hui tombe en dehors de sa période (projet futur ou passé)
  const own = [...store.nodeById.values()].filter((n) => n.project_id === p.id);
  const pS = own.reduce((a, n) => (a && a < n.s ? a : n.s), null);
  const pE = own.reduce((a, n) => (a && a > n.e ? a : n.e), null);
  const homeX = pS && (t0 < pS || t0 > pE) ? xOf(pS) + ppd / 2 : todayX;
  scroll.scrollLeft = saved !== null ? Number(saved) : Math.max(0, homeX - 200);
  scroll.addEventListener('scroll', () => sessionStorage.setItem(`rp.scroll.${zoom}`, scroll.scrollLeft), { passive: true });

  root.addEventListener('click', async (e) => {
    const z = e.target.closest('[data-zoom]');
    if (z) {
      // garder la même date au centre en changeant de zoom
      const centerDate = addDays(start, Math.round((scroll.scrollLeft + scroll.clientWidth / 2) / ppd));
      localStorage.setItem('rp.zoom', z.dataset.zoom);
      sessionStorage.setItem(`rp.scroll.${z.dataset.zoom}`, Math.max(0, diffDays(start, centerDate) * ZOOM[z.dataset.zoom] - scroll.clientWidth / 2));
      refresh();
      return;
    }
    const cp = e.target.closest('[data-compact]');
    if (cp) {
      const id = Number(cp.dataset.compact);
      if (compact.has(id)) compact.delete(id); else { compact.add(id); collapsed.delete(id); }
      localStorage.setItem('rp.compact', JSON.stringify([...compact]));
      localStorage.setItem('rp.collapsed', JSON.stringify([...collapsed]));
      renderPlanning(view);
      return;
    }
    const tg = e.target.closest('[data-toggle]');
    if (tg) {
      const id = Number(tg.dataset.toggle);
      if (compact.has(id)) { compact.delete(id); collapsed.delete(id); } // déplier un bloc compact = revenir au détail
      else if (collapsed.has(id)) collapsed.delete(id); else collapsed.add(id);
      localStorage.setItem('rp.compact', JSON.stringify([...compact]));
      localStorage.setItem('rp.collapsed', JSON.stringify([...collapsed]));
      renderPlanning(view);
      return;
    }
    const add = e.target.closest('[data-add]');
    if (add) {
      const parent = store.nodeById.get(Number(add.dataset.add));
      if (await blockDialog({ parentId: parent.id, typeId: store.types[1]?.id, start: parent.s })) refresh();
      return;
    }
    const act = e.target.closest('[data-act]')?.dataset.act;
    if (act === 'today') scroll.scrollTo({ left: Math.max(0, todayX - 200), behavior: 'smooth' });
    if (act === 'print') window.print();
    if (act === 'tasks') {
      // la liste À faire s'ouvre filtrée sur ce projet
      const f = JSON.parse(localStorage.getItem('rp.taskFilter') || '{}');
      localStorage.setItem('rp.taskFilter', JSON.stringify({ ...f, project: String(p.id), phase: 'all' }));
    }
    if (act === 'project') {
      const r = await projectDialog(p);
      if (r === 'deleted') location.hash = '#/accueil'; else if (r) refresh();
    }
    if (act === 'new' && (await blockDialog({ typeId: store.types[0]?.id, start: t0 }))) refresh();
  });

  // Ouvrir un bloc au clavier
  body.addEventListener('keydown', (e) => {
    const bar = e.target.closest('.kid-seg, .bar');
    if (bar && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); location.hash = `#/bloc/${bar.dataset.id}`; }
  });

  // Double-clic sur une zone vide : créer un bloc à cette date, dans cette ligne
  body.addEventListener('dblclick', async (e) => {
    if (e.target.closest('.bar')) return;
    const r = body.getBoundingClientRect();
    const date = addDays(start, Math.floor((e.clientX - r.left) / ppd));
    const row = rows[Math.floor((e.clientY - r.top) / ROW)];
    if (await blockDialog({ parentId: row ? row.id : null, typeId: store.types[1]?.id, start: date })) refresh();
  });

  // ----- glisser / étirer une barre -----
  body.addEventListener('pointerdown', (e) => {
    // un segment de sous-bloc (parent compact) se glisse comme un bloc, à l'intérieur de la barre du parent
    const seg = e.target.closest('.kid-seg');
    const bar = seg || e.target.closest('.bar');
    if (!bar || e.button !== 0) return;
    e.preventDefault();
    const id = Number(bar.dataset.id);
    const n = store.nodeById.get(id);
    const leaf = n.children.length === 0;
    let mode = 'move';
    if (!seg && e.target.classList.contains('h-l')) mode = 'l';
    if (!seg && e.target.classList.contains('h-r')) mode = 'r';
    // un parent se redimensionne sans jamais couper ses sous-blocs rattachés (les détachés peuvent déborder)
    const maxS = n.kidS ?? n.e;
    const minE = n.kidE ?? n.s;
    const x0 = e.clientX;
    const followers = seg ? [{ el: seg, left: seg.offsetLeft, out: null }] : [...body.querySelectorAll('.bar')].filter((b) => {
      const bn = store.nodeById.get(Number(b.dataset.id));
      for (let q = bn; q; q = q.parent) if (q.id === id) return true;
      return false;
    }).map((b) => ({ el: b, left: b.offsetLeft, out: b.parentElement.querySelector('.bar-out') }));
    const outs = followers.map((f) => (f.out ? f.out.offsetLeft : 0));
    const w0 = bar.offsetWidth;
    const left0 = bar.offsetLeft;
    let dd = 0;
    let moved = false;
    const tip = document.createElement('div');
    tip.className = 'drag-tip';
    document.body.appendChild(tip);
    bar.setPointerCapture(e.pointerId);
    bar.classList.add('dragging');

    const range = () => {
      if (mode === 'move') return [addDays(n.s, dd), addDays(n.e, dd)];
      if (mode === 'l') return [minIso(addDays(n.s, dd), maxS), n.e];
      return [n.s, maxIso(addDays(n.e, dd), minE)];
    };
    const onMove = (ev) => {
      const dx = ev.clientX - x0;
      if (Math.abs(dx) > 3) moved = true;
      if (!moved) return;
      dd = Math.round(dx / ppd);
      const [s, en] = range();
      if (mode === 'move') {
        followers.forEach((f, k) => {
          f.el.style.left = `${f.left + dd * ppd}px`;
          if (f.out) f.out.style.left = `${outs[k] + dd * ppd}px`;
        });
      } else {
        bar.style.left = `${xOf(s)}px`;
        bar.style.width = `${(diffDays(s, en) + 1) * ppd}px`;
      }
      tip.textContent = `${fmtRange(s, en)} · ${workDays(s, en)} j ouvrés${mode === 'move' && !leaf ? ' (avec les sous-blocs)' : ''}`;
      tip.style.left = `${ev.clientX + 14}px`;
      tip.style.top = `${ev.clientY + 16}px`;
    };
    const onUp = async () => {
      bar.removeEventListener('pointermove', onMove);
      bar.removeEventListener('pointerup', onUp);
      bar.removeEventListener('pointercancel', onUp);
      tip.remove();
      bar.classList.remove('dragging');
      if (!moved) { location.hash = `#/bloc/${id}`; return; }
      if (dd === 0) { bar.style.left = `${left0}px`; bar.style.width = `${w0}px`; return; }
      const [s, en] = range();
      const res = await guard(() => (leaf || mode !== 'move'
        ? api.put(`/api/blocks/${id}`, { start_date: s, end_date: en })
        : api.post(`/api/blocks/${id}/shift`, { days: dd })));
      // début déplacé : proposer de recaler les points de contrôle, bloc par bloc
      if (res?.recal?.length) await askRecal(res.recal);
      refresh();
    };
    bar.addEventListener('pointermove', onMove);
    bar.addEventListener('pointerup', onUp);
    bar.addEventListener('pointercancel', onUp);
  });

  // ----- créer depuis la palette (glisser-déposer) -----
  const hint = root.querySelector('#drop-hint');
  root.querySelectorAll('.chip[data-type]').forEach((chip) => {
    chip.addEventListener('dragstart', (e) => {
      e.dataTransfer.setData('application/x-rp-type', chip.dataset.type);
      e.dataTransfer.effectAllowed = 'copy';
    });
  });
  const dropInfo = (e) => {
    const r = body.getBoundingClientRect();
    const date = addDays(start, Math.floor((e.clientX - r.left) / ppd));
    const idx = Math.floor((e.clientY - r.top) / ROW);
    return { date, row: rows[idx] || null, idx };
  };
  body.addEventListener('dragover', (e) => {
    if (!e.dataTransfer.types.includes('application/x-rp-type')) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    const { date, row, idx } = dropInfo(e);
    hint.hidden = false;
    hint.style.top = `${row ? idx * ROW : rows.length * ROW}px`;
    hint.style.left = `${xOf(date)}px`;
    hint.textContent = `${fmtShort(date)} · ${row ? `dans « ${row.title} »` : 'à la racine du projet'}`;
  });
  body.addEventListener('dragleave', (e) => { if (!body.contains(e.relatedTarget)) hint.hidden = true; });
  body.addEventListener('drop', async (e) => {
    const typeId = Number(e.dataTransfer.getData('application/x-rp-type'));
    if (!typeId) return;
    e.preventDefault();
    hint.hidden = true;
    const { date, row } = dropInfo(e);
    if (await blockDialog({ typeId, parentId: row ? row.id : null, start: date })) refresh();
  });
}
