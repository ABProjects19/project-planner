// Corbeille (éléments supprimés, restaurables 30 jours) et sauvegardes de la base (restaurables depuis l'application).
import { api, store } from './api.js';
import { esc, fmtLong, fmtSize, today, diffDays } from './util.js';
import { guard, toast, goTo } from './ui.js';

const KIND = {
  project: 'Projet', block: 'Bloc', note: 'Journal', task: 'Tâche', attachment: 'Fichier',
};

function nav(active) {
  return `<nav class="subnav" aria-label="Corbeille et sauvegardes">
      <a href="#/corbeille" ${active === 'trash' ? 'aria-current="page"' : ''}>Corbeille</a>
      <a href="#/sauvegardes" ${active === 'backups' ? 'aria-current="page"' : ''}>Sauvegardes</a>
    </nav>`;
}

const plural = (n, one, many) => `${n} ${n > 1 ? many : one}`;

// Contenu d'un élément de la corbeille : « 3 blocs · 5 tâches · 2 fichiers (1,2 Mo) »
function contents(it) {
  const c = it.counts;
  const parts = [];
  if (it.kind === 'project' || it.kind === 'block') {
    const sub = it.kind === 'block' ? c.blocks - 1 : c.blocks;
    if (sub) parts.push(it.kind === 'block' ? plural(sub, 'sous-bloc', 'sous-blocs') : plural(sub, 'bloc', 'blocs'));
    if (c.tasks) parts.push(plural(c.tasks, 'tâche', 'tâches'));
    if (c.notes) parts.push(plural(c.notes, 'entrée de journal', 'entrées de journal'));
  }
  if (c.attachments && it.kind !== 'attachment') parts.push(`${plural(c.attachments, 'fichier', 'fichiers')} (${fmtSize(it.size)})`);
  if (it.kind === 'attachment') parts.push(fmtSize(it.size));
  return parts.join(' · ');
}

export async function renderTrash(view) {
  const root = document.createElement('div');
  view.replaceChildren(root);
  const data = await api.get('/api/trash');
  const items = data.items;
  const t0 = today();

  const row = (it) => {
    const day = it.deleted_at.slice(0, 10);
    const left = Math.max(0, diffDays(t0, it.purge_on));
    return `
      <li class="trash-row" data-trash="${it.id}">
        <span class="trash-kind trash-${it.kind}">${KIND[it.kind] || it.kind}</span>
        <span class="trash-main">
          <span class="trash-label">${esc(it.label)}</span>
          <span class="muted small">${it.context ? `${esc(it.context)} · ` : ''}supprimé le ${fmtLong(day)} à ${it.deleted_at.slice(11, 16)}${contents(it) ? ` · ${contents(it)}` : ''}</span>
        </span>
        <span class="trash-left muted small" title="Supprimé définitivement le ${fmtLong(it.purge_on)}">${left ? `encore ${left} j` : 'dernier jour'}</span>
        <span class="trash-actions">
          <button type="button" class="btn btn-sm" data-restore="${it.id}">Restaurer</button>
          <button type="button" class="btn btn-sm btn-danger-ghost" data-purge="${it.id}">Supprimer définitivement</button>
        </span>
      </li>`;
  };

  root.innerHTML = `
    <div class="page">
      <h1 class="page-title">Corbeille et sauvegardes</h1>
      ${nav('trash')}
      <div class="section-head trash-head">
        <p class="muted">Ce que tu supprimes (projet, bloc, entrée de journal, tâche, fichier) reste ici ${data.retention_days} jours, puis est effacé définitivement. Restaurer le remet à sa place.</p>
        ${items.length ? '<button type="button" class="btn btn-danger-ghost" data-act="empty">Vider la corbeille</button>' : ''}
      </div>
      ${items.length
        ? `<ul class="card trash-list">${items.map(row).join('')}</ul>`
        : '<div class="empty"><h2>La corbeille est vide</h2><p class="muted">Les éléments supprimés apparaîtront ici.</p></div>'}
    </div>`;

  root.addEventListener('click', async (e) => {
    const el = (sel) => e.target.closest(sel);
    let x;
    if ((x = el('[data-restore]'))) {
      const it = items.find((k) => k.id === Number(x.dataset.restore));
      const r = await guard(() => api.post(`/api/trash/${it.id}/restore`));
      if (!r) return;
      await store.load();
      const where = r.kind === 'project' ? `#/projet/${r.project_id}` : r.block_id ? `#/bloc/${r.block_id}` : null;
      toast(`« ${it.label} » restauré${r.root_moved ? ' (son bloc parent n\'existe plus : il est à la racine du projet)' : ''}`, 'ok',
        where ? { label: 'Ouvrir', run: () => goTo(where) } : null);
      renderTrash(view);
    } else if ((x = el('[data-purge]'))) {
      const it = items.find((k) => k.id === Number(x.dataset.purge));
      if (!confirm(`Supprimer définitivement « ${it.label} » ?\nCette fois, il ne pourra plus être restauré (sauf depuis une sauvegarde, et sans ses fichiers).`)) return;
      if (await guard(() => api.del(`/api/trash/${it.id}`), 'Supprimé définitivement')) renderTrash(view);
    } else if (el('[data-act="empty"]')) {
      if (!confirm(`Vider la corbeille ?\nLes ${items.length} élément(s) seront supprimés définitivement, fichiers compris.`)) return;
      if (await guard(() => api.del('/api/trash'), 'Corbeille vidée')) renderTrash(view);
    }
  });
}

