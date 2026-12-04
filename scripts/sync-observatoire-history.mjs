// Regenerates the observatoire history files from Codex's validated projections (public values only).
// Usage: node scripts/sync-observatoire-history.mjs <core projection.json> [more core projections…] [--quartiers <quartier projection.json>]
//   core  -> src/lib/observatoire-history.json          (Marseille + 16 arrondissements, all sizes)
//   --quartiers -> src/lib/observatoire-quartier-history.json (111 official quartiers, all sizes)
// Never point it at a PRIVATE file or at the PDFs.
import { readFileSync, writeFileSync } from 'node:fs';
const args = process.argv.slice(2);
// --quartiers may be repeated (one validated quartier projection per batch of years).
const qFiles = []; let cores = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--quartiers') qFiles.push(args[++i]);
  else if (args[i] === '--types' || args[i] === '--types-history' || args[i] === '--rooms') i++;
  else cores.push(args[i]);
}
const qFile = qFiles[0];
if (!cores.length || [...cores, ...qFiles].some((f) => f && /PRIVATE/i.test(f))) {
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
  const seen = new Set();
  const q = qFiles.flatMap((f) => JSON.parse(readFileSync(f, 'utf8')).editions).map((e) => {
    const key = `${e.period_start}_${e.period_end}`; if (seen.has(key)) throw new Error(`duplicate quartier period ${key}`); seen.add(key);
    if (e.category !== 'all' || e.property_type !== 'older_apartment') throw new Error(`unexpected quartier edition ${e.edition_id}`);
    // Archive gaps (FABLE 03/12): a quartier lost on a blank scanned page stays « donnée non disponible » like an
    // unpublished one; the edition is flagged so the methodology can say so for that period only.
    const isGap = (r) => [r.status, r.cause, r.missing_reason, r.unavailable_reason, r.reason].some((x) => x === 'page_missing_in_archive' || x === 'archive_completeness_uncertain');
    const archiveGaps = e.quartiers.filter(isGap).length;
    return { start: e.period_start, end: e.period_end, archiveGaps, rows: Object.fromEntries(e.quartiers.map((r) => [r.official_code, r.status === 'published' ? {
      m2: num(r.values.median_price_per_sqm_eur), price: num(r.values.median_sale_price_eur), surf: num(r.values.median_living_area_sqm), sales: num(r.values.sales_count),
    } : null])) };
  }).sort((a, b) => a.start.localeCompare(b.start));
  writeFileSync('src/lib/observatoire-quartier-history.json', JSON.stringify({ note: 'Validated quartier history (Codex, FABLE cross-check): 111 official quartiers, old apartments, all sizes. null = not published for that period. Public values only.', editions: q }, null, 1) + '\n');
  console.log(`${q.length} quartier periods written`);
}

