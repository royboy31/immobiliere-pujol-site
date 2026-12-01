// Portal leads pilot (Caroline 01/12, observation mode): every lead email that reaches the
// dedicated address is archived raw, classified and counted. Nothing is sent to candidates
// and Zoho keeps its own flow. An email we cannot read is never dropped: it is stored with
// status 'unread' and, when LEADS_ALERT_TO is set, forwarded to that (verified) address.

export interface LeadsEnv {
  DB: D1Database;
  LEADS_ALERT_TO?: string;
}

export interface InboundEmail {
  from: string;
  to: string;
  raw: ReadableStream | string;
  forward?: (to: string) => Promise<unknown>;
}

const RAW_CAP = 400_000; // D1 rows stay far below the 1 MB limit
const DDL = `CREATE TABLE IF NOT EXISTS portal_leads (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  received_at INTEGER NOT NULL,
  message_id TEXT UNIQUE,
  envelope_from TEXT, envelope_to TEXT, subject TEXT,
  portal TEXT NOT NULL, listing_ref TEXT, contact_email TEXT, contact_phone TEXT,
  status TEXT NOT NULL, raw_size INTEGER NOT NULL, raw TEXT NOT NULL, alert_forwarded INTEGER NOT NULL DEFAULT 0
)`;

const PORTALS: [RegExp, string][] = [
  [/jinka/i, 'jinka'],
  [/seloger|logic-?immo|belles?demeures/i, 'seloger'],
  [/leboncoin/i, 'leboncoin'],
  [/bienici|bien-ici/i, 'bienici'],
  [/pap\.fr/i, 'pap'],
  [/immobiliere-pujol/i, 'site'],
];

function header(raw: string, name: string): string {
  const head = raw.split(/\r?\n\r?\n/, 1)[0] || '';
  const m = head.match(new RegExp(`^${name}:[ \\t]*((?:.*)(?:\\r?\\n[ \\t].*)*)`, 'im'));
  return m ? m[1].replace(/\r?\n[ \t]+/g, ' ').trim() : '';
}

// Decodes =?utf-8?B?...?= / =?utf-8?Q?...?= encoded words in subjects.
function decodeWords(s: string): string {
  return s.replace(/=\?([^?]+)\?([bq])\?([^?]*)\?=/gi, (_, _cs, enc, data) => {
    try {
      const bytes = enc.toLowerCase() === 'b'
        ? Uint8Array.from(atob(data), (c) => c.charCodeAt(0))
        : Uint8Array.from(data.replace(/_/g, ' ').replace(/=([0-9a-f]{2})/gi, (_m: string, h: string) => String.fromCharCode(parseInt(h, 16))), (c: string) => c.charCodeAt(0));
      return new TextDecoder().decode(bytes);
    } catch { return data; }
  });
}

export function classifyLead(raw: string, envelopeFrom: string) {
  const subject = decodeWords(header(raw, 'Subject'));
  const from = header(raw, 'From') || envelopeFrom;
  const replyTo = header(raw, 'Reply-To');
  const hay = `${from} ${envelopeFrom} ${subject}`;
  const portal = PORTALS.find(([re]) => re.test(hay))?.[1] || 'inconnu';
  const body = raw.slice(raw.search(/\r?\n\r?\n/) + 1);
  const ref = (`${subject} ${body}`.match(/\b(\d{3,5}neot|[A-Z]{3,5}\d{6,})\b/i) || [])[1] || null;
  const own = /@(immobiliere-pujol\.fr|parser\.eu\.zohocrm\.com)$/i;
  const emails = [replyTo, ...(body.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || [])]
    .map((e) => (e.match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/) || [])[0] || '')
    .filter((e) => e && !own.test(e) && !/no-?reply|ne-pas-repondre|mailer-daemon/i.test(e));
  const phone = (body.match(/(?:\+33\s?|0)[1-9](?:[\s.-]?\d{2}){4}/) || [])[0] || null;
  const contact = emails[0] || null;
  return {
    subject, portal, listing_ref: ref ? ref.toLowerCase() : null,
    contact_email: contact ? contact.toLowerCase() : null,
    contact_phone: phone,
    status: ref && (contact || phone) ? 'parsed' : 'unread',
    message_id: header(raw, 'Message-ID') || null,
  };
}

async function readRaw(raw: ReadableStream | string): Promise<string> {
  return typeof raw === 'string' ? raw : await new Response(raw).text();
}

export async function handlePortalLead(message: InboundEmail, env: LeadsEnv, now = Date.now()) {
  const raw = await readRaw(message.raw);
  const lead = classifyLead(raw, message.from);
  await env.DB.prepare(DDL).run();
  const res = await env.DB.prepare(
    `INSERT OR IGNORE INTO portal_leads (received_at, message_id, envelope_from, envelope_to, subject, portal,
       listing_ref, contact_email, contact_phone, status, raw_size, raw) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`
  ).bind(now, lead.message_id, message.from, message.to, lead.subject.slice(0, 500), lead.portal,
    lead.listing_ref, lead.contact_email, lead.contact_phone, lead.status, raw.length, raw.slice(0, RAW_CAP)).run();
  const inserted = (res.meta?.changes ?? 1) > 0;
  // An unreadable lead goes to a human right away (observation mode: never to the candidate).
  if (inserted && lead.status === 'unread' && env.LEADS_ALERT_TO && message.forward) {
    try {
      await message.forward(env.LEADS_ALERT_TO);
      await env.DB.prepare('UPDATE portal_leads SET alert_forwarded=1 WHERE message_id IS ? AND received_at=?')
        .bind(lead.message_id, now).run();
    } catch (e: any) {
      console.error('portal-leads: alert forward failed', e?.message || e);
    }
  }
  return { inserted, ...lead };
}

// GET /leads-health: aggregates only (no addresses), epoch ms, null when unknown.
export async function leadsHealth(db: D1Database, now = Date.now()) {
  await db.prepare(DDL).run();
  const since = now - 48 * 3600 * 1000;
  const r = await db.prepare(
    `SELECT MAX(received_at) AS last_received_at,
            SUM(CASE WHEN received_at >= ? THEN 1 ELSE 0 END) AS received_48h,
            SUM(CASE WHEN received_at >= ? AND status='unread' THEN 1 ELSE 0 END) AS unread_48h,
            SUM(CASE WHEN status='unread' AND alert_forwarded=0 THEN 1 ELSE 0 END) AS unread_not_forwarded
     FROM portal_leads`
  ).bind(since, since).first<any>();
  const { results } = await db.prepare(
    'SELECT portal, COUNT(*) AS n FROM portal_leads WHERE received_at >= ? GROUP BY portal'
  ).bind(since).all<any>();
  return {
    now,
    last_received_at: r?.last_received_at == null ? null : Number(r.last_received_at),
    received_48h: Number(r?.received_48h || 0),
    unread_48h: Number(r?.unread_48h || 0),
    unread_not_forwarded: Number(r?.unread_not_forwarded || 0),
    by_portal_48h: Object.fromEntries((results || []).map((x: any) => [x.portal, Number(x.n)])),
  };
}
