// Composants d'interface partagés : notifications, fenêtres de dialogue, formulaires de bloc / projet / tâche.
import { api, store } from './api.js';
import { showPlan, debounce } from './plan-preview.js';
import { esc, today, STATUS, PRIO, TASK_STATE, taskState, workDays, fmtLong, fmtShort, UNITS, POINT_UNITS, endOfDuration, inferDuration, fromMin, PALETTE, pointLabel, fileKind } from './util.js';

// action facultative : { label, run } affiche un bouton dans le toast (ex. « Annuler » après une suppression).
export function toast(msg, kind = 'info', action = null) {
  const root = document.getElementById('toasts');
  const el = document.createElement('div');
  el.className = `toast toast-${kind}`;
  el.setAttribute('role', kind === 'error' ? 'alert' : 'status');
  el.textContent = msg;
  if (action) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'toast-act';
    b.textContent = action.label;
    b.addEventListener('click', () => { el.remove(); action.run(); }, { once: true });
    el.appendChild(b);
  }
  root.appendChild(el);
  const ms = action ? 8000 : kind === 'error' || kind === 'warn' ? 5000 : 2500;
  setTimeout(() => el.classList.add('out'), ms);
  setTimeout(() => el.remove(), ms + 400);
}

// Va sur une vue après avoir rechargé les données (ex. un élément restauré, qui a un nouveau numéro).
export async function goTo(hash) {
  await store.load();
  if (location.hash === hash) window.dispatchEvent(new Event('rp:refresh')); else location.hash = hash;
}

// Après une suppression : toast « … mis à la corbeille » avec « Annuler », qui restaure aussitôt.
// after(res) est appelé après la restauration (par défaut : tout redessiner).
export function trashedToast(msg, res, after) {
  if (!res?.trash_id) { toast(msg, 'ok'); return; }
  toast(`${msg} · dans la corbeille`, 'ok', {
    label: 'Annuler',
    run: async () => {
      const r = await guard(() => api.post(`/api/trash/${res.trash_id}/restore`), 'Restauré');
      if (r) { if (after) await after(r); else window.dispatchEvent(new Event('rp:refresh')); }
    },
  });
}

export async function guard(fn, okMsg) {
  try {
    const r = await fn();
    if (okMsg) toast(okMsg, 'ok');
    return r;
  } catch (e) {
    toast(e.message, 'error');
    return undefined;
  }
}

// Fenêtre modale générique avec formulaire. onSubmit(form) peut lever une erreur pour rester ouverte.
export function modal({ title, body, submitLabel = 'Enregistrer', cancelLabel = 'Annuler', onSubmit, onMount, wide = false, extraButtons = '' }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root');
    const prevFocus = document.activeElement;
    const wrap = document.createElement('div');
    wrap.className = 'modal-backdrop';
    wrap.innerHTML = `
      <div class="modal ${wide ? 'modal-wide' : ''}" role="dialog" aria-modal="true" aria-labelledby="modal-title">
        <form novalidate>
          <div class="modal-head"><h2 id="modal-title">${esc(title)}</h2>
            <button type="button" class="icon-btn" data-close aria-label="Fermer">✕</button></div>
          <div class="modal-body">${body}</div>
          <div class="modal-foot">${extraButtons}<span class="spacer"></span>
            <button type="button" class="btn" data-close>${esc(cancelLabel)}</button>
            <button type="submit" class="btn btn-primary">${esc(submitLabel)}</button></div>
        </form>
      </div>`;
    root.appendChild(wrap);
    const form = wrap.querySelector('form');
    const close = (val) => {
      wrap.remove();
      document.removeEventListener('keydown', onKey, true);
      if (prevFocus && prevFocus.focus) prevFocus.focus();
      resolve(val);
    };
    const onKey = (e) => { if (e.key === 'Escape') { e.stopPropagation(); close(null); } };
    document.addEventListener('keydown', onKey, true);
    wrap.addEventListener('mousedown', (e) => { if (e.target === wrap) close(null); });
    wrap.querySelectorAll('[data-close]').forEach((b) => b.addEventListener('click', () => close(null)));
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const btn = form.querySelector('[type=submit]');
      btn.disabled = true;
      try {
        const r = await onSubmit(form, close);
        if (r !== false) close(r ?? true);
      } catch (err) {
        toast(err.message, 'error');
      } finally {
        btn.disabled = false;
      }
    });
    if (onMount) onMount(form, close);
    const first = form.querySelector('input:not([type=hidden]),select,textarea');
    if (first) first.focus();
  });
}

