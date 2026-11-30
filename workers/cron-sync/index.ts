// Cron worker — runs hourly, syncs Ubiflow feed → D1 + R2
// Deployed as a separate worker alongside the main Astro site

import { XMLParser } from 'fast-xml-parser';
import { unzipSync, strFromU8 } from 'fflate';

const UBIFLOW_URL =
  'https://sw.ubiflow.net/diffusion-annonces.php?MDP_PARTENAIRE=55a6fc447c0ac5c3840087406768fbc760671110&DIFFUSEUR=IMMOBILIERE_PUJOL&ANNONCEUR=ag132582';

interface Env {
  DB: D1Database;
  PHOTOS: R2Bucket;
  GITHUB_TOKEN: string;
  GITHUB_REPO: string; // "owner/repo"
  DEPLOY_WORKFLOW?: string; // workflow filename, defaults to "deploy.yml"
  R2_PUBLIC_URL?: string; // public R2 bucket URL, set per-account at deploy time
  CRON_TRIGGER_SECRET?: string; // shared secret gating the manual write endpoints (/sync, /import-lbi)
  // Alert matching (Phase 2) — all optional; the matcher no-ops if any is missing.
  EMAIL_WORKER_URL?: string;          // e.g. https://pujol-email.<acct>.workers.dev
  ALERT_INTERNAL_TOKEN?: string;      // must match the email worker's alert-only token
  SITE_BASE_URL?: string;             // public site origin for listing/manage links
}

// ── XML parsing (inlined from src/lib/ubiflow.ts to keep this worker self-contained) ──

function str(val: unknown): string {
  if (val === undefined || val === null) return '';
  return String(val).trim();
}
function num(val: unknown): number | null {
  if (val === undefined || val === null) return null;
  const n = parseFloat(String(val));
  return isNaN(n) ? null : n;
}
function bool(val: unknown): boolean {
  if (val === undefined || val === null) return false;
  const s = String(val).toLowerCase();
  return s === 'true' || s === '1' || s === 'oui';
}

interface ParsedAnnonce {
  id: string;
  reference: string;
  titre: string;
  description: string;
  contactAAfficher: string;
  emailAAfficher: string;
  telephoneAAfficher: string;
  type: 'V' | 'L';
  prix: number | null;
  loyerCC: number | null;
  charges: number | null;
  depotGarantie: number | null;
  honorairesChargeAcquereur: boolean;
  fraisAgence: number | null;
  libelleType: string;
  codePostal: string;
  adresse: string;
  ville: string;
  quartier: string;
  latitude: number | null;
  longitude: number | null;
  surface: number | null;
  surfaceTerrain: number | null;
  nbPieces: number | null;
  nbChambres: number | null;
  nbSallesDeBain: number | null;
  nbWC: number | null;
  etage: string;
  nbEtages: string;
  typeChauffage: string;
  ascenseur: boolean;
  terrasse: boolean;
  cave: boolean;
  parking: boolean;
  garage: boolean;
  interphone: boolean;
  meuble: boolean;
  dpeEtiquetteConso: string;
  dpeValeurConso: string;
  dpeEtiquetteGes: string;
  dpeValeurGes: string;
  mandatNumero: string;
  mandatType: string;
  visiteVirtuelle: string;
  photos: string[];
  slug: string;
}

function generateSlug(a: Partial<ParsedAnnonce>): string {
  const parts: string[] = [];
  if (a.reference) parts.push(a.reference.toLowerCase());
  if (a.adresse) parts.push(a.adresse);
  if (a.codePostal) parts.push(a.codePostal);
  if (a.ville) parts.push(a.ville);
  return parts
    .join(' ')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '')
    .substring(0, 120);
}

// ── Reuse original live (WordPress) URLs for active listings ──
// To preserve SEO URLs identically (not just 301-redirect the drift), an active
// listing reuses its original live-site slug when one exists. The map is keyed by
// the leading slug token (the listing reference, e.g. "mbvap160009848"/"370neot")
// and built at deploy time from a snapshot of the live sitemap
// (migration/live-annonce-slugs.txt) — see scripts/gen-live-slug-map.mjs. Stored
// in R2 and read once per run (binding op, not a fetch subrequest).
let _liveSlugMap: Record<string, string> | null = null;
async function loadLiveSlugMap(env: Env): Promise<Record<string, string>> {
  if (_liveSlugMap) return _liveSlugMap;
  try {
    const obj = await env.PHOTOS.get('annonces/live-slug-map.json');
    _liveSlugMap = obj ? await obj.json() : {};
  } catch {
    _liveSlugMap = {};
  }
  return _liveSlugMap!;
}

function resolveSlug(generatedSlug: string, codePostal: string | null | undefined, map: Record<string, string>): string {
  const tok = (generatedSlug || '').split('-')[0];
  if (!tok) return generatedSlug;
  const live = map[tok];
  if (!live) return generatedSlug; // genuinely new listing → keep generated slug
  const cp = (codePostal || '').toString().trim();
  if (cp && !live.includes(cp)) return generatedSlug; // token-collision guard
  return live;
}

function parseAnnonce(raw: any): ParsedAnnonce {
  const bien = raw.bien || {};
  const prestation = raw.prestation || {};
  const diagnostics = bien.diagnostiques || raw.diagnostiques || raw.diagnostics || {};
  const photosRaw = raw.photos?.photo;
  let photos: string[] = [];
  if (Array.isArray(photosRaw)) photos = photosRaw.map((p: any) => str(p)).filter(Boolean);
  else if (photosRaw) photos = [str(photosRaw)].filter(Boolean);

  const type = (str(prestation.type) || 'L') as 'V' | 'L';
  const a: ParsedAnnonce = {
    id: str(raw['@_id']),
    reference: str(raw.reference),
    titre: str(raw.titre),
    description: str(raw.texte),
    contactAAfficher: str(raw.contact_a_afficher),
    emailAAfficher: str(raw.email_a_afficher),
    telephoneAAfficher: str(raw.telephone_a_afficher),
    type,
    prix: num(prestation.prix),
    loyerCC: num(prestation.loyer_mensuel_cc) ?? num(prestation.loyer_cc),
    charges: num(prestation.charges),
    depotGarantie: num(prestation.depot_garantie),
    honorairesChargeAcquereur: bool(prestation.honoraires_charge_acquereur),
    fraisAgence: num(prestation.frais_agence),
    libelleType: str(bien.libelle_type),
    codePostal: str(bien.code_postal),
    adresse: str(bien.adresse),
    ville: str(bien.ville),
    quartier: str(bien.quartier),
    latitude: num(bien.latitude),
    longitude: num(bien.longitude),
    surface: num(bien.surface),
    surfaceTerrain: num(bien.surface_terrain),
    nbPieces: num(bien.nb_pieces),
    nbChambres: num(bien.nb_chambres),
    nbSallesDeBain: num(bien.nb_salles_de_bain),
    nbWC: num(bien.nb_wc),
    etage: str(bien.etage),
    nbEtages: str(bien.nb_etages),
    typeChauffage: str(bien.type_chauffage),
    ascenseur: bool(bien.ascenseur),
    terrasse: bool(bien.terrasse),
    cave: bool(bien.cave),
    parking: bool(bien.parking) || bool(bien.places_parking),
    garage: bool(bien.garage),
    interphone: bool(bien.interphone),
    meuble: bool(bien.meuble) || bool(bien.meuble_oui_non),
    dpeEtiquetteConso: str(diagnostics.dpe_etiquette_conso),
    dpeValeurConso: str(diagnostics.dpe_valeur_conso),
    dpeEtiquetteGes: str(diagnostics.dpe_etiquette_ges),
    dpeValeurGes: str(diagnostics.dpe_valeur_ges),
    mandatNumero: str(prestation.mandat_numero),
    mandatType: str(prestation.mandat_type),
    visiteVirtuelle: str(raw.visite_virtuelle),
    photos,
    slug: '',
  };
  a.slug = generateSlug(a);
  return a;
}

async function fetchFeed(): Promise<ParsedAnnonce[]> {
  const resp = await fetch(UBIFLOW_URL);
  if (!resp.ok) throw new Error(`Ubiflow fetch failed: ${resp.status}`);
  const xml = await resp.text();
  const parser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: '@_' });
  const doc = parser.parse(xml);
  const rawList = doc?.client?.annonce;
  if (!rawList) return [];
  const list = Array.isArray(rawList) ? rawList : [rawList];
  return list.map(parseAnnonce).filter(a => a.type === 'L');
}

// ── Trigger site redeploy via GitHub Actions workflow_dispatch ──

async function triggerRedeploy(env: Env): Promise<boolean> {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    console.log('[cron-sync] No GITHUB_TOKEN/GITHUB_REPO — skipping redeploy trigger');
    return false;
  }
  try {
    const resp = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/${env.DEPLOY_WORKFLOW || 'deploy.yml'}/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'pujol-cron-sync',
        },
        body: JSON.stringify({ ref: 'main' }),
      }
    );
    if (resp.ok || resp.status === 204) {
      console.log('[cron-sync] Redeploy triggered successfully');
      return true;
    }
    console.error(`[cron-sync] Redeploy trigger failed: ${resp.status} ${await resp.text()}`);
    return false;
  } catch (e: any) {
    console.error(`[cron-sync] Redeploy trigger error: ${e.message}`);
    return false;
  }
}

