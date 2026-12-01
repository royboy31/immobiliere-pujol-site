// Portal leads pilot (Caroline 01/12, observation mode), used by the isolated pujol-leads
// worker. Every lead that reaches the copy address is archived in full FIRST, then classified and counted. Nothing is sent to
// candidates and Zoho keeps its own flow. An email we cannot read with certainty is never
// dropped: it is stored as 'unread' and forwarded to LEADS_ALERT_TO (verified address) when set.
// A failed forward is retried when the same email is delivered again and stays visible in
// /leads-health (unread_not_forwarded) until it succeeds.

export interface LeadsEnv {
  DB: D1Database;
  LEADS_ALERT_TO?: string;
  LEADS_INBOUND_TOKEN?: string;
}

export interface InboundEmail {
  from: string;
  to: string;
  raw: ReadableStream | string;
  // Text used for classification when the archived bytes are not a MIME message (Brevo JSON).
  text?: string;
  forward?: (to: string) => Promise<unknown>;
}

const CHUNK = 500_000; // raw archive split in chunks, far below D1's row limit
const PARSE_WINDOW = 64_000; // classification only reads the start of the message
const DDL = [
  `CREATE TABLE IF NOT EXISTS portal_leads (
    id TEXT PRIMARY KEY,
    received_at INTEGER NOT NULL,
    message_id TEXT UNIQUE,
    envelope_from TEXT, envelope_to TEXT, subject TEXT,
    portal TEXT, listing_ref TEXT, contact_email TEXT, contact_phone TEXT,
    status TEXT NOT NULL, raw_size INTEGER NOT NULL, raw_chunks INTEGER NOT NULL,
    alert_forwarded INTEGER NOT NULL DEFAULT 0, last_error TEXT)`,
  `CREATE TABLE IF NOT EXISTS portal_lead_raw (
    lead_id TEXT NOT NULL, seq INTEGER NOT NULL, chunk BLOB NOT NULL, PRIMARY KEY (lead_id, seq))`,
];

const PORTALS: [RegExp, string][] = [
  [/jinka/i, 'jinka'],
  [/seloger|logic-?immo|belles?demeures/i, 'seloger'],
  [/leboncoin/i, 'leboncoin'],
  [/bienici|bien-ici/i, 'bienici'],
  [/pap\.fr/i, 'pap'],
  [/immobiliere-pujol/i, 'site'],
];
// Never a candidate: the agency, the CRM, portal domains and role/no-reply mailboxes.
const NOT_CANDIDATE_DOMAIN = /@([\w-]+\.)*(immobiliere-pujol\.fr|zohocrm\.com|jinka\.fr|seloger\.com|logic-immo\.com|leboncoin\.fr|bienici\.com|pap\.fr|ubiflow\.net)$/i;
const NOT_CANDIDATE_LOCAL = /^(no-?reply|noreply|ne-?pas-?repondre|mailer-daemon|postmaster|support|contact|info|notifications?)@/i;
const EMAIL_RE = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]{1,63}(?:\.[A-Za-z0-9-]{1,63}){1,8}/g;

async function ensureSchema(db: D1Database) {
  for (const sql of DDL) await db.prepare(sql).run();
}

function header(head: string, name: string): string {
  const m = head.match(new RegExp(`^${name}:[ \\t]*([^\\r\\n]*(?:\\r?\\n[ \\t][^\\r\\n]*)*)`, 'im'));
  return m ? m[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
}

// Decodes =?utf-8?B?...?= / =?utf-8?Q?...?= encoded words in subjects.
function decodeWords(s: string): string {
  return s.replace(/=\?([^?]{1,40})\?([bq])\?([^?]{0,2000})\?=/gi, (_, _cs, enc, data) => {
    try {
      const bin = enc.toLowerCase() === 'b'
        ? atob(data)
        : data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_m: string, h: string) => String.fromCharCode(parseInt(h, 16)));
      return new TextDecoder().decode(Uint8Array.from(bin, (c: string) => c.charCodeAt(0)));
    } catch { return data; }
  });
}

export function isCandidateEmail(e: string): boolean {
  return !NOT_CANDIDATE_DOMAIN.test(e) && !NOT_CANDIDATE_LOCAL.test(e);
}

