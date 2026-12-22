// Observatoire explorer (FABLE spec 03/12 + Codex rules): one payload for the one-screen map explorer.
// Periods are discrete (one per year, exact sales dates always written); a quartier without a published
// figure for a period stays null (grey "donnée non disponible pour cette période"), never borrowed from
// its arrondissement or from another period. Room breakdowns only exist for the current edition.
import QHIST from './observatoire-quartier-history.json';
import { historyFor, longPeriod, defaultPoints, type Point } from './observatoire-history';
import { QUARTIERS, QUARTIER_ROOMS, QUARTIERS_PERIOD } from '../data/observatoire-quartiers';
import { EDITIONS, ROOM_LABELS, findRow, type RoomCategory } from '../data/observatoire';
import { ARRONDISSEMENT_SHAPES } from '../data/marseille-arrondissements-map';
import { QUARTIER_SHAPES } from '../data/marseille-quartiers-map';
import QUARTIER_LINKS from './observatoire-quartier-links.json';
import TYPES from './observatoire-types.json';
import ROOMS_HIST from './observatoire-rooms-history.json';
import { BASE, CONSEILLER, ESTIMATION, arrLabel, listingUrl, ord } from './observatoire-view';

type V = { m2?: number | null; price?: number | null; surf?: number | null; sales?: number | null };
type Period = { id: string; start: string; end: string; year: number; label: string; rooms: boolean };

const current = EDITIONS[0];
const ROOM_KEYS = Object.keys(ROOM_LABELS) as RoomCategory[];
const pid = (p: { start: string; end: string }) => `${p.start}_${p.end}`;
const isCurrent = (p: { start: string; end: string }) => !!current && p.start === current.periodStart && p.end === current.periodEnd;
const mk = (p: { start: string; end: string }): Period => ({
  id: pid(p), start: p.start, end: p.end, year: Number(p.end.slice(0, 4)),
  label: `ventes ${p.start.slice(5) === '01-01' && p.end.slice(5) === '12-31' && p.start.slice(0, 4) === p.end.slice(0, 4) ? `de l'année ${p.start.slice(0, 4)}` : `${/^[aeiouâéè]/i.test(longPeriod(p as Point)) ? 'd’' : 'de '}${longPeriod(p as Point)}`}`,
  rooms: isCurrent(p),
});

// Arrondissements: one period per end year (calendar year first, else the one ending last), same rule as Évolution.
const cityPts = historyFor('13000');
const aPeriods = defaultPoints(cityPts).map(mk);
const aCodes = ['13000', ...ARRONDISSEMENT_SHAPES.map((a) => a.code)];
const aValues: Record<string, Record<string, V | null>> = {};
for (const code of aCodes) for (const p of historyFor(code)) {
  const id = pid(p);
  if (!aPeriods.some((x) => x.id === id)) continue;
  (aValues[id] ??= {})[code] = { m2: p.m2, price: p.price, surf: p.surf, sales: p.sales };
}

// Quartiers: the validated editions + the current one.
const qEditions = [
  ...QHIST.editions.map((e: any) => ({ start: e.start, end: e.end, gaps: (e.archiveGaps ?? 0) > 0, rows: e.rows as Record<string, V | null> })),
  { start: QUARTIERS_PERIOD.start, end: QUARTIERS_PERIOD.end, rows: Object.fromEntries(QUARTIERS.map((q) => [q.code, q.published ? { m2: q.medianM2, price: q.medianPrice, surf: q.medianSurface, sales: q.sales } : null])) },
].sort((a, b) => a.start.localeCompare(b.start));
// Editions with incomplete quartier data: a short public note, no mention of the scan or its pages (Roy 04/12).
const ARCHIVE_NOTE = 'Données incomplètes';
const qPeriods = qEditions.map((e: any) => ({ ...mk(e), note: e.gaps ? ARCHIVE_NOTE : undefined }));
const qValues: Record<string, Record<string, V | null>> = Object.fromEntries(qEditions.map((e) => [pid(e), e.rows]));

