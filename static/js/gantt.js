// Briques communes des frises Gantt : Planning (un projet) et Ensemble (tous les projets).
import {
  esc, today, addDays, diffDays, minIso, isoWeek, fmtShort, isWeekend, holidayName, parse, MONTHS, MONTHS_LONG,
} from './util.js';

const isoOf = (d) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
const monthEnd = (iso) => { const d = parse(iso); return isoOf(new Date(d.getFullYear(), d.getMonth() + 1, 0)); };

// En-tête temporel sur deux lignes (classes .tl-top / .tl-day). scale :
//  'days'   : semaines en haut, jours en bas (week-ends, fériés et aujourd'hui marqués) ;
//  'weeks'  : mois en haut, semaines en bas ;
//  'months' : trimestres en haut, mois en bas.
export function timeAxis({ start, end, ppd, scale }) {
  const xOf = (iso) => diffDays(start, iso) * ppd;
  const t0 = today();
  let top = '';
  let bottom = '';
  // segments de mois (ou de trimestres) entre start et end, coupés aux bords
  const spans = (quarter) => {
    const out = [];
    for (let d = start; d <= end;) {
      const dt = parse(d);
      const last = quarter ? monthEnd(isoOf(new Date(dt.getFullYear(), Math.floor(dt.getMonth() / 3) * 3 + 2, 1))) : monthEnd(d);
      const segEnd = minIso(last, end);
      out.push({ d, dt, left: xOf(d), w: (diffDays(d, segEnd) + 1) * ppd });
      d = addDays(segEnd, 1);
    }
    return out;
  };
  if (scale === 'months') {
    for (const { dt, left, w } of spans(true)) {
      top += `<div class="tl-top" style="left:${left}px;width:${w}px">${w > 50 ? `T${Math.floor(dt.getMonth() / 3) + 1} ${dt.getFullYear()}` : ''}</div>`;
    }
    for (const { dt, left, w } of spans(false)) {
      bottom += `<div class="tl-day tl-month" style="left:${left}px;width:${w}px">${w > 24 ? MONTHS[dt.getMonth()] : ''}</div>`;
    }
  } else if (scale === 'weeks') {
    for (const { dt, left, w } of spans(false)) {
      top += `<div class="tl-top" style="left:${left}px;width:${w}px">${w > 50 ? `${MONTHS_LONG[dt.getMonth()]} ${dt.getFullYear()}` : ''}</div>`;
    }
    for (let d = start; d <= end; d = addDays(d, 7)) {
      bottom += `<div class="tl-day" style="left:${xOf(d)}px;width:${7 * ppd}px">S${isoWeek(d)}</div>`;
    }
  } else {
    for (let d = start; d <= end; d = addDays(d, 7)) {
      top += `<div class="tl-top" style="left:${xOf(d)}px;width:${7 * ppd}px">S${isoWeek(d)} · ${fmtShort(d)}</div>`;
    }
    for (let d = start; d <= end; d = addDays(d, 1)) {
      const hol = holidayName(d);
      const cls = hol ? 'hol' : isWeekend(d) ? 'we' : '';
      bottom += `<div class="tl-day ${cls} ${d === t0 ? 'today' : ''}" style="left:${xOf(d)}px;width:${ppd}px" ${hol ? `title="${esc(hol)}"` : ''}>${parse(d).getDate()}</div>`;
    }
  }
  return top + bottom;
}

// Fond de la frise : week-ends et fériés grisés (seulement les fériés quand un jour fait moins de 10 px).
export function shading({ start, end, ppd }) {
  const xOf = (iso) => diffDays(start, iso) * ppd;
  let shade = '';
  for (let d = start; d <= end; d = addDays(d, 1)) {
    const hol = holidayName(d);
    if (hol || (ppd >= 10 && isWeekend(d))) {
      shade += `<div class="shade ${hol ? 'hol' : 'we'}" style="left:${xOf(d)}px;width:${Math.max(ppd, 2)}px" ${hol ? `title="${esc(hol)}"` : ''}></div>`;
    }
  }
  return shade;
}

// Range des blocs (triés par début) sur des voies : un bloc qui chevauche le précédent passe sur une voie de plus.
export function lanes(list) {
  const ends = [];
  const placed = list.map((c) => {
    let lane = ends.findIndex((endIso) => endIso < c.s);
    if (lane < 0) { lane = ends.length; ends.push(c.e); } else ends[lane] = c.e;
    return { c, lane };
  });
  return { placed, count: ends.length };
}

// Segments .kid-seg (couleur du type, hachurés si validés) à la suite, voie par voie.
// left : abscisse du conteneur ; top : haut de la 1re voie ; h : hauteur d'une voie ; tip(c) : infobulle.
export function segments(placed, { xOf, ppd, left = 0, top = 2, h, tip }) {
  return placed.map(({ c, lane }) => {
    const w = (diffDays(c.s, c.e) + 1) * ppd;
    return `<span class="kid-seg st-${c.status} ${c.detached ? 'detached' : ''}" data-id="${c.id}" tabindex="0" role="button" aria-label="${esc(c.title)}, ${esc(tip.range(c))}"
      style="left:${xOf(c.s) - left}px;width:${w}px;top:${top + lane * h}px;height:${h}px;line-height:${h - 2}px;--k:${c.type?.color || '#999'}" title="${esc(tip.text(c))}">${w >= 40 && h >= 14 ? esc(c.title) : ''}</span>`;
  }).join('');
}