// Bounded, best-effort classification. 'parsed' requires a listing reference AND a candidate
// email that is not the agency/portal/support: anything less certain is 'unread' (human check).
export function classifyLead(raw: string, envelopeFrom: string) {
  const text = raw.slice(0, PARSE_WINDOW);
  const split = text.search(/\r?\n\r?\n/);
  const head = split >= 0 ? text.slice(0, split) : text;
  const body = split >= 0 ? text.slice(split) : '';
  const subject = decodeWords(header(head, 'Subject')).slice(0, 500);
  const from = header(head, 'From') || envelopeFrom;
  const replyTo = header(head, 'Reply-To');
  const hay = `${from} ${envelopeFrom} ${subject}`;
  const portal = PORTALS.find(([re]) => re.test(hay))?.[1] || 'inconnu';
  const ref = (`${subject} ${body}`.match(/(?<![A-Za-z0-9])(\d{3,5}neot|[A-Z]{3,5}\d{6,12})(?![A-Za-z0-9])/i) || [])[1] || null;
  const candidates = [...(replyTo.match(EMAIL_RE) || []), ...(body.match(EMAIL_RE) || [])]
    .map((e) => e.toLowerCase())
    .filter(isCandidateEmail);
  const phone = (body.match(/(?:\+33[\s.]?|0)[1-9](?:[\s.-]?\d{2}){4}/) || [])[0] || null;
  const contact = candidates[0] || null;
  return {
    subject, portal, listing_ref: ref ? ref.toLowerCase() : null,
    contact_email: contact, contact_phone: phone,
    status: ref && contact ? 'parsed' : 'unread',
    message_id: header(head, 'Message-ID') || null,
  };
}

// The original bytes, untouched (no charset decoding): this is what gets archived.
async function readRaw(raw: ReadableStream | string): Promise<Uint8Array> {
  return typeof raw === 'string' ? new TextEncoder().encode(raw) : new Uint8Array(await new Response(raw).arrayBuffer());
}

// Decoded copy used only for classification (bounded, lossy decoding is fine here).
function parseText(bytes: Uint8Array): string {
  return new TextDecoder('utf-8').decode(bytes.subarray(0, PARSE_WINDOW));
}

async function forwardUnread(message: InboundEmail, env: LeadsEnv, id: string) {
  if (!env.LEADS_ALERT_TO || !message.forward) return;
  try {
    await message.forward(env.LEADS_ALERT_TO);
    await env.DB.prepare('UPDATE portal_leads SET alert_forwarded=1, last_error=NULL WHERE id=?').bind(id).run();
  } catch (e: any) {
    const err = String(e?.message || e).slice(0, 300);
    console.error('portal-leads: alert forward failed', err);
    await env.DB.prepare('UPDATE portal_leads SET last_error=? WHERE id=?').bind(err, id).run();
  }
}

export async function handlePortalLead(message: InboundEmail, env: LeadsEnv, now = Date.now()) {
  const bytes = await readRaw(message.raw);
  const text = message.text !== undefined ? message.text.slice(0, PARSE_WINDOW) : parseText(bytes);
  await ensureSchema(env.DB);
  const split = text.search(/\r?\n\r?\n/);
  const messageId = header((split >= 0 ? text.slice(0, split) : text).slice(0, 8000), 'Message-ID') || null;

  // Same email delivered again: never a second row. Finish what the first delivery left
  // undone (classification, failed forward).
  if (messageId) {
    const prev = await env.DB.prepare('SELECT id, status, alert_forwarded FROM portal_leads WHERE message_id=?')
      .bind(messageId).first<any>();
    if (prev) {
      const status = prev.status === 'received' ? await classifyAndStore(env, prev.id, text, message.from) : prev.status;
      if (status === 'unread' && !prev.alert_forwarded) await forwardUnread(message, env, prev.id);
      return { inserted: false, id: prev.id, status };
    }
  }

  // 1. Archive the original bytes in full, row + chunks in ONE batch (D1 batches are
  //    transactional): either the whole email is stored or nothing is.
  const id = crypto.randomUUID();
  const chunks = Math.max(1, Math.ceil(bytes.length / CHUNK));
  const stmts = [env.DB.prepare(
    `INSERT INTO portal_leads (id, received_at, message_id, envelope_from, envelope_to, status, raw_size, raw_chunks)
     VALUES (?,?,?,?,?, 'received', ?, ?)`
  ).bind(id, now, messageId, message.from, message.to, bytes.length, chunks)];
  for (let i = 0; i < chunks; i++) {
    stmts.push(env.DB.prepare('INSERT INTO portal_lead_raw (lead_id, seq, chunk) VALUES (?,?,?)')
      .bind(id, i, bytes.slice(i * CHUNK, (i + 1) * CHUNK)));
  }
  await env.DB.batch(stmts);

  // 2. Classify (bounded). A crash here leaves the row 'received': counted in not_processed
  //    and finished on redelivery.
  const status = await classifyAndStore(env, id, text, message.from);

  // 3. Unreadable → a human, right away (observation mode: never the candidate).
  if (status === 'unread') await forwardUnread(message, env, id);
  return { inserted: true, id, status };
}

