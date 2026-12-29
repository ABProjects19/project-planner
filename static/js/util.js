// Utilitaires : dates (jours ouvrés, fériés français), échappement HTML, nettoyage du journal.

export const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
export const MONTHS_LONG = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
export const DAYS_SHORT = ['Dim', 'Lun', 'Mar', 'Mer', 'Jeu', 'Ven', 'Sam'];
const DAY = 86400000;

const pad = (n) => String(n).padStart(2, '0');
export const toIso = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
export const parse = (iso) => { const [y, m, d] = iso.split('-').map(Number); return new Date(y, m - 1, d); };
export const today = () => toIso(new Date());
export const addDays = (iso, n) => { const d = parse(iso); d.setDate(d.getDate() + n); return toIso(d); };
export const diffDays = (a, b) => Math.round((parse(b) - parse(a)) / DAY);
export const minIso = (a, b) => (a < b ? a : b);
export const maxIso = (a, b) => (a > b ? a : b);
export const dow = (iso) => parse(iso).getDay();
export const mondayOf = (iso) => { const w = dow(iso); return addDays(iso, w === 0 ? -6 : 1 - w); };

export const fmtShort = (iso) => { if (!iso) return ''; const d = parse(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]}`; };
export const fmtLong = (iso) => { if (!iso) return ''; const d = parse(iso); return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`; };
export const fmtRange = (s, e) => (s === e ? fmtShort(s) : `${fmtShort(s)} → ${fmtShort(e)}`);

export function isoWeek(iso) {
  const d = parse(iso);
  d.setDate(d.getDate() + 3 - ((d.getDay() + 6) % 7));
  const w1 = new Date(d.getFullYear(), 0, 4);
  return 1 + Math.round(((d - w1) / DAY - 3 + ((w1.getDay() + 6) % 7)) / 7);
}

const holidayCache = {};
function easter(y) {
  const a = y % 19, b = Math.floor(y / 100), c = y % 100, d = Math.floor(b / 4), e = b % 4;
  const f = Math.floor((b + 8) / 25), g = Math.floor((b - f + 1) / 3), h = (19 * a + b - d - g + 15) % 30;
  const i = Math.floor(c / 4), k = c % 4, l = (32 + 2 * e + 2 * i - h - k) % 7, m = Math.floor((a + 11 * h + 22 * l) / 451);
  const month = Math.floor((h + l - 7 * m + 114) / 31), day = ((h + l - 7 * m + 114) % 31) + 1;
  return toIso(new Date(y, month - 1, day));
}
export function holidaysFR(y) {
  if (holidayCache[y]) return holidayCache[y];
  const e = easter(y);
  const map = {
    [`${y}-01-01`]: "Jour de l'an", [addDays(e, 1)]: 'Lundi de Pâques', [`${y}-05-01`]: 'Fête du Travail',
    [`${y}-05-08`]: 'Victoire 1945', [addDays(e, 39)]: 'Ascension', [addDays(e, 50)]: 'Lundi de Pentecôte',
    [`${y}-07-14`]: 'Fête nationale', [`${y}-08-15`]: 'Assomption', [`${y}-11-01`]: 'Toussaint',
    [`${y}-11-11`]: 'Armistice', [`${y}-12-25`]: 'Noël',
  };
  holidayCache[y] = map;
  return map;
}
export const holidayName = (iso) => holidaysFR(Number(iso.slice(0, 4)))[iso] || null;
export const isWeekend = (iso) => { const w = dow(iso); return w === 0 || w === 6; };
export function workDays(s, e) {
  let n = 0;
  for (let d = s; d <= e; d = addDays(d, 1)) if (!isWeekend(d) && !holidayName(d)) n++;
  return n;
}

// Unités de durée (types de blocs et dialogue du bloc). Semaines et mois sont calendaires.
export const UNITS = {
  days: { label: 'jours ouvrés', short: 'j ouvrés' },
  hours: { label: 'heures', short: 'h' },
  weeks: { label: 'semaines', short: 'sem.' },
  months: { label: 'mois', short: 'mois' },
};
export const unitShort = (u) => (UNITS[u] || UNITS.days).short;

