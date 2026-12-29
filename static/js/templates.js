// Bibliothèque > Templates de projet : blocs principaux ordonnés (durée fixe ou variable, lien avec le précédent),
// placés entre la date de début et l'échéance à la création d'un projet (calcul : app/plan.py).
import { api, store } from './api.js';
import { esc, today, addDays, UNITS } from './util.js';
import { guard, toast } from './ui.js';
import { showPlan, debounce } from './plan-preview.js';

export const LINKS = {
  after: 'À la suite',
  same_start: 'Même début que le précédent',
  overlap: 'À la suite, chevauchement permis',
};

export function libraryNav(active) {
  return `<nav class="subnav" aria-label="Bibliothèque">
      <a href="#/bibliotheque" ${active === 'types' ? 'aria-current="page"' : ''}>Types de blocs</a>
      <a href="#/bibliotheque/templates" ${active === 'templates' ? 'aria-current="page"' : ''}>Templates de projet</a>
    </nav>`;
}

const newItem = (t) => ({ type_id: t?.id ?? null, title: t?.name ?? '', mode: 'fixed', duration: t?.default_duration || 5,
  duration_unit: t?.duration_unit || 'days', min_days: null, link: 'after' });

function describe(tpl) {
  const n = tpl.items.length;
  const v = tpl.items.filter((i) => i.mode === 'variable').length;
  return `${n} bloc${n > 1 ? 's' : ''}${v ? `, dont ${v} variable${v > 1 ? 's' : ''}` : ''}`;
}

