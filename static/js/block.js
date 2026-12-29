// Page de détail d'un bloc : infos, sous-blocs, journal (éditeur riche), tâches, fichiers.
import { api, store } from './api.js';
import { esc, today, fmtShort, fmtLong, workDays, sanitize, fmtSize, icon } from './util.js';
import { blockDialog, taskDialog, toast, guard, statusPill, prioPill, modal, checkCell, stateTag, allowedStatus, askAfterFailure, trashedToast, goTo, pointTags, fileExt, fileOpenBtn, openFile } from './ui.js';

// Icône du bouton « Échec » d'une tâche (cercle barré), dessinée comme le crayon et la croix de la ligne.
const FAIL_ICON = '<svg width="15" height="15" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="8" cy="8" r="6"/><path d="M3.8 12.2l8.4-8.4"/></svg>';

const JODIT_CONFIG = {
  language: 'fr',
  toolbarAdaptive: false,
  minHeight: 180,
  height: 'auto',
  buttons: 'bold,italic,underline,strikethrough,|,ul,ol,|,paragraph,fontsize,brush,|,table,link,hr,|,align,|,undo,redo,eraser,fullsize',
  askBeforePasteHTML: false,
  askBeforePasteFromWord: false,
  defaultActionOnPaste: 'insert_as_html',
  showCharsCounter: false,
  showWordsCounter: false,
  showXPathInStatusbar: false,
  hidePoweredByJodit: true,
  uploader: { insertImageAsBase64URI: true },
  placeholder: "Qu'as-tu fait ? Texte, tableaux de résultats… (coller depuis Excel fonctionne)",
};

function makeEditor(el, html = '') {
  if (!window.Jodit) {
    // repli si l'éditeur n'a pas pu être chargé
    const ta = document.createElement('textarea');
    ta.rows = 6; ta.className = 'fallback-editor'; ta.value = html;
    el.replaceWith(ta);
    return { get value() { return ta.value.replace(/\n/g, '<br>'); }, destruct() {} };
  }
  const ed = window.Jodit.make(el, JODIT_CONFIG);
  ed.value = html;
  return ed;
}