const val = (form, name) => form.elements[name]?.value ?? '';

function parentOptions(selected, excludeIds = [], projectId = store.projectId) {
  const ex = new Set(excludeIds);
  const opts = store.flat((n) => !ex.has(n.id), projectId).map((n) =>
    `<option value="${n.id}" ${n.id === selected ? 'selected' : ''}>${'\u00a0\u00a0\u00a0'.repeat(n.depth)}${esc(n.title)}</option>`);
  return `<option value="">(Racine du projet)</option>${opts.join('')}`;
}

function typeOptions(selected) {
  return store.types.map((t) => `<option value="${t.id}" ${t.id === selected ? 'selected' : ''}>${esc(t.name)}</option>`).join('');
}

const tplCount = (t) => t?.tasks?.length || 0;
const tplText = (t) => {
  const n = tplCount(t);
  const pts = (t?.tasks || []).filter((x) => x.offset != null).length;
  return `Créer les tâches proposées par le type (${n}${pts ? `, dont ${pts} point${pts > 1 ? 's' : ''} de contrôle daté${pts > 1 ? 's' : ''}` : ''})`;
};

// Date de fin et horaires par défaut d'un type (durée en jours ouvrés, heures, semaines ou mois).
function typeDefaults(t, s) {
  const unit = t && UNITS[t.duration_unit] ? t.duration_unit : 'days';
  const n = t ? t.default_duration : 1;
  const e = endOfDuration(s, n, unit);
  const timed = !!(t && t.timed) || unit === 'hours';
  const hours = unit === 'hours' ? n : 1;
  return { e, st: timed ? '09:00' : '', et: timed ? hoursAfter('09:00', hours) : '', n, unit };
}

// Heure de fin n heures après st, plafonnée à 23:59 (un bloc horaire tient dans une journée).
const hoursAfter = (st, n) => { const [h, m] = st.split(':').map(Number); return fromMin(Math.min(h * 60 + m + n * 60, 23 * 60 + 59)); };

const unitOptions = (selected) => Object.entries(UNITS).map(([k, v]) =>
  `<option value="${k}" ${k === selected ? 'selected' : ''}>${v.label}</option>`).join('');

// Statuts permis pour un bloc (règle serveur check_status) : une feuille (isCheck) a un statut libre ;
// un bloc qui a des éléments à faire est « Validé » si et seulement si tout est clos. « Échoué » est toujours permis.
export function allowedStatus(node) {
  const open = node && !node.isCheck ? node.open : null;
  return (k) => open === null || k === 'echoue' || (k === 'valide' ? open === 0 : open > 0);
}

// Création ou modification d'un bloc. projectId : projet de rattachement d'un nouveau bloc (courant par défaut).
// Sans parent imposé, la création propose de choisir le projet ; un bloc existant reste dans son projet.
// Passer un bloc en « Échoué » demande ensuite le statut de son parent (askAfterFailure).
// Un début déplacé propose ensuite de recaler les points de contrôle (askRecal).
export async function blockDialog(opts = {}) {
  const saved = await blockForm(opts);
  if (saved?.late_points?.length) lateToast(saved.late_points);
  if (saved?.recal?.length) await askRecal(saved.recal);
  if (saved && saved.status === 'echoue' && opts.block?.status !== 'echoue' && saved.parent_id != null) {
    await askAfterFailure(saved.title, saved.parent_id);
  }
  return saved;
}