// Room breakdowns, current edition only.
const aRooms = Object.fromEntries(aCodes.map((c) => [c, Object.fromEntries(ROOM_KEYS.map((k) => {
  const r = findRow(current, c, 'appartement_ancien', k);
  return [k, r ? { m2: r.medianM2, price: r.medianPrice, surf: r.medianSurface, share: r.share } : null];
}))]));
const qRooms = Object.fromEntries(QUARTIERS.map((q) => [q.code, Object.fromEntries(ROOM_KEYS.map((k) => {
  const r = QUARTIER_ROOMS.find((x) => x.code === q.code && x.rooms === k);
  return [k, r ? { m2: r.medianM2, price: r.medianPrice, surf: r.medianSurface, share: r.share } : null];
}))]));
// Rooms per period (Codex/FABLE 04/12): the current edition plus validated past old-apartment editions, each on the
// period with the same exact dates. A period without a file keeps the filter off; an area missing from a file
// stays null (grey, « non disponible »), never borrowed from another area or period.
const aRoomsBy: Record<string, Record<string, any>> = { [aPeriods[aPeriods.length - 1].id]: aRooms };
const qRoomsBy: Record<string, Record<string, any>> = { [qPeriods[qPeriods.length - 1].id]: qRooms };
for (const e of (ROOMS_HIST as any).editions as any[]) {
  if (e.type !== 'older_apartment') continue;
  const id = pid(e);
  if (aPeriods.some((x) => x.id === id)) for (const [code, cls] of Object.entries(e.rows)) if (code === '13000' || code.length === 5 && aCodes.includes(code)) (aRoomsBy[id] ??= {})[code] = cls;
  if (qPeriods.some((x) => x.id === id)) for (const [code, cls] of Object.entries(e.rows)) if (code.length > 5) (qRoomsBy[id] ??= {})[code] = cls;
}
for (const p of aPeriods) p.rooms = !!aRoomsBy[p.id];
for (const p of qPeriods) p.rooms = !!qRoomsBy[p.id];

// Fixed colour scale per level: same euro thresholds for every period and every size (FABLE/Codex).
const scale = (vals: number[], steps = 7) => {
  const lo = Math.floor(Math.min(...vals) / 250) * 250, hi = Math.ceil(Math.max(...vals) / 250) * 250;
  return Array.from({ length: steps + 1 }, (_, i) => Math.round((lo + ((hi - lo) * i) / steps) / 50) * 50);
};
// Two fixed scales per level (FABLE 04/12): « toutes tailles » from the all-size values of every period only, and
// the rooms filter from every room class of every period. Each stays fixed across years; the legend names the active one.
const isNum = (v: any): v is number => typeof v === 'number';
const allA = Object.values(aValues).flatMap((r) => Object.entries(r).filter(([c]) => c !== '13000').map(([, v]) => v?.m2)).filter(isNum);
const allQ = Object.values(qValues).flatMap((r) => Object.values(r).map((v) => v?.m2)).filter(isNum);
const roomsA = Object.values(aRoomsBy).flatMap((by) => Object.entries(by).filter(([c]) => c !== '13000').flatMap(([, r]: [string, any]) => Object.values(r).map((v: any) => v?.m2))).filter(isNum);
const roomsQ = Object.values(qRoomsBy).flatMap((by) => Object.values(by).flatMap((r: any) => Object.values(r).map((v: any) => v?.m2))).filter(isNum);