// focus = { kind: 'entree' | 'tache' | 'fichier', id } : élément à montrer (ouvert depuis la recherche).
export async function renderBlock(view, id, focus = null) {
  const node = store.nodeById.get(id);
  if (!node) {
    view.innerHTML = '<div class="empty"><h2>Bloc introuvable</h2><p><a href="#/accueil">Retour aux projets</a></p></div>';
    return null;
  }
  const ids = store.descendantIds(id);
  const editors = [];
  let notes = [];
  let atts = [];
  const nameOf = (bid) => store.nodeById.get(bid)?.title || '';
  const blockOptions = (sel = id) => ids.map((bid) => {
    const n = store.nodeById.get(bid);
    return `<option value="${bid}" ${bid === sel ? 'selected' : ''}>${'\u00a0\u00a0\u00a0'.repeat(n.depth - node.depth)}${esc(n.title)}</option>`;
  }).join('');

  const root = document.createElement('div');
  view.replaceChildren(root);
  const path = store.path(id);
  const t = node.type || {};
  const kids = node.children;
  root.innerHTML = `
    <div class="page">
      <nav class="crumbs" aria-label="Fil d'Ariane"><a href="#/projet/${node.project_id}">${esc(store.projectOf(id)?.name || 'Planning')}</a>
        ${path.map((p, i) => (i < path.length - 1 ? `<span aria-hidden="true">›</span><a href="#/bloc/${p.id}">${esc(p.title)}</a>` : `<span aria-hidden="true">›</span><span aria-current="page">${esc(p.title)}</span>`)).join('')}</nav>
      <section class="card block-head" id="head"></section>
      <section class="card section" aria-labelledby="sb-title">
        <div class="section-head"><h2 id="sb-title">Sous-blocs</h2>
          <button type="button" class="btn" data-act="add-child">+ Ajouter un sous-bloc</button></div>
        ${kids.length ? `<div class="sub-grid">${kids.map((k) => `
          <a class="sub-card" href="#/bloc/${k.id}">
            <span class="swatch" style="background:${k.type?.color || '#999'}"></span>
            <span class="sub-main"><span class="sub-title">${esc(k.title)}</span>
              <span class="sub-meta">${fmtShort(k.s)} → ${fmtShort(k.e)} · ${workDays(k.s, k.e)} j ouvrés${k.files ? ` · ${k.files} fichier${k.files > 1 ? 's' : ''}` : ''}${k.children.length ? ` · ${k.children.length} sous-bloc${k.children.length > 1 ? 's' : ''}` : ''}</span></span>
            <span class="tree-count">${k.tot ? `${k.done}/${k.tot}` : ''}</span>${k.detached ? '<span class="muted small" title="N\'étend pas ce bloc et ne compte pas dans son statut">déborde</span>' : ''}${statusPill(k.status, store.statusLabel(k))}</a>`).join('')}</div>`
          : '<p class="muted">Aucun sous-bloc. Un bloc peut en contenir autant que tu veux, sur autant de niveaux que nécessaire.</p>'}
      </section>
      <div class="two-col">
        <section class="card section col-main" aria-labelledby="j-title">
          <h2 id="j-title">Journal</h2>
          <form class="journal-new" id="journal-new">
            <div class="journal-meta">
              <label>Date <input type="date" name="date" value="${today()}" required></label>
              ${ids.length > 1 ? `<label>Bloc <select name="block_id">${blockOptions()}</select></label>` : ''}
            </div>
            <div id="new-editor"></div>
            <div class="journal-actions">
              <label class="btn btn-ghost file-pick">${icon('doc', 'currentColor', 16)} Joindre des fichiers<input type="file" name="files" multiple hidden></label>
              <span class="muted small" id="picked"></span>
              <button type="submit" class="btn btn-primary push-right">Ajouter l'entrée</button>
            </div>
          </form>
          <div id="journal-list" class="journal-list"></div>
        </section>
        <div class="col-side">
          <section class="card section" aria-labelledby="t-title">
            <div class="section-head"><h2 id="t-title">Tâches</h2><span class="muted" id="t-count"></span></div>
            <ul class="task-list" id="task-list"></ul>
            <button type="button" class="link-btn" data-act="add-task">+ Ajouter une tâche</button>
          </section>
          <section class="card section" aria-labelledby="f-title">
            <h2 id="f-title">Fichiers</h2>
            <div class="dropzone" id="dropzone" tabindex="0" role="button" aria-label="Déposer des fichiers ou parcourir">
              Déposer des fichiers ici, ou <span class="as-link">parcourir</span>
              <input type="file" id="file-input" multiple hidden>
            </div>
            <div class="drop-opts">
              <label>Date <input type="date" id="file-date" value="${today()}"></label>
              ${ids.length > 1 ? `<label>Bloc <select id="file-block">${blockOptions()}</select></label>` : ''}
            </div>
            <div id="file-list"></div>
          </section>
        </div>
      </div>
    </div>`;

  // ----- en-tête -----
  const renderHead = () => {
    const n = store.nodeById.get(id);
    const pct = n.tot ? Math.round((n.done / n.tot) * 100) : 0;
    root.querySelector('#head').innerHTML = `
      <div class="head-main">
        <div class="pills"><span class="pill" style="background:${t.color}1A;color:${t.color}"><span class="swatch" style="background:${t.color}"></span>${esc(t.name || '')}</span>${statusPill(n.status, store.statusLabel(n))}</div>
        <h1>${esc(n.title)}</h1>
        ${n.description ? `<p class="desc">${esc(n.description).replace(/\n/g, '<br>')}</p>` : ''}
        <div class="head-actions">
          <button type="button" class="btn" data-act="edit">Modifier</button>
          ${outcomeButtons(n)}
          <button type="button" class="btn btn-danger-ghost" data-act="delete">Supprimer</button>
        </div>
      </div>
      <dl class="head-dates">
        <div><dt>Début</dt><dd>${fmtLong(n.s)}</dd></div>
        <div><dt>Fin</dt><dd>${fmtLong(n.e)}</dd></div>
        <div><dt>Durée</dt><dd>${workDays(n.s, n.e)} j ouvrés</dd></div>
        ${n.start_time ? `<div><dt>Horaire</dt><dd>${n.start_time}${n.end_time ? ` – ${n.end_time}` : ''}</dd></div>` : ''}
        ${n.attached.length ? `<div class="full hint">Englobe ${n.attached.length} sous-bloc${n.attached.length > 1 ? 's' : ''}</div>` : ''}
        ${n.attached.length < n.children.length ? `<div class="full hint">${n.children.length - n.attached.length} sous-bloc${n.children.length - n.attached.length > 1 ? 's peuvent' : ' peut'} déborder (n'étend pas ce bloc)</div>` : ''}
        ${n.detached ? '<div class="full hint">N\'étend pas son bloc parent et ne compte pas dans son statut</div>' : ''}
      </dl>
      <div class="head-progress">
        <div class="row-between"><span class="muted">Tâches traitées</span><strong>${n.done}/${n.tot}</strong></div>
        <div class="meter"><div style="width:${pct}%;background:${t.color}"></div></div>
        ${n.failed ? `<div class="small fail-count">${n.failed} échec${n.failed > 1 ? 's' : ''}</div>` : ''}
        ${n.attached.length ? `<div class="muted small">Inclut les tâches des sous-blocs${n.attached.length < n.children.length ? ', hors ceux qui n\'étendent pas ce bloc' : ''}</div>` : ''}
      </div>`;
  };

  // ----- tâches -----
  const renderTasks = () => {
    const t0 = today();
    // un bloc sans tâche ni sous-bloc a sa propre case « Bloc terminé » (= statut Terminé) ;
    // un parent liste les cases de ses sous-blocs sans tâche, à côté des tâches
    const list = store.todo.filter((x) => ids.includes(x.block_id));
    const nFailed = list.filter((x) => x.failed).length;
    root.querySelector('#t-count').textContent = `${list.filter((x) => x.closed).length}/${list.length} traitées${nFailed ? ` · ${nFailed} échec${nFailed > 1 ? 's' : ''}` : ''}`;
    root.querySelector('#task-list').innerHTML = list.length ? list.map((x) => {
      const late = !x.closed && x.due_date && x.due_date < t0;
      const cls = x.failed ? 'failed' : x.closed ? 'done' : '';
      if (x.isBlock) {
        const self = x.block_id === id;
        return `<li class="task task-block ${cls}">
        ${checkCell(x, `data-block-done="${x.block_id}"`, self ? 'Bloc validé' : x.label)}
        <div class="task-main"><div class="task-label">${self ? 'Bloc validé' : `<a href="#/bloc/${x.block_id}" class="plain">${esc(x.label)}</a>`}</div>
          <div class="task-meta"><span class="pill pill-block">Bloc</span>${stateTag(x)}
            <span class="task-due ${late ? 'late' : ''}">${late ? 'En retard · ' : 'Pour le '}${fmtShort(x.due_date)}</span>
            <span class="task-from">${x.failed ? 'Pour changer : « Modifier » le bloc' : 'Cocher passe le statut à « Validé »'}</span></div></div>
      </li>`;
      }
      return `<li class="task ${cls}" data-row-task="${x.id}">
        ${checkCell(x, `data-task="${x.id}"`, x.label)}
        <div class="task-main"><div class="task-label">${esc(x.label)}</div>
          <div class="task-meta">${prioPill(x.priority)}${stateTag(x)}${pointTags(x)}
            ${x.due_date ? `<span class="task-due ${late ? 'late' : ''}">${late ? 'En retard · ' : 'Pour le '}${fmtShort(x.due_date)}</span>` : ''}
            ${x.block_id !== id ? `<span class="task-from">${esc(nameOf(x.block_id))}</span>` : ''}</div></div>
        <span class="row-actions"><button type="button" class="icon-btn fail-btn" data-fail-task="${x.id}" aria-pressed="${!!x.failed}"
          aria-label="${x.failed ? `Annuler l'échec : ${esc(x.label)}` : `Échec : ${esc(x.label)}`}" title="${x.failed ? "Annuler l'échec (la tâche redevient à faire)" : 'Échec'}">${FAIL_ICON}</button>
        <button type="button" class="icon-btn" data-edit-task="${x.id}" aria-label="Modifier la tâche">✎</button>
        <button type="button" class="icon-btn" data-del-task="${x.id}" aria-label="Supprimer la tâche">✕</button></span>
      </li>`;
    }).join('') : '<li class="muted">Aucune tâche.</li>';
  };

  // ----- fichiers -----
  const fileRow = (a, compact = false) => {
    const note = a.note_id ? 'Joint au journal' : 'Fichier libre';
    return `<div class="file ${compact ? 'compact' : ''}"${compact ? '' : ` data-file="${a.id}"`}>
      ${fileExt(a)}
      <div class="file-main"><div class="file-name" title="${esc(a.original_name)}">${esc(a.original_name)}</div>
        ${compact ? '' : `<div class="file-meta">${note}${a.block_id !== id ? ` · ${esc(nameOf(a.block_id))}` : ''} · ${fmtSize(a.size)}</div>`}</div>
      ${fileOpenBtn(a)}
      ${compact ? '' : `<span class="row-actions">
        <a class="icon-btn" href="/api/attachments/${a.id}/raw?download=1" aria-label="Télécharger" title="Télécharger">⤓</a>
        <button type="button" class="icon-btn" data-redate="${a.id}" aria-label="Changer la date" title="Changer la date">✎</button>
        <button type="button" class="icon-btn" data-del-file="${a.id}" aria-label="Supprimer le fichier" title="Supprimer">✕</button></span>`}
    </div>`;
  };
  const renderFiles = () => {
    const byDay = new Map();
    for (const a of atts) { if (!byDay.has(a.date)) byDay.set(a.date, []); byDay.get(a.date).push(a); }
    root.querySelector('#file-list').innerHTML = atts.length
      ? [...byDay.entries()].map(([d, list]) => `<div class="file-day"><div class="file-day-title">${fmtLong(d)}</div>${list.map((a) => fileRow(a)).join('')}</div>`).join('')
      : '<p class="muted">Aucun fichier.</p>';
  };

  // ----- journal -----
  const renderJournal = () => {
    root.querySelector('#journal-list').innerHTML = notes.length ? notes.map((n) => {
      const files = atts.filter((a) => a.note_id === n.id);
      return `<article class="entry" data-note="${n.id}">
        <div class="entry-date">${fmtShort(n.date)}<span>${n.date.slice(0, 4)}</span></div>
        <div class="entry-main">
          ${n.block_id !== id ? `<div class="entry-from">${esc(nameOf(n.block_id))}</div>` : ''}
          <div class="entry-body rich">${sanitize(n.html)}</div>
          ${files.length ? `<div class="entry-files">${files.map((a) => fileRow(a, true)).join('')}</div>` : ''}
          <div class="entry-actions"><button type="button" class="link-btn" data-edit-note="${n.id}">Modifier</button>
            <button type="button" class="link-btn danger" data-del-note="${n.id}">Supprimer</button></div>
        </div></article>`;
    }).join('') : '<p class="muted">Aucune entrée pour l\'instant.</p>';
  };

  const loadSide = async () => {
    const q = ids.join(',');
    [notes, atts] = await Promise.all([api.get(`/api/notes?block_ids=${q}`), api.get(`/api/attachments?block_ids=${q}`)]);
    renderJournal();
    renderFiles();
  };
  const reloadStore = async () => { await store.load(); renderHead(); renderTasks(); };

  renderHead();
  renderTasks();
  await guard(loadSide);

  if (focus) {
    const sel = { entree: `[data-note="${focus.id}"]`, tache: `[data-row-task="${focus.id}"]`, fichier: `[data-file="${focus.id}"]` }[focus.kind];
    const el = sel && root.querySelector(sel);
    // l'adresse redevient celle du bloc : un rafraîchissement ne refait pas défiler la page
    history.replaceState(null, '', `#/bloc/${id}`);
    if (el) {
      el.classList.add('search-focus');
      el.scrollIntoView({ block: 'center' });
      setTimeout(() => el.classList.remove('search-focus'), 4000);
    } else toast("Cet élément n'est plus dans ce bloc.", 'error');
  }

  const newEditor = makeEditor(root.querySelector('#new-editor'));
  editors.push(newEditor);

  // ----- événements -----
  const form = root.querySelector('#journal-new');
  const pickedEl = root.querySelector('#picked');
  form.elements.files.addEventListener('change', () => {
    const fs = [...form.elements.files.files];
    pickedEl.textContent = fs.length ? fs.map((f) => f.name).join(', ') : '';
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const html = newEditor.value;
    const files = [...form.elements.files.files];
    const blockId = form.elements.block_id ? Number(form.elements.block_id.value) : id;
    const date = form.elements.date.value;
    if (!date) { toast('Choisis une date.', 'error'); return; }
    if (!html.replace(/<[^>]*>|&nbsp;|\s/g, '') && !files.length) { toast("L'entrée est vide.", 'error'); return; }
    const btn = form.querySelector('[type=submit]');
    btn.disabled = true;
    await guard(async () => {
      const note = await api.post('/api/notes', { block_id: blockId, date, html });
      for (const f of files) await api.upload(f, { blockId, date, noteId: note.id });
      newEditor.value = '';
      form.elements.files.value = '';
      pickedEl.textContent = '';
      await loadSide();
      await reloadStore();
    }, 'Entrée ajoutée');
    btn.disabled = false;
  });

  const upload = async (fileList) => {
    const files = [...fileList];
    if (!files.length) return;
    const date = root.querySelector('#file-date').value || today();
    const blockId = root.querySelector('#file-block') ? Number(root.querySelector('#file-block').value) : id;
    await guard(async () => {
      for (const f of files) await api.upload(f, { blockId, date });
      await loadSide();
      await reloadStore();
    }, files.length > 1 ? `${files.length} fichiers ajoutés` : 'Fichier ajouté');
  };
  const dz = root.querySelector('#dropzone');
  const fi = root.querySelector('#file-input');
  dz.addEventListener('click', () => fi.click());
  dz.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); fi.click(); } });
  fi.addEventListener('change', () => { upload(fi.files); fi.value = ''; });
  dz.addEventListener('dragover', (e) => { if (e.dataTransfer.types.includes('Files')) { e.preventDefault(); dz.classList.add('over'); } });
  dz.addEventListener('dragleave', () => dz.classList.remove('over'));
  dz.addEventListener('drop', (e) => { e.preventDefault(); dz.classList.remove('over'); upload(e.dataTransfer.files); });

  root.addEventListener('change', async (e) => {
    const cb = e.target.closest('[data-task], [data-block-done]');
    if (!cb) return;
    await guard(() => (cb.dataset.blockDone
      ? store.setBlockDone(cb.dataset.blockDone, cb.checked)
      : api.put(`/api/tasks/${cb.dataset.task}`, { done: cb.checked })));
    await reloadStore();
  });

  root.addEventListener('click', async (e) => {
    const el = (sel) => e.target.closest(sel);
    let x;
    if (el('[data-act="edit"]')) {
      if (await blockDialog({ block: store.nodeById.get(id) })) window.dispatchEvent(new Event('rp:refresh'));
    } else if (el('[data-act="delete"]')) {
      const n = store.nodeById.get(id);
      const sub = ids.length - 1;
      const msg = `Supprimer « ${n.title} »${sub ? ` et ses ${sub} sous-bloc${sub > 1 ? 's' : ''}` : ''} ?\nLe bloc part dans la corbeille avec son journal, ses tâches et ses ${n.files} fichier(s) : tu pourras le restaurer pendant 30 jours.`;
      if (!confirm(msg)) return;
      const parent = n.parent_id;
      const res = await guard(() => api.del(`/api/blocks/${id}`));
      if (res) {
        await store.load();
        location.hash = parent ? `#/bloc/${parent}` : '#/planning';
        trashedToast('Bloc supprimé', res, (r) => goTo(`#/bloc/${r.block_id}`));
      }
    } else if (el('[data-act="add-child"]')) {
      const n = store.nodeById.get(id);
      if (await blockDialog({ parentId: id, typeId: store.types[1]?.id || n.type_id, start: n.s })) window.dispatchEvent(new Event('rp:refresh'));
    } else if (el('[data-act="add-task"]')) {
      if (await taskDialog({ blockIds: ids, defaultBlockId: id })) { renderHead(); renderTasks(); }
    } else if ((x = el('[data-fail-task]'))) {
      // échec direct d'une tâche (ou annulation), puis la question sur le statut de son bloc
      const task = store.tasks.find((k) => k.id === Number(x.dataset.failTask));
      if (!task) return;
      const failNow = !task.failed;
      if (!(await guard(() => api.put(`/api/tasks/${task.id}`, { failed: failNow })))) return;
      await reloadStore();
      if (failNow) {
        await askAfterFailure(task.label, task.block_id);
        await reloadStore();
      }
    } else if ((x = el('[data-outcome]'))) {
      // boutons Réussite / Échec de l'en-tête : statut Validé ou Échoué, ou annulation
      const n = store.nodeById.get(id);
      const status = outcomeTarget(n, x.dataset.outcome);
      if (!status || !(await guard(() => api.put(`/api/blocks/${id}`, { status })))) return;
      await reloadStore();
      if (status === 'echoue' && n.parent_id != null) {
        await askAfterFailure(n.title, n.parent_id);
        await reloadStore();
      }
    } else if ((x = el('[data-edit-task]'))) {
      const task = store.tasks.find((k) => k.id === Number(x.dataset.editTask));
      if (task && (await taskDialog({ task, blockIds: ids }))) { renderHead(); renderTasks(); }
    } else if ((x = el('[data-del-task]'))) {
      if (!confirm('Supprimer cette tâche ? (récupérable 30 jours dans la corbeille)')) return;
      const res = await guard(() => api.del(`/api/tasks/${x.dataset.delTask}`));
      await reloadStore();
      if (res) trashedToast('Tâche supprimée', res);
    } else if ((x = el('[data-open]'))) {
      await openFile(x.dataset.open);
    } else if ((x = el('[data-del-file]'))) {
      const a = atts.find((k) => k.id === Number(x.dataset.delFile));
      if (!confirm(`Supprimer « ${a.original_name} » ? (récupérable 30 jours dans la corbeille)`)) return;
      const res = await guard(() => api.del(`/api/attachments/${a.id}`));
      await loadSide();
      await reloadStore();
      if (res) trashedToast('Fichier supprimé', res);
    } else if ((x = el('[data-redate]'))) {
      const a = atts.find((k) => k.id === Number(x.dataset.redate));
      const ok = await modal({
        title: 'Date du fichier',
        body: `<div class="form-grid"><label class="full">${esc(a.original_name)}<input type="date" name="date" value="${a.date}" required></label></div>`,
        onSubmit: (f) => api.put(`/api/attachments/${a.id}`, { date: f.elements.date.value }),
      });
      if (ok) await loadSide();
    } else if ((x = el('[data-del-note]'))) {
      if (!confirm('Supprimer cette entrée du journal ? Les fichiers joints restent dans la liste des fichiers. (récupérable 30 jours dans la corbeille)')) return;
      const res = await guard(() => api.del(`/api/notes/${x.dataset.delNote}`));
      await loadSide();
      if (res) trashedToast('Entrée supprimée', res);
    } else if ((x = el('[data-edit-note]'))) {
      const note = notes.find((k) => k.id === Number(x.dataset.editNote));
      const art = root.querySelector(`[data-note="${note.id}"] .entry-main`);
      art.innerHTML = `<div class="journal-meta"><label>Date <input type="date" class="edit-date" value="${note.date}"></label></div>
        <div class="edit-host"></div>
        <div class="journal-actions"><button type="button" class="btn" data-cancel-note>Annuler</button>
        <button type="button" class="btn btn-primary push-right" data-save-note="${note.id}">Enregistrer</button></div>`;
      const ed = makeEditor(art.querySelector('.edit-host'), note.html);
      editors.push(ed);
      art.dataset.editor = String(editors.length - 1);
    } else if (el('[data-cancel-note]')) {
      renderJournal();
    } else if ((x = el('[data-save-note]'))) {
      const art = x.closest('.entry-main');
      const ed = editors[Number(art.dataset.editor)];
      const date = art.querySelector('.edit-date').value;
      if (await guard(() => api.put(`/api/notes/${x.dataset.saveNote}`, { html: ed.value, date }), 'Entrée enregistrée')) {
        ed.destruct();
        await loadSide();
      }
    }
  });

  return () => editors.forEach((ed) => { try { ed.destruct(); } catch { /* déjà détruit */ } });
}