// ── Trigger the daily sync-verify report via GitHub Actions workflow_dispatch ──
// Cloudflare cron fires this punctually (unlike GitHub's own `schedule`, which was
// unreliable). Dispatches the prod (pujol) report with --daily → email ~09:00 Paris.
async function triggerSyncVerify(env: Env): Promise<boolean> {
  if (!env.GITHUB_TOKEN || !env.GITHUB_REPO) {
    console.log('[cron-sync] No GITHUB_TOKEN/GITHUB_REPO — skipping sync-verify trigger');
    return false;
  }
  try {
    const resp = await fetch(
      `https://api.github.com/repos/${env.GITHUB_REPO}/actions/workflows/sync-verify.yml/dispatches`,
      {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${env.GITHUB_TOKEN}`,
          Accept: 'application/vnd.github+json',
          'User-Agent': 'pujol-cron-sync',
        },
        body: JSON.stringify({ ref: 'main', inputs: { target: 'pujol' } }),
      }
    );
    if (resp.ok || resp.status === 204) {
      console.log('[cron-sync] sync-verify report triggered');
      return true;
    }
    console.error(`[cron-sync] sync-verify trigger failed: ${resp.status} ${await resp.text()}`);
    return false;
  } catch (e: any) {
    console.error(`[cron-sync] sync-verify trigger error: ${e.message}`);
    return false;
  }
}

// ── Sync logic (batched to stay within Worker subrequest limits) ──

async function uploadPhotos(
  bucket: R2Bucket,
  a: ParsedAnnonce,
  stats: { photosUploaded: number }
): Promise<string[]> {
  const r2Urls: string[] = [];
  const wanted = new Set<string>();
  for (let i = 0; i < a.photos.length; i++) {
    const key = photoR2Key(a.slug, a.photos[i]);
    wanted.add(key);
    try {
      const head = await bucket.head(key);
      if (head) { r2Urls.push(key); continue; }
      const resp = await fetch(a.photos[i]);
      if (!resp.ok) { r2Urls.push(a.photos[i]); continue; }
      const blob = await resp.arrayBuffer();
      await bucket.put(key, blob, {
        httpMetadata: { contentType: resp.headers.get('content-type') || 'image/jpeg' },
      });
      r2Urls.push(key);
      stats.photosUploaded++;
    } catch {
      r2Urls.push(a.photos[i]);
    }
  }
  // Delete R2 objects no longer referenced (replaced/removed photos + old
  // position-based keys). R2 list/delete are binding ops, not fetch subrequests.
  try {
    const listed = await bucket.list({ prefix: `annonces/${a.slug}/` });
    const stale = listed.objects.map(o => o.key).filter(k => !wanted.has(k));
    if (stale.length) await bucket.delete(stale);
  } catch {}
  return r2Urls;
}

function buildUpsertStmt(db: D1Database, a: ParsedAnnonce, now: string): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO annonces (
      slug, status, ubiflow_annonce_id, ubiflow_reference,
      type_annonce, type_bien,
      adresse, code_postal, ville, quartier, latitude, longitude,
      prix, loyer_cc, charges, depot_garantie, honoraires,
      surface, surface_terrain,
      nb_pieces, nb_chambres, nb_salles_bain, nb_wc,
      etage, nb_etages, ascenseur, cave, terrasse,
      parking, garage, interphone, meuble,
      dpe_note, dpe_valeur, ges_note, ges_valeur, type_chauffage,
      titre, descriptif,
      contact_a_afficher, telephone_a_afficher, email_a_afficher,
      mandat_numero, mandat_type, url_visite_virtuelle,
      date_creation, date_modification, source, created_at, updated_at
    ) VALUES (
      ?,'active',?,?, ?,?, ?,?,?,?,?,?, ?,?,?,?,?, ?,?, ?,?,?,?, ?,?,?,?,?, ?,?,?,?, ?,?,?,?,?, ?,?, ?,?,?, ?,?,?, ?,?,'ubiflow',?,?
    )
    ON CONFLICT(slug) DO UPDATE SET
      status='active', ubiflow_annonce_id=excluded.ubiflow_annonce_id,
      ubiflow_reference=excluded.ubiflow_reference,
      type_annonce=excluded.type_annonce, type_bien=excluded.type_bien,
      adresse=excluded.adresse, code_postal=excluded.code_postal,
      ville=excluded.ville, quartier=excluded.quartier,
      latitude=excluded.latitude, longitude=excluded.longitude,
      prix=excluded.prix, loyer_cc=excluded.loyer_cc,
      charges=excluded.charges, depot_garantie=excluded.depot_garantie,
      honoraires=excluded.honoraires,
      surface=excluded.surface, surface_terrain=excluded.surface_terrain,
      nb_pieces=excluded.nb_pieces, nb_chambres=excluded.nb_chambres,
      nb_salles_bain=excluded.nb_salles_bain, nb_wc=excluded.nb_wc,
      etage=excluded.etage, nb_etages=excluded.nb_etages,
      ascenseur=excluded.ascenseur, cave=excluded.cave, terrasse=excluded.terrasse,
      parking=excluded.parking, garage=excluded.garage, interphone=excluded.interphone, meuble=excluded.meuble,
      dpe_note=excluded.dpe_note, dpe_valeur=excluded.dpe_valeur,
      ges_note=excluded.ges_note, ges_valeur=excluded.ges_valeur, type_chauffage=excluded.type_chauffage,
      titre=excluded.titre, descriptif=excluded.descriptif,
      contact_a_afficher=excluded.contact_a_afficher,
      telephone_a_afficher=excluded.telephone_a_afficher,
      email_a_afficher=excluded.email_a_afficher,
      mandat_numero=excluded.mandat_numero, mandat_type=excluded.mandat_type,
      url_visite_virtuelle=excluded.url_visite_virtuelle,
      date_modification=excluded.date_modification, source='ubiflow',
      date_fermeture=NULL, updated_at=excluded.updated_at`
  ).bind(
    a.slug, a.id, a.reference, a.type, a.libelleType,
    a.adresse, a.codePostal, a.ville, a.quartier, a.latitude, a.longitude,
    a.prix, a.loyerCC, a.charges, a.depotGarantie,
    a.fraisAgence != null ? String(a.fraisAgence) : null,
    a.surface, a.surfaceTerrain,
    a.nbPieces, a.nbChambres, a.nbSallesDeBain, a.nbWC,
    a.etage || null, a.nbEtages || null,
    a.ascenseur ? 1 : 0, a.cave ? 1 : 0, a.terrasse ? 1 : 0,
    a.parking ? '1' : null, a.garage ? '1' : null, a.interphone ? 1 : 0, a.meuble ? 1 : 0,
    a.dpeEtiquetteConso || null, a.dpeValeurConso || null, a.dpeEtiquetteGes || null, a.dpeValeurGes || null,
    a.typeChauffage || null,
    a.titre, a.description,
    a.contactAAfficher, a.telephoneAAfficher, a.emailAAfficher,
    a.mandatNumero || null, a.mandatType || null, a.visiteVirtuelle || null,
    now, now, now, now
  );
}

// ── Alert matching (Phase 2) ────────────────────────────────────────────────
// This worker is intentionally self-contained (no src/lib import), so the small
// classify/normalize/describe helpers are inlined; keep in sync with
// src/lib/{annonces-filter,alerts-db}.ts.
function normalizeCp(cp?: string | null): string {
  const s = (cp || '').trim();
  return /^\d{4}$/.test(s) ? '0' + s : s;
}
function classifyKindLbl(libelle: string | undefined): string {
  const s = (libelle || '').toLowerCase();
  if (!s) return 'autre';
  if (/(appartement|studio|loft|duplex|triplex|^[tf]\d)/.test(s)) return 'appartement';
  if (/(maison|villa|propri[ée]t[ée])/.test(s)) return 'maison';
  if (/(parking|garage|box|stationnement)/.test(s)) return 'parking';
  if (/(local|commerce|boutique|bureau|atelier|entrep[ôo]t)/.test(s)) return 'local';
  if (/terrain/.test(s)) return 'terrain';
  return 'autre';
}
const KIND_LABELS_C: Record<string, string> = {
  appartement: 'Appartement', maison: 'Maison', parking: 'Parking / Garage',
  local: 'Local / Bureau', terrain: 'Terrain', autre: 'Autre',
};
function describeCriteriaC(a: any): string {
  const parts: string[] = [a.transac === 'V' ? 'Vente' : 'Location'];
  if (a.kind) parts.push(KIND_LABELS_C[a.kind] || a.kind);
  if (a.cp) parts.push(String(a.cp).split(',').join(', '));
  if (a.chambres_min === 0) parts.push('Studio');
  else if (a.chambres_min != null) parts.push(a.chambres_min >= 4
      ? '4 chambres et plus'
      : `${a.chambres_min} chambre${a.chambres_min > 1 ? 's' : ''}`);
  if (a.budget_max) parts.push(`budget max ${Number(a.budget_max).toLocaleString('fr-FR')} €`);
  return parts.join(' · ');
}
export const ALERT_BEDROOM_MATCH_SQL = `(chambres_min IS NULL
  OR (chambres_min = 0 AND ? = 'appartement' AND (? = 0 OR (? IS NULL AND ? = 1)))
  OR (chambres_min BETWEEN 1 AND 3 AND chambres_min = ?)
  OR (chambres_min = 4 AND ? >= 4))`;
interface AlertCandidate {
  slug: string;
  type: 'V' | 'L';
  title: string;
  kindLabel: string;
  codePostal: string;
  ville: string;
  price: number | null;
  bedrooms: number | null;
  rooms: number | null;
}

export function isUbiflowRental(a: Pick<ParsedAnnonce, 'type'>): boolean {
  return a.type === 'L';
}

export function alertCandidateFromUbiflow(a: ParsedAnnonce): AlertCandidate | null {
  if (!isUbiflowRental(a)) return null;
  return {
    slug: a.slug,
    type: 'L',
    title: a.titre,
    kindLabel: a.libelleType,
    codePostal: a.codePostal,
    ville: a.ville,
    price: a.loyerCC,
    bedrooms: a.nbChambres,
    rooms: a.nbPieces,
  };
}

function listingPriceDisplay(a: AlertCandidate): string {
  if (a.price == null) return '';
  return a.type === 'V'
    ? `${a.price.toLocaleString('fr-FR')} €`
    : `${a.price.toLocaleString('fr-FR')} €/mois`;
}
function firstPhotoUrl(env: Env, photos: string[] | undefined): string {
  const p = (photos || [])[0];
  if (!p) return '';
  if (/^https?:\/\//.test(p)) return p;
  const base = (env.R2_PUBLIC_URL || '').replace(/\/$/, '');
  return base ? `${base}/${p.replace(/^\//, '')}` : '';
}

// Which of these feed slugs are NOT yet in the DB = genuinely new listings.
async function findNewSlugs(env: Env, slugs: string[]): Promise<Set<string>> {
  const existing = new Set<string>();
  for (let i = 0; i < slugs.length; i += 100) {
    const chunk = slugs.slice(i, i + 100);
    const ph = chunk.map(() => '?').join(',');
    const { results } = await env.DB.prepare(`SELECT slug FROM annonces WHERE slug IN (${ph})`).bind(...chunk).all();
    for (const r of (results || [])) existing.add((r as any).slug);
  }
  return new Set(slugs.filter((s) => !existing.has(s)));
}

// After an import, e-mail each active alert whose criteria a genuinely-new active
// listing satisfies. Defensive: never throws into the import; no-ops if unconfigured,
// if there are no active alerts, or on a suspiciously large "new" batch (backfill guard).
// Every call is recorded in alert_match_runs (even with nothing new) so the health checks can
// tell "the matcher ran and found nothing" from "the matcher did not run" (Roy 30/11).
async function matchNewListingsToAlerts(
  env: Env,
  source: 'ubiflow' | 'lbi',
  annonces: AlertCandidate[],
  newSlugs: Set<string>,
  photoMap: Map<string, string[]>,
): Promise<void> {
  const ranAt = Date.now();
  const s: AlertMatchStats = { outcome: 'error', new_listings: 0, matched_alerts: 0, sent: 0, failed: 0, error: null };
  try {
    if (!env.EMAIL_WORKER_URL || !env.ALERT_INTERNAL_TOKEN) { s.outcome = 'unconfigured'; return; }
    const newOnes = annonces.filter((a) => newSlugs.has(a.slug));
    s.new_listings = newOnes.length;
    if (!newOnes.length) { s.outcome = 'no_new'; return; }
    if (newOnes.length > 40) { s.outcome = 'backfill_skip'; console.log(`[alert-match] skipped: ${newOnes.length} new listings (backfill guard)`); return; }

    // A D1 error here must surface as outcome=error, not pass as "no active alerts".
    const cnt = await env.DB.prepare("SELECT COUNT(*) AS n FROM alerts WHERE status='active'").first();
    if (!cnt || !(cnt as any).n) { s.outcome = 'no_active_alerts'; return; }

    const base = (env.SITE_BASE_URL || 'https://www.immobiliere-pujol.fr').replace(/\/$/, '');
    const emailBase = env.EMAIL_WORKER_URL.replace(/\/$/, '');

    // Keep only new listings that ended up ACTIVE (LBI can import a new bien already 'vendu').
    const activeNew = new Set<string>();
    const newSlugList = newOnes.map((a) => a.slug);
    for (let i = 0; i < newSlugList.length; i += 100) {
      const chunk = newSlugList.slice(i, i + 100);
      const ph = chunk.map(() => '?').join(',');
      const { results } = await env.DB.prepare(`SELECT slug FROM annonces WHERE status='active' AND slug IN (${ph})`).bind(...chunk).all();
      for (const r of (results || [])) activeNew.add((r as any).slug);
    }
    const finalNew = newOnes.filter((a) => activeNew.has(a.slug));
    if (!finalNew.length) { s.outcome = 'no_active_new'; return; }

    const perAlert = new Map<string, { alert: any; listings: any[] }>();
    for (const a of finalNew) {
      const cp = normalizeCp(a.codePostal);
      const kind = classifyKindLbl(a.kindLabel || a.title);
      const kindArg = kind === 'autre' ? null : kind;
      const prix = a.price;
      const { results } = await env.DB.prepare(
        `SELECT * FROM alerts WHERE status='active' AND transac=?
           AND (cp IS NULL OR instr(','||cp||',', ','||?||',') > 0) AND (kind IS NULL OR kind=?)
           AND (budget_max IS NULL OR ? IS NULL OR budget_max >= ?)
           AND ${ALERT_BEDROOM_MATCH_SQL}`
      ).bind(
        a.type, cp, kindArg, prix, prix,
        kindArg, a.bedrooms, a.bedrooms, a.rooms, a.bedrooms, a.bedrooms,
      ).all();
      for (const alert of (results || [])) {
        const key = (alert as any).id;
        if (!perAlert.has(key)) perAlert.set(key, { alert, listings: [] });
        perAlert.get(key)!.listings.push({
          title: a.title,
          price: listingPriceDisplay(a),
          location: [cp, a.ville].filter(Boolean).join(' '),
          url: `${base}/annonces/${a.slug}/`,
          image: firstPhotoUrl(env, photoMap.get(a.slug)),
        });
      }
    }
    s.matched_alerts = perAlert.size;
    if (!perAlert.size) { s.outcome = 'no_matches'; return; }

    const now = Date.now();
    for (const { alert, listings } of perAlert.values()) {
      const last = Number(alert.last_notified_at || 0);
      if (now - last < 20 * 3600 * 1000) continue; // anti-flood: ~1 email/day/alert max
      try {
        const r = await fetch(`${emailBase}/alerts/match`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', 'x-internal-token': env.ALERT_INTERNAL_TOKEN },
          body: JSON.stringify({
            email: alert.email,
            prenom: alert.prenom || '',
            criteriaText: describeCriteriaC(alert),
            manageUrl: `${base}/api/alerts/unsubscribe/?token=${alert.token}`,
            listings,
          }),
        });
        if (r.ok) {
          await env.DB.prepare('UPDATE alerts SET last_notified_at=? WHERE id=?').bind(now, alert.id).run();
          s.sent++;
          console.log(`[alert-match] sent ${listings.length} listing(s) to ${alert.email}`);
        } else {
          s.failed++;
          const detail = (await r.text().catch(() => '')).slice(0, 500);
          console.log(`[alert-match] email worker HTTP ${r.status}${detail ? `: ${detail}` : ''}`);
        }
      } catch (e: any) {
        s.failed++;
        console.log(`[alert-match] send failed for ${alert.email}: ${e?.message || e}`);
      }
    }
    s.outcome = s.failed ? (s.sent ? 'partial' : 'failed') : (s.sent ? 'sent' : 'throttled');
  } catch (e: any) {
    s.outcome = 'error';
    s.error = String(e?.message || e).slice(0, 500);
    console.log(`[alert-match] error (import unaffected): ${e?.message || e}`);
  } finally {
    await recordAlertMatchRun(env.DB, source, ranAt, s);
  }
}

export type AlertMatchStats = {
  outcome: string; new_listings: number; matched_alerts: number; sent: number; failed: number; error: string | null;
};

const ALERT_MATCH_RUNS_DDL = `CREATE TABLE IF NOT EXISTS alert_match_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, ran_at INTEGER NOT NULL, source TEXT NOT NULL, outcome TEXT NOT NULL,
  new_listings INTEGER NOT NULL DEFAULT 0, matched_alerts INTEGER NOT NULL DEFAULT 0,
  sent INTEGER NOT NULL DEFAULT 0, failed INTEGER NOT NULL DEFAULT 0, error TEXT)`;

// Never throws: losing a run record must not break an import.
export async function recordAlertMatchRun(db: D1Database, source: string, ranAt: number, s: AlertMatchStats): Promise<void> {
  try {
    await db.prepare(ALERT_MATCH_RUNS_DDL).run();
    await db.prepare(
      'INSERT INTO alert_match_runs (ran_at, source, outcome, new_listings, matched_alerts, sent, failed, error) VALUES (?,?,?,?,?,?,?,?)'
    ).bind(ranAt, source, s.outcome, s.new_listings, s.matched_alerts, s.sent, s.failed, s.error).run();
  } catch (e: any) {
    console.log(`[alert-match] run record failed: ${e?.message || e}`);
  }
}

// GET /alerts-health: aggregates only (no addresses), epoch ms, null when unknown.
// last_run_at comes only from alert_match_runs, never from a sync or an old send.
export async function alertsHealth(db: D1Database, now = Date.now()) {
  await db.prepare(ALERT_MATCH_RUNS_DDL).run();
  const run = await db.prepare(
    'SELECT ran_at, source, outcome, new_listings, matched_alerts, sent, failed, error FROM alert_match_runs ORDER BY ran_at DESC, id DESC LIMIT 1'
  ).first<any>();
  const agg = await db.prepare(
    `SELECT MAX(created_at) AS last_created_at, MAX(confirmed_at) AS last_confirmed_at,
            MAX(last_notified_at) AS last_notified_at,
            SUM(CASE WHEN status='active' THEN 1 ELSE 0 END) AS active_alerts FROM alerts`
  ).first<any>();
  const num = (v: any) => (v === null || v === undefined ? null : Number(v));
  return {
    now,
    last_run_at: run ? Number(run.ran_at) : null,
    last_run: run ? {
      source: run.source, outcome: run.outcome, new_listings: Number(run.new_listings),
      matched_alerts: Number(run.matched_alerts), sent: Number(run.sent), failed: Number(run.failed),
      has_error: !!run.error, // the message itself stays in alert_match_runs and the logs
    } : null,
    last_created_at: num(agg?.last_created_at),
    last_confirmed_at: num(agg?.last_confirmed_at),
    last_notified_at: num(agg?.last_notified_at),
    active_alerts: Number(agg?.active_alerts || 0),
  };
}

// Protected, no-send diagnostic for the cron → email Worker authentication path.
// An empty body can never send an email: a healthy route returns HTTP 400 after
// passing the token guard, while HTTP 403 identifies a token mismatch.
export async function diagnoseAlertEmailRoute(env: Pick<Env, 'EMAIL_WORKER_URL' | 'ALERT_INTERNAL_TOKEN'>) {
  if (!env.EMAIL_WORKER_URL || !env.ALERT_INTERNAL_TOKEN) {
    return { configured: false, guardPassed: false, status: null, body: '' };
  }
  try {
    const r = await fetch(`${env.EMAIL_WORKER_URL.replace(/\/$/, '')}/alerts/match`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-internal-token': env.ALERT_INTERNAL_TOKEN },
      body: '{}',
    });
    const body = (await r.text().catch(() => '')).slice(0, 500);
    return { configured: true, guardPassed: r.status === 400, status: r.status, body };
  } catch (e: any) {
    return { configured: true, guardPassed: false, status: null, body: e?.message || String(e) };
  }
}

async function runSync(env: Env) {
  const stats = { annoncesInFeed: 0, inserted: 0, updated: 0, closed: 0, photosUploaded: 0, errors: 0, errorDetails: [] as string[] };

  try {
    // 1. Fetch feed
    const annonces = (await fetchFeed()).filter(isUbiflowRental);
    stats.annoncesInFeed = annonces.length;

    // 1b. Reuse original live URL slugs (URL parity). Must run BEFORE photo upload
    // since R2 photo keys derive from a.slug.
    const slugMap = await loadLiveSlugMap(env);
    for (const a of annonces) a.slug = resolveSlug(a.slug, a.codePostal, slugMap);

    // 1c. Which feed slugs are genuinely new (for alert matching after upsert).
    const newSlugs = await findNewSlugs(env, annonces.map(a => a.slug));

    // 2. Upload photos to R2 (these are R2 subrequests, separate from D1 limit)
    const photoMap = new Map<string, string[]>();
    for (const a of annonces) {
      try {
        const urls = await uploadPhotos(env.PHOTOS, a, stats);
        photoMap.set(a.slug, urls);
      } catch (e: any) {
        stats.errors++;
        stats.errorDetails.push(`${a.slug} photos: ${e.message}`);
        photoMap.set(a.slug, a.photos); // fallback to original URLs
      }
    }

    // 3. Batch upsert all annonces (single D1 batch call)
    const now = new Date().toISOString();
    const upsertStmts = annonces.map(a => buildUpsertStmt(env.DB, a, now));

    // D1 batch limit is 500 statements, split if needed
    for (let i = 0; i < upsertStmts.length; i += 100) {
      const batch = upsertStmts.slice(i, i + 100);
      const results = await env.DB.batch(batch);
      for (const r of results) {
        if (r.meta.changes > 0) {
          // changes=1 for both insert and update via ON CONFLICT
          stats.updated++;
        }
      }
    }

    // 4. Get all annonce IDs by slug for photo linking (single batch)
    const feedSlugs = annonces.map(a => a.slug);
    const slugLookups = feedSlugs.map(slug =>
      env.DB.prepare('SELECT id, slug FROM annonces WHERE slug = ?').bind(slug)
    );
    const slugResults = await env.DB.batch(slugLookups);
    const slugToId = new Map<string, number>();
    for (const r of slugResults) {
      const row = (r.results as any[])[0];
      if (row) slugToId.set(row.slug, row.id);
    }

    // 5. Batch delete old photos + insert new ones
    const deleteStmts: D1PreparedStatement[] = [];
    const insertStmts: D1PreparedStatement[] = [];

    for (const a of annonces) {
      const annonceId = slugToId.get(a.slug);
      if (!annonceId) continue;
      const urls = photoMap.get(a.slug) || [];

      deleteStmts.push(
        env.DB.prepare('DELETE FROM annonces_photos WHERE annonce_id = ?').bind(annonceId)
      );
      for (let i = 0; i < urls.length; i++) {
        insertStmts.push(
          env.DB.prepare('INSERT INTO annonces_photos (annonce_id, url, position, source) VALUES (?,?,?,?)')
            .bind(annonceId, urls[i], i, 'r2')
        );
      }
    }

    // Execute photo operations in batches of 100
    const allPhotoStmts = [...deleteStmts, ...insertStmts];
    for (let i = 0; i < allPhotoStmts.length; i += 100) {
      await env.DB.batch(allPhotoStmts.slice(i, i + 100));
    }

    // 6. Close annonces no longer in feed (ubiflow-sourced only)
    const feedSlugSet = new Set(feedSlugs);
    const active = await env.DB
      .prepare("SELECT id, slug FROM annonces WHERE status = 'active' AND source = 'ubiflow'")
      .all<{ id: number; slug: string }>();

    // GUARD: never mass-close on a degraded/empty Ubiflow feed. fetchFeed()
    // returns [] (no error) when the upstream feed drops all rentals, which
    // would otherwise close every live rental. If the feed has 0 rentals, or
    // collapses to under half of what's currently active, skip reconciliation
    // and flag it — the rentals stay live and close normally once the feed
    // recovers (they re-upsert to 'active' automatically).
    const activeCount = active.results.length;
    if (annonces.length === 0 || annonces.length < activeCount * 0.5) {
      stats.errors++;
      stats.errorDetails.push(
        `Flux Ubiflow dégradé : ${annonces.length} locations vs ${activeCount} actives — fermetures ignorées (annonces conservées)`
      );
    } else {
      const closeStmts: D1PreparedStatement[] = [];
      for (const row of active.results) {
        if (!feedSlugSet.has(row.slug)) {
          closeStmts.push(
            env.DB.prepare("UPDATE annonces SET status='closed', date_fermeture=?, updated_at=? WHERE id=?")
              .bind(now, now, row.id)
          );
          stats.closed++;
        }
      }
      if (closeStmts.length > 0) {
        for (let i = 0; i < closeStmts.length; i += 100) {
          await env.DB.batch(closeStmts.slice(i, i + 100));
        }
      }
    }

    // 6b. Alert matching — e-mail subscribers whose criteria a new rental satisfies.
    const alertCandidates = annonces
      .map(alertCandidateFromUbiflow)
      .filter((candidate): candidate is AlertCandidate => candidate !== null);
    await matchNewListingsToAlerts(env, 'ubiflow', alertCandidates, newSlugs, photoMap);

    // 7. Log success
    await env.DB.prepare(
      'INSERT INTO sync_log (annonces_in_feed, inserted, updated, closed, errors, error_details) VALUES (?,?,?,?,?,?)'
    ).bind(stats.annoncesInFeed, stats.inserted, stats.updated, stats.closed, stats.errors,
      stats.errorDetails.length ? JSON.stringify(stats.errorDetails) : null
    ).run();

    console.log('[cron-sync] Done:', JSON.stringify(stats));
  } catch (e: any) {
    try {
      await env.DB.prepare(
        'INSERT INTO sync_log (annonces_in_feed, inserted, updated, closed, errors, error_details) VALUES (0,0,0,0,1,?)'
      ).bind(JSON.stringify([`FATAL: ${e.message}`])).run();
    } catch { /* ignore logging failure */ }
    console.error('[cron-sync] Fatal:', e);
    stats.errors++;
    stats.errorDetails.push(`FATAL: ${e.message}`);
  }

  return stats;
}

// ── LBI zip import (La Boîte Immo) ──
// Reads zip from R2 (lbi/import.zip), extracts Annonces.csv, parses, imports to D1 + R2

const LBI_DELIMITER = '!#';

const LBI_CHAUFFAGE: Record<string, string> = {
  '4096': 'Collectif',
  '4608': 'Collectif électrique',
  '4736': 'Collectif électrique radiateur',
  '4864': 'Collectif gaz',
  '6144': 'Collectif gaz',
  '8192': 'Individuel',
  '8704': 'Individuel gaz',
  '8832': 'Individuel fioul',
  '9216': 'Individuel électrique',
  '10240': 'Individuel électrique',
  '10368': 'Individuel électrique radiateur',
};

// ── Sale status from LBI field 136 (0-indexed: 135) ──
function parseSaleStatus(raw: string | undefined): string | null {
  const v = (raw || '').trim().toLowerCase();
  if (v === 'sous offre') return 'sous-offre';
  if (v === 'sous compromis') return 'sous-compromis';
  if (v === 'vendu') return 'vendu';
  if (v === 'mandat clos') return 'mandat-clos';
  return null; // 'Actif'/'En estimation'/empty → no special status
}

// LBI field-136 terminal statuses map differently (the agency rule):
//  - 'vendu'      → KEEP FOREVER: status 'closed' = full archive template (gallery
//    + description + internal-links block), out of the active grids. The 'vendu'
//    marker is persisted in the `termine` column and closed rows are never deleted,
//    so it survives even after the bien leaves the flux (archived in Hektor).
//  - 'mandat-clos' → DROP: status 'dropped'. Not served — the detail page 301s the
//    URL to /annonces/, and it's excluded from active grids, sitemap and pools.
//  - everything else → 'active'.
function lbiDbStatus(saleStatus: string | null): 'active' | 'closed' | 'dropped' {
  if (saleStatus === 'mandat-clos') return 'dropped';
  if (saleStatus === 'vendu') return 'closed';
  return 'active';
}

// ── Expert email → photo path (for overlay on cards) ──
const CONTACT_PHOTO_MAP: Record<string, string> = {
  'benoit@immobiliere-pujol.fr': '/images/experts/benoit-transactions.png',
  'benoitmarinvicente@immobiliere-pujol.fr': '/images/experts/benoit-transactions.png',
  'julia@immobiliere-pujol.fr': '/images/experts/julia-lauron-ventes-de-biens-immobiliers.png',
  'thibault@immobiliere-pujol.fr': '/images/experts/thibault-arnoux.png',
  'candice@immobiliere-pujol.fr': '/images/experts/candice-loth.png',
  'carolinepujol@immobiliere-pujol.fr': '/images/experts/caroline-pujol.png',
  'klaudia@immobiliere-pujol.fr': '/images/experts/klaudia-duda.png',
};

// ── Negotiator name → expert email mapping ──
const NEGOTIATOR_MAP: Record<string, string> = {
  'benoit marin-vicente': 'benoitmarinvicente@immobiliere-pujol.fr',
  'julia lauron': 'julia@immobiliere-pujol.fr',
  'thibault arnoux': 'thibault@immobiliere-pujol.fr',
  'candice loth': 'candice@immobiliere-pujol.fr',
  'caroline pujol': 'carolinepujol@immobiliere-pujol.fr',
  'klaudia duda': 'klaudia@immobiliere-pujol.fr',
};

// Reference prefix → email fallback (used when descriptif has no negotiator signature)
const REF_PREFIX_MAP: Record<string, string> = {
  'LJ': 'julia@immobiliere-pujol.fr',
  'LC': 'candice@immobiliere-pujol.fr',
  'AT': 'thibault@immobiliere-pujol.fr',
  'SP': 'benoitmarinvicente@immobiliere-pujol.fr',
  'IV': 'thibault@immobiliere-pujol.fr',
};

function parseNegotiator(descriptif: string): { name: string; phone: string } | null {
  // Strip <br> tags to normalise line breaks in patterns
  const clean = descriptif.replace(/<br\s*\/?>/gi, ' ');
  // Pattern 1: "IMMOBILIERE PUJOL / Name Phone"
  const match = clean.match(/IMMOBILIERE PUJOL\s*\/\s*([^\d]+?)\s+((?:\d{2}\s*){5})/);
  if (match) return { name: match[1].trim(), phone: match[2].replace(/\s/g, '') };
  // Pattern 2: "Name IMMOBILIERE PUJOL Phone"
  const reversed = clean.match(/([A-ZÀ-Ú][a-zà-ú]+[\s\-]+[A-ZÀ-Ú][A-Za-zà-ú\-]+)\s+IMMOBILIERE PUJOL\s+((?:\d{2}\s*){5})/);
  if (reversed) return { name: reversed[1].trim(), phone: reversed[2].replace(/\s/g, '') };
  // Pattern 3: fallback — "Name Phone" near end (with or without spaces in phone)
  const tail = clean.slice(-300);
  const fallback = tail.match(/([A-ZÀ-Ú][a-zà-ú]+[\s\-]+[A-ZÀ-Ú][A-Za-zà-ú\-]+)\s+((?:\d{2}\s*){5})/);
  if (fallback) return { name: fallback[1].trim(), phone: fallback[2].replace(/\s/g, '') };
  return null;
}

function negotiatorToEmail(name: string): string | null {
  const key = name.toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for (const [pattern, email] of Object.entries(NEGOTIATOR_MAP)) {
    if (key.includes(pattern) || pattern.includes(key)) return email;
  }
  return null;
}

const STREET_TYPES = '(?:rue|boulevard|bd|avenue|av\\.?|place|impasse|chemin|allée|allee|cours|passage|traverse|square|grand[e]?\\s+rue)';

function parseAddress(descriptif: string, codePostal: string, ville: string): string | null {
  const clean = descriptif.replace(/<br\s*\/?>/gi, ' ').trim();
  // Try first block, then full text if not found
  const blocks = [clean.split(/\s{2,}/)[0], clean];
  for (const text of blocks) {
    // Pattern 1: "Number street-type name"
    const numFirst = text.match(
      new RegExp(`(\\d+[,]?\\s*(?:bis|ter)?\\s*${STREET_TYPES}\\s+[A-ZÀ-Úa-zà-ú'\\- ]{2,40}?)(?:\\s+\\d{5}|\\s+Marseille|[,.]|\\s+dans|$)`, 'i')
    );
    if (numFirst) {
      let addr = numFirst[1].trim().replace(/\s+/g, ' ');
      if (!addr.includes(codePostal)) addr += `, ${codePostal} ${ville}`;
      return addr;
    }
    // Pattern 2: "Street-type name CP ville"
    const streetFirst = text.match(
      new RegExp(`(${STREET_TYPES}\\s+[A-ZÀ-Úa-zà-ú'\\- ]{2,40})\\s+(\\d{5})\\s+(\\w+)`, 'i')
    );
    if (streetFirst) return `${streetFirst[1].trim()}, ${streetFirst[2]} ${streetFirst[3]}`;
    // Pattern 3: "place/square Name"
    const placeMatch = text.match(/((?:place|square)\s+[A-ZÀ-Úa-zà-ú'\\-]{2,25})/i);
    if (placeMatch) return `${placeMatch[1].trim()}, ${codePostal} ${ville}`;
  }
  return null;
}

interface LbiAnnonce {
  reference: string;
  typeAnnonce: 'V' | 'L';
  typeBien: string;
  codePostal: string;
  ville: string;
  prix: number | null;
  surface: number | null;
  surfaceTerrain: number | null;
  nbPieces: number | null;
  nbChambres: number | null;
  nbSallesBain: number | null;
  nbWC: number | null;
  titre: string;
  descriptif: string;
  etage: string | null;
  nbEtages: string | null;
  ascenseur: boolean;
  cave: boolean;
  terrasse: boolean;
  parking: boolean;
  balcon: boolean;
  interphone: boolean;
  contactNom: string | null;
  telephone: string | null;
  email: string | null;
  charges: number | null;
  typeChauffage: string | null;
  mandatNumero: string | null;
  mandatType: string | null;
  dpeValeur: string | null;
  dpeNote: string | null;
  gesValeur: string | null;
  gesNote: string | null;
  adresse: string | null;
  visiteVirtuelle: string | null;
  photos: string[];
  slug: string;
  saleStatus: string | null;
}

export function isLbiSale(a: Pick<LbiAnnonce, 'typeAnnonce'>): boolean {
  return a.typeAnnonce === 'V';
}

export function alertCandidateFromLbi(a: LbiAnnonce): AlertCandidate | null {
  if (!isLbiSale(a)) return null;
  return {
    slug: a.slug,
    type: 'V',
    title: a.titre,
    kindLabel: a.typeBien,
    codePostal: a.codePostal,
    ville: a.ville,
    price: a.prix,
    bedrooms: a.nbChambres,
    rooms: a.nbPieces,
  };
}

export function parseLbiInteger(value: string | undefined): number | null {
  const parsed = Number.parseInt(value || '', 10);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseLbiCsv(raw: string): LbiAnnonce[] {
  const lines = raw.trim().split('\n');
  const annonces: LbiAnnonce[] = [];

  for (const line of lines) {
    const f = line.split(LBI_DELIMITER).map(v => v.replace(/^"|"$/g, ''));

    // Collect photo URLs by pattern across the whole row. The feed's photo
    // fields are not contiguous (84-92, 163-173, 263 as of 2026-09) and the
    // range also contains non-photo URLs (field 103 = YouTube visite
    // virtuelle), so a positional range both drops photos and ingests videos.
    const photos: string[] = [];
    for (const v of f) {
      if (v && v.startsWith('http') && v.includes('staticlbi.com') && v.includes('/photo_')) photos.push(v);
    }

    const a: LbiAnnonce = {
      reference: f[1] || '',
      typeAnnonce: f[2].toLowerCase() === 'vente' ? 'V' : 'L',
      typeBien: f[3] || '',
      codePostal: f[4] || '',
      ville: f[5] || '',
      prix: parseFloat(f[10]) || null,
      surface: parseFloat(f[15]) || null,
      surfaceTerrain: parseFloat(f[16]) || null,
      nbPieces: parseInt(f[17]) || null,
      nbChambres: parseLbiInteger(f[18]),
      titre: f[19] || '',
      descriptif: f[20] || '',
      etage: f[23] || null,
      nbEtages: f[24] || null,
      nbSallesBain: parseInt(f[28]) || null,
      nbWC: parseInt(f[30]) || null,
      balcon: (parseInt(f[38]) || 0) > 0,       // field 39: NB balcons
      ascenseur: f[40] === 'OUI',               // field 41
      cave: f[41] === 'OUI',                    // field 42
      parking: (parseInt(f[42]) || 0) > 0,       // field 43: NB parkings
      interphone: f[45] === 'OUI',               // field 46
      terrasse: f[47] === 'OUI',                 // field 48
      charges: parseFloat(f[22]) || null,
      typeChauffage: LBI_CHAUFFAGE[f[32]] || f[32] || null,
      telephone: f[104]?.trim() || null,
      contactNom: f[105]?.trim() || null,
      email: f[106]?.trim() || null,
      mandatNumero: f[111]?.trim() || null,
      mandatType: f[82] === 'OUI' ? 'exclusif' : f[82] === 'NON' ? 'simple' : null,
      dpeValeur: f[175]?.trim() || null,
      dpeNote: f[176]?.trim() || null,
      gesValeur: f[177]?.trim() || null,
      gesNote: f[178]?.trim() || null,
      adresse: null,
      visiteVirtuelle: (f[103]?.trim().split(/\s*,\s*/)[0]) || null,
      photos,
      slug: '',
      saleStatus: parseSaleStatus(f[135]),
    };

    // Generate slug (same pattern as ubiflow)
    const parts: string[] = [];
    if (a.reference) parts.push(a.reference.toLowerCase());
    if (a.codePostal) parts.push(a.codePostal);
    if (a.ville) parts.push(a.ville);
    a.slug = parts
      .join(' ')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .substring(0, 120);

    // Extract negotiator from descriptif (f[106] is agency email, not negotiator)
    const nego = parseNegotiator(a.descriptif);
    if (nego) {
      a.email = negotiatorToEmail(nego.name) || a.email;
      a.contactNom = nego.name;
      a.telephone = nego.phone;
    } else {
      // Fallback: use reference prefix to determine agent
      const prefix = (a.reference || '').slice(0, 2).toUpperCase();
      const prefixEmail = REF_PREFIX_MAP[prefix];
      if (prefixEmail) {
        a.email = prefixEmail;
      } else {
        a.email = null;
      }
    }

    // Extract address from descriptif
    a.adresse = parseAddress(a.descriptif, a.codePostal, a.ville);

    if (a.typeAnnonce === 'V') annonces.push(a);
  }

  return annonces;
}

// Derive the R2 key from the photo's SOURCE URL so a replaced photo (new URL) →
// new key → re-download, while an unchanged photo (same URL) → same key → skip.
// Both feeds change the URL when the photo changes: LBI is content-addressed
// (…/photo_<hash>.jpg); Ubiflow keeps a position path but carries a per-listing
// timestamp in the query (…/5.jpg?..._20260605084542) that bumps on any photo
// edit. We key on the LBI content hash when present, else a hash of the full URL
// (which captures the Ubiflow timestamp). Position-based keys never changed, so
// replaced photos used to keep the old image forever — the bug Caroline reported.
function photoR2Key(slug: string, srcUrl: string): string {
  const m = srcUrl.match(/photo_([a-z0-9]+)/i) || srcUrl.match(/([a-f0-9]{24,})/i);
  let token = m ? m[1] : '';
  if (!token) {
    let h = 2166136261 >>> 0; // FNV-1a of the full URL (captures Ubiflow timestamp)
    for (let i = 0; i < srcUrl.length; i++) { h ^= srcUrl.charCodeAt(i); h = Math.imul(h, 16777619) >>> 0; }
    token = h.toString(16);
  }
  return `annonces/${slug}/${token.slice(0, 32)}.jpg`;
}

async function uploadLbiPhotos(
  bucket: R2Bucket,
  a: LbiAnnonce,
  stats: { photosUploaded: number; photosSkipped: number }
): Promise<string[]> {
  const r2Keys: string[] = [];
  const wanted = new Set<string>();
  for (let i = 0; i < a.photos.length; i++) {
    const key = photoR2Key(a.slug, a.photos[i]);
    wanted.add(key);
    try {
      const head = await bucket.head(key);
      if (head) {
        r2Keys.push(key);
        stats.photosSkipped++;
        continue;
      }
      const resp = await fetch(a.photos[i]);
      if (!resp.ok) { r2Keys.push(a.photos[i]); continue; }
      const blob = await resp.arrayBuffer();
      await bucket.put(key, blob, {
        httpMetadata: { contentType: resp.headers.get('content-type') || 'image/jpeg' },
      });
      r2Keys.push(key);
      stats.photosUploaded++;
    } catch {
      r2Keys.push(a.photos[i]); // fallback to external URL (will retry next sync)
    }
  }
  // Delete R2 objects for this annonce that are no longer referenced: photos the
  // agency replaced or removed, plus the old position-based keys from before this
  // change. R2 list/delete are binding ops (not fetch subrequests).
  try {
    const listed = await bucket.list({ prefix: `annonces/${a.slug}/` });
    const stale = listed.objects.map(o => o.key).filter(k => !wanted.has(k));
    if (stale.length) await bucket.delete(stale);
  } catch {}
  return r2Keys;
}

export function buildLbiUpsertStmt(db: D1Database, a: LbiAnnonce, now: string): D1PreparedStatement {
  return db.prepare(
    `INSERT INTO annonces (
      slug, status, reference_agence,
      type_annonce, type_bien,
      adresse, code_postal, ville,
      prix, charges,
      surface, surface_terrain,
      nb_pieces, nb_chambres, nb_salles_bain, nb_wc,
      etage, nb_etages, ascenseur, cave, terrasse,
      parking, interphone, balcon,
      dpe_note, dpe_valeur, ges_note, ges_valeur, type_chauffage,
      titre, descriptif,
      contact_a_afficher, telephone_a_afficher, email_a_afficher,
      mandat_numero, mandat_type, url_visite_virtuelle, termine,
      date_creation, date_modification, source, created_at, updated_at
    ) VALUES (
      ?,?,?, ?,?, ?,?,?, ?,?, ?,?, ?,?,?,?, ?,?,?,?,?, ?,?,?, ?,?,?,?,?, ?,?, ?,?,?, ?,?,?,?, ?,?,'lbi',?,?
    )
    ON CONFLICT(slug) DO UPDATE SET
      status=excluded.status, reference_agence=excluded.reference_agence,
      type_annonce=excluded.type_annonce, type_bien=excluded.type_bien,
      adresse=excluded.adresse,
      code_postal=excluded.code_postal, ville=excluded.ville,
      prix=excluded.prix, charges=excluded.charges,
      surface=excluded.surface, surface_terrain=excluded.surface_terrain,
      nb_pieces=excluded.nb_pieces, nb_chambres=excluded.nb_chambres,
      nb_salles_bain=excluded.nb_salles_bain, nb_wc=excluded.nb_wc,
      etage=excluded.etage, nb_etages=excluded.nb_etages,
      ascenseur=excluded.ascenseur, cave=excluded.cave, terrasse=excluded.terrasse,
      parking=excluded.parking, interphone=excluded.interphone, balcon=excluded.balcon,
      dpe_note=excluded.dpe_note, dpe_valeur=excluded.dpe_valeur,
      ges_note=excluded.ges_note, ges_valeur=excluded.ges_valeur, type_chauffage=excluded.type_chauffage,
      titre=excluded.titre, descriptif=excluded.descriptif,
      contact_a_afficher=excluded.contact_a_afficher,
      telephone_a_afficher=excluded.telephone_a_afficher,
      email_a_afficher=excluded.email_a_afficher,
      mandat_numero=excluded.mandat_numero, mandat_type=excluded.mandat_type,
      url_visite_virtuelle=excluded.url_visite_virtuelle,
      termine=excluded.termine,
      date_modification=excluded.date_modification, source='lbi',
      date_fermeture=NULL, updated_at=excluded.updated_at`
  ).bind(
    a.slug, lbiDbStatus(a.saleStatus), a.reference, a.typeAnnonce, a.typeBien,
    a.adresse, a.codePostal, a.ville,
    a.prix, a.charges,
    a.surface, a.surfaceTerrain,
    a.nbPieces, a.nbChambres, a.nbSallesBain, a.nbWC,
    a.etage, a.nbEtages,
    a.ascenseur ? 1 : 0, a.cave ? 1 : 0, a.terrasse ? 1 : 0,
    a.parking ? '1' : null, a.interphone ? 1 : 0, a.balcon ? 1 : 0,
    a.dpeNote, a.dpeValeur, a.gesNote, a.gesValeur, a.typeChauffage,
    a.titre, a.descriptif,
    a.contactNom, a.telephone, a.email,
    a.mandatNumero, a.mandatType, a.visiteVirtuelle, a.saleStatus,
    now, now, now, now
  );
}

async function runLbiImport(env: Env) {
  const stats = {
    annoncesInZip: 0, upserted: 0, photosUploaded: 0, photosSkipped: 0,
    errors: 0, errorDetails: [] as string[],
  };

  try {
    // 1. Read zip from R2
    const zipObj = await env.PHOTOS.get('lbi/import.zip');
    if (!zipObj) {
      return { error: 'No zip found at lbi/import.zip in R2. Upload first with: wrangler r2 object put pujol-photos/lbi/import.zip --file=1_immopujol.zip' };
    }
    const zipBuffer = await zipObj.arrayBuffer();

    // 2. Extract Annonces.csv from zip
    const unzipped = unzipSync(new Uint8Array(zipBuffer));
    const csvBytes = unzipped['Annonces.csv'];
    if (!csvBytes) {
      return { error: 'Annonces.csv not found in zip. Files found: ' + Object.keys(unzipped).join(', ') };
    }

    // Decode as latin1 (LBI uses ISO-8859-1)
    const csvText = new TextDecoder('iso-8859-1').decode(csvBytes);
    const annonces = parseLbiCsv(csvText).filter(isLbiSale);
    stats.annoncesInZip = annonces.length;
    console.log(`[lbi-import] Found ${annonces.length} annonces in zip`);

    // Reuse original live URL slugs (URL parity) before photo upload + upsert.
    const slugMap = await loadLiveSlugMap(env);
    for (const a of annonces) a.slug = resolveSlug(a.slug, a.codePostal, slugMap);

    // 2b. Which slugs are genuinely new (for alert matching after upsert).
    const newSlugs = await findNewSlugs(env, annonces.map(a => a.slug));

    // 3. Upload photos to R2
    const photoMap = new Map<string, string[]>();
    for (const a of annonces) {
      try {
        const keys = await uploadLbiPhotos(env.PHOTOS, a, stats);
        photoMap.set(a.slug, keys);
        console.log(`[lbi-import] ${a.reference}: ${keys.length} photos`);
      } catch (e: any) {
        stats.errors++;
        stats.errorDetails.push(`${a.slug} photos: ${e.message}`);
        photoMap.set(a.slug, a.photos);
      }
    }

    // 4. Batch upsert annonces into D1
    const now = new Date().toISOString();
    const upsertStmts = annonces.map(a => buildLbiUpsertStmt(env.DB, a, now));
    for (let i = 0; i < upsertStmts.length; i += 100) {
      const results = await env.DB.batch(upsertStmts.slice(i, i + 100));
      for (const r of results) {
        if (r.meta.changes > 0) stats.upserted++;
      }
    }

    // 5. Link photos — get IDs, delete old, insert new
    const slugLookups = annonces.map(a =>
      env.DB.prepare('SELECT id, slug FROM annonces WHERE slug = ?').bind(a.slug)
    );
    const slugResults = await env.DB.batch(slugLookups);
    const slugToId = new Map<string, number>();
    for (const r of slugResults) {
      const row = (r.results as any[])[0];
      if (row) slugToId.set(row.slug, row.id);
    }

    const photoStmts: D1PreparedStatement[] = [];
    for (const a of annonces) {
      const annonceId = slugToId.get(a.slug);
      if (!annonceId) continue;
      const keys = photoMap.get(a.slug) || [];
      photoStmts.push(
        env.DB.prepare('DELETE FROM annonces_photos WHERE annonce_id = ?').bind(annonceId)
      );
      for (let i = 0; i < keys.length; i++) {
        photoStmts.push(
          env.DB.prepare('INSERT INTO annonces_photos (annonce_id, url, position, source) VALUES (?,?,?,?)')
            .bind(annonceId, keys[i], i, 'r2')
        );
      }
    }
    for (let i = 0; i < photoStmts.length; i += 100) {
      await env.DB.batch(photoStmts.slice(i, i + 100));
    }

    // 5b. Alert matching — e-mail subscribers whose criteria a new sale satisfies.
    const alertCandidates = annonces
      .map(alertCandidateFromLbi)
      .filter((candidate): candidate is AlertCandidate => candidate !== null);
    await matchNewListingsToAlerts(env, 'lbi', alertCandidates, newSlugs, photoMap);

    // 6. Drop LBI annonces no longer in the zip.
    //    An active bien that vanishes from the feed was UN-PUBLISHED by the
    //    negotiator (the publish/unpublish-by-mandate tactic). It must DISAPPEAR
    //    — status 'dropped' makes the detail page 301 to /annonces/ — and must
    //    NOT be shown as sold. A genuine sale is caught earlier as field-136
    //    'vendu' → status 'closed' (archive) while still IN the feed, so it is
    //    never 'active' at this point and is unaffected. Re-publishing the bien
    //    puts it back in the feed → upserted 'active' again automatically.
    const feedSlugSet = new Set(annonces.map(a => a.slug));
    const activeLbi = await env.DB
      .prepare("SELECT id, slug FROM annonces WHERE status = 'active' AND source = 'lbi'")
      .all<{ id: number; slug: string }>();

    const lbiDropStmts: D1PreparedStatement[] = [];
    let lbiDropped = 0;
    for (const row of activeLbi.results) {
      if (!feedSlugSet.has(row.slug)) {
        lbiDropStmts.push(
          env.DB.prepare("UPDATE annonces SET status='dropped', date_fermeture=?, updated_at=? WHERE id=?")
            .bind(now, now, row.id)
        );
        lbiDropped++;
      }
    }
    if (lbiDropStmts.length > 0) {
      for (let i = 0; i < lbiDropStmts.length; i += 100) {
        await env.DB.batch(lbiDropStmts.slice(i, i + 100));
      }
    }
    console.log(`[lbi-import] Dropped ${lbiDropped} un-published LBI annonces`);

    console.log('[lbi-import] Done:', JSON.stringify(stats));
  } catch (e: any) {
    stats.errors++;
    stats.errorDetails.push(`FATAL: ${e.message}`);
    console.error('[lbi-import] Fatal:', e);
  }

  return stats;
}

// ── Write active.json snapshot to R2 ──
// Listing pages (prerendered) fetch this JSON at build time instead of querying D1.

let R2_PUBLIC = 'https://pub-a37eed540afe4dc9b4479da74ba265e1.r2.dev';

function resolvePhotoUrl(url: string, env?: Env): string {
  const base = env?.R2_PUBLIC_URL || R2_PUBLIC;
  return url.startsWith('http') ? url : `${base}/${url}`;
}

async function writeActiveJson(env: Env): Promise<number> {
  const annonces = await env.DB
    .prepare("SELECT * FROM annonces WHERE status = 'active' ORDER BY date_creation DESC")
    .all<Record<string, any>>();

  if (annonces.results.length === 0) {
    await env.PHOTOS.put('annonces/active.json', '[]', {
      httpMetadata: { contentType: 'application/json' },
    });
    return 0;
  }

  const ids = annonces.results.map(a => a.id as number);
  const photoMap = new Map<number, string[]>();
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50);
    const photos = await env.DB
      .prepare(
        `SELECT annonce_id, url, position FROM annonces_photos
         WHERE annonce_id IN (${batch.map(() => '?').join(',')})
         ORDER BY position ASC`
      )
      .bind(...batch)
      .all<{ annonce_id: number; url: string; position: number }>();
    for (const p of photos.results) {
      const list = photoMap.get(p.annonce_id) || [];
      list.push(resolvePhotoUrl(p.url, env));
      photoMap.set(p.annonce_id, list);
    }
  }

  const json = annonces.results.map(a => ({
    id: String(a.id),
    reference: a.reference_agence || a.ubiflow_reference || '',
    titre: a.titre || '',
    description: a.descriptif || '',
    dateSaisie: '',
    contactAAfficher: a.contact_a_afficher || '',
    emailAAfficher: a.email_a_afficher || '',
    telephoneAAfficher: a.telephone_a_afficher || '',
    type: (a.type_annonce || 'L') as 'V' | 'L',
    prix: a.prix ?? null,
    prixHorsHonoraires: null,
    loyer: null,
    loyerCC: a.loyer_cc ?? null,
    charges: a.charges ?? null,
    depotGarantie: a.depot_garantie ?? null,
    honorairesChargeAcquereur: false,
    devise: 'EUR',
    libelleType: a.type_bien || '',
    codePostal: a.code_postal || '',
    adresse: a.adresse || '',
    ville: a.ville || '',
    quartier: a.quartier || '',
    latitude: a.latitude ?? null,
    longitude: a.longitude ?? null,
    surface: a.surface ?? null,
    surfaceHabitable: null,
    surfaceTerrain: a.surface_terrain ?? null,
    surfaceTerrasse: null,
    nbPieces: a.nb_pieces ?? null,
    nbChambres: a.nb_chambres ?? null,
    nbSallesDeBain: a.nb_salles_bain ?? null,
    nbWC: a.nb_wc ?? null,
    etage: a.etage || '',
    nbEtages: a.nb_etages || '',
    exposition: '',
    cuisine: '',
    typeChauffage: a.type_chauffage || '',
    chauffageEnergie: '',
    ascenseur: !!a.ascenseur,
    terrasse: !!a.terrasse,
    balcon: !!a.balcon,
    garage: !!a.garage,
    parking: !!a.parking,
    cave: !!a.cave,
    interphone: !!a.interphone,
    copropriete: false,
    chargesCopropriete: null,
    alurNbLots: null,
    anneeConstruction: '',
    vueSurMer: false,
    dpeValeurConso: a.dpe_valeur || '',
    dpeEtiquetteConso: a.dpe_note || '',
    dpeEtiquetteGes: a.ges_note || '',
    dpeEstimationMin: '',
    dpeEstimationMax: '',
    dpeValeurGes: a.ges_valeur || '',
    photos: photoMap.get(a.id as number) || [],
    visiteVirtuelle: a.url_visite_virtuelle || '',
    mandatNumero: a.mandat_numero || '',
    mandatType: a.mandat_type || '',
    slug: a.slug || '',
    meuble: !!a.meuble,
    source: (a.source || 'ubiflow') as 'ubiflow' | 'lbi',
    saleStatus: a.termine || null,
    contactPhoto: CONTACT_PHOTO_MAP[(a.email_a_afficher || '').toLowerCase()] || null,
  }));

  await env.PHOTOS.put('annonces/active.json', JSON.stringify(json), {
    httpMetadata: { contentType: 'application/json' },
  });

  // Slim version with only card-rendering fields (~80% smaller)
  const cards = json.map(a => ({
    type: a.type, slug: a.slug, titre: a.titre, libelleType: a.libelleType,
    prix: a.prix, loyerCC: a.loyerCC, loyer: a.loyer,
    depotGarantie: a.depotGarantie, surface: a.surface,
    nbPieces: a.nbPieces, nbChambres: a.nbChambres,
    codePostal: a.codePostal, ville: a.ville, quartier: a.quartier,
    photos: a.photos.slice(0, 4),
    meuble: a.meuble, parking: a.parking, garage: a.garage,
    terrasse: a.terrasse, balcon: a.balcon,
    mandatType: a.mandatType,
    saleStatus: a.saleStatus, contactPhoto: a.contactPhoto,
  }));
  await env.PHOTOS.put('annonces/cards.json', JSON.stringify(cards), {
    httpMetadata: { contentType: 'application/json' },
  });

  console.log(`[cron-sync] Wrote active.json + cards.json with ${json.length} annonces`);
  return json.length;
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // The write endpoints (/sync, /import-lbi) trigger D1+R2 writes and can dispatch a
    // GitHub deploy, so they must not be publicly triggerable. Require a shared secret
    // (?key= or x-trigger-key header). The scheduled() handler below is unaffected — it
    // calls runSync/runLbiImport directly and never goes through fetch(). Read endpoints
    // (/status, /counts*) stay open: they return only aggregate listing counts and are
    // used by the health-check / sync-verify monitoring scripts.
    if (url.pathname === '/sync' || url.pathname === '/import-lbi' || url.pathname === '/trigger-verify' || url.pathname === '/diagnose-alert-email') {
      const provided = url.searchParams.get('key') || request.headers.get('x-trigger-key') || '';
      const expected = env.CRON_TRIGGER_SECRET || '';
      if (!expected || provided !== expected) {
        return new Response('Unauthorized', { status: 401 });
      }
    }

    // No-send check for the cron → email Worker token guard.
    if (url.pathname === '/diagnose-alert-email') {
      const result = await diagnoseAlertEmailRoute(env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Manual/test trigger for the daily report (same action as the 55-6 cron).
    if (url.pathname === '/trigger-verify') {
      const ok = await triggerSyncVerify(env);
      return new Response(JSON.stringify({ triggered: ok }, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Manual trigger: GET /sync
    if (url.pathname === '/sync') {
      const stats = await runSync(env);
      const jsonCount = await writeActiveJson(env);
      return new Response(JSON.stringify({ ...stats, activeJsonWritten: jsonCount }, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // GET /alerts-health: matcher last run + alert dates, read by sync-verify / health-check.
    if (url.pathname === '/alerts-health') {
      return new Response(JSON.stringify(await alertsHealth(env.DB), null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Status: GET /status — show recent sync logs
    if (url.pathname === '/status') {
      const logs = await env.DB
        .prepare('SELECT * FROM sync_log ORDER BY id DESC LIMIT 10')
        .all();
      return new Response(JSON.stringify(logs.results, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // LBI zip import: GET /import-lbi
    if (url.pathname === '/import-lbi') {
      const result = await runLbiImport(env);
      return new Response(JSON.stringify(result, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Counts: GET /counts — active + closed breakdown by source
    if (url.pathname === '/counts') {
      const rows = await env.DB
        .prepare(`SELECT source, status, COUNT(*) as count FROM annonces GROUP BY source, status ORDER BY source, status`)
        .all<{ source: string; status: string; count: number }>();
      return new Response(JSON.stringify(rows.results, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    // Status breakdown: GET /counts-status
    //  - activeLbiSales: LBI biens à vendre en cours, groupés par statut métier (termine)
    //  - closedSales: ventes fermées, statut connu (vendu) vs inconnu (reste)
    if (url.pathname === '/counts-status') {
      const activeLbiSales = (await env.DB
        .prepare(`SELECT COALESCE(NULLIF(termine, ''), 'ouvert') AS st, COUNT(*) AS count
                  FROM annonces WHERE source = 'lbi' AND type_annonce = 'V' AND status = 'active'
                  GROUP BY st ORDER BY count DESC`)
        .all<{ st: string; count: number }>()).results;
      const closedSales = (await env.DB
        .prepare(`SELECT CASE WHEN LOWER(termine) = 'vendu' THEN 'vendu' ELSE 'inconnu' END AS st, COUNT(*) AS count
                  FROM annonces WHERE type_annonce = 'V' AND status = 'closed'
                  GROUP BY st ORDER BY count DESC`)
        .all<{ st: string; count: number }>()).results;
      // Rentals (type L) and untyped rows, by status — for a full inventory accounting.
      const rentals = (await env.DB
        .prepare(`SELECT status, COUNT(*) AS count FROM annonces WHERE type_annonce = 'L' GROUP BY status ORDER BY count DESC`)
        .all<{ status: string; count: number }>()).results;
      const untyped = (await env.DB
        .prepare(`SELECT status, COUNT(*) AS count FROM annonces WHERE type_annonce IS NULL OR type_annonce = '' GROUP BY status ORDER BY count DESC`)
        .all<{ status: string; count: number }>()).results;
      return new Response(JSON.stringify({ activeLbiSales, closedSales, rentals, untyped }, null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }

    return new Response('pujol-cron-sync: /sync, /status, /import-lbi, /counts, /counts-status', { status: 200 });
  },

  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    // Daily health-check dispatch (Cloudflare cron is punctual). Only the PROD
    // worker fires it so we don't double-send; the staging worker no-ops. This
    // cron does NOT run the feed sync.
    if (event.cron === '55 6 * * *') {
      if (env.DEPLOY_WORKFLOW === 'deploy-pujol.yml') {
        ctx.waitUntil(triggerSyncVerify(env));
      }
      return;
    }

    ctx.waitUntil((async () => {
      let changed = false;

      // 1. Ubiflow XML sync
      const stats = await runSync(env);
      if (stats.inserted > 0 || stats.closed > 0) changed = true;

      // 2. LBI zip import (if zip exists in R2)
      try {
        const lbiResult = await runLbiImport(env);
        if ('error' in lbiResult) {
          console.log(`[cron-sync] LBI skipped: ${lbiResult.error}`);
        } else if (lbiResult.upserted > 0) {
          console.log(`[cron-sync] LBI imported ${lbiResult.upserted} annonces`);
          changed = true;
        }
      } catch (e: any) {
        console.error(`[cron-sync] LBI import error: ${e.message}`);
      }

      // 3. Write active.json snapshot to R2 (always, so listing pages stay fresh)
      try {
        await writeActiveJson(env);
      } catch (e: any) {
        console.error(`[cron-sync] Failed to write active.json: ${e.message}`);
      }

      // 4. Trigger redeploy only if something changed
      if (changed) {
        console.log('[cron-sync] Changes detected, triggering redeploy');
        await triggerRedeploy(env);
      } else {
        console.log('[cron-sync] No listing changes, skipping redeploy');
      }
    })());
  },
};