// Points de contrôle créés après la fin de leur bloc : créés quand même, on prévient.
export function lateToast(labels) {
  const n = labels.length;
  toast(`${n > 1 ? `${n} points de contrôle tombent` : 'Un point de contrôle tombe'} après la fin du bloc : ${labels.join(', ')}`, 'warn');
}

// Après un déplacement : une question par bloc dont le début a changé et qui a des points de contrôle à recaler
// (ouverts, échéance non retouchée à la main). Le serveur recalcule les dates (POST /api/blocks/{id}/recal).
export async function askRecal(list) {
  let changed = false;
  for (const r of list) {
    const n = r.tasks.length;
    const ok = await modal({
      title: 'Recaler les points de contrôle ?',
      submitLabel: n > 1 ? `Recaler les ${n} échéances` : "Recaler l'échéance",
      cancelLabel: 'Garder les dates',
      body: `<p>Le début de <strong>« ${esc(r.title)} »</strong> passe du ${fmtLong(r.old_start)} au ${fmtLong(r.new_start)}.
          ${n > 1 ? `Ses ${n} points de contrôle encore ouverts peuvent suivre` : 'Son point de contrôle encore ouvert peut suivre'} :</p>
        <ul class="recal-list">${r.tasks.map((t) => `<li><span>${esc(t.label)}</span>
          <span class="recal-dates">${t.old ? fmtShort(t.old) : 'sans date'} → <strong>${fmtShort(t.new)}</strong>${t.late ? ' <span class="pill pill-late">après la fin du bloc</span>' : ''}</span></li>`).join('')}</ul>
        <p class="hint">Les tâches validées ou échouées, et les échéances changées à la main, ne bougent pas.</p>`,
      onSubmit: () => api.post(`/api/blocks/${r.block_id}/recal`),
    });
    if (ok) changed = true;
  }
  if (changed) { await store.load(); toast('Échéances recalées', 'ok'); }
  return changed;
}

// Pastilles d'une tâche issue d'un point de contrôle : décalage (J+30, 1 mois…) et alerte si après la fin du bloc.
export function pointTags(x) {
  if (x.point_offset == null) return '';
  const end = store.nodeById.get(x.block_id)?.end_date;
  const u = POINT_UNITS[x.point_unit] || POINT_UNITS.cal;
  return `<span class="pill pill-point" title="Point de contrôle : ${x.point_offset} ${u.label} après le début du bloc${x.due_manual ? ' (échéance changée à la main)' : ''}">${esc(pointLabel(x.point_offset, x.point_unit))}${x.due_manual ? ' ✎' : ''}</span>${
    end && x.due_date && x.due_date > end ? '<span class="pill pill-late" title="Échéance après la fin du bloc">après la fin du bloc</span>' : ''}`;
}

