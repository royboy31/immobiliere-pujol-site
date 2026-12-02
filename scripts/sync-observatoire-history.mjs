// Regenerates src/lib/observatoire-history.json from Codex's validated projection (public values only).
// Usage: node scripts/sync-observatoire-history.mjs <path/to/HISTORY_CORE_VALIDATED_PROJECTION.json>
// Never point it at the private visual-validation file or the PDFs.
import { readFileSync, writeFileSync } from 'node:fs';
const src = process.argv[2];
if (!src || /PRIVATE/i.test(src)) { console.error('usage: node scripts/sync-observatoire-history.mjs <HISTORY_CORE_VALIDATED_PROJECTION.json>'); process.exit(1); }
const d = JSON.parse(readFileSync(src, 'utf8'));
if (d.scope !== 'older_apartment_ensemble_only') throw new Error(`unexpected scope ${d.scope}`);
const editions = d.editions.map((e) => {
  if (e.category !== 'all' || e.property_type !== 'older_apartment') throw new Error(`unexpected edition ${e.edition_id}`);
  const rows = Object.fromEntries(e.rows.map((r) => [r.area_code, {
    m2: r.values.median_price_per_sqm_eur ?? null, price: r.values.median_sale_price_eur ?? null,
    surf: r.values.median_living_area_sqm ?? null, sales: r.values.sales_count ?? null,
  }]));
  return { start: e.period_start, end: e.period_end, rows };
}).sort((a, b) => a.start.localeCompare(b.start));
writeFileSync('src/lib/observatoire-history.json', JSON.stringify({ note: 'Validated history (Codex): Marseille + 16 arrondissements, old apartments, all sizes. Public values only. Regenerate with scripts/sync-observatoire-history.mjs.', display_rules: d.display_rules, editions }, null, 1) + '\n');
console.log(`${editions.length} periods written`);