// Ajoute n mois. Si le jour n'existe pas dans le mois d'arrivée (31 → février), renvoie null.
function addMonthsExact(iso, n) {
  const [y, m, d] = iso.split('-').map(Number);
  const r = new Date(y, m - 1 + n, d);
  return r.getDate() === d ? toIso(r) : null;
}
const lastDayOfMonth = (iso, n) => { const [y, m] = iso.split('-').map(Number); return toIso(new Date(y, m - 1 + n + 1, 0)); };

// Date de fin (incluse) d'une durée de n unités à partir de s.
// days : n jours ouvrés (le jour de début compte pour 1) ; weeks : 7n jours ;
// months : veille du même jour n mois plus tard (15/01 + 1 mois → 14/02 ; 31/01 + 1 mois → 28/02) ; hours : même jour.
export function endOfDuration(s, n, unit) {
  n = Math.max(1, Math.floor(Number(n) || 1));
  if (unit === 'weeks') return addDays(s, 7 * n - 1);
  if (unit === 'months') { const t = addMonthsExact(s, n); return t ? addDays(t, -1) : lastDayOfMonth(s, n); }
  if (unit === 'hours') return s;
  let e = s;
  for (let k = 1; k < n;) { e = addDays(e, 1); if (workDays(e, e)) k++; }
  return e;
}

// Points de contrôle : tâches proposées datées depuis le début du bloc (miroir de point_date dans app/plan.py).
export const POINT_UNITS = {
  cal: { label: 'jours', short: 'j' },
  days: { label: 'jours ouvrés', short: 'j ouvrés' },
  weeks: { label: 'semaines', short: 'sem.' },
  months: { label: 'mois', short: 'mois' },
};
const isWorkday = (iso) => workDays(iso, iso) === 1;
// d s'il est ouvré, sinon le jour ouvré le plus proche ; à égale distance, le suivant.
export function nearestWorkday(d) {
  for (let k = 0; k < 60; k++) {
    if (isWorkday(addDays(d, k))) return addDays(d, k);
    if (isWorkday(addDays(d, -k))) return addDays(d, -k);
  }
  return d;
}
// Date du point n unités après s (J0 = s) : cal n jours, days n jours ouvrés, weeks 7n jours,
// months même quantième n mois plus tard (31/01 + 1 mois → 28/02), puis jour ouvré le plus proche.
export function pointDate(s, n, unit) {
  n = Math.max(0, Math.floor(Number(n) || 0));
  let d = s;
  if (unit === 'days') { for (let k = 0; k < n;) { d = addDays(d, 1); if (isWorkday(d)) k++; } }
  else if (unit === 'weeks') d = addDays(s, 7 * n);
  else if (unit === 'months') d = addMonthsExact(s, n) || lastDayOfMonth(s, n);
  else d = addDays(s, n);
  return nearestWorkday(d);
}
// Libellé court d'un décalage : J0, J+7, J+5 ouvrés, 2 sem., 3 mois.
export function pointLabel(n, unit) {
  if (n == null) return '';
  if (!n) return 'J0';
  if (unit === 'weeks') return `${n} sem.`;
  if (unit === 'months') return `${n} mois`;
  return unit === 'days' ? `J+${n} ouvrés` : `J+${n}`;
}

const toMin = (t) => { const [h, m] = t.split(':').map(Number); return h * 60 + m; };
export const fromMin = (m) => `${pad(Math.floor(m / 60))}:${pad(m % 60)}`;