async function classifyAndStore(env: LeadsEnv, id: string, text: string, envelopeFrom: string): Promise<string> {
  let lead;
  try {
    lead = classifyLead(text, envelopeFrom);
  } catch (e: any) {
    console.error('portal-leads: classify failed', e?.message || e);
    lead = { subject: '', portal: null, listing_ref: null, contact_email: null, contact_phone: null, status: 'unread' };
  }
  await env.DB.prepare(
    `UPDATE portal_leads SET subject=?, portal=?, listing_ref=?, contact_email=?, contact_phone=?, status=? WHERE id=?`
  ).bind(lead.subject, lead.portal, lead.listing_ref, lead.contact_email, lead.contact_phone, lead.status, id).run();
  return lead.status;
}

export async function readRawArchive(db: D1Database, id: string): Promise<Uint8Array> {
  const { results } = await db.prepare('SELECT chunk FROM portal_lead_raw WHERE lead_id=? ORDER BY seq').bind(id).all<any>();
  const parts = (results || []).map((r: any) => new Uint8Array(r.chunk));
  const out = new Uint8Array(parts.reduce((n, p) => n + p.length, 0));
  let o = 0;
  for (const p of parts) { out.set(p, o); o += p.length; }
  return out;
}

// GET /leads-health: aggregates only (no addresses), epoch ms, null when unknown.
export async function leadsHealth(db: D1Database, now = Date.now(), reconcile?: { domain: string; brevoCount: (since: number, now: number) => Promise<number> }) {
  await ensureSchema(db);
  const since = now - 48 * 3600 * 1000;
  // Volume ESTIMATE only (totals, not per-message matching): a gap is a signal to look, not proof.
  let brevo: { brevo_received_48h: number | null; volume_gap_48h_estimate: number | null; reconcile_error?: string } | null = null;
  if (reconcile) {
    const stored = await db.prepare('SELECT COUNT(*) AS n FROM portal_leads WHERE received_at >= ? AND lower(envelope_to) LIKE ?')
      .bind(since, `%@${reconcile.domain.toLowerCase()}%`).first<any>();
    try {
      const b = await reconcile.brevoCount(since, now);
      brevo = { brevo_received_48h: b, volume_gap_48h_estimate: Math.max(0, b - Number(stored?.n || 0)) };
    } catch (e: any) {
      brevo = { brevo_received_48h: null, volume_gap_48h_estimate: null, reconcile_error: String(e?.message || e).slice(0, 200) };
    }
  }
  const r = await db.prepare(
    `SELECT MAX(received_at) AS last_received_at,
            SUM(CASE WHEN received_at >= ? THEN 1 ELSE 0 END) AS received_48h,
            SUM(CASE WHEN received_at >= ? AND status='unread' THEN 1 ELSE 0 END) AS unread_48h,
            SUM(CASE WHEN status='unread' AND alert_forwarded=0 THEN 1 ELSE 0 END) AS unread_not_forwarded,
            SUM(CASE WHEN status='received' THEN 1 ELSE 0 END) AS not_processed
     FROM portal_leads`
  ).bind(since, since).first<any>();
  const { results } = await db.prepare(
    'SELECT COALESCE(portal, \'inconnu\') AS portal, COUNT(*) AS n FROM portal_leads WHERE received_at >= ? GROUP BY 1'
  ).bind(since).all<any>();
  return {
    now,
    last_received_at: r?.last_received_at == null ? null : Number(r.last_received_at),
    received_48h: Number(r?.received_48h || 0),
    unread_48h: Number(r?.unread_48h || 0),
    unread_not_forwarded: Number(r?.unread_not_forwarded || 0),
    not_processed: Number(r?.not_processed || 0),
    by_portal_48h: Object.fromEntries((results || []).map((x: any) => [x.portal, Number(x.n)])),
    ...(brevo || {}),
  };
}

// --- Brevo Inbound parsing (MX of demandes.immobiliere-pujol.fr → Brevo → this webhook) ---
// Brevo POSTs {items:[...]} with the parsed email. We archive each item's JSON as received and
// classify from a synthetic header block + the text body. Unreadable items are sent to a human
// by `notify` (Brevo transactional email), since there is no Cloudflare forward here.

const addr = (v: any): string => (Array.isArray(v) ? v.map(addr).join(', ') : v && typeof v === 'object' ? (v.Address || '') : String(v || ''));

