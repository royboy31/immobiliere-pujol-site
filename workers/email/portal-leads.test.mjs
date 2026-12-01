import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { brevoInboundCount, classifyLead, handleBrevoInbound, handlePortalLead, leadsHealth, readRawArchive, retryPendingNotifications } from './portal-leads.ts';

const d1 = (db, { failAt = -1 } = {}) => ({
  // D1 batches are transactional: all statements apply or none.
  async batch(stmts) {
    db.exec('BEGIN');
    try {
      stmts.forEach((st, i) => { if (i === failAt) throw new Error('D1 write failed'); st.runSync(); });
      db.exec('COMMIT');
    } catch (e) { db.exec('ROLLBACK'); throw e; }
  },
  prepare(sql) {
    let args = [];
    const st = () => db.prepare(sql);
    return {
      bind(...a) { args = a; return this; },
      runSync() { st().run(...args); },
      async run() { const r = st().run(...args); return { success: true, meta: { changes: r.changes } }; },
      async first() { return st().get(...args) ?? null; },
      async all() { return { results: st().all(...args) }; },
    };
  },
});

const mail = ({ from = 'Jinka <contact@jinka.fr>', subject = 'Nouveau contact', body, id = '<a1@jinka.fr>', replyTo = '' }) =>
  `From: ${from}\r\nTo: demandes@x.fr\r\nSubject: ${subject}\r\nMessage-ID: ${id}\r\n${replyTo ? `Reply-To: ${replyTo}\r\n` : ''}\r\n${body}`;

test('classifies a readable portal lead (portal, listing, contact)', () => {
  const lead = classifyLead(mail({ body: 'Annonce réf 1758neot\nJeanne Martin jeanne.martin@example.com 06 12 34 56 78' }), 'bounce@jinka.fr');
  assert.equal(lead.portal, 'jinka');
  assert.equal(lead.listing_ref, '1758neot');
  assert.equal(lead.contact_email, 'jeanne.martin@example.com');
  assert.equal(lead.contact_phone, '06 12 34 56 78');
  assert.equal(lead.status, 'parsed');
});

test('ignores agency and no-reply addresses as the candidate contact', () => {
  const lead = classifyLead(mail({ body: 'Ref 1758neot no-reply@jinka.fr annonces@immobiliere-pujol.fr' }), 'x@jinka.fr');
  assert.equal(lead.contact_email, null);
  assert.equal(lead.status, 'unread');
});

test('decodes an encoded subject', () => {
  const lead = classifyLead(mail({ subject: '=?UTF-8?B?RGVtYW5kZSBwb3VyIDE3NThuZW90?=', body: 'x' }), 'a@jinka.fr');
  assert.equal(lead.subject, 'Demande pour 1758neot');
  assert.equal(lead.listing_ref, '1758neot');
});

test('stores every email, dedups by Message-ID, forwards only unread ones', async () => {
  const db = new DatabaseSync(':memory:');
  const D = d1(db);
  const forwarded = [];
  const msg = (raw) => ({ from: 'a@jinka.fr', to: 'demandes@x.fr', raw, forward: async (to) => forwarded.push(to) });
  const env = { DB: D, LEADS_ALERT_TO: 'caroline@example.com' };

  const ok = await handlePortalLead(msg(mail({ body: '1758neot jeanne@example.com' })), env, 1000);
  assert.equal(ok.inserted, true);
  const dup = await handlePortalLead(msg(mail({ body: '1758neot jeanne@example.com' })), env, 1001);
  assert.equal(dup.inserted, false);
  const bad = await handlePortalLead(msg(mail({ id: '<a2@jinka.fr>', body: 'illisible' })), env, 2000);
  assert.equal(bad.status, 'unread');
  assert.deepEqual(forwarded, ['caroline@example.com']);

  const rows = db.prepare('SELECT status, alert_forwarded, raw_size FROM portal_leads ORDER BY received_at').all();
  assert.equal(rows.length, 2);
  assert.deepEqual(rows.map((r) => [r.status, r.alert_forwarded]), [['parsed', 0], ['unread', 1]]);
  assert.ok(rows.every((r) => r.raw_size > 0));
});