// Statut visé par les boutons de l'en-tête. Réussite : Validé (ou, sur un bloc sans tâche déjà validé, retour En cours).
// Échec : Échoué (ou, sur un bloc échoué, retour au statut que la règle automatique permet).
function outcomeTarget(n, kind) {
  const allowed = allowedStatus(n);
  if (kind === 'success') {
    if (n.status !== 'valide') return allowed('valide') ? 'valide' : null;
    return n.isCheck ? 'en_cours' : null;
  }
  if (n.status !== 'echoue') return 'echoue';
  return allowed('en_cours') ? 'en_cours' : 'valide';
}

// Boutons Réussite et Échec de l'en-tête d'un bloc. Réussite est grisé tant qu'il reste des éléments à faire,
// et quand le bloc est validé automatiquement (le rouvrir passe par ses tâches ou sous-blocs).
function outcomeButtons(n) {
  const ok = n.status === 'valide';
  const ko = n.status === 'echoue';
  const okTarget = outcomeTarget(n, 'success');
  const why = ok
    ? 'Validé automatiquement : rouvre une tâche ou un sous-bloc pour le rouvrir'
    : `Il reste ${n.open} élément${n.open > 1 ? 's' : ''} à faire : le bloc passera « Validé » tout seul quand ${n.open > 1 ? 'ils seront clos' : 'il sera clos'}`;
  return `<button type="button" class="btn btn-success" data-outcome="success" aria-pressed="${ok}" ${okTarget ? '' : 'disabled'}
      title="${esc(okTarget ? (ok ? 'Annuler la réussite (le bloc repasse En cours)' : 'Passer le bloc en « Validé »') : why)}">${ok ? '✓ Réussite' : 'Réussite'}</button>
    <button type="button" class="btn btn-fail" data-outcome="fail" aria-pressed="${ko}"
      title="${ko ? "Annuler l'échec" : 'Passer le bloc en « Échoué »'}">${ko ? '✕ Échec' : 'Échec'}</button>`;
}