// Other property types (current edition only, all sizes): old houses coloured by median sale price (no
// €/m² published, never derived), new apartments by €/m². Own scale per type and level (different metrics).
const typeData = Object.fromEntries(Object.entries(TYPES.types).map(([k, t]: [string, any]) => {
  const metric = t.metric === 'median_sale_price_eur' ? 'price' : 'm2';
  // Values per level and period id. The current edition sits on the last period of each level; older validated
  // editions (TYPES.history) sit on the period with the same exact dates, never on another one (FABLE 03/12).
  const per: Record<'a' | 'q', Record<string, Record<string, any>>> = { a: { [aPeriods[aPeriods.length - 1].id]: t.a }, q: { [qPeriods[qPeriods.length - 1].id]: t.q } };
  for (const h of ((TYPES as any).history ?? []) as any[]) {
    const ht = h.types[k]; if (!ht) continue;
    const id = pid(h);
    // City/arrondissement rows also serve quartier-only periods (e.g. Nov 2014 to Oct 2015), so the Marseille
    // panel shown at quartier level reads the same edition; the arrondissement map only lists aPeriods anyway.
    if (aPeriods.some((x) => x.id === id) || qPeriods.some((x) => x.id === id)) per.a[id] = ht.a;
    if (qPeriods.some((x) => x.id === id)) per.q[id] = ht.q;
  }
  const pick = (lv: 'a' | 'q') => Object.values(per[lv]).flatMap((rows) => Object.entries(rows).filter(([c, v]) => v && (lv === 'q' || c !== '13000')).map(([, v]: [string, any]) => v[metric])).filter((v: any) => typeof v === 'number');
  const sc = (vals: number[]) => {
    if (vals.length < 2) return vals.length ? [vals[0] - 1, vals[0] + 1] : [0, 1];
    const step = metric === 'price' ? 10000 : 50;
    const lo = Math.floor(Math.min(...vals) / step) * step, hi = Math.ceil(Math.max(...vals) / step) * step;
    return Array.from({ length: 8 }, (_, i) => Math.round((lo + ((hi - lo) * i) / 7) / step) * step);
  };
  // Editions whose source prints no sales count at all for this type (checked on the pages, FABLE 04/12):
  // the panel says « non publié », never 0 and never the generic « non disponible ».
  const noSales = [...new Set((['a', 'q'] as const).flatMap((lv) => Object.entries(per[lv]).filter(([, rows]) => {
    const pub = Object.values(rows).filter(Boolean) as any[];
    return pub.length > 0 && pub.every((v) => v.sales == null);
  }).map(([id]) => id)))];
  return [k, { metric, a: per.a, q: per.q, noSales, scale: { a: sc(pick('a')), q: sc(pick('q')) } }];
}));
const qLinks = QUARTIER_LINKS as Record<string, { href: string; exact: boolean }>;
export const explorerData = () => ({
  base: BASE, estimation: ESTIMATION, contact: CONSEILLER,
  rooms: ROOM_KEYS.map((k) => [k, ROOM_LABELS[k]]),
  colors: ['rgb(242, 246, 222)', 'rgb(224, 234, 180)', 'rgb(203, 218, 136)', 'rgb(178, 197, 79)', 'rgb(146, 166, 56)', 'rgb(112, 130, 38)', 'rgb(78, 92, 24)'],
  a: {
    periods: aPeriods, values: aValues, rooms: aRoomsBy, scale: scale(allA), roomScale: scale(roomsA),
    names: Object.fromEntries(ARRONDISSEMENT_SHAPES.map((a) => [a.code, { n: `Marseille ${ord(a.num)}`, s: `${a.num === 1 ? '1er' : `${a.num}e`} arrondissement · ${a.code}`, page: `${BASE}/${a.code}/`, listing: listingUrl(a.code), listingLabel: 'Voir les biens à vendre ici' }])),
  },
  q: {
    periods: qPeriods, values: qValues, rooms: qRoomsBy, scale: scale(allQ), roomScale: scale(roomsQ),
    names: Object.fromEntries(QUARTIER_SHAPES.map((s) => {
      const l = qLinks[s.code] ?? { href: listingUrl(s.arr), exact: false };
      return [s.code, { n: s.name, s: `${arrLabel(s.arr)} (${s.arr})`, arr: s.arr, page: `${BASE}/${s.arr}/`, listing: l.href, listingLabel: l.exact ? 'Voir les biens à vendre ici' : `Biens à vendre dans le ${ord(Number(s.arr.slice(3)))}` }];
    })),
  },
  types: typeData, typesPeriod: { start: TYPES.start, end: TYPES.end },
  city: Object.fromEntries([...aPeriods, ...qPeriods].map((p) => [p.id, cityPts.find((c) => pid(c) === p.id)?.m2 ?? null])),
});