test('an unread lead stays visible when no alert address is configured', async () => {
  const db = new DatabaseSync(':memory:');
  await handlePortalLead({ from: 'a@x.fr', to: 'd@x.fr', raw: mail({ body: '?' }) }, { DB: d1(db) }, 5000);
  const h = await leadsHealth(d1(db), 6000);
  assert.equal(h.received_48h, 1);
  assert.equal(h.unread_48h, 1);
  assert.equal(h.unread_not_forwarded, 1);
  assert.equal(h.last_received_at, 5000);
  assert.equal(JSON.stringify(h).includes('@'), false, 'no addresses in the health payload');
});

test('health reports nulls and zeros before the first lead', async () => {
  const h = await leadsHealth(d1(new DatabaseSync(':memory:')), 1);
  assert.deepEqual(h, { now: 1, last_received_at: null, received_48h: 0, unread_48h: 0, unread_not_forwarded: 0, not_processed: 0, by_portal_48h: {} });
});

test('archives a large email in full and classification stays fast', async () => {
  const db = new DatabaseSync(':memory:');
  const big = mail({ body: '1758neot jeanne@example.com\n' + 'A1'.repeat(205_000) + '\nFIN-DU-MESSAGE' });
  const t0 = Date.now();
  const r = await handlePortalLead({ from: 'a@jinka.fr', to: 'd@x.fr', raw: big }, { DB: d1(db) }, 1);
  assert.ok(Date.now() - t0 < 3000, 'bounded parsing');
  assert.equal(new TextDecoder().decode(await readRawArchive(d1(db), r.id)), big);
});

test('a failed forward is retried when the same email comes back', async () => {
  const db = new DatabaseSync(':memory:');
  let fail = true;
  const sent = [];
  const msg = { from: 'a@jinka.fr', to: 'd@x.fr', raw: mail({ id: '<r1@jinka.fr>', body: 'illisible' }),
    forward: async (to) => { if (fail) throw new Error('down'); sent.push(to); } };
  const env = { DB: d1(db), LEADS_ALERT_TO: 'caroline@example.com' };
  await handlePortalLead(msg, env, 1);
  assert.equal((await leadsHealth(d1(db), 2)).unread_not_forwarded, 1);
  fail = false;
  const again = await handlePortalLead(msg, env, 3);
  assert.equal(again.inserted, false);
  assert.deepEqual(sent, ['caroline@example.com']);
  assert.equal((await leadsHealth(d1(db), 4)).unread_not_forwarded, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_leads').get().n, 1);
});

test('agency phone, portal support or Reply-To never make a lead parsed', () => {
  const footer = classifyLead(mail({ body: 'Réf 1758neot\nImmobilière Pujol 04 91 37 38 39' }), 'a@jinka.fr');
  assert.equal(footer.status, 'unread');
  const support = classifyLead(mail({ replyTo: 'support@jinka.fr', body: 'Réf 1758neot' }), 'a@jinka.fr');
  assert.equal(support.contact_email, null);
  assert.equal(support.status, 'unread');
});

test('archives the original bytes, even when they are not valid UTF-8', async () => {
  const db = new DatabaseSync(':memory:');
  const head = new TextEncoder().encode(mail({ body: '' }));
  const bytes = new Uint8Array([...head, 0xe9, 0x74, 0xe9, 0xff, 0xfe, 0x00, 0x41]); // latin-1 "été" + junk
  const stream = new Response(bytes).body;
  const r = await handlePortalLead({ from: 'a@jinka.fr', to: 'd@x.fr', raw: stream }, { DB: d1(db) }, 1);
  assert.deepEqual(await readRawArchive(d1(db), r.id), bytes);
  assert.equal(db.prepare('SELECT raw_size FROM portal_leads').get().raw_size, bytes.length);
});

test('a failure between two chunks stores nothing, and redelivery stores it in full', async () => {
  const db = new DatabaseSync(':memory:');
  const raw = mail({ id: '<big@jinka.fr>', body: '1758neot jeanne@example.com\n' + 'x'.repeat(520_000) });
  const msg = { from: 'a@jinka.fr', to: 'd@x.fr', raw };
  await assert.rejects(handlePortalLead(msg, { DB: d1(db, { failAt: 2 }) }, 1));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_leads').get().n, 0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_lead_raw').get().n, 0);
  const r = await handlePortalLead(msg, { DB: d1(db) }, 2);
  assert.equal(r.inserted, true);
  assert.equal(r.status, 'parsed');
  assert.equal(new TextDecoder().decode(await readRawArchive(d1(db), r.id)), raw);
});

