// Vue « À faire » : les tâches de tous les projets (ou d'un seul, au choix), groupées par échéance.
import { api, store } from './api.js';
import { esc, today, addDays, fmtShort, PRIO } from './util.js';
import { guard, prioPill, taskDialog, checkCell, stateTag, pointTags } from './ui.js';

export function renderTasks(view) {
  const t0 = today();
  const weekEnd = addDays(t0, 7);
  const f = JSON.parse(localStorage.getItem('rp.taskFilter') || '{}');
  const proj = f.project && store.projectById.has(Number(f.project)) ? Number(f.project) : null;
  // le filtre par phase n'a de sens que dans un projet donné
  const phase = proj && f.phase && store.nodeById.get(Number(f.phase))?.project_id === proj ? f.phase : 'all';
  const prio = f.prio || 'all';
  const showDone = !!f.done;
  const inPhase = phase !== 'all' ? new Set(store.descendantIds(Number(phase))) : null;

  // les blocs sans tâche s'y ajoutent comme des tâches (fait = statut « Validé », échéance = fin du bloc)
  // ouvert = ni validé, ni échoué, ni dans un bloc échoué (t.closed, calculé par store.build)
  const scope = proj ? store.todoOf(proj) : store.todo;
  const list = scope.filter((t) => (!inPhase || inPhase.has(t.block_id)) && (prio === 'all' || t.priority === prio) && (showDone || !t.closed));
  const open = scope.filter((t) => !t.closed).length;
  const groups = [
    ['late', 'En retard', (t) => !t.closed && t.due_date && t.due_date < t0],
    ['week', 'Cette semaine (7 jours)', (t) => !t.closed && t.due_date && t.due_date >= t0 && t.due_date <= weekEnd],
    ['later', 'Plus tard', (t) => !t.closed && t.due_date && t.due_date > weekEnd],
    ['nodate', 'Sans échéance', (t) => !t.closed && !t.due_date],
    ['done', 'Validées', (t) => t.done],
    ['failed', 'Échouées', (t) => t.failed || t.voided],
  ];
  const sortFn = (a, b) => (a.due_date || '9999') .localeCompare(b.due_date || '9999') || PRIO[a.priority].rank - PRIO[b.priority].rank;

  const pathText = (bid) => {
    const p = store.path(bid);
    const last = p.pop();
    const pr = store.projectOf(bid);
    const tag = !proj && pr ? `<span class="task-proj"><span class="proj-chip-dot" style="background:${esc(pr.color)}"></span>${esc(pr.name)}</span>` : '';
    return `${tag}${p.length ? `<span class="muted">${p.map((x) => esc(x.title)).join(' › ')} › </span>` : ''}${esc(last ? last.title : '')}`;
  };

  const table = (items, late) => `
    <div class="table-wrap"><table class="t">
      <thead><tr><th scope="col" style="width:6%">Fait</th><th scope="col" style="width:38%">Tâche</th><th scope="col" style="width:32%">Bloc</th><th scope="col" style="width:12%">Échéance</th><th scope="col" style="width:12%">Priorité</th></tr></thead>
      <tbody>${items.sort(sortFn).map((t) => `<tr class="${t.failed ? 'failed' : t.closed ? 'done' : ''}">
        <td>${checkCell(t, t.isBlock ? `data-block-done="${t.block_id}"` : `data-task="${t.id}"`, t.label)}</td>
        <th scope="row">${t.isBlock
          ? `<a href="#/bloc/${t.block_id}" class="cell-btn" title="Bloc sans tâche : fait quand son statut est « Validé »"><span class="pill pill-block">Bloc</span>${esc(t.label)}</a>`
          : `<button type="button" class="cell-btn" data-edit="${t.id}" title="Modifier">${esc(t.label)}</button>`}${stateTag(t)}${pointTags(t)}</th>
        <td><a href="#/bloc/${t.block_id}" class="plain">${pathText(t.block_id)}</a></td>
        <td class="${late ? 'late' : ''}">${t.due_date ? fmtShort(t.due_date) : '<span class="muted">–</span>'}</td>
        <td>${prioPill(t.priority)}</td></tr>`).join('')}</tbody>
    </table></div>`;

  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    <div class="page narrow">
      <div class="page-head">
        <div><h1 class="page-title">À faire</h1>
          <p class="muted">${open} tâche${open > 1 ? 's' : ''} ouverte${open > 1 ? 's' : ''} sur ${scope.length}, ${proj ? 'dans ce projet' : 'tous projets confondus'}, triées par échéance.</p></div>
        <label class="field">Projet<select id="f-project"><option value="">Tous les projets</option>
          ${store.projects.map((p) => `<option value="${p.id}" ${p.id === proj ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>
        ${proj ? `<label class="field">Phase<select id="f-phase"><option value="all">Toutes les phases</option>
          ${(store.rootsByProject.get(proj) || []).map((r) => `<option value="${r.id}" ${String(r.id) === phase ? 'selected' : ''}>${esc(r.title)}</option>`).join('')}</select></label>` : ''}
        <label class="field">Priorité<select id="f-prio"><option value="all">Toutes</option>
          ${Object.entries(PRIO).map(([k, v]) => `<option value="${k}" ${k === prio ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
        <label class="check"><input type="checkbox" id="f-done" ${showDone ? 'checked' : ''}> Afficher les tâches closes</label>
      </div>
      ${groups.map(([key, label, fn]) => {
        const items = list.filter(fn);
        if (!items.length) return '';
        return `<h2 class="group-title ${key === 'late' ? 'danger' : ''}">${key === 'late' ? '<span class="dot"></span>' : ''}${label} · ${items.length}</h2>${table(items, key === 'late')}`;
      }).join('') || '<div class="empty"><h2>Rien à faire</h2><p class="muted">Aucune tâche ne correspond aux filtres. Les tâches se créent depuis la page d\'un bloc.</p></div>'}
    </div>`;

  const saveFilter = () => {
    const project = root.querySelector('#f-project').value;
    localStorage.setItem('rp.taskFilter', JSON.stringify({
      project,
      phase: project === (proj ? String(proj) : '') ? (root.querySelector('#f-phase')?.value || 'all') : 'all',
      prio: root.querySelector('#f-prio').value,
      done: root.querySelector('#f-done').checked,
    }));
    renderTasks(view);
  };
  root.querySelector('#f-project').addEventListener('change', saveFilter);
  root.querySelector('#f-phase')?.addEventListener('change', saveFilter);
  root.querySelector('#f-prio').addEventListener('change', saveFilter);
  root.querySelector('#f-done').addEventListener('change', saveFilter);
  root.addEventListener('change', async (e) => {
    const cb = e.target.closest('[data-task], [data-block-done]');
    if (!cb) return;
    await guard(() => (cb.dataset.blockDone
      ? store.setBlockDone(cb.dataset.blockDone, cb.checked)
      : api.put(`/api/tasks/${cb.dataset.task}`, { done: cb.checked })));
    await store.load();
    renderTasks(view);
  });
  root.addEventListener('click', async (e) => {
    const b = e.target.closest('[data-edit]');
    if (!b) return;
    const task = store.tasks.find((t) => t.id === Number(b.dataset.edit));
    const p = store.path(task.block_id);
    const top = p[0];
    if (await taskDialog({ task, blockIds: top ? store.descendantIds(top.id) : [task.block_id] })) renderTasks(view);
  });
}
