// Rendering of route cards, comparison table and the step-by-step timeline.
import { esc, fmtTime, fmtDur, fmtDist, KIND_LABEL, KIND_CSS, ICONS } from './util.js';

const BADGE = { fastest: 'הכי מהיר', minTransfers: 'מינימום החלפות', minWalk: 'מינימום הליכה' };
const minutesBetween = (a, b) => Math.round((Date.parse(b) - Date.parse(a)) / 60000);

export function pill(leg) {
  if (leg.kind === 'walk') return `<span class="pill walk">${ICONS.walk}${leg.durationMin || 1}′</span>`;
  return `<span class="pill ${leg.kind}" title="${esc(KIND_LABEL[leg.kind])}">${ICONS[leg.kind] || ICONS.bus}${esc(leg.line || '')}</span>`;
}

function rtBadge(route) {
  if (route.allRealTime) return '<span class="badge rt">● זמן אמת</span>';
  if (route.realTime) return '<span class="badge rt">● חלקית בזמן אמת</span>';
  return '<span class="badge sch">לפי לוח זמנים מתוכנן</span>';
}

export function routeCard(route, selected) {
  const first = route.legs[0];
  const off = first?.current ? first.to?.name : null;
  return `
  <article class="rcard${selected ? ' sel' : ''}" data-id="${route.id}" tabindex="0" role="button" aria-pressed="${selected}">
    <div class="badges">
      ${route.recommended ? '<span class="badge rec">מומלץ</span>' : ''}
      ${route.badges.map((b) => `<span class="badge">${BADGE[b]}</span>`).join('')}
      ${rtBadge(route)}
    </div>
    <div class="top-line">
      <div class="dur">${fmtDur(route.durationMin).replace(/(דק'|ש')/g, '<small>$1</small>')}</div>
      <div class="arr">הגעה<b>${fmtTime(route.arrival)}</b></div>
    </div>
    <div class="legs-strip">${route.legs.map(pill).join('<span class="sep">‹</span>')}</div>
    ${first?.estimatedDelayMin ? `<div class="mini">הזמנים של קו ${esc(first.line)} תוקנו לפי ${first.estimatedDelayMin > 0 ? 'איחור' : 'הקדמה'} משוער של ${Math.abs(first.estimatedDelayMin)} דק'</div>` : ''}
    ${off ? `<div class="alight">רד מקו ${esc(first.line)} בתחנת <b>${esc(off)}</b> (${fmtTime(first.endTime)})</div>` : ''}
    <div class="facts">
      <span>${route.transfers === 0 ? 'בלי החלפות' : `${route.transfers} החלפות`}</span>
      <span>הליכה ${fmtDist(route.walkMeters)}</span>
      ${route.waitMinutes ? `<span>המתנה ${fmtDur(route.waitMinutes)}</span>` : ''}
    </div>
    ${route.recommended && route.reason ? `<div class="reason"><b>למה?</b> ${esc(route.reason)}</div>` : ''}
  </article>`;
}

export function compareTable(routes) {
  const best = (f, dir = 1) => {
    const vals = routes.map(f);
    const b = dir > 0 ? Math.min(...vals) : Math.max(...vals);
    return (r) => (f(r) === b && routes.length > 1 ? ' class="best"' : '');
  };
  const rows = [
    ['זמן נסיעה', (r) => r.durationMin, (r) => fmtDur(r.durationMin)],
    ['הגעה משוערת', (r) => Date.parse(r.arrival), (r) => fmtTime(r.arrival)],
    ['החלפות', (r) => r.transfers, (r) => r.transfers],
    ['קווי אוטובוס', (r) => r.busCount, (r) => r.busCount, 0],
    ['רכבת / רכבת קלה', (r) => r.railCount, (r) => r.railCount, 0],
    ['הליכה', (r) => r.walkMeters, (r) => fmtDist(r.walkMeters)],
    ['המתנה', (r) => r.waitMinutes, (r) => fmtDur(r.waitMinutes)],
  ];
  const head = `<thead><tr><th></th>${routes.map((r, i) => `<th>מסלול ${i + 1}${r.recommended ? ' ★' : ''}</th>`).join('')}</tr></thead>`;
  const body = rows
    .map(([label, f, show, noBest]) => {
      const cls = noBest === 0 ? () => '' : best(f);
      return `<tr><td>${label}</td>${routes.map((r) => `<td${cls(r)}>${show(r)}</td>`).join('')}</tr>`;
    })
    .join('');
  return head + `<tbody>${body}</tbody>`;
}

export function stopsList(stops) {
  if (!stops?.length) return '';
  return `<details><summary>${stops.length} תחנות בדרך</summary><ol>${stops.map((s) => `<li>${esc(s.name)}${s.arrival ? ` · ${fmtTime(s.arrival)}` : ''}</li>`).join('')}</ol></details>`;
}

/** Human instructions for a leg, used by the timeline and by navigation. */
export function legInstruction(leg, i, legs) {
  const kind = KIND_LABEL[leg.kind] || '';
  const isLast = i === legs.length - 1;
  if (leg.kind === 'walk') {
    return {
      title: isLast ? `לך כ-${leg.durationMin || 1} דקות ליעד` : `לך כ-${leg.durationMin || 1} דקות אל ${leg.to?.name || 'התחנה הבאה'}`,
      sub: fmtDist(leg.distanceM),
    };
  }
  const dir = leg.headsign ? ` לכיוון ${leg.headsign}` : '';
  if (leg.current) return { title: `המשך בקו ${leg.line}${dir}`, sub: `רד בתחנת ${leg.to?.name}` };
  const name = leg.line && leg.line.includes(kind) ? leg.line : `${kind}${leg.line ? ` קו ${leg.line}` : ''}`;
  return { title: `עלה על ${name}${dir}`, sub: `בתחנת ${leg.from?.name}` + (leg.from?.track ? ` · רציף ${leg.from.track}` : '') };
}

export function timeline(route) {
  const legs = route.legs;
  let n = 0;
  const items = legs.map((leg, i) => {
    const color = KIND_CSS[leg.kind] || KIND_CSS.other;
    const ins = legInstruction(leg, i, legs);
    if (leg.kind === 'walk') {
      return `<li class="walk" style="--c:${color}"><span class="dot"></span>
        <div class="stepn">שלב ${++n}</div>
        <div class="st">${esc(ins.title)}</div>
        <div class="meta"><span>${fmtDist(leg.distanceM)}</span><span>${fmtTime(leg.startTime)}–${fmtTime(leg.endTime)}</span></div></li>`;
    }
    const prev = legs[i - 1];
    const wait = !leg.current && prev ? minutesBetween(prev.endTime, leg.startTime) : 0;
    const intermediate = leg.current ? leg.intermediateStops.slice(1) : leg.intermediateStops;
    return `<li style="--c:${color}"><span class="dot"></span>
      <div class="stepn">שלב ${++n}${!leg.current && i > 0 ? ' · החלפה' : ''}</div>
      <div class="st">${pill(leg)} ${esc(ins.title)}</div>
      <div class="meta">
        ${leg.current ? '' : `<span>עלייה: <b>${esc(leg.from?.name)}</b> · ${fmtTime(leg.startTime)}</span>`}
        ${wait > 0 ? `<span>המתנה ~${fmtDur(wait)}</span>` : ''}
        <span>נסיעה ${fmtDur(leg.durationMin)}</span>
        <span>${leg.numStops} תחנות עד הירידה</span>
        ${leg.agency ? `<span>${esc(leg.agency)}</span>` : ''}
        <span>${leg.realTime ? '● זמן אמת' : leg.estimatedDelayMin ? `מתוקן לפי ${leg.estimatedDelayMin > 0 ? 'איחור' : 'הקדמה'} של ~${Math.abs(leg.estimatedDelayMin)} דק'` : 'מתוכנן'}</span>
      </div>
      ${stopsList(intermediate)}
      <div class="meta"><span class="get-off">רד בתחנת ${esc(leg.to?.name)} · ${fmtTime(leg.endTime)}</span></div>
    </li>`;
  });
  items.push(`<li style="--c:var(--danger)"><span class="dot"></span><div class="st">הגעת ליעד · ${fmtTime(route.arrival)}</div></li>`);
  return `<ol class="tl">${items.join('')}</ol>`;
}