export function renderTemplates(view, selectedId) {
  let sel = selectedId === undefined ? Number(sessionStorage.getItem('rp.tplSel')) || store.templates[0]?.id || 'new' : selectedId;
  if (sel !== 'new' && !store.templates.some((t) => t.id === sel)) sel = store.templates[0]?.id || 'new';
  const saved = sel === 'new' ? null : store.templates.find((t) => t.id === sel);
  // brouillon de travail : modifié dans la page, enregistré d'un coup
  const blocTypes = store.types.filter((t) => !t.is_sub);
  const draft = saved
    ? { name: saved.name, description: saved.description, items: saved.items.map((i) => ({ ...i })) }
    : { name: '', description: '', items: [newItem(blocTypes[0] || store.types[0])] };
  // période d'essai de l'aperçu, gardée pendant la session
  const trial = JSON.parse(sessionStorage.getItem('rp.tplTrial') || 'null') || { start: today(), deadline: addDays(today(), 180) };

  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    <div class="page">
      <h1 class="page-title">Bibliothèque</h1>
      ${libraryNav('templates')}
      <p class="muted">Un template range les blocs principaux d'un type de projet dans l'ordre. À la création d'un projet, ils sont placés entre sa date de début et son échéance : les blocs à durée fixe gardent leur durée, les blocs variables se partagent le reste de la période.</p>
      <div class="type-grid tpl-grid">
        ${store.templates.map((t) => `
          <button type="button" class="type-card ${t.id === sel ? 'selected' : ''}" data-sel="${t.id}" aria-pressed="${t.id === sel}">
            <span class="type-main"><span class="type-name">${esc(t.name)}</span><span class="type-def">${describe(t)}</span></span>
          </button>`).join('')}
        <button type="button" class="type-new ${sel === 'new' ? 'selected' : ''}" data-sel="new">+ Nouveau template</button>
      </div>
      <form class="card section tpl-form" id="tpl-form" novalidate>
        <h2>${saved ? `Modifier : ${esc(saved.name)}` : 'Nouveau template'}</h2>
        <div class="tpl-head">
          <label class="field">Nom<input name="name" required maxlength="200" value="${esc(draft.name)}"></label>
          <label class="field"><span>Description <span class="muted small">(facultative)</span></span><input name="description" maxlength="20000" value="${esc(draft.description)}"></label>
        </div>
        <div class="tpl-cols" aria-hidden="true"><span>#</span><span>Type</span><span>Nom du bloc</span><span>Lien avec le bloc précédent</span><span>Durée</span><span></span></div>
        <ol class="tpl-items" id="tpl-items"></ol>
        <div><button type="button" class="btn btn-sm" data-act="add">+ Ajouter un bloc</button></div>
        <div class="form-actions">
          <button type="submit" class="btn btn-primary">${saved ? 'Enregistrer' : 'Créer le template'}</button>
          ${saved ? '<button type="button" class="btn btn-danger-ghost push-right" data-act="delete">Supprimer</button>' : ''}
        </div>
      </form>
      <section class="card section tpl-trial">
        <div class="section-head"><h2>Essayer le placement</h2>
          <span class="muted small">Les dates du template enregistré ou en cours de modification, sur une période d'essai</span></div>
        <div class="tpl-trial-dates">
          <label class="field">Début<input type="date" name="trial_start" value="${trial.start}"></label>
          <label class="field">Échéance<input type="date" name="trial_deadline" value="${trial.deadline}"></label>
        </div>
        <div class="pp" id="tpl-preview"></div>
      </section>
    </div>`;

  const form = root.querySelector('#tpl-form');
  const list = root.querySelector('#tpl-items');
  const preview = root.querySelector('#tpl-preview');
  const tStart = root.querySelector('[name=trial_start]');
  const tDeadline = root.querySelector('[name=trial_deadline]');

  const typeOpts = (selected) => {
    const opt = (t) => `<option value="${t.id}" ${t.id === selected ? 'selected' : ''}>${esc(t.name)}</option>`;
    const subs = store.types.filter((t) => t.is_sub);
    return blocTypes.map(opt).join('') + (subs.length ? `<optgroup label="Sous-blocs">${subs.map(opt).join('')}</optgroup>` : '');
  };
  const unitOpts = (u) => Object.entries(UNITS).map(([k, v]) => `<option value="${k}" ${k === u ? 'selected' : ''}>${v.label}</option>`).join('');

  const rowHtml = (it, i) => `
    <li class="tpl-item" data-i="${i}">
      <span class="tpl-num">${i + 1}</span>
      <label><span class="sr-only">Type du bloc ${i + 1}</span><select data-f="type_id">${typeOpts(it.type_id)}</select></label>
      <label><span class="sr-only">Nom du bloc ${i + 1}</span><input data-f="title" maxlength="300" value="${esc(it.title)}"></label>
      ${i === 0
        ? '<span class="tpl-first muted small">Démarre à la date de début du projet</span>'
        : `<label><span class="sr-only">Lien du bloc ${i + 1} avec le précédent</span><select data-f="link">${Object.entries(LINKS).map(([k, v]) =>
          `<option value="${k}" ${k === it.link ? 'selected' : ''}>${v}</option>`).join('')}</select></label>`}
      <span class="tpl-dur">
        <select data-f="mode" aria-label="Durée fixe ou variable du bloc ${i + 1}">
          <option value="fixed" ${it.mode === 'fixed' ? 'selected' : ''}>Fixe</option>
          <option value="variable" ${it.mode === 'variable' ? 'selected' : ''}>Variable</option></select>
        ${it.mode === 'fixed'
          ? `<input type="number" data-f="duration" min="1" max="3650" value="${it.duration}" aria-label="Durée du bloc ${i + 1}">
             <select data-f="duration_unit" aria-label="Unité">${unitOpts(it.duration_unit)}</select>`
          : `<span class="tpl-min"><input type="number" data-f="min_days" min="1" max="3650" value="${it.min_days ?? ''}" placeholder="—" aria-label="Minimum du bloc ${i + 1} en jours ouvrés">
             <span class="muted small">j ouvrés min. (facultatif)</span></span>`}
      </span>
      <span class="tpl-acts">
        <button type="button" class="icon-btn" data-move="-1" ${i === 0 ? 'disabled' : ''} title="Monter" aria-label="Monter le bloc ${i + 1}">↑</button>
        <button type="button" class="icon-btn" data-move="1" ${i === draft.items.length - 1 ? 'disabled' : ''} title="Descendre" aria-label="Descendre le bloc ${i + 1}">↓</button>
        <button type="button" class="icon-btn" data-remove ${draft.items.length === 1 ? 'disabled' : ''} title="Retirer" aria-label="Retirer le bloc ${i + 1}">✕</button>
      </span>
    </li>`;

  const payloadItems = () => draft.items.map((it, i) => ({
    type_id: it.type_id, title: (it.title || '').trim(), mode: it.mode, link: i === 0 ? 'after' : it.link,
    duration: Math.max(1, Math.floor(Number(it.duration) || 1)), duration_unit: it.duration_unit,
    min_days: it.mode === 'variable' && Number(it.min_days) >= 1 ? Math.floor(Number(it.min_days)) : null,
  }));

  const refreshPreview = debounce(() => {
    sessionStorage.setItem('rp.tplTrial', JSON.stringify({ start: tStart.value, deadline: tDeadline.value }));
    showPlan(preview, { items: payloadItems() }, tStart.value, tDeadline.value);
  });
  const drawItems = () => { list.innerHTML = draft.items.map(rowHtml).join(''); refreshPreview(); };
  drawItems();

  list.addEventListener('input', (e) => {
    const f = e.target.dataset.f;
    const li = e.target.closest('[data-i]');
    if (!f || !li) return;
    const it = draft.items[Number(li.dataset.i)];
    if (f === 'type_id') {
      // nouveau type : reprendre son nom (si le nom était celui d'un type) et sa durée par défaut
      const t = store.typeById.get(Number(e.target.value));
      it.type_id = t.id;
      if (!it.title || store.types.some((x) => x.name === it.title)) it.title = t.name;
      if (it.mode === 'fixed') { it.duration = t.default_duration; it.duration_unit = t.duration_unit; }
      drawItems();
      return;
    }
    it[f] = e.target.value;
    if (f === 'mode') { drawItems(); return; }
    refreshPreview();
  });
  // les <select> déclenchent aussi 'change' ; 'input' suffit pour tous les champs
  [tStart, tDeadline].forEach((x) => x.addEventListener('change', refreshPreview));

  root.addEventListener('click', async (e) => {
    const s = e.target.closest('[data-sel]');
    if (s) {
      const v = s.dataset.sel === 'new' ? 'new' : Number(s.dataset.sel);
      if (v !== 'new') sessionStorage.setItem('rp.tplSel', v);
      renderTemplates(view, v);
      return;
    }
    const mv = e.target.closest('[data-move]');
    if (mv) {
      const i = Number(mv.closest('[data-i]').dataset.i);
      const j = i + Number(mv.dataset.move);
      if (j < 0 || j >= draft.items.length) return;
      [draft.items[i], draft.items[j]] = [draft.items[j], draft.items[i]];
      drawItems();
      list.querySelector(`[data-i="${j}"] [data-move="${mv.dataset.move}"]:not([disabled])`)?.focus();
      return;
    }
    if (e.target.closest('[data-remove]')) {
      draft.items.splice(Number(e.target.closest('[data-i]').dataset.i), 1);
      drawItems();
      return;
    }
    if (e.target.closest('[data-act="add"]')) {
      draft.items.push(newItem(blocTypes[0] || store.types[0]));
      drawItems();
      list.querySelector('.tpl-item:last-child [data-f="type_id"]')?.focus();
      return;
    }
    if (e.target.closest('[data-act="delete"]')) {
      if (!confirm(`Supprimer le template « ${saved.name} » ?\nLes projets déjà créés avec lui ne changent pas.`)) return;
      if (await guard(() => api.del(`/api/templates/${sel}`), 'Template supprimé')) {
        sessionStorage.removeItem('rp.tplSel');
        await store.load();
        renderTemplates(view);
      }
    }
  });

  form.addEventListener('input', (e) => {
    if (e.target.name === 'name' || e.target.name === 'description') draft[e.target.name] = e.target.value;
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const payload = { name: draft.name.trim(), description: draft.description.trim(), items: payloadItems() };
    if (!payload.name) { toast('Le nom du template est obligatoire.', 'error'); form.elements.name.focus(); return; }
    const r = await guard(() => (saved ? api.put(`/api/templates/${sel}`, payload) : api.post('/api/templates', payload)),
      saved ? 'Template enregistré' : 'Template créé');
    if (r) {
      sessionStorage.setItem('rp.tplSel', r.id);
      await store.load();
      renderTemplates(view, r.id);
    }
  });
}