function blockForm({ block = null, parentId = null, typeId = null, start = null, projectId = null } = {}) {
  const editing = !!block;
  const pid = editing ? block.project_id
    : parentId != null ? store.nodeById.get(parentId)?.project_id
      : (projectId ?? store.projectId);
  const pickProject = !editing && parentId == null && store.projects.length > 1;
  const node = editing ? store.nodeById.get(block.id) : null;
  // sous-blocs rattachés : les dates doivent englober leur période (les détachés peuvent déborder)
  const hasKids = !!(node && node.kidS);
  // statut calculé si le bloc a des tâches ou des sous-blocs rattachés : Validé quand tout est clos (règle serveur db.sync_status).
  // Un bloc sans tâche ni sous-bloc rattaché (isCheck) se valide à la main : statut libre.
  const derived = !!(node && !node.isCheck);
  const openTasks = derived ? node.open : 0;
  const autoDone = derived && !openTasks;
  const allowed = allowedStatus(node);
  const type = store.typeById.get(editing ? block.type_id : typeId) || store.types[0];
  const detached = editing ? !!block.detached : !!type?.detached;
  const parentSel = editing ? block.parent_id : parentId;
  const s = editing ? node.s : (start || today());
  const d = editing
    ? { e: node.e, st: block.start_time || '', et: block.end_time || '' }
    : typeDefaults(type, s);
  const e = d.e;
  const st = d.st;
  const et = d.et;
  const dur = editing ? inferDuration(s, e, st, et) : { n: d.n, unit: d.unit };
  const exclude = editing ? store.descendantIds(block.id) : [];
  const body = `
    <div class="form-grid">
      <label class="full">Titre<input name="title" required maxlength="300" value="${esc(editing ? block.title : (type ? type.name : ''))}"></label>
      <label>Type<select name="type_id">${typeOptions(type ? type.id : null)}</select></label>
      ${pickProject ? `<label>Projet<select name="project_id">${store.projects.map((p) => `<option value="${p.id}" ${p.id === pid ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}</select></label>` : ''}
      <label>Rangé dans<select name="parent_id">${parentOptions(parentSel, exclude, pid)}</select></label>
      <label class="full check" id="det-row" ${parentSel != null ? '' : 'hidden'}><input type="checkbox" name="detached" ${detached ? 'checked' : ''}>
        <span>Ne pas étendre le bloc parent <span class="muted small">(il peut déborder de son parent et ne compte pas dans son statut : le parent sera « Validé sous réserve » de ce bloc)</span></span></label>
      <label>Début<input type="date" name="start_date" required value="${s}"></label>
      <label>Fin<input type="date" name="end_date" required value="${e}"></label>
      <label>Durée<span class="inline"><input type="number" name="dur_n" min="1" max="3650" value="${dur.n}" aria-label="Durée">
        <select name="dur_unit" aria-label="Unité de durée">${unitOptions(dur.unit)}</select></span></label>
      <p class="hint dur-hint" id="dur-hint"></p>
      ${hasKids ? `<p class="full hint">Ses sous-blocs occupent du ${fmtLong(node.kidS)} au ${fmtLong(node.kidE)} : les dates doivent englober cette période${node.attached.length < node.children.length ? ' (hors sous-blocs qui n\'étendent pas leur parent)' : ''}.</p>` : ''}
      <label>Heure de début<input type="time" name="start_time" value="${st}"></label>
      <label>Heure de fin<input type="time" name="end_time" value="${et}"></label>
      <p class="full hint">Laisser les heures vides pour un bloc « journée entière ». Avec des heures, le bloc apparaît dans la grille de la vue semaine.</p>
      <label>Statut<select name="status">${Object.entries(STATUS).filter(([k]) => allowed(k)).map(([k, v]) =>
        `<option value="${k}" ${(editing ? block.status : 'a_faire') === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
      ${autoDone ? '<p class="full hint">Tout est clos (tâches et sous-blocs validés ou échoués) : le bloc est validé. Tu peux aussi le marquer « Échoué ». Pour le rouvrir, rouvre une tâche ou un sous-bloc.</p>' : ''}
      ${openTasks ? `<p class="full hint">Passera en « Validé » automatiquement quand ${openTasks > 1 ? `ses ${openTasks} éléments restants seront clos` : "son dernier élément restant sera clos"} (tâches et sous-blocs validés ou échoués).</p>` : ""}
      <label class="full">Description<textarea name="description" rows="3" maxlength="20000">${esc(editing ? block.description : '')}</textarea></label>
      ${!editing ? `<label class="full check" id="tpl-row" ${tplCount(type) ? '' : 'hidden'}><input type="checkbox" name="with_template" checked> <span>${esc(tplText(type))}</span></label>` : ''}
    </div>`;
  return modal({
    title: editing ? 'Modifier le bloc' : 'Nouveau bloc',
    body,
    submitLabel: editing ? 'Enregistrer' : 'Créer le bloc',
    onMount(form) {
      const f = form.elements;
      // changer de projet : la liste « Rangé dans » montre les blocs de ce projet
      const detRow = form.querySelector('#det-row');
      const showDet = () => { detRow.hidden = !f.parent_id.value; };
      f.parent_id.addEventListener('change', showDet);
      if (f.project_id) f.project_id.addEventListener('change', () => { f.parent_id.innerHTML = parentOptions(null, [], Number(f.project_id.value)); showDet(); });
      const hint = form.querySelector('#dur-hint');
      const showHint = () => {
        if (!hint) return;
        const a = f.start_date.value, b = f.end_date.value;
        hint.textContent = a && b && b >= a ? `${fmtLong(a)} → ${fmtLong(b)} · ${workDays(a, b)} j ouvrés` : '';
      };
      // Durée → date de fin (et heure de fin pour une durée en heures).
      const applyDuration = () => {
        const a = f.start_date.value;
        if (!a) return;
        const unit = f.dur_unit.value;
        const n = Math.max(1, Math.floor(Number(f.dur_n.value) || 1));
        f.end_date.value = endOfDuration(a, n, unit);
        if (unit === 'hours') {
          if (!f.start_time.value) f.start_time.value = '09:00';
          f.end_time.value = hoursAfter(f.start_time.value, n);
        }
        showHint();
      };
      // Dates ou horaires modifiés à la main → la durée affichée suit.
      const syncDuration = () => {
        const r = inferDuration(f.start_date.value, f.end_date.value, f.start_time.value, f.end_time.value);
        f.dur_n.value = r.n;
        f.dur_unit.value = r.unit;
        showHint();
      };
      if (f.dur_n) {
        f.dur_n.addEventListener('input', () => { if (Number(f.dur_n.value) >= 1) applyDuration(); });
        f.dur_unit.addEventListener('change', applyDuration);
        f.start_date.addEventListener('change', applyDuration); // le début bouge, la durée est gardée
        f.end_date.addEventListener('change', syncDuration);
        f.end_time.addEventListener('change', syncDuration);
        f.start_time.addEventListener('change', () => (f.dur_unit.value === 'hours' ? applyDuration() : syncDuration()));
        showHint();
      }
      // changer de type pendant une création : reprendre nom, durée, horaires et tâches proposées du type
      form.elements.type_id.addEventListener('change', () => {
        if (editing) return;
        const t = store.typeById.get(Number(form.elements.type_id.value));
        if (!t) return;
        const titleEl = form.elements.title;
        if (!titleEl.value || store.types.some((x) => x.name === titleEl.value)) titleEl.value = t.name;
        if (form.elements.start_date) {
          const nd = typeDefaults(t, form.elements.start_date.value || today());
          form.elements.end_date.value = nd.e;
          form.elements.start_time.value = nd.st;
          form.elements.end_time.value = nd.et;
          f.dur_n.value = nd.n;
          f.dur_unit.value = nd.unit;
          showHint();
        }
        f.detached.checked = !!t.detached;
        const row = form.querySelector('#tpl-row');
        row.hidden = !tplCount(t);
        row.querySelector('span').textContent = tplText(t);
      });
    },
    async onSubmit(form) {
      const payload = {
        title: val(form, 'title'),
        type_id: Number(val(form, 'type_id')),
        parent_id: val(form, 'parent_id') ? Number(val(form, 'parent_id')) : null,
        start_time: val(form, 'start_time') || null,
        end_time: val(form, 'end_time') || null,
        status: val(form, 'status'),
        description: val(form, 'description'),
      };
      payload.detached = payload.parent_id != null && form.elements.detached.checked;
      if (!payload.title) throw new Error('Le titre est obligatoire.');
      payload.start_date = val(form, 'start_date');
      payload.end_date = val(form, 'end_date');
      if (!payload.start_date || !payload.end_date) throw new Error('Les dates sont obligatoires.');
      if (hasKids && (payload.start_date > node.kidS || payload.end_date < node.kidE)) {
        throw new Error(`Les dates doivent englober les sous-blocs (du ${fmtLong(node.kidS)} au ${fmtLong(node.kidE)}).`);
      }
      if (!editing) {
        payload.with_template = !!form.elements.with_template?.checked;
        if (payload.parent_id == null) payload.project_id = f_project(form) ?? pid;
      }
      const saved = editing ? await api.put(`/api/blocks/${block.id}`, payload) : await api.post('/api/blocks', payload);
      await store.load();
      toast(editing ? 'Bloc enregistré' : 'Bloc créé', 'ok');
      return saved;
    },
  });
}

const f_project = (form) => (form.elements.project_id ? Number(form.elements.project_id.value) : null);

// Création (project = null) ou modification d'un projet. Résout l'objet projet enregistré, 'deleted' après une suppression.
export function projectDialog(project = null) {
  const editing = !!project;
  const p = project || { name: '', description: '', start_date: today(), deadline: null, color: null };
  // création : un template (Bibliothèque > Templates) peut placer les blocs principaux entre le début et l'échéance
  const withTpl = !editing && store.templates.length > 0;
  const color = (p.color || '').toUpperCase();
  const inPalette = PALETTE.some(([c]) => c === color);
  const nBlocks = editing ? store.blocks.filter((b) => b.project_id === p.id).length : 0;
  return modal({
    title: editing ? 'Modifier le projet' : 'Nouveau projet',
    submitLabel: editing ? 'Enregistrer' : 'Créer le projet',
    wide: withTpl,
    body: `<div class="form-grid">
      <label class="full">Nom du projet<input name="name" required maxlength="200" value="${esc(p.name)}"></label>
      ${withTpl ? `<label class="full">Template<select name="template_id"><option value="">Aucun : projet vide</option>${store.templates.map((t) =>
        `<option value="${t.id}">${esc(t.name)}</option>`).join('')}</select></label>` : ''}
      <label>Début<input type="date" name="start_date" value="${p.start_date || ''}"></label>
      <label>Échéance<input type="date" name="deadline" value="${p.deadline || ''}"></label>
      ${withTpl ? '<div class="full pp" id="proj-plan" hidden></div>' : ''}
      <fieldset class="full"><legend>Couleur dans la vue Semaine${editing ? '' : ' (proposée automatiquement si tu ne choisis pas)'}</legend>
        <div class="swatches">${PALETTE.map(([c, label]) => `
          <label class="sw" title="${label}"><input type="radio" name="color" value="${c}" ${c === color ? 'checked' : ''}>
            <span style="background:${c}"></span><span class="sr-only">${label}</span></label>`).join('')}
          <label class="sw sw-custom" title="Autre couleur"><input type="radio" name="color" value="custom" ${color && !inPalette ? 'checked' : ''}>
            <input type="color" name="custom" value="${color || '#2563EB'}" aria-label="Couleur personnalisée"></label>
        </div></fieldset>
      <label class="full">Description<textarea name="description" rows="4" maxlength="20000">${esc(p.description)}</textarea></label></div>`,
    extraButtons: editing ? '<button type="button" class="btn btn-danger-ghost" data-act="delete-project">Supprimer le projet</button>' : '',
    onMount(form, close) {
      form.elements.custom.addEventListener('input', () => { form.querySelector('input[name=color][value=custom]').checked = true; });
      if (withTpl) {
        const box = form.querySelector('#proj-plan');
        const update = debounce(() => {
          const tid = Number(val(form, 'template_id'));
          box.hidden = !tid;
          if (tid) showPlan(box, { templateId: tid }, val(form, 'start_date'), val(form, 'deadline'));
        }, 150);
        ['template_id', 'start_date', 'deadline'].forEach((n) => form.elements[n].addEventListener('change', update));
      }
      form.querySelector('[data-act="delete-project"]')?.addEventListener('click', async () => {
        const msg = `Supprimer le projet « ${p.name} »${nBlocks ? ` et ses ${nBlocks} bloc${nBlocks > 1 ? 's' : ''}` : ''} ?\nIl part dans la corbeille avec le journal, les tâches et les fichiers de ses blocs : tu pourras le restaurer pendant 30 jours.`;
        if (!confirm(msg)) return;
        const res = await guard(() => api.del(`/api/projects/${p.id}`));
        if (res) {
          await store.load();
          close('deleted');
          trashedToast('Projet supprimé', res, (r) => goTo(`#/projet/${r.project_id}`));
        }
      });
    },
    async onSubmit(form) {
      const payload = { name: val(form, 'name'), start_date: val(form, 'start_date') || null, deadline: val(form, 'deadline') || null, description: val(form, 'description') };
      if (!payload.name) throw new Error('Le nom est obligatoire.');
      if (payload.start_date && payload.deadline && payload.deadline < payload.start_date) throw new Error("L'échéance doit être après la date de début.");
      const tid = withTpl ? Number(val(form, 'template_id')) : 0;
      if (tid) {
        if (!payload.start_date || !payload.deadline) throw new Error("Avec un template, la date de début et l'échéance sont obligatoires.");
        payload.template_id = tid;
      }
      let c = new FormData(form).get('color');
      if (c === 'custom') c = val(form, 'custom');
      if (c) payload.color = String(c).toUpperCase();
      const saved = editing ? await api.put(`/api/projects/${p.id}`, payload) : await api.post('/api/projects', payload);
      await store.load();
      const nb = saved.created_blocks;
      toast(editing ? 'Projet enregistré' : nb ? `Projet créé avec ${nb} bloc${nb > 1 ? 's' : ''}` : 'Projet créé', 'ok');
      if (saved.late_points?.length) lateToast(saved.late_points);
      return saved;
    },
  });
}

// Création ou modification d'une tâche : à faire, validée ou échouée. Une tâche qui passe « Échouée » demande ensuite
// le statut de son bloc (askAfterFailure).
export async function taskDialog(opts) {
  const r = await taskForm(opts);
  if (r && r.failed && !opts.task?.failed) await askAfterFailure(r.label, r.block_id);
  return r;
}

function taskForm({ task = null, blockIds = [], defaultBlockId = null }) {
  const editing = !!task;
  const ids = editing && !blockIds.includes(task.block_id) ? [...blockIds, task.block_id] : blockIds;
  const blockSel = ids.map((id) => {
    const n = store.nodeById.get(id);
    const sel = (editing ? task.block_id : defaultBlockId) === id ? 'selected' : '';
    return n ? `<option value="${id}" ${sel}>${esc(n.title)}</option>` : '';
  }).join('');
  return modal({
    title: editing ? 'Modifier la tâche' : 'Nouvelle tâche',
    body: `<div class="form-grid">
      <label class="full">Tâche<input name="label" required maxlength="500" value="${esc(editing ? task.label : '')}"></label>
      <label>Échéance<input type="date" name="due_date" value="${editing ? task.due_date || '' : ''}"></label>
      <label>Priorité<select name="priority">${Object.entries(PRIO).map(([k, v]) =>
        `<option value="${k}" ${(editing ? task.priority : 'normale') === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
      <label>Statut<select name="state">${Object.entries(TASK_STATE).map(([k, v]) =>
        `<option value="${k}" ${(editing ? taskState(task) : 'a_faire') === k ? 'selected' : ''}>${v.label}</option>`).join('')}</select></label>
      <label class="full">Bloc<select name="block_id">${blockSel}</select></label></div>`,
    async onSubmit(form) {
      const state = val(form, 'state');
      const payload = { label: val(form, 'label'), due_date: val(form, 'due_date') || null, priority: val(form, 'priority'), block_id: Number(val(form, 'block_id')),
        done: state === 'valide', failed: state === 'echoue' };
      if (!payload.label) throw new Error('Le libellé est obligatoire.');
      const saved = editing ? await api.put(`/api/tasks/${task.id}`, payload) : await api.post('/api/tasks', payload);
      await store.load();
      return saved;
    },
  });
}

// Après un échec (tâche ou bloc marqué « Échoué »), demander le statut du bloc parent, parmi les 4 statuts.
// Ceux qui contrediraient le calcul automatique sont grisés, avec la raison. Choisir « Échoué » remonte au niveau suivant.
export async function askAfterFailure(label, blockId) {
  let what = label;
  for (let id = blockId; id != null;) {
    const n = store.nodeById.get(id);
    if (!n) return;
    const choice = await failureDialog(what, n);
    if (choice !== 'echoue') return;
    what = n.title;
    id = n.parent_id;
  }
}

function failureDialog(what, n) {
  const allowed = allowedStatus(n);
  const open = n.open;
  const why = (k) => (k === 'valide'
    ? `il reste ${open} élément${open > 1 ? 's' : ''} à faire : il passera « Validé » tout seul quand ${open > 1 ? 'ils seront clos' : 'il sera clos'}`
    : 'tout est clos dans ce bloc : ajoute une tâche pour le reprendre');
  return modal({
    title: 'Échec : statut du bloc parent',
    submitLabel: 'Appliquer',
    body: `<p class="fail-q">« ${esc(what)} » a échoué. Quel statut pour <strong>« ${esc(n.title)} »</strong> ?</p>
      <fieldset class="status-choice"><legend class="sr-only">Statut de ${esc(n.title)}</legend>${Object.entries(STATUS).map(([k]) => `
        <label class="check ${allowed(k) ? '' : 'is-off'}"><input type="radio" name="status" value="${k}" ${k === n.status ? 'checked' : ''} ${allowed(k) ? '' : 'disabled'}>
          ${statusPill(k)}${k === n.status ? ' <span class="muted small">(actuel)</span>' : ''}${allowed(k) ? '' : ` <span class="muted small">${why(k)}</span>`}</label>`).join('')}
      </fieldset>`,
    async onSubmit(form) {
      const k = new FormData(form).get('status') || n.status;
      if (k !== n.status) {
        await api.put(`/api/blocks/${n.id}`, { status: k });
        await store.load();
      }
      return k;
    },
  });
}

// Pastille de statut. label : libellé à afficher à la place (ex. « Validé sous réserve de Suivi »).
export function statusPill(status, label = null) {
  const s = STATUS[status] || STATUS.a_faire;
  return `<span class="pill" style="background:${s.bg};color:${s.fg}">${esc(label || s.label)}</span>`;
}
// Case d'une tâche (ou d'un bloc à valider) dans les listes. Échouée : une croix rouge, l'état se change dans le dialogue
// (tâche) ou le dialogue du bloc. Dans un bloc échoué : un tiret, il n'y a plus rien à cocher.
export function checkCell(x, attr, label) {
  if (x.failed) return `<span class="state-mark fail-mark" role="img" aria-label="Échoué : ${esc(label)}" title="Échoué. Pour changer, ouvre ${x.isBlock ? 'le bloc' : 'la tâche'}.">✕</span>`;
  if (x.voided) return '<span class="state-mark void-mark" role="img" aria-label="Dans un bloc échoué" title="Dans un bloc échoué : plus rien à faire">–</span>';
  return `<input type="checkbox" ${attr} ${x.done ? 'checked' : ''} aria-label="${esc(label)}">`;
}
export function stateTag(x) {
  if (x.failed) return `<span class="pill pill-fail">${x.isBlock ? 'Échoué' : 'Échouée'}</span>`;
  if (x.voided) return '<span class="pill pill-void">Bloc échoué</span>';
  return '';
}
export function prioPill(p) {
  const s = PRIO[p] || PRIO.normale;
  return `<span class="pill pill-prio" style="background:${s.bg};color:${s.fg}">${s.label}</span>`;
}

// ----- fichiers (page d'un bloc et onglet Documents) -----
export function fileExt(a) {
  const k = fileKind(a.original_name, a.mime);
  return `<span class="ext" style="background:${k.bg};color:${k.fg}">${esc(k.ext)}</span>`;
}
// PDF et images : aperçu dans un nouvel onglet ; le reste s'ouvre dans l'application Windows (clic géré par la vue avec openFile).
export function fileOpenBtn(a) {
  return fileKind(a.original_name, a.mime).preview
    ? `<a class="btn btn-sm" href="/api/attachments/${a.id}/raw" target="_blank" rel="noopener">Aperçu</a>`
    : `<button type="button" class="btn btn-sm" data-open="${a.id}">Ouvrir</button>`;
}
export const openFile = (id) => guard(() => api.post(`/api/attachments/${id}/open`), 'Ouverture dans Windows…');