test('a lead left unclassified is finished on redelivery', async () => {
  const db = new DatabaseSync(':memory:');
  const raw = mail({ id: '<half@jinka.fr>', body: '1758neot jeanne@example.com' });
  const r = await handlePortalLead({ from: 'a@jinka.fr', to: 'd@x.fr', raw }, { DB: d1(db) }, 1);
  db.prepare("UPDATE portal_leads SET status='received' WHERE id=?").run(r.id);
  const again = await handlePortalLead({ from: 'a@jinka.fr', to: 'd@x.fr', raw }, { DB: d1(db) }, 2);
  assert.equal(again.inserted, false);
  assert.equal(again.status, 'parsed');
  assert.equal((await leadsHealth(d1(db), 3)).not_processed, 0);
});

const brevoReq = (items, token = 'tok') => new Request('https://w.example/leads-inbound', {
  method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
  body: JSON.stringify({ items }),
});

test('Brevo inbound: rejects a wrong token, stores and classifies each item, notifies unread ones', async () => {
  const db = new DatabaseSync(':memory:');
  const notified = [];
  const env = { DB: d1(db), LEADS_INBOUND_TOKEN: 'tok', LEADS_ALERT_TO: 'caroline@example.com' };
  const notify = async (to, item) => notified.push([to, item.Subject]);
  assert.equal((await handleBrevoInbound(brevoReq([], 'bad'), env, notify)).status, 401);

  const items = [
    { MessageId: '<j1@jinka.fr>', From: { Name: 'Jinka', Address: 'contact@jinka.fr' }, To: [{ Address: 'copie@demandes.x.fr' }],
      Subject: 'Nouveau contact 1758neot', RawTextBody: 'Jeanne Martin jeanne@example.com 06 12 34 56 78' },
    { MessageId: '<j2@jinka.fr>', From: { Address: 'contact@jinka.fr' }, Subject: 'Contact', RawTextBody: 'rien de lisible' },
  ];
  const res = await handleBrevoInbound(brevoReq(items), env, notify);
  assert.equal(res.status, 200);
  assert.deepEqual((await res.json()).statuses, ['parsed', 'unread']);
  assert.deepEqual(notified, [['caroline@example.com', 'Contact']]);

  const rows = db.prepare('SELECT id, portal, listing_ref, contact_email, status FROM portal_leads ORDER BY message_id').all();
  assert.deepEqual(rows.map((r) => [r.portal, r.listing_ref, r.contact_email, r.status]),
    [['jinka', '1758neot', 'jeanne@example.com', 'parsed'], ['jinka', null, null, 'unread']]);
  const archived = JSON.parse(new TextDecoder().decode(await readRawArchive(d1(db), rows[0].id)));
  assert.deepEqual(archived, items[0]);

  // Brevo retries the same webhook: no duplicate rows, no second notification.
  await handleBrevoInbound(brevoReq(items), env, notify);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM portal_leads').get().n, 2);
  assert.equal(notified.length, 1);
});