// --types <CURRENT_PROPERTY_TYPES_VALIDATED_PROJECTION.json>: current-edition old houses and new apartments
// (all sizes only) -> src/lib/observatoire-types.json. Houses carry no price per m² (never derived).
// --types-history <PROPERTY_TYPES_<year>_VALIDATED_PROJECTION.json> (repeatable): older editions of the same types,
// written under "history" so the current edition above is never replaced (Codex/FABLE 03/12).
const typesOf = (f) => {
  if (!f || /PRIVATE/i.test(f)) { console.error('--types / --types-history need a validated projection (never a PRIVATE file)'); process.exit(1); }
  const d = JSON.parse(readFileSync(f, 'utf8'));
  if (d.category !== 'all') throw new Error('types: expected all sizes only');
  const row = (r) => (r.status === 'published' ? {
    m2: num(r.values.median_price_per_sqm_eur), price: num(r.values.median_sale_price_eur), surf: num(r.values.median_living_area_sqm),
    plot: num(r.values.median_plot_area_sqm), sales: num(r.values.sales_count),
  } : null);
  const types = Object.fromEntries(d.types.map((t) => {
    if (t.property_type === 'older_house' && [t.marseille, ...t.arrondissements, ...t.quartiers].some((r) => r.values.median_price_per_sqm_eur != null)) throw new Error('houses must not carry a price per m²');
    return [t.property_type, { metric: t.map_metric, a: Object.fromEntries([t.marseille, ...t.arrondissements].map((r) => [r.area_code, row(r)])), q: Object.fromEntries(t.quartiers.map((r) => [r.area_code, row(r)])) }];
  }));
  return { start: d.period_start, end: d.period_end, types };
};
const ti = process.argv.indexOf('--types');
const thFiles = process.argv.flatMap((x, i, all) => (x === '--types-history' ? [all[i + 1]] : []));
if (ti >= 0) {
  const cur = typesOf(process.argv[ti + 1]);
  const history = thFiles.map(typesOf).sort((x, y) => x.start.localeCompare(y.start));
  if (history.some((h) => h.start === cur.start && h.end === cur.end)) throw new Error('types history must not repeat the current edition');
  writeFileSync('src/lib/observatoire-types.json', JSON.stringify({ note: 'Validated property types (Codex, FABLE cross-check). Public values only. Current edition at the top level, older editions under history.', start: cur.start, end: cur.end, types: cur.types, ...(history.length ? { history } : {}) }, null, 1) + '\n');
  console.log(`${Object.keys(cur.types).length} property types written, ${history.length} older type editions`);
}

// --rooms <ROOMS_..._VALIDATED_PROJECTION.json> (repeatable): validated room breakdowns of past editions, per type,
// with the room classes exactly as printed. Only the areas listed in the file are written: every other area stays
// absent (shown « non disponible », never borrowed). Counts are never derived from shares (Codex/FABLE 04/12).
const roomFiles = process.argv.flatMap((x, i, all) => (x === '--rooms' ? [all[i + 1]] : []));
if (roomFiles.length) {
  const CLASS = { 'Studios': 'studio', '2 pièces': '2p', '3 pièces': '3p', '4 pièces': '4p', '5 pièces et plus': '5p' };
  const editions = roomFiles.map((f) => {
    if (!f || /PRIVATE/i.test(f)) { console.error('--rooms needs a validated projection (never a PRIVATE file)'); process.exit(1); }
    const d = JSON.parse(readFileSync(f, 'utf8'));
    const rows = {};
    for (const r of d.room_breakdowns) {
      const k = CLASS[r.room_class];
      if (!k) throw new Error(`rooms: unknown class « ${r.room_class} » in ${f}`);
      const v = r.values;
      (rows[r.area_code] ??= {})[k] = { m2: num(v.median_price_per_sqm_eur), price: num(v.median_sale_price_eur), surf: num(v.median_living_area_sqm), plot: num(v.median_plot_area_sqm), share: num(v.sales_share_pct) };
    }
    return { start: d.period_start, end: d.period_end, type: d.property_type, rows };
  });
  // Several batches of the same period and type are merged; a repeated area/class is an error, not an overwrite.
  const merged = new Map();
  for (const e of editions) {
    const key = `${e.type}|${e.start}|${e.end}`, m = merged.get(key) ?? { start: e.start, end: e.end, type: e.type, rows: {} };
    for (const [code, cls] of Object.entries(e.rows)) for (const [k, v] of Object.entries(cls)) {
      if (m.rows[code]?.[k]) throw new Error(`rooms: ${code} ${k} given twice for ${key}`);
      (m.rows[code] ??= {})[k] = v;
    }
    merged.set(key, m);
  }
  const out = [...merged.values()].sort((a, b) => a.start.localeCompare(b.start));
  writeFileSync('src/lib/observatoire-rooms-history.json', JSON.stringify({ note: 'Validated room breakdowns of past editions (Codex, FABLE cross-check). Public values only.', editions: out }, null, 1) + '\n');
  console.log(`${out.length} room editions written`);
}
