// Bibliothèque : création et modification des types de blocs.
import { api, store } from './api.js';
import { esc, icon, ICONS, PALETTE, UNITS, unitShort, POINT_UNITS, pointDate, fmtLong, fmtShort, today } from './util.js';
import { guard, toast } from './ui.js';
import { libraryNav } from './templates.js';

// Une tâche proposée : libellé, décalage facultatif (vide = sans date) et unité.
const ptRow = (t) => `
  <div class="pt-row">
    <input name="pt_label" maxlength="500" value="${esc(t.label)}" placeholder="Ex. Relevé 1 mois" aria-label="Tâche proposée">
    <input type="number" name="pt_offset" min="0" max="3650" value="${t.offset ?? ''}" placeholder="sans date" aria-label="Décalage depuis le début du bloc (vide : sans date)">
    <select name="pt_unit" aria-label="Unité du décalage">${Object.entries(POINT_UNITS).map(([k, v]) =>
      `<option value="${k}" ${(t.unit || 'cal') === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select>
    <span class="pt-date" aria-live="polite"></span>
    <button type="button" class="icon-btn" data-act="del-pt" aria-label="Retirer cette tâche">✕</button>
  </div>`;

// Date d'exemple d'un point de contrôle, pour un bloc qui commencerait aujourd'hui.
function showPtDate(row) {
  const off = row.querySelector('[name=pt_offset]').value.trim();
  const unit = row.querySelector('[name=pt_unit]');
  unit.disabled = off === '';
  row.querySelector('.pt-date').textContent = off === '' || Number(off) < 0 ? 'sans date' : `→ ${fmtShort(pointDate(today(), off, unit.value))}`;
}

export function renderLibrary(view, selectedId) {
  let sel = selectedId === undefined ? Number(sessionStorage.getItem('rp.libSel')) || store.types[0]?.id || 'new' : selectedId;
  if (sel !== 'new' && !store.typeById.has(sel)) sel = store.types[0]?.id || 'new';
  const cur = sel === 'new'
    ? { name: '', color: '#2563EB', icon: 'box', default_duration: 5, duration_unit: 'days', timed: 0, tasks: [], uses: 0, is_sub: 0, detached: 0 }
    : store.typeById.get(sel);

  const card = (t) => `
            <button type="button" class="type-card ${t.id === sel ? 'selected' : ''}" data-sel="${t.id}" aria-pressed="${t.id === sel}">
              <span class="type-icon" style="background:${t.color}1A">${icon(t.icon, t.color)}</span>
              <span class="type-main"><span class="type-name">${esc(t.name)}</span>
                <span class="type-def">Par défaut : ${t.default_duration} ${unitShort(t.duration_unit)}${t.timed ? ', avec horaire' : ''}${t.detached ? ", n'étend pas le parent" : ''}</span>
                <span class="type-uses">${t.uses ? `Utilisé ${t.uses} fois` : 'Pas encore utilisé'}${t.tpl_uses ? ` · dans ${t.tpl_uses} template${t.tpl_uses > 1 ? 's' : ''}` : ''}</span></span>
            </button>`;
  const blocs = store.types.filter((t) => !t.is_sub);
  const subs = store.types.filter((t) => t.is_sub);

  const root = document.createElement('div');
  view.replaceChildren(root);
  root.innerHTML = `
    <div class="page">
      <h1 class="page-title">Bibliothèque</h1>
      ${libraryNav('types')}
      <p class="muted">Les types de blocs et de sous-blocs. Seuls les blocs apparaissent dans la palette du planning, pour la garder lisible. Crée les tiens, change leur couleur et leur durée par défaut.</p>
      <div class="two-col lib">
        <div class="col-main">
          <h2 class="type-group">Blocs <span class="muted small">glissés depuis la palette du planning</span></h2>
          <div class="type-grid" id="grid-blocs">
            ${blocs.map(card).join('')}
            <button type="button" class="type-new ${sel === 'new' ? 'selected' : ''}" data-sel="new">+ Nouveau type de bloc</button>
          </div>
          <h2 class="type-group">Sous-blocs <span class="muted small">absents de la palette : à créer avec le « + » d'une ligne ou depuis la page d'un bloc</span></h2>
          <div class="type-grid" id="grid-subs">
            ${subs.length ? subs.map(card).join('') : '<p class="muted small type-empty">Aucun type de sous-bloc. Ouvre un type et choisis « Sous-bloc » pour le retirer de la palette.</p>'}
          </div>
        </div>
        <form class="card section col-side type-form" id="type-form">
          <h2>${sel === 'new' ? 'Nouveau type' : `Modifier : ${esc(cur.name)}`}</h2>
          <label class="field">Nom<input name="name" required maxlength="100" value="${esc(cur.name)}"></label>
          <fieldset><legend>Couleur</legend>
            <div class="swatches">${PALETTE.map(([c, label]) => `
              <label class="sw" title="${label}"><input type="radio" name="color" value="${c}" ${c.toLowerCase() === cur.color.toLowerCase() ? 'checked' : ''}>
                <span style="background:${c}"></span><span class="sr-only">${label}</span></label>`).join('')}
              <label class="sw sw-custom" title="Autre couleur"><input type="radio" name="color" value="custom" ${PALETTE.some(([c]) => c.toLowerCase() === cur.color.toLowerCase()) ? '' : 'checked'}>
                <input type="color" name="custom" value="${cur.color}" aria-label="Couleur personnalisée"></label>
            </div></fieldset>
          <fieldset><legend>Icône</legend>
            <div class="icons">${Object.keys(ICONS).map((k) => `
              <label class="ic"><input type="radio" name="icon" value="${k}" ${k === cur.icon ? 'checked' : ''}><span>${icon(k)}</span><span class="sr-only">${k}</span></label>`).join('')}</div></fieldset>
          <label class="field">Durée par défaut
            <span class="inline"><input type="number" name="default_duration" min="1" max="3650" value="${cur.default_duration}">
              <select name="duration_unit">${Object.entries(UNITS).map(([k, v]) =>
                `<option value="${k}" ${cur.duration_unit === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></span></label>
          <fieldset><legend>Niveau</legend>
            <div class="level-opts">
              <label class="check"><input type="radio" name="is_sub" value="0" ${cur.is_sub ? '' : 'checked'}> Bloc <span class="muted small">(dans la palette du planning)</span></label>
              <label class="check"><input type="radio" name="is_sub" value="1" ${cur.is_sub ? 'checked' : ''}> Sous-bloc <span class="muted small">(masqué de la palette)</span></label>
            </div></fieldset>
          <label class="check"><input type="checkbox" name="timed" ${cur.timed ? 'checked' : ''}> Bloc avec horaire (9 h proposé à la création)</label>
          <label class="check"><input type="checkbox" name="detached" ${cur.detached ? 'checked' : ''}> <span>Ne pas étendre le bloc parent, par défaut <span class="muted small">(ex. un suivi de 2 mois rangé dans un test de 3 jours ; réglable ensuite bloc par bloc)</span></span></label>
          <fieldset class="pt-field"><legend>Tâches proposées à la création</legend>
            <p class="hint">Avec un décalage, la tâche devient un <strong>point de contrôle</strong> : son échéance est calculée depuis le début du bloc (J0 = jour de début ; week-end ou férié : jour ouvré le plus proche). Sans décalage, elle est créée sans date.</p>
            <div class="pt-list" id="pt-list">${(cur.tasks || []).map(ptRow).join('')}</div>
            <button type="button" class="btn btn-sm" data-act="add-pt">+ Ajouter une tâche</button>
            <p class="hint">Dates d'exemple pour un bloc qui commence aujourd'hui (${fmtLong(today())}).</p></fieldset>
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">${sel === 'new' ? 'Créer le type' : 'Enregistrer'}</button>
            ${sel !== 'new' ? (cur.uses || cur.tpl_uses
              ? `<span class="muted small push-right">Suppression impossible : type utilisé ${cur.uses ? `${cur.uses} fois` : ''}${cur.uses && cur.tpl_uses ? ' et ' : ''}${cur.tpl_uses ? `dans ${cur.tpl_uses} template${cur.tpl_uses > 1 ? 's' : ''}` : ''}</span>`
              : '<button type="button" class="btn btn-danger-ghost push-right" data-act="delete">Supprimer</button>') : ''}
          </div>
        </form>
      </div>
    </div>`;

  const form = root.querySelector('#type-form');
  form.elements.custom.addEventListener('input', () => { form.querySelector('input[name=color][value=custom]').checked = true; });
  const list = root.querySelector('#pt-list');
  list.querySelectorAll('.pt-row').forEach(showPtDate);
  list.addEventListener('input', (e) => { const r = e.target.closest('.pt-row'); if (r) showPtDate(r); });
  list.addEventListener('change', (e) => { const r = e.target.closest('.pt-row'); if (r) showPtDate(r); });
  root.addEventListener('click', async (e) => {
    if (e.target.closest('[data-act="add-pt"]')) {
      list.insertAdjacentHTML('beforeend', ptRow({ label: '', offset: null, unit: 'cal' }));
      showPtDate(list.lastElementChild);
      list.lastElementChild.querySelector('[name=pt_label]').focus();
      return;
    }
    const del = e.target.closest('[data-act="del-pt"]');
    if (del) { del.closest('.pt-row').remove(); return; }
    const s = e.target.closest('[data-sel]');
    if (s) {
      const v = s.dataset.sel === 'new' ? 'new' : Number(s.dataset.sel);
      if (v !== 'new') sessionStorage.setItem('rp.libSel', v);
      renderLibrary(view, v);
      return;
    }
    if (e.target.closest('[data-act="delete"]')) {
      if (!confirm(`Supprimer le type « ${cur.name} » ?`)) return;
      if (await guard(() => api.del(`/api/types/${sel}`), 'Type supprimé')) {
        sessionStorage.removeItem('rp.libSel');
        await store.load();
        renderLibrary(view);
      }
    }
  });
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const fd = new FormData(form);
    let color = fd.get('color');
    if (color === 'custom') color = fd.get('custom');
    const payload = {
      name: String(fd.get('name') || '').trim(),
      color: String(color || '#2563EB').toUpperCase(),
      icon: fd.get('icon') || 'box',
      default_duration: Number(fd.get('default_duration')) || 1,
      duration_unit: fd.get('duration_unit'),
      timed: form.elements.timed.checked,
      is_sub: fd.get('is_sub') === '1',
      detached: form.elements.detached.checked,
      tasks: [...list.querySelectorAll('.pt-row')].map((r) => {
        const off = r.querySelector('[name=pt_offset]').value.trim();
        return { label: r.querySelector('[name=pt_label]').value.trim(), offset: off === '' ? null : Number(off), unit: r.querySelector('[name=pt_unit]').value };
      }).filter((t) => t.label),
    };
    if (!payload.name) { toast('Le nom est obligatoire.', 'error'); return; }
    const saved = await guard(() => (sel === 'new' ? api.post('/api/types', payload) : api.put(`/api/types/${sel}`, payload)),
      sel === 'new' ? 'Type créé' : 'Type enregistré');
    if (saved) {
      sessionStorage.setItem('rp.libSel', saved.id);
      await store.load();
      renderLibrary(view, saved.id);
    }
  });
}
