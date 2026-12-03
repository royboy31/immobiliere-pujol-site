// Observatoire V2, Évolution (FABLE spec 02/12, Codex validation 02/12): validated history for Marseille and the
// 16 arrondissements (old apartments, all sizes) + the current edition = 12 periods. Display rules: dated points,
// never connected, no interpolation, no temporal %, sales counts never compared across periods, exact period
// always written. The only computed figure is the euro gap between two medians of periods with the same start month.
import HISTORY from './observatoire-history.json';
import QHISTORY from './observatoire-quartier-history.json';
import { QUARTIERS, QUARTIERS_PERIOD } from '../data/observatoire-quartiers';
import { EDITIONS, findRow } from '../data/observatoire';

export type Point = { start: string; end: string; m2?: number; price?: number; surf?: number; sales?: number };

const current = EDITIONS[0];
const periods: { start: string; end: string; get: (area: string) => Omit<Point, 'start' | 'end'> | undefined }[] = [
  ...HISTORY.editions.map((e) => ({ start: e.start, end: e.end, get: (area: string) => (e.rows as Record<string, any>)[area] })),
  ...(current ? [{ start: current.periodStart, end: current.periodEnd, get: (area: string) => {
    const r = findRow(current, area, 'appartement_ancien');
    return r && { m2: r.medianM2, price: r.medianPrice, surf: r.medianSurface, sales: r.sales };
  } }] : []),
].sort((a, b) => a.start.localeCompare(b.start));

/** Quartier history (validated editions + current one), one row per period; null = not published that period
 *  (shown as « donnée non disponible », never filled with the arrondissement's figure). */
export const quartierPeriods = (code: string): (Point & { published: boolean })[] => {
  const cur = QUARTIERS.find((q) => q.code === code);
  const rows = [
    ...QHISTORY.editions.map((e) => ({ start: e.start, end: e.end, v: (e.rows as Record<string, any>)[code] })),
    { start: QUARTIERS_PERIOD.start, end: QUARTIERS_PERIOD.end, v: cur?.published ? { m2: cur.medianM2, price: cur.medianPrice, surf: cur.medianSurface, sales: cur.sales } : null },
  ].sort((a, b) => a.start.localeCompare(b.start));
  return rows.map((r) => ({ start: r.start, end: r.end, published: !!(r.v && typeof r.v.m2 === 'number'), ...(r.v ?? {}) }));
};

export const historyFor = (area: string): Point[] =>
  periods.map((p) => ({ start: p.start, end: p.end, ...(p.get(area) ?? {}) })).filter((p) => typeof p.m2 === 'number');

const MONTHS = ['janv.', 'févr.', 'mars', 'avr.', 'mai', 'juin', 'juil.', 'août', 'sept.', 'oct.', 'nov.', 'déc.'];
const MONTHS_LONG = ['janvier', 'février', 'mars', 'avril', 'mai', 'juin', 'juillet', 'août', 'septembre', 'octobre', 'novembre', 'décembre'];
const ym = (iso: string) => ({ y: Number(iso.slice(0, 4)), m: Number(iso.slice(5, 7)) });
const isCalendar = (p: Point) => p.start.slice(5) === '01-01' && p.end.slice(5) === '12-31' && p.start.slice(0, 4) === p.end.slice(0, 4);
/** « année 2023 » or « sept. 2015 à août 2016 » */
export const shortPeriod = (p: Point) => {
  if (isCalendar(p)) return `année ${p.start.slice(0, 4)}`;
  const a = ym(p.start), b = ym(p.end);
  return `${MONTHS[a.m - 1]} ${a.y} à ${MONTHS[b.m - 1]} ${b.y}`;
};
/** Wording inside « les ventes de … »: « l'année 2023 » or « septembre 2015 à août 2016 ». */
export const salesOf = (p: Point) => (isCalendar(p) ? `l'année ${p.start.slice(0, 4)}` : longPeriod(p));
export const longPeriod = (p: Point) => {
  const a = ym(p.start), b = ym(p.end);
  return `${MONTHS_LONG[a.m - 1]} ${a.y} à ${MONTHS_LONG[b.m - 1]} ${b.y}`;
};

/** Default readable view (FABLE spec): one point per end year, the calendar year when it exists,
 *  otherwise the period ending latest in that year. */
export const defaultPoints = (pts: Point[]) => {
  const byYear = new Map<number, Point>();
  for (const p of pts) {
    const y = ym(p.end).y, cur = byYear.get(y);
    if (!cur || (!isCalendar(cur) && (isCalendar(p) || p.end > cur.end))) byYear.set(y, p);
  }
  return [...byYear.values()].sort((a, b) => a.start.localeCompare(b.start));
};

/** Euro gaps between two medians of periods with the same start month (never a %). */
export const sameStartGaps = (pts: Point[]) => {
  const pairs: { a: Point; b: Point; gap: number }[] = [];
  const cal = pts.filter(isCalendar);
  if (cal.length >= 2) pairs.push({ a: cal[0], b: cal[cal.length - 1], gap: cal[cal.length - 1].m2! - cal[0].m2! });
  const sep = pts.filter((p) => p.start.slice(5, 7) === '09' && p.end.slice(5, 7) === '08');
  if (sep.length >= 2) pairs.push({ a: sep[0], b: sep[sep.length - 1], gap: sep[sep.length - 1].m2! - sep[0].m2! });
  return pairs;
};

