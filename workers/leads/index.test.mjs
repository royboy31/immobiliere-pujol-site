import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import worker, { notifyUnreadLead } from './index.ts';

const d1 = (db) => ({
  async batch(stmts) {
    db.exec('BEGIN');
    try { stmts.forEach((st) => st.runSync()); db.exec('COMMIT'); } catch (e) { db.exec('ROLLBACK'); throw e; }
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

test('unknown routes are 404, health answers without secrets configured', async () => {
  const env = { DB: d1(new DatabaseSync(':memory:')) };
  assert.equal((await worker.fetch(new Request('https://w/'), env)).status, 404);
  assert.equal((await worker.fetch(new Request('https://w/leads-inbound'), env)).status, 404);
  const h = await (await worker.fetch(new Request('https://w/leads-health'), env)).json();
  assert.equal(h.received_48h, 0);
  assert.equal('brevo_received_48h' in h, false);
});

test('inbound webhook needs the token and stores the copy', async () => {
  const db = new DatabaseSync(':memory:');
  const env = { DB: d1(db), LEADS_INBOUND_TOKEN: 'tok' };
  const body = JSON.stringify({ items: [{ MessageId: '<w1@jinka.fr>', From: { Address: 'contact@jinka.fr' },
    Recipients: [{ Address: 'copie@demandes.immobiliere-pujol.fr' }], Subject: 'Contact 1758neot', RawTextBody: 'jeanne@example.com' }] });
  const req = (auth) => new Request('https://w/leads-inbound', { method: 'POST', headers: { authorization: auth, 'content-type': 'application/json' }, body });
  assert.equal((await worker.fetch(req('Bearer nope'), env)).status, 401);
  const ok = await worker.fetch(req('Bearer tok'), env);
  assert.equal(ok.status, 200);
  assert.equal(db.prepare('SELECT status FROM portal_leads').get().status, 'parsed');
});

test('unread notification is a Brevo transactional email to the alert address', async () => {
  const calls = [];
  const fakeFetch = async (url, init) => { calls.push([url, JSON.parse(init.body)]); return new Response('{}', { status: 201 }); };
  await notifyUnreadLead({ BREVO_API_KEY: 'k' }, fakeFetch)('caroline@example.com', { Subject: 'Contact', RawTextBody: '<b>x</b>' });
  assert.equal(calls[0][0], 'https://api.brevo.com/v3/smtp/email');
  assert.deepEqual(calls[0][1].to, [{ email: 'caroline@example.com' }]);
  assert.match(calls[0][1].htmlContent, /&lt;b&gt;x&lt;\/b&gt;/);
  const fail = async () => new Response('', { status: 500 });
  await assert.rejects(notifyUnreadLead({ BREVO_API_KEY: 'k' }, fail)('a@b.c', {}), /HTTP 500/);
  await assert.rejects(notifyUnreadLead({}, fakeFetch)('a@b.c', {}), /BREVO_API_KEY/);
});

test('the hourly cron is a no-op without an alert address', async () => {
  const db = new DatabaseSync(':memory:');
  await worker.scheduled({}, { DB: d1(db) });
});
