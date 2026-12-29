// Aperçu du placement d'un template (calcul côté serveur : app/plan.py), dans l'éditeur de templates
// et dans le dialogue « Nouveau projet ».
import { api, store } from './api.js';
import { esc, fmtShort, fmtLong, diffDays, minIso, maxIso } from './util.js';

// Calcule l'aperçu et l'affiche dans el. source : { templateId } (template enregistré) ou { items } (brouillon).
// Renvoie le résultat ({ blocks, notes }) ou null si le placement est impossible (message affiché dans el).
export async function showPlan(el, source, start, deadline) {
  if (!start || !deadline) {
    el.innerHTML = '<p class="hint">Renseigne la date de début et l\'échéance pour voir où les blocs seront placés.</p>';
    return null;
  }
  const url = source.templateId ? `/api/templates/${source.templateId}/plan` : '/api/templates/plan';
  const body = { start_date: start, deadline, ...(source.items ? { items: source.items } : {}) };
  // une réponse plus ancienne que la dernière demande est ignorée (saisie rapide)
  const token = (el.rpToken = (el.rpToken || 0) + 1);
  let r;
  try {
    r = await api.post(url, body);
  } catch (e) {
    if (el.rpToken !== token) return null;
    el.innerHTML = `<p class="pp-error" role="alert">${esc(e.message)}</p>`;
    return null;
  }
  if (el.rpToken !== token) return null;
  el.innerHTML = planHtml(r.blocks, r.notes, start, deadline);
  return r;
}

function planHtml(blocks, notes, start, deadline) {
  const s0 = blocks.reduce((a, b) => minIso(a, b.start_date), start);
  const e0 = blocks.reduce((a, b) => maxIso(a, b.end_date), deadline);
  const span = diffDays(s0, e0) + 1;
  const pct = (iso) => (diffDays(s0, iso) / span) * 100;
  const rows = blocks.map((b) => {
    const t = store.typeById.get(b.type_id);
    const color = t ? t.color : '#6B7079';
    const left = pct(b.start_date);
    const width = Math.max(((diffDays(b.start_date, b.end_date) + 1) / span) * 100, 0.6);
    const dur = b.start_time ? `${b.start_time}–${b.end_time}` : `${b.work_days} j ouvré${b.work_days > 1 ? 's' : ''}`;
    return `
      <li class="pp-row">
        <span class="pp-name"><span class="pp-dot" style="background:${color}"></span><span class="pp-title">${esc(b.title)}</span>
          ${b.mode === 'variable' ? '<span class="pp-tag">variable</span>' : ''}</span>
        <span class="pp-track"><span class="pp-bar" style="left:${left}%;width:${width}%;background:${color}"></span></span>
        <span class="pp-dates">${b.start_date === b.end_date ? fmtShort(b.start_date) : `${fmtShort(b.start_date)} → ${fmtShort(b.end_date)}`} · ${dur}</span>
      </li>`;
  }).join('');
  return `
    <p class="pp-range">Du ${fmtLong(start)} à l'échéance du ${fmtLong(deadline)}</p>
    <ol class="pp-list">${rows}</ol>
    ${notes.length ? `<ul class="pp-notes">${notes.map((n) => `<li>${esc(n)}</li>`).join('')}</ul>` : ''}`;
}

// Appelle fn au plus une fois toutes les ms millisecondes (après la dernière modification).
export function debounce(fn, ms = 250) {
  let t = null;
  return (...a) => { clearTimeout(t); t = setTimeout(() => fn(...a), ms); };
}