test('BCC copy: the stored recipient is our copy address (Recipients), not Zoho in To', async () => {
  const db = new DatabaseSync(':memory:');
  const env = { DB: d1(db), LEADS_INBOUND_TOKEN: 'tok' };
  const item = { MessageId: '<b1@jinka.fr>', From: { Address: 'contact@jinka.fr' },
    To: [{ Address: 'g9f4fx36@parser.eu.zohocrm.com' }], Recipients: [{ Address: 'copie@demandes.x.fr' }],
    Subject: 'Contact 1758neot', RawTextBody: 'jeanne@example.com' };
  await handleBrevoInbound(brevoReq([item]), env, async () => {});
  assert.equal(db.prepare('SELECT envelope_to FROM portal_leads').get().envelope_to, 'copie@demandes.x.fr');
});

test('a failed notification is retried by the cron, without any redelivery', async () => {
  const db = new DatabaseSync(':memory:');
  const env = { DB: d1(db), LEADS_INBOUND_TOKEN: 'tok', LEADS_ALERT_TO: 'caroline@example.com' };
  const item = { MessageId: '<n1@jinka.fr>', From: { Address: 'contact@jinka.fr' }, Subject: 'Illisible', RawTextBody: '?' };
  const res = await handleBrevoInbound(brevoReq([item]), env, async () => { throw new Error('Brevo down'); });
  assert.equal(res.status, 200);
  assert.equal((await leadsHealth(d1(db), Date.now())).unread_not_forwarded, 1);
  const sent = [];
  const r = await retryPendingNotifications(env, async (to, it) => sent.push([to, it.Subject]));
  assert.deepEqual(r, { retried: 1, ok: 1 });
  assert.deepEqual(sent, [['caroline@example.com', 'Illisible']]);
  assert.equal((await leadsHealth(d1(db), Date.now())).unread_not_forwarded, 0);
  assert.deepEqual(await retryPendingNotifications(env, async () => {}), { retried: 0, ok: 0 });
});

test('reconciliation: Brevo inbound log vs stored copies gives the missing count', async () => {
  const db = new DatabaseSync(':memory:');
  const env = { DB: d1(db), LEADS_INBOUND_TOKEN: 'tok' };
  const now = Date.now();
  await handleBrevoInbound(brevoReq([{ MessageId: '<c1@x>', From: { Address: 'a@jinka.fr' }, Recipients: [{ Address: 'copie@demandes.x.fr' }], RawTextBody: '' }]), env, async () => {});
  const events = [
    { date: new Date(now - 1000).toISOString(), recipient: 'copie@demandes.x.fr' },
    { date: new Date(now - 2000).toISOString(), recipient: 'copie@demandes.x.fr' },
    { date: new Date(now - 3000).toISOString(), recipient: 'other@elsewhere.fr' },
  ];
  const fakeFetch = async () => new Response(JSON.stringify({ events }), { status: 200 });
  const h = await leadsHealth(d1(db), now, { domain: 'demandes.x.fr', brevoCount: (s, n) => brevoInboundCount('k', 'demandes.x.fr', s, n, fakeFetch) });
  assert.equal(h.brevo_received_48h, 2);
  assert.equal(h.volume_gap_48h_estimate, 1);
  const down = await leadsHealth(d1(db), now, { domain: 'demandes.x.fr', brevoCount: async () => { throw new Error('HTTP 401'); } });
  assert.equal(down.brevo_received_48h, null);
  assert.match(down.reconcile_error, /401/);
});

test('reconciliation: an invalid or truncated Brevo answer is an error, never zero', async () => {
  const now = Date.now();
  for (const body of [{}, { events: null }]) {
    const f = async () => new Response(JSON.stringify(body), { status: 200 });
    await assert.rejects(brevoInboundCount('k', 'd.fr', now - 1000, now, f), /invalid response/);
  }
  const full = { events: Array.from({ length: 100 }, () => ({ date: new Date(now).toISOString(), recipient: 'a@d.fr' })) };
  const always = async () => new Response(JSON.stringify(full), { status: 200 });
  await assert.rejects(brevoInboundCount('k', 'd.fr', now - 1000, now, always), /incomplete/);
});
