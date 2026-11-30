import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';

import {
  ALERT_BEDROOM_MATCH_SQL,
  alertCandidateFromLbi,
  alertCandidateFromUbiflow,
  alertsHealth,
  diagnoseAlertEmailRoute,
  isLbiSale,
  isUbiflowRental,
  parseLbiInteger,
  recordAlertMatchRun,
} from './index.ts';

test('allows the cron Worker to call the email Worker through workers.dev', () => {
  const raw = readFileSync(new URL('./wrangler.jsonc', import.meta.url), 'utf8');
  const config = JSON.parse(raw.replace(/^\s*\/\/.*$/gm, '').replace(/,(\s*[}\]])/g, '$1'));
  assert.ok(config.compatibility_flags?.includes('global_fetch_strictly_public'));
});

test('matches studios safely and keeps numbered bedroom choices strict', () => {
  const db = new DatabaseSync(':memory:');
  db.exec('CREATE TABLE alerts (id TEXT, chambres_min INTEGER)');
  const insert = db.prepare('INSERT INTO alerts VALUES (?, ?)');
  insert.run('any', null);
  insert.run('studio', 0);
  for (const bedrooms of [1, 2, 3, 4]) insert.run(String(bedrooms), bedrooms);

  const matchingIds = ({ kind, bedrooms, rooms }) => db.prepare(
    `SELECT id FROM alerts WHERE ${ALERT_BEDROOM_MATCH_SQL} ORDER BY id`,
  ).all(kind, bedrooms, bedrooms, rooms, bedrooms, bedrooms).map(({ id }) => id);

  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: 0, rooms: 1 }), ['any', 'studio']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: null, rooms: 1 }), ['any', 'studio']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: null, rooms: 3 }), ['any']);
  assert.deepEqual(matchingIds({ kind: 'parking', bedrooms: null, rooms: 1 }), ['any']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: 1, rooms: 2 }), ['1', 'any']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: 2, rooms: 3 }), ['2', 'any']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: 3, rooms: 4 }), ['3', 'any']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: 4, rooms: 5 }), ['4', 'any']);
  assert.deepEqual(matchingIds({ kind: 'appartement', bedrooms: 5, rooms: 6 }), ['4', 'any']);
});

test('preserves an explicit zero bedroom count from the LBI feed', () => {
  assert.equal(parseLbiInteger('0'), 0);
  assert.equal(parseLbiInteger('3'), 3);
  assert.equal(parseLbiInteger(''), null);
});

test('normalizes an LBI sale into the fields consumed by the alert matcher', () => {
  assert.deepEqual(alertCandidateFromLbi({
    slug: 'vente-test',
    typeAnnonce: 'V',
    titre: 'Appartement T3',
    typeBien: 'Appartement',
    codePostal: '13008',
    ville: 'Marseille',
    prix: 325000,
    nbPieces: 3,
    nbChambres: 2,
  }), {
    slug: 'vente-test',
    type: 'V',
    title: 'Appartement T3',
    kindLabel: 'Appartement',
    codePostal: '13008',
    ville: 'Marseille',
    price: 325000,
    bedrooms: 2,
    rooms: 3,
  });
});

test('normalizes an Ubiflow rental using its rent including charges', () => {
  assert.deepEqual(alertCandidateFromUbiflow({
    slug: 'location-test',
    type: 'L',
    titre: 'Studio meublé',
    libelleType: 'Studio',
    codePostal: '13006',
    ville: 'Marseille',
    prix: null,
    loyerCC: 780,
    nbPieces: 1,
    nbChambres: 1,
  }), {
    slug: 'location-test',
    type: 'L',
    title: 'Studio meublé',
    kindLabel: 'Studio',
    codePostal: '13006',
    ville: 'Marseille',
    price: 780,
    bedrooms: 1,
    rooms: 1,
  });
});

test('ignores an Ubiflow sale for alert matching', () => {
  assert.equal(alertCandidateFromUbiflow({ type: 'V' }), null);
});

test('ignores an LBI rental for alert matching', () => {
  assert.equal(alertCandidateFromLbi({ typeAnnonce: 'L' }), null);
});

test('accepts only rentals from the Ubiflow import', () => {
  assert.equal(isUbiflowRental({ type: 'L' }), true);
  assert.equal(isUbiflowRental({ type: 'V' }), false);
});

test('accepts only sales from the LBI import', () => {
  assert.equal(isLbiSale({ typeAnnonce: 'V' }), true);
  assert.equal(isLbiSale({ typeAnnonce: 'L' }), false);
});

