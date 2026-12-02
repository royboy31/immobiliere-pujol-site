// Observatoire V2 (FABLE plan 02/12, step 1): everything the observatoire pages share, computed once from
// src/data/observatoire*.ts. Presentation only: no figure is recomputed, averaged or estimated here.
// The only derived number is the position of an arrondissement vs Marseille (ratio of two published
// medians of the same period), asked for in the plan.
import { ARRONDISSEMENT_SHAPES } from '../data/marseille-arrondissements-map';
import { QUARTIER_SHAPES } from '../data/marseille-quartiers-map';
import { QUARTIERS, QUARTIER_ROOMS, QUARTIERS_PERIOD } from '../data/observatoire-quartiers';
import QUARTIER_LINKS from './observatoire-quartier-links.json';
import { ROOM_LABELS, findRow, latestEdition, periodLabel, type RoomCategory } from '../data/observatoire';

export const BASE = '/prix-immobilier-marseille';
export const ESTIMATION = '/estimez-le-prix-de-vente-de-votre-bien-en-2mn/';
export const CONSEILLER = '/contact-immobiliere-pujol/';
export const listingUrl = (arr: string) => `/arrondissement/${arr}/`;

export const ord = (n: number) => (n === 1 ? '1er' : `${n}e`);
export const arrLabel = (code: string) => `Marseille ${ord(Number(code.slice(3)))}`;

export const edition = latestEdition();
export const period = edition ? periodLabel(edition) : undefined;
export const city = findRow(edition, '13000', 'appartement_ancien');

