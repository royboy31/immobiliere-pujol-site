// Regenerates the observatoire history files from Codex's validated projections (public values only).
// Usage: node scripts/sync-observatoire-history.mjs <core projection.json> [more core projections…] [--quartiers <quartier projection.json>]
//   core  -> src/lib/observatoire-history.json          (Marseille + 16 arrondissements, all sizes)
//   --quartiers -> src/lib/observatoire-quartier-history.json (111 official quartiers, all sizes)
// Never point it at a PRIVATE file or at the PDFs.
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
const qi = args.indexOf('--quartiers');
const qFile = qi >= 0 ? args[qi + 1] : undefined;
const cores = (qi >= 0 ? args.slice(0, qi).concat(args.slice(qi + 2)) : args);
if (!cores.length || [...cores, qFile].some((f) => f && /PRIVATE/i.test(f))) {
  console.error('usage: node scripts/sync-observatoire-history.mjs <core.json> [...] [--quartiers <quartiers.json>] (never a PRIVATE file)'); process.exit(1);
}
const num = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 100) / 100);
const byPeriod = new Map();
for (const f of cores) {
  const d = JSON.parse(readFileSync(f, 'utf8'));
  if (!/older/i.test(d.scope) && d.scope !== 'older_apartment_ensemble_only') throw new Error(`unexpected scope ${d.scope} in ${f}`);
  for (const e of d.editions) {
    if (e.category !== 'all' || e.property_type !== 'older_apartment') throw new Error(`unexpected edition ${e.edition_id}`);
    const key = `${e.period_start}_${e.period_end}`;
    if (byPeriod.has(key)) throw new Error(`duplicate period ${key}`);
    byPeriod.set(key, { start: e.period_start, end: e.period_end, rows: Object.fromEntries(e.rows.map((r) => [r.area_code, {
      m2: num(r.values.median_price_per_sqm_eur), price: num(r.values.median_sale_price_eur), surf: num(r.values.median_living_area_sqm), sales: num(r.values.sales_count),
    }])) });
  }
}
const editions = [...byPeriod.values()].sort((a, b) => a.start.localeCompare(b.start));
writeFileSync('src/lib/observatoire-history.json', JSON.stringify({ note: 'Validated history (Codex): Marseille + 16 arrondissements, old apartments, all sizes. Public values only. Regenerate with scripts/sync-observatoire-history.mjs.', editions }, null, 1) + '\n');
console.log(`${editions.length} arrondissement periods written`);
if (qFile) {
  const d = JSON.parse(readFileSync(qFile, 'utf8'));
  const q = d.editions.map((e) => {
    if (e.category !== 'all' || e.property_type !== 'older_apartment') throw new Error(`unexpected quartier edition ${e.edition_id}`);
    return { start: e.period_start, end: e.period_end, rows: Object.fromEntries(e.quartiers.map((r) => [r.official_code, r.status === 'published' ? {
      m2: num(r.values.median_price_per_sqm_eur), price: num(r.values.median_sale_price_eur), surf: num(r.values.median_living_area_sqm), sales: num(r.values.sales_count),
    } : null])) };
  }).sort((a, b) => a.start.localeCompare(b.start));
  writeFileSync('src/lib/observatoire-quartier-history.json', JSON.stringify({ note: 'Validated quartier history (Codex, FABLE cross-check): 111 official quartiers, old apartments, all sizes. null = not published for that period. Public values only.', editions: q }, null, 1) + '\n');
  console.log(`${q.length} quartier periods written`);
}