// Retrouve la durée la plus parlante pour des dates données : heures (même jour, horaires en heures pleines),
// puis mois, puis semaines (calendaires exacts), sinon jours ouvrés.
export function inferDuration(s, e, st, et) {
  if (!s || !e || e < s) return { n: 1, unit: 'days' };
  if (s === e && st && et) {
    const d = toMin(et) - toMin(st);
    if (d > 0 && d % 60 === 0) return { n: d / 60, unit: 'hours' };
  }
  const days = diffDays(s, e) + 1;
  for (let k = Math.max(1, Math.floor(days / 31)); k <= Math.ceil(days / 28); k++) {
    if (endOfDuration(s, k, 'months') === e) return { n: k, unit: 'months' };
  }
  if (days % 7 === 0) return { n: days / 7, unit: 'weeks' };
  return { n: Math.max(1, workDays(s, e)), unit: 'days' };
}

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));

// Nettoyage du HTML du journal avant affichage : seuls les balises, attributs et styles de mise en forme listés ici passent.
const DROP_TAGS = 'script,style,iframe,frame,frameset,object,embed,link,meta,base,title,form,input,button,textarea,select,template,noscript,svg,math,audio,video,canvas';
const OK_TAGS = new Set(('A,ABBR,B,BIG,BLOCKQUOTE,BR,CAPTION,CENTER,CITE,CODE,COL,COLGROUP,DD,DEL,DIV,DL,DT,EM,FIGCAPTION,FIGURE,FONT,'
  + 'H1,H2,H3,H4,H5,H6,HR,I,IMG,INS,KBD,LI,MARK,OL,P,PRE,Q,S,SMALL,SPAN,STRIKE,STRONG,SUB,SUP,TABLE,TBODY,TD,TFOOT,TH,THEAD,TR,TT,U,UL').split(','));
const OK_ATTRS = new Set(('href,src,style,alt,title,width,height,colspan,rowspan,span,align,valign,border,cellpadding,cellspacing,'
  + 'bgcolor,color,face,size,start,type,value,reversed,nowrap,dir,lang').split(','));
const OK_STYLE = /^(color|background-color|font|text|line-height|letter-spacing|word|white-space|vertical-align|width|height|min-|max-|margin|padding|border|list-style-type|float|clear|display|table-layout|overflow)/;
const okUrl = (v) => { try { return ['http:', 'https:', 'mailto:', 'tel:'].includes(new URL(v, location.href).protocol); } catch { return false; } };

export function sanitize(html) {
  const doc = new DOMParser().parseFromString(html || '', 'text/html');
  doc.querySelectorAll(DROP_TAGS).forEach((n) => n.remove());
  doc.body.querySelectorAll('*').forEach((el) => {
    if (!OK_TAGS.has(el.tagName)) { el.replaceWith(...el.childNodes); return; } // balise inconnue (Word…) : on garde son contenu
    for (const a of [...el.attributes]) {
      const val = a.value.trim();
      if (!OK_ATTRS.has(a.name)
        || (a.name === 'href' && !okUrl(val))
        || (a.name === 'src' && !/^(data:image\/|\/api\/)/i.test(val))) el.removeAttribute(a.name);
    }
    if (el.hasAttribute('style')) {
      for (const p of [...el.style]) if (!OK_STYLE.test(p) || /url|image|\\/i.test(el.style.getPropertyValue(p))) el.style.removeProperty(p);
      if (!el.style.length) el.removeAttribute('style');
    }
    if (el.tagName === 'A') { el.setAttribute('target', '_blank'); el.setAttribute('rel', 'noopener noreferrer'); }
  });
  return doc.body.innerHTML;
}

export const STATUS = {
  a_faire: { label: 'À faire', bg: '#ECECE6', fg: '#3F4450' },
  en_cours: { label: 'En cours', bg: '#FEF3C7', fg: '#854D0E' },
  valide: { label: 'Validé', bg: '#DCFCE7', fg: '#14532D' },
  echoue: { label: 'Échoué', bg: '#FEE4E2', fg: '#912018' },
};
// État d'une tâche : à faire, validée (done) ou échouée (failed).
export const TASK_STATE = {
  a_faire: { label: 'À faire' },
  valide: { label: 'Validée' },
  echoue: { label: 'Échouée' },
};
export const taskState = (t) => (t.failed ? 'echoue' : t.done ? 'valide' : 'a_faire');
export const PRIO = {
  haute: { label: 'Haute', bg: '#FEE4E2', fg: '#912018', rank: 0 },
  normale: { label: 'Normale', bg: '#ECECE6', fg: '#3F4450', rank: 1 },
  basse: { label: 'Basse', bg: '#E3F0EE', fg: '#0B5A53', rank: 2 },
};