test('diagnoses a matching cron to email Worker token without sending', async () => {
  const originalFetch = globalThis.fetch;
  let request;
  globalThis.fetch = async (url, init) => {
    request = { url, init };
    return new Response(JSON.stringify({ error: 'email + listings requis' }), { status: 400 });
  };
  try {
    const result = await diagnoseAlertEmailRoute({
      EMAIL_WORKER_URL: 'https://email.example/',
      ALERT_INTERNAL_TOKEN: 'shared-token',
    });
    assert.deepEqual(result, {
      configured: true,
      guardPassed: true,
      status: 400,
      body: JSON.stringify({ error: 'email + listings requis' }),
    });
    assert.equal(request.url, 'https://email.example/alerts/match');
    assert.equal(request.init.headers['x-internal-token'], 'shared-token');
    assert.equal(request.init.body, '{}');
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('reports a cron to email Worker token mismatch', async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => new Response(JSON.stringify({ error: 'Forbidden' }), { status: 403 });
  try {
    assert.deepEqual(await diagnoseAlertEmailRoute({
      EMAIL_WORKER_URL: 'https://email.example',
      ALERT_INTERNAL_TOKEN: 'wrong-token',
    }), {
      configured: true,
      guardPassed: false,
      status: 403,
      body: JSON.stringify({ error: 'Forbidden' }),
    });
  } finally {
    globalThis.fetch = originalFetch;
  }
});

// Minimal D1 facade over node:sqlite for the health tests.
const d1 = (db) => ({
  prepare(sql) {
    let args = [];
    const st = () => db.prepare(sql);
    return {
      bind(...a) { args = a; return this; },
      async run() { st().run(...args); return { success: true }; },
      async first() { return st().get(...args) ?? null; },
      async all() { return { results: st().all(...args) }; },
    };
  },
});

test('alerts health reports nulls before any run and no alert', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE alerts (id TEXT, email TEXT, status TEXT, created_at INTEGER, confirmed_at INTEGER, last_notified_at INTEGER)");
  const h = await alertsHealth(d1(db), 1000);
  assert.deepEqual(h, { now: 1000, last_run_at: null, last_run: null, last_created_at: null, last_confirmed_at: null, last_notified_at: null, active_alerts: 0 });
});

test('alerts health reads the latest matcher run, even one with nothing new', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE alerts (id TEXT, email TEXT, status TEXT, created_at INTEGER, confirmed_at INTEGER, last_notified_at INTEGER)");
  db.exec("INSERT INTO alerts VALUES ('a','x@example.com','active',100,110,500),('b','y@example.com','unsub',300,NULL,NULL)");
  const D = d1(db);
  await recordAlertMatchRun(D, 'lbi', 2000, { outcome: 'sent', new_listings: 3, matched_alerts: 2, sent: 2, failed: 0, error: null });
  await recordAlertMatchRun(D, 'ubiflow', 3000, { outcome: 'no_new', new_listings: 0, matched_alerts: 0, sent: 0, failed: 0, error: null });
  const h = await alertsHealth(D, 4000);
  assert.equal(h.last_run_at, 3000);
  assert.deepEqual(h.last_run, { source: 'ubiflow', outcome: 'no_new', new_listings: 0, matched_alerts: 0, sent: 0, failed: 0, has_error: false });
  assert.equal(h.last_created_at, 300);
  assert.equal(h.last_confirmed_at, 110);
  assert.equal(h.last_notified_at, 500);
  assert.equal(h.active_alerts, 1);
  assert.equal(JSON.stringify(h).includes('@'), false, 'no addresses in the health payload');
});

test('a failed run record never throws into the import', async () => {
  const broken = { prepare() { throw new Error('D1 down'); } };
  await recordAlertMatchRun(broken, 'lbi', 1, { outcome: 'no_new', new_listings: 0, matched_alerts: 0, sent: 0, failed: 0, error: null });
});

test('alerts health masks the raw error message of a failed run', async () => {
  const db = new DatabaseSync(':memory:');
  db.exec("CREATE TABLE alerts (id TEXT, email TEXT, status TEXT, created_at INTEGER, confirmed_at INTEGER, last_notified_at INTEGER)");
  const D = d1(db);
  await recordAlertMatchRun(D, 'lbi', 5000, { outcome: 'error', new_listings: 2, matched_alerts: 0, sent: 0, failed: 0, error: 'D1_ERROR: secret detail x@example.com' });
  const h = await alertsHealth(D, 6000);
  assert.equal(h.last_run.outcome, 'error');
  assert.equal(h.last_run.has_error, true);
  assert.equal(JSON.stringify(h).includes('D1_ERROR'), false);
  assert.equal(db.prepare('SELECT error FROM alert_match_runs').get().error.startsWith('D1_ERROR'), true);
});