export async function renderBackups(view) {
  const root = document.createElement('div');
  view.replaceChildren(root);
  const data = await api.get('/api/backups');
  const items = data.items;

  root.innerHTML = `
    <div class="page">
      <h1 class="page-title">Corbeille et sauvegardes</h1>
      ${nav('backups')}
      <div class="section-head trash-head">
        <p class="muted">Une copie de la base est faite à chaque lancement de l'application, et avant chaque mise à jour de la base. Les ${data.keep} plus récentes sont gardées dans <code>data/sauvegardes/</code>.
          Elles contiennent les projets, blocs, journaux et tâches, <strong>pas les fichiers joints</strong> (protégés par la corbeille).</p>
        <button type="button" class="btn" data-act="backup">Sauvegarder maintenant</button>
      </div>
      ${items.length
        ? `<ul class="card trash-list">${items.map((b) => `
          <li class="trash-row" data-backup="${esc(b.name)}">
            <span class="trash-main">
              <span class="trash-label">${fmtLong(b.date)} à ${b.time}</span>
              <span class="muted small">${esc(b.label)} · ${fmtSize(b.size)}</span>
            </span>
            <span class="trash-actions"><button type="button" class="btn btn-sm" data-restore-backup="${esc(b.name)}">Restaurer</button></span>
          </li>`).join('')}</ul>`
        : '<div class="empty"><h2>Pas encore de sauvegarde</h2><p class="muted">La première sera faite au prochain lancement, ou tout de suite avec « Sauvegarder maintenant ».</p></div>'}
    </div>`;

  root.addEventListener('click', async (e) => {
    let x;
    if (e.target.closest('[data-act="backup"]')) {
      if (await guard(() => api.post('/api/backups'), 'Sauvegarde créée')) renderBackups(view);
    } else if ((x = e.target.closest('[data-restore-backup]'))) {
      const b = items.find((k) => k.name === x.dataset.restoreBackup);
      const msg = `Revenir à l'état du ${fmtLong(b.date)} à ${b.time} ?\n\nToutes les données actuelles (projets, blocs, journaux, tâches, corbeille) seront remplacées par celles de cette sauvegarde. L'état actuel est sauvegardé juste avant : tu pourras y revenir depuis cette page.\n\nLes fichiers joints ne sont pas concernés : un fichier ajouté depuis n'apparaîtra plus, un fichier effacé depuis sera signalé absent.`;
      if (!confirm(msg)) return;
      if (await guard(() => api.post('/api/backups/restore', { name: b.name }), 'Sauvegarde restaurée')) {
        await store.load();
        renderBackups(view);
      }
    }
  });
}