export const ICONS = {
  flag: 'M4 18V3M4 3h10l-2 3.5L14 10H4',
  flask: 'M8 2.5h4M8.5 2.5v5L4 15.5a1.5 1.5 0 001.3 2h9.4a1.5 1.5 0 001.3-2l-4.5-8v-5M6 12h8',
  people: 'M7 9a3 3 0 100-6 3 3 0 000 6zM2 17c0-3 2.2-5 5-5s5 2 5 5M13.5 9a2.5 2.5 0 100-5M14 12c2.4.3 4 2 4 5',
  micro: 'M4 10a6 6 0 1012 0 6 6 0 10-12 0M8 8.5h.01M12 11h.01M9 12.5h.01',
  gauge: 'M3 14a7 7 0 1114 0M10 14l3-4M3 17h14',
  clock: 'M3 10a7 7 0 1014 0 7 7 0 10-14 0M10 6v4l3 2',
  box: 'M3 6.5L10 3l7 3.5v7L10 17l-7-3.5zM3 6.5L10 10l7-3.5M10 10v7',
  doc: 'M5 2.5h7l3 3v12H5zM8 9h5M8 12h5M8 15h3',
  beaker: 'M5 2.5h10M6 2.5v13a2 2 0 002 2h4a2 2 0 002-2v-13M6 9h8',
  chart: 'M3 17h14M5 14V9M9 14V5M13 14v-7M17 14v-3',
  truck: 'M2 5h10v9H2zM12 8h3.5L18 11v3h-6M5 16.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3zM14 16.5a1.5 1.5 0 100-3 1.5 1.5 0 000 3z',
  star: 'M10 2.5l2.3 4.8 5.2.7-3.8 3.6.9 5.2L10 14.3l-4.6 2.5.9-5.2-3.8-3.6 5.2-.7z',
};
export const icon = (name, color = 'currentColor', size = 20) =>
  `<svg width="${size}" height="${size}" viewBox="0 0 20 20" fill="none" stroke="${color}" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${ICONS[name] || ICONS.box}"/></svg>`;

export const PALETTE = [
  ['#334155', 'Ardoise'], ['#2563EB', 'Bleu'], ['#0E7490', 'Cyan'], ['#0E6E66', 'Vert canard'], ['#4D7C0F', 'Vert'],
  ['#B45309', 'Ambre'], ['#B42318', 'Rouge'], ['#9F1239', 'Framboise'], ['#7C3AED', 'Violet'], ['#6B7079', 'Gris'],
];

export function fileKind(name, mime) {
  const ext = (name.split('.').pop() || '').toUpperCase().slice(0, 4);
  const preview = mime === 'application/pdf' || (mime.startsWith('image/') && mime !== 'image/svg+xml');
  const colors = {
    PDF: ['#FEE4E2', '#912018'], XLSX: ['#DCFCE7', '#14532D'], XLS: ['#DCFCE7', '#14532D'], CSV: ['#DCFCE7', '#14532D'],
    DOCX: ['#DBEAFE', '#1E3A8A'], DOC: ['#DBEAFE', '#1E3A8A'], PPTX: ['#FFEDD5', '#7C2D12'], PPT: ['#FFEDD5', '#7C2D12'],
  };
  const [bg, fg] = colors[ext] || (mime.startsWith('image/') ? ['#EDE9FE', '#5B21B6'] : ['#ECECE6', '#3F4450']);
  return { ext: ext || 'FIC', bg, fg, preview };
}
export const fmtSize = (n) => (n < 1024 ? `${n} o` : n < 1048576 ? `${Math.round(n / 1024)} Ko` : `${(n / 1048576).toFixed(1).replace('.', ',')} Mo`);