const monthYear = (iso: string) => new Date(iso + 'T00:00:00Z').toLocaleDateString('fr-FR', { month: 'long', year: 'numeric', timeZone: 'UTC' });
const fullDate = (iso: string) => new Date(iso + 'T00:00:00Z').toLocaleDateString('fr-FR', { day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC' }).replace(/^1 /, '1er ');
export const qPeriod = `${monthYear(QUARTIERS_PERIOD.start)} – ${monthYear(QUARTIERS_PERIOD.end)}`;
export const qPeriodFull = `${fullDate(QUARTIERS_PERIOD.start)} au ${fullDate(QUARTIERS_PERIOD.end)}`;
export const aPeriod = edition ? `${monthYear(edition.periodStart)} – ${monthYear(edition.periodEnd)}` : '';

// Rooms filter: pure HTML/CSS radios (figures for every option are in the page, readable without JS).
export const ROOM_KEYS = Object.keys(ROOM_LABELS) as RoomCategory[];
export const OPTIONS: { key: string; rooms?: RoomCategory; label: string }[] = [
  { key: 'all', label: 'Toutes tailles' },
  ...ROOM_KEYS.map((k) => ({ key: k, rooms: k, label: ROOM_LABELS[k] })),
];

export const arrondissements = ARRONDISSEMENT_SHAPES.map((a) => ({
  ...a,
  label: `Marseille ${ord(a.num)}`,
  flat: findRow(edition, a.code, 'appartement_ancien'),
  byOpt: Object.fromEntries(OPTIONS.map((o) => [o.key, findRow(edition, a.code, 'appartement_ancien', o.rooms)])),
}));
export type Arr = (typeof arrondissements)[number];

const SCALE = ['rgb(236, 242, 210)', 'rgb(214, 226, 160)', 'rgb(190, 207, 108)', 'rgb(150, 168, 60)', 'rgb(104, 120, 36)'];
const NA_FILL = 'rgb(226, 226, 222)';
const scaleFor = (vals: number[]) => {
  const min = Math.min(...vals), max = Math.max(...vals);
  return (v?: number) => (v === undefined ? NA_FILL : SCALE[Math.min(4, Math.floor(((v - min) / Math.max(1, max - min)) * 5))]);
};
const fills = Object.fromEntries(OPTIONS.map((o) => [o.key, scaleFor(arrondissements.map((a) => a.byOpt[o.key]?.medianM2).filter((v): v is number => typeof v === 'number'))]));
export const areaStyle = (a: Arr) => OPTIONS.map((o) => `--f-${o.key}: ${fills[o.key](a.byOpt[o.key]?.medianM2)}`).join('; ');

// Quartiers: 111 official; unpublished ones stay grey and say "donnée non disponible".
export const qByCode = new Map(QUARTIERS.map((q) => [q.code, q]));
export const qOpt = (code: string, key: string) => {
  const q = qByCode.get(code);
  if (key === 'all') return q?.published ? q : undefined;
  return QUARTIER_ROOMS.find((r) => r.code === code && r.rooms === key);
};
const qFills = Object.fromEntries(OPTIONS.map((o) => [o.key, scaleFor(QUARTIERS.map((q) => qOpt(q.code, o.key)?.medianM2).filter((v): v is number => typeof v === 'number'))]));
export const qStyle = (code: string) => OPTIONS.map((o) => `--f-${o.key}: ${qFills[o.key](qOpt(code, o.key)?.medianM2)}`).join('; ');
export const quartiers = QUARTIER_SHAPES.map((s) => ({ ...s, q: qByCode.get(s.code) }));
export const byArr = arrondissements.map((a) => ({ ...a, quartiers: quartiers.filter((x) => x.arr === a.code).sort((x, y) => x.name.localeCompare(y.name, 'fr')) }));

// Side panel data. Quartier listings: Codex's exact table (OUTBOX/PUJOL_OBSERVATOIRE_QUARTIER_LINKS_2026_12_02.json,
// exact name + matching arrondissement only); every other quartier falls back to its arrondissement's listings.
const qLink = (code: string, arr: string) => (QUARTIER_LINKS as Record<string, { href: string; exact: boolean }>)[code] ?? { href: listingUrl(arr), exact: false };
const pick = (r?: { medianM2?: number; medianPrice?: number; medianSurface?: number; share?: number; sales?: number }) =>
  r ? { m2: r.medianM2, price: r.medianPrice, surf: r.medianSurface, share: r.share, sales: r.sales } : undefined;
export const quartierPanel = (x: (typeof quartiers)[number], sub = `${arrLabel(x.arr)} (${x.arr})`) => ({
  name: x.name, sub, row: `q${x.code}`, period: qPeriod,
  page: `${BASE}/${x.arr}/`, pageLabel: `Prix à ${arrLabel(x.arr)}`,
  listing: qLink(x.code, x.arr).href,
  listingLabel: qLink(x.code, x.arr).exact ? 'Voir les biens à vendre ici' : `Biens à vendre dans le ${ord(Number(x.arr.slice(3)))}`,
  all: pick(qOpt(x.code, 'all') as any), byRoom: Object.fromEntries(ROOM_KEYS.map((k) => [k, pick(qOpt(x.code, k) as any)])),
});
export const arrPanel = (a: Arr) => ({
  name: a.label, sub: a.code, row: `a${a.code}`, period: aPeriod,
  page: `${BASE}/${a.code}/`, pageLabel: `Prix et quartiers du ${ord(a.num)}`,
  listing: listingUrl(a.code), listingLabel: 'Voir les biens à vendre ici',
  all: pick(a.byOpt.all), byRoom: Object.fromEntries(ROOM_KEYS.map((k) => [k, pick(a.byOpt[k])])),
});
export const panelData = (opts: { q?: boolean; a?: boolean }) => ({
  rooms: ROOM_KEYS.map((k) => [k, ROOM_LABELS[k]]),
  q: opts.q ? Object.fromEntries(quartiers.map((x) => [x.code, quartierPanel(x)])) : {},
  a: opts.a ? Object.fromEntries(arrondissements.map((a) => [a.code, arrPanel(a)])) : {},
});

// Name search: quartiers + arrondissements, accents/case/"St" tolerated (normalisation in ObsSearch).
export const searchIndex = [
  ...arrondissements.map((a) => ({ k: 'a', c: a.code, n: a.label, s: `${a.num === 1 ? '1er' : `${a.num}e`} arrondissement · ${a.code}`, u: `${BASE}/${a.code}/` })),
  ...quartiers.map((x) => ({ k: 'q', c: x.code, n: x.name, s: `${arrLabel(x.arr)}${x.q?.published ? '' : ' · donnée non disponible'}`, u: `${BASE}/quartiers/#q${x.code}` })),
];

// Top 3 on the same period, published medians only.
const sortedArr = arrondissements.filter((a) => a.flat?.medianM2).sort((x, y) => x.flat!.medianM2! - y.flat!.medianM2!);
const sortedQ = quartiers.filter((x) => x.q?.published && x.q.medianM2).sort((x, y) => x.q!.medianM2! - y.q!.medianM2!);
export const extremes = {
  arrCheap: sortedArr.slice(0, 3), arrDear: sortedArr.slice(-3).reverse(),
  qCheap: sortedQ.slice(0, 3), qDear: sortedQ.slice(-3).reverse(),
};

/** Ratio of two published medians of the same period: "53 % au-dessus de la médiane de Marseille". */
export const vsCity = (m2?: number) => {
  if (!m2 || !city?.medianM2) return undefined;
  const pct = Math.round((m2 / city.medianM2 - 1) * 100);
  if (pct === 0) return 'au niveau de la médiane de Marseille';
  return `${Math.abs(pct)} % ${pct > 0 ? 'au-dessus' : 'en dessous'} de la médiane de Marseille`;
};

export const TABS = [
  { key: 'overview', label: "Vue d'ensemble", href: `${BASE}/` },
  { key: 'arrondissements', label: 'Arrondissements', href: `${BASE}/arrondissements/` },
  { key: 'quartiers', label: 'Quartiers', href: `${BASE}/quartiers/` },
  { key: 'methode', label: 'Méthode', href: `${BASE}/methodologie/` },
] as const;
export type TabKey = (typeof TABS)[number]['key'];