export function brevoItemToInbound(item: any, notify?: (to: string, item: any) => Promise<unknown>): InboundEmail {
  const body = String(item?.RawTextBody || item?.ExtractedMarkdownMessage || String(item?.RawHtmlBody || '').replace(/<[^>]*>/g, ' '));
  const text = [
    `From: ${addr(item?.From)}`,
    `Reply-To: ${addr(item?.ReplyTo)}`,
    `Subject: ${String(item?.Subject || '').replace(/[\r\n]+/g, ' ')}`,
    `Message-ID: ${String(item?.MessageId || '').replace(/[\r\n]+/g, ' ')}`,
    '',
    body,
  ].join('\n');
  return {
    from: addr(item?.From),
    // In BCC the copy address is only in Recipients (RCPT TO); To is Zoho / the negotiator.
    to: addr(item?.Recipients) || addr(item?.To),
    raw: JSON.stringify(item),
    text,
    forward: notify ? (to: string) => notify(to, item) : undefined,
  };
}

export async function handleBrevoInbound(
  request: Request, env: LeadsEnv, notify: (to: string, item: any) => Promise<unknown>,
): Promise<Response> {
  const auth = request.headers.get('authorization') || '';
  if (!env.LEADS_INBOUND_TOKEN || auth !== `Bearer ${env.LEADS_INBOUND_TOKEN}`) {
    return new Response('Unauthorized', { status: 401 });
  }
  const payload = await request.json().catch(() => null) as any;
  const items = Array.isArray(payload?.items) ? payload.items : null;
  if (!items) return new Response('Bad payload', { status: 400 });
  const results = [];
  for (const item of items) {
    // A storage failure propagates: Brevo gets a 5xx and the delivery is not acknowledged.
    results.push(await handlePortalLead(brevoItemToInbound(item, notify), env));
  }
  return new Response(JSON.stringify({ ok: true, stored: results.length, statuses: results.map((r) => r.status) }), {
    headers: { 'Content-Type': 'application/json' },
  });
}

// Persistent retry (hourly cron): every unread lead whose notification never went out is
// re-sent from its archived JSON, independently of any redelivery by Brevo.
export async function retryPendingNotifications(env: LeadsEnv, notify: (to: string, item: any) => Promise<unknown>) {
  if (!env.LEADS_ALERT_TO) return { retried: 0, ok: 0 };
  await ensureSchema(env.DB);
  const { results } = await env.DB.prepare(
    // Random order: a few permanently failing rows cannot starve the others.
    "SELECT id FROM portal_leads WHERE status='unread' AND alert_forwarded=0 ORDER BY RANDOM() LIMIT 20"
  ).all<any>();
  let ok = 0;
  for (const r of results || []) {
    let item: any;
    try { item = JSON.parse(new TextDecoder().decode(await readRawArchive(env.DB, r.id))); }
    catch { item = { Subject: '(archive non JSON, voir portal_leads ' + r.id + ')' }; }
    const before = ok;
    await forwardUnread({ from: '', to: '', raw: '', forward: (to) => notify(to, item) }, env, r.id);
    const row = await env.DB.prepare('SELECT alert_forwarded FROM portal_leads WHERE id=?').bind(r.id).first<any>();
    if (row?.alert_forwarded) ok = before + 1;
  }
  return { retried: (results || []).length, ok };
}

// Reconciliation with Brevo's own inbound log: how many emails Brevo received for our
// subdomain in the window vs how many we stored. A gap means a copy was lost on our side
// (the original still reached Zoho / the negotiator, BCC mode).
export async function brevoInboundCount(apiKey: string, domain: string, since: number, now: number, fetchFn = fetch) {
  const fmt = (t: number) => new Date(t).toISOString().slice(0, 10);
  let n = 0;
  let complete = false;
  for (let offset = 0; offset < 5000; offset += 100) {
    const res = await fetchFn(`https://api.brevo.com/v3/inbound/events?startDate=${fmt(since)}&endDate=${fmt(now)}&limit=100&offset=${offset}`, {
      headers: { 'api-key': apiKey, accept: 'application/json' },
    });
    if (!res.ok) throw new Error(`Brevo inbound events HTTP ${res.status}`);
    const body = (await res.json().catch(() => null)) as any;
    // An unexpected answer is an error, never a silent zero.
    if (!body || !Array.isArray(body.events)) throw new Error('Brevo inbound events: invalid response');
    const events = body.events;
    n += events.filter((e: any) => String(e.recipient || '').toLowerCase().endsWith('@' + domain)
      && Date.parse(e.date || e.receivedAt || 0) >= since).length;
    if (events.length < 100) { complete = true; break; }
  }
  if (!complete) throw new Error('Brevo inbound events: more than 5000 events, count incomplete');
  return n;
}
