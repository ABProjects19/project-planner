// Onglet « Documents » : tous les fichiers du projet courant, regroupés par étape (bloc principal), puis par sous-bloc.
// Consultation seulement : ajouter, redater ou supprimer un fichier se fait sur la page de son bloc.
import { api, store } from './api.js';
import { esc, fmtShort, fmtLong, fmtSize } from './util.js';
import { guard, fileExt, fileOpenBtn, openFile } from './ui.js';

const count = (n) => `${n} document${n > 1 ? 's' : ''}`;

export async function renderDocuments(view) {
  const root = document.createElement('div');
  view.replaceChildren(root);
  const project = store.project;
  const ids = store.flat().map((n) => n.id);
  const atts = ids.length ? await guard(() => api.get(`/api/attachments?block_ids=${ids.join(',')}`)) : [];
  if (!atts) return; // erreur déjà affichée par guard()

  // l'API trie du plus récent au plus ancien : l'ordre est gardé dans chaque bloc
  const byBlock = new Map();
  for (const a of atts) { if (!byBlock.has(a.block_id)) byBlock.set(a.block_id, []); byBlock.get(a.block_id).push(a); }

  const row = (a) => `<div class="file" data-file="${a.id}">
      ${fileExt(a)}
      <div class="file-main"><div class="file-name" title="${esc(a.original_name)}">${esc(a.original_name)}</div>
        <div class="file-meta">${fmtLong(a.date)} · ${a.note_id ? 'Joint au journal' : 'Fichier libre'} · ${fmtSize(a.size)}</div></div>
      ${fileOpenBtn(a)}
      <a class="icon-btn" href="/api/attachments/${a.id}/raw?download=1" aria-label="Télécharger ${esc(a.original_name)}" title="Télécharger">⤓</a>
      <a class="btn btn-sm btn-ghost" href="#/bloc/${a.block_id}/fichier/${a.id}" title="Voir ce document dans son bloc">Voir le bloc</a>
    </div>`;

  const steps = store.roots.map((r) => {
    const blocks = store.descendantIds(r.id).filter((id) => byBlock.has(id));
    if (!blocks.length) return '';
    const n = blocks.reduce((s, id) => s + byBlock.get(id).length, 0);
    const groups = blocks.map((id) => {
      const sub = store.path(id).slice(1).map((b) => esc(b.title)).join(' › ');
      const title = sub ? `<h3 class="file-day-title"><a class="plain" href="#/bloc/${id}">${sub}</a></h3>` : '';
      return `<div class="file-day" data-doc-block="${id}">${title}${byBlock.get(id).map(row).join('')}</div>`;
    }).join('');
    return `<section class="card section" data-doc-step="${r.id}">
      <div class="section-head"><h2 class="doc-step"><span class="swatch" style="background:${esc(r.type?.color || '#999')}"></span><a class="plain" href="#/bloc/${r.id}">${esc(r.title)}</a>
        <span class="muted small">${fmtShort(r.s)} → ${fmtShort(r.e)}</span></h2><span class="muted small">${count(n)}</span></div>
      ${groups}</section>`;
  }).join('');

  root.innerHTML = `
    <div class="page narrow">
      <h1 class="page-title">Documents</h1>
      <p class="muted">${esc(project.name)} · ${count(atts.length)}${atts.length ? ', regroupés par étape. Les étapes sans document ne sont pas affichées.' : ''}</p>
      ${steps || '<div class="empty"><h2>Aucun document</h2><p class="muted">Les documents s\'ajoutent sur la page d\'un bloc, dans « Fichiers » ou avec une entrée du journal.</p></div>'}
    </div>`;

  root.addEventListener('click', (e) => {
    const b = e.target.closest('[data-open]');
    if (b) openFile(b.dataset.open);
  });
}
