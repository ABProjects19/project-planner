// Accueil : la liste des projets, avec pour chacun avancement, échéance, tâches en retard et description.
import { store } from './api.js';
import { esc, today, diffDays, fmtLong } from './util.js';
import { projectDialog } from './ui.js';

function card(p, t0) {
  const tasks = store.todoOf(p.id);
  // avancement : éléments traités (validés ou échoués) sur le total
  const done = tasks.filter((t) => t.closed).length;
  const failed = tasks.filter((t) => t.failed).length;
  const pct = tasks.length ? Math.round((done / tasks.length) * 100) : 0;
  const late = tasks.filter((t) => !t.closed && t.due_date && t.due_date < t0).length;
  const nBlocks = store.blocks.filter((b) => b.project_id === p.id).length;
  let dl = '<span class="muted">Pas d\'échéance</span>';
  if (p.deadline) {
    const d = diffDays(t0, p.deadline);
    const rel = d > 0 ? `J-${d}` : d === 0 ? "aujourd'hui" : `dépassée de ${-d} j`;
    dl = `<span class="${d < 0 ? 'late' : ''}">Échéance ${fmtLong(p.deadline)} · ${rel}</span>`;
  }
  return `
    <article class="card proj-card" style="--c:${esc(p.color)}" data-project="${p.id}">
      <div class="proj-top">
        <span class="proj-dot" aria-hidden="true"></span>
        <h2 class="proj-name"><a href="#/projet/${p.id}">${esc(p.name)}</a></h2>
        <button type="button" class="icon-btn" data-edit-project="${p.id}" aria-label="Modifier ${esc(p.name)}" title="Modifier le projet">
          <svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M13.5 3.5l3 3L7 16H4v-3z"/></svg></button>
      </div>
      ${p.description ? `<p class="proj-desc" title="${esc(p.description)}">${esc(p.description)}</p>` : '<p class="proj-desc muted">Pas de description.</p>'}
      <div class="proj-prog">
        <div class="proj-prog-line"><span>Avancement</span><strong>${pct} %</strong></div>
        <div class="meter"><div style="width:${pct}%"></div></div>
        <div class="kpi-sub">${done} tâche${done > 1 ? 's' : ''} traitée${done > 1 ? 's' : ''} sur ${tasks.length}${failed ? ` <span class="fail-count">(${failed} échec${failed > 1 ? 's' : ''})</span>` : ''} · ${nBlocks} bloc${nBlocks > 1 ? 's' : ''}</div>
      </div>
      <div class="proj-foot">
        <span class="proj-dl">${dl}</span>
        ${late ? `<a class="proj-late" href="#/taches" data-late="${p.id}">${late} tâche${late > 1 ? 's' : ''} en retard</a>` : '<span class="muted">Aucun retard</span>'}
      </div>
    </article>`;
}

export function renderHome(view) {
  const t0 = today();
  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    <div class="page">
      <div class="page-head">
        <div><h1 class="page-title">Projets</h1>
          <p class="muted">${store.projects.length} projet${store.projects.length > 1 ? 's' : ''}. Clique sur un projet pour ouvrir son planning, ou <a href="#/ensemble">vois-les tous sur une frise</a>.</p></div>
        <button type="button" class="btn btn-primary" data-act="new-project">+ Nouveau projet</button>
      </div>
      ${store.projects.length
        ? `<div class="proj-grid">${store.projects.map((p) => card(p, t0)).join('')}</div>`
        : '<div class="empty"><h2>Aucun projet</h2><p class="muted">Crée ton premier projet pour commencer à planifier.</p></div>'}
    </div>`;

  root.addEventListener('click', async (e) => {
    const ed = e.target.closest('[data-edit-project]');
    if (ed) {
      if (await projectDialog(store.projectById.get(Number(ed.dataset.editProject)))) renderHome(view);
      return;
    }
    const late = e.target.closest('[data-late]');
    if (late) {
      // la liste À faire s'ouvre filtrée sur ce projet
      const f = JSON.parse(localStorage.getItem('rp.taskFilter') || '{}');
      localStorage.setItem('rp.taskFilter', JSON.stringify({ ...f, project: late.dataset.late, phase: 'all' }));
      return;
    }
    if (e.target.closest('[data-act="new-project"]')) {
      const p = await projectDialog();
      if (p && p.id) {
        // nouveau projet : la frise s'ouvre sur sa position par défaut, pas sur celle du projet précédent
        Object.keys(sessionStorage).filter((k) => k.startsWith('rp.scroll.')).forEach((k) => sessionStorage.removeItem(k));
        location.hash = `#/projet/${p.id}`;
      }
      return;
    }
    // clic n'importe où sur la carte (hors bouton) : ouvrir le planning du projet
    const c = e.target.closest('[data-project]');
    if (c && !e.target.closest('a, button')) location.hash = `#/projet/${c.dataset.project}`;
  });
}