// ---- Chart geometry (server-rendered SVG, readable without JS) ----
const W = 900, PAD_L = 64, PAD_R = 24, TOP = 48, PLOT_H = 220; // TOP leaves room for the value above the highest point
// Time axis follows the data (the projection grows as scans are validated): first start year to last end year.
const Y0 = Number(periods[0]?.start.slice(0, 4) ?? 2015), Y1 = Number(periods[periods.length - 1]?.end.slice(0, 4) ?? 2026) + 1;
const X0 = Date.UTC(Y0, 0, 1), X1 = Date.UTC(Y1, 0, 1);
const t = (iso: string) => Date.parse(iso + 'T00:00:00Z');
const xOf = (ms: number) => PAD_L + ((ms - X0) / (X1 - X0)) * (W - PAD_L - PAD_R);
const mid = (p: Point) => (t(p.start) + t(p.end)) / 2;

export const chart = (pts: Point[], opts: { leaders: boolean; sales?: boolean } = { leaders: true }) => {
  const vals = pts.map((p) => p.m2!);
  const lo = Math.floor((Math.min(...vals) - 100) / 250) * 250, hi = Math.ceil((Math.max(...vals) + 100) / 250) * 250;
  const yOf = (v: number) => TOP + PLOT_H - ((v - lo) / Math.max(1, hi - lo)) * PLOT_H;
  const step = hi - lo > 2000 ? 1000 : 500;
  const ticks: number[] = []; for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) ticks.push(v);
  const years: number[] = []; for (let y = Y0; y <= Y1; y++) years.push(y);
  const yearsWithData = new Set(pts.flatMap((p) => { const out: number[] = []; for (let y = ym(p.start).y; y <= ym(p.end).y; y++) out.push(y); return out; }));
  const base = pts.map((p) => ({ p, x: xOf(mid(p)), y: yOf(p.m2!), value: `${p.m2!.toLocaleString('fr-FR')}\u00a0€`, showValue: true }));
  // The value above a point is a reading aid: hidden when it would collide with a neighbour's, and then
  // written in the period label under the axis instead.
  let lastEnd = -Infinity, lastY = 0;
  for (const d of base) {
    const w = d.value.length * 7;
    if (d.x - w / 2 < lastEnd + 4 && Math.abs(d.y - lastY) < 18) d.showValue = false;
    else { lastEnd = d.x + w / 2; lastY = d.y; }
  }
  // Period labels under the axis, plumb with their point, stacked on rows so they never overlap.
  // "All periods" view: value + period in every label and a leader line from the point (FABLE review).
  const CH = 6.1, ROW_H = 16, AXIS_Y = TOP + PLOT_H + 22;
  const rowsEnd: number[] = [];
  const dots = base.map((d) => {
    const salesTxt = opts.sales ? ` · ${d.p.sales ? `${Math.round(d.p.sales).toLocaleString('fr-FR')} ventes` : 'ventes n.d.'}` : '';
    const label = (opts.leaders || !d.showValue ? `${d.value} · ${shortPeriod(d.p)}` : shortPeriod(d.p)) + salesTxt;
    const w = label.length * CH;
    const lx = Math.min(Math.max(d.x, PAD_L + w / 2), W - PAD_R - w / 2);
    let row = rowsEnd.findIndex((end) => end < lx - w / 2 - 8);
    if (row < 0) { row = rowsEnd.length; rowsEnd.push(0); }
    rowsEnd[row] = lx + w / 2;
    return { ...d, label, lx, ly: AXIS_Y + 14 + row * ROW_H, leader: opts.leaders };
  });
  const height = AXIS_Y + 14 + rowsEnd.length * ROW_H + 6;
  return {
    W, height, PAD_L, PAD_R, TOP, PLOT_H, AXIS_Y,
    ticks: ticks.map((v) => ({ v, y: yOf(v), label: `${v.toLocaleString('fr-FR')}\u00a0€` })),
    years: years.map((y) => ({ y, x: xOf(Date.UTC(y, 0, 1)), xm: xOf(Date.UTC(y, 6, 1)), empty: y < Y1 && !yearsWithData.has(y) })),
    dots,
    // Mobile vertical view: position of each value on the same scale (0 to 100 %).
    rows: base.map((d) => ({ label: shortPeriod(d.p), sales: d.p.sales ? `${Math.round(d.p.sales).toLocaleString('fr-FR')} ventes` : 'ventes n.d.', value: d.value, pos: ((d.p.m2! - lo) / Math.max(1, hi - lo)) * 100 })),
    lo: `${lo.toLocaleString('fr-FR')}\u00a0€`, hi: `${hi.toLocaleString('fr-FR')}\u00a0€`,
  };
};


/** Gap ranking (FABLE + Codex rules 02/12): first and last calendar years available for Marseille, same two
 *  periods for every arrondissement; zones missing either median are excluded and listed, never zero. */
export const calendarGapRanking = (zones: { code: string; label: string }[]) => {
  const cal = historyFor('13000').filter(isCalendar);
  if (cal.length < 2) return undefined;
  const from = cal[0], to = cal[cal.length - 1];
  const at = (code: string, p: Point) => historyFor(code).find((x) => x.start === p.start && x.end === p.end)?.m2;
  const rows = zones.map((z) => ({ ...z, a: at(z.code, from), b: at(z.code, to) }));
  const ok = rows.filter((r) => typeof r.a === 'number' && typeof r.b === 'number').map((r) => ({ ...r, gap: r.b! - r.a! }));
  return {
    fromYear: from.start.slice(0, 4), toYear: to.start.slice(0, 4),
    city: ok.find((r) => r.code === '13000'),
    ranked: ok.filter((r) => r.code !== '13000').sort((x, y) => y.gap - x.gap),
    excluded: rows.filter((r) => r.code !== '13000' && !(typeof r.a === 'number' && typeof r.b === 'number')).map((r) => r.label),
  };
};
