import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import { alertHealthChecks, fetchAlertHealthChecks } from '../scripts/alert-health.mjs';

const now = Date.parse('2026-11-30T19:00:00Z');
const hour = 3600000;
const sample = { last_run_at: now - hour, last_created_at: now - hour, last_run: { outcome: 'no_new', failed: 0 } };

test('48 hours remains green, older than 48 hours is red independently for each date', () => {
  for (const field of ['last_run_at', 'last_created_at']) {
    const index = field === 'last_run_at' ? 0 : 1;
    assert.equal(alertHealthChecks({ ...sample, [field]: now - 48 * hour }, now)[index].status, 'OK');
    const checks = alertHealthChecks({ ...sample, [field]: now - 48 * hour - 1 }, now);
    assert.equal(checks[index].status, 'FAIL');
    assert.equal(checks[1 - index].status, 'OK');
    assert.match(checks[index].detail, /48 h dépassé/);
  }
});

test('missing, zero, invalid and future timestamps cannot give green dates', () => {
  for (const value of [null, undefined, 0, 'yesterday', NaN, Infinity, now + 1]) {
    const checks = alertHealthChecks({ ...sample, last_run_at: value, last_created_at: value }, now);
    assert.equal(checks[0].status, 'FAIL');
    assert.equal(checks[1].status, 'FAIL');
  }
});

test('a no-match run is healthy; a failed, partial or unconfigured fresh run is red', () => {
  assert.ok(alertHealthChecks(sample, now).every(check => check.status === 'OK'));
  for (const outcome of ['partial', 'failed', 'unconfigured', 'error', 'unknown']) {
    assert.equal(alertHealthChecks({ ...sample, last_run: { outcome, failed: 0 } }, now)[2].status, 'FAIL');
  }
  assert.equal(alertHealthChecks({ ...sample, last_run: { outcome: 'sent', failed: 1 } }, now)[2].status, 'FAIL');
  assert.equal(alertHealthChecks({ ...sample, last_run: { outcome: 'backfill_skip', failed: 0 } }, now)[2].status, 'WARN');
});

test('dates display in Paris time and do not infer a run from a recent send', () => {
  assert.match(alertHealthChecks(sample, now)[0].detail, /30\/11\/2026 19:00:00 \(Europe\/Paris\)/);
  assert.equal(alertHealthChecks({ last_notified_at: now }, now)[0].status, 'FAIL');
});

test('health endpoint is read only and failures keep both dates red', async () => {
  let request;
  const checks = await fetchAlertHealthChecks('https://cron.example', { now, fetchFn: async (url, options) => {
    request = { url, options };
    return Response.json(sample);
  } });
  assert.equal(request.url, 'https://cron.example/alerts-health');
  assert.equal(request.options.method, undefined);
  assert.equal(checks[0].status, 'OK');
  for (const fetchFn of [async () => new Response('', { status: 503 }), async () => { throw new Error('offline'); }, async () => new Response('not json')]) {
    const failed = await fetchAlertHealthChecks('https://cron.example', { now, fetchFn });
    assert.equal(failed.length, 3);
    assert.ok(failed.every(check => check.status === 'FAIL'));
  }
});

test('daily report renders stale dates red and the manual check prints both dates', () => {
  const directory = mkdtempSync(join(tmpdir(), 'pujol-alert-health-'));
  const htmlPath = join(directory, 'report.html');
  const root = fileURLToPath(new URL('../', import.meta.url));
  const bootstrap = `
    Date.now = () => ${now};
    globalThis.fetch = async (input, options = {}) => {
      if (options.method && options.method !== 'OPTIONS') throw new Error('No external writes allowed');
      if (String(input).endsWith('/alerts-health')) return Response.json(${JSON.stringify({ ...sample, last_run_at: now - 49 * hour, last_created_at: now - 49 * hour })});
      if (options.method === 'OPTIONS') return new Response(null, {status: 204});
      return Response.json([]);
    };
  `;
  const env = { ...process.env, REPORT_HTML_OUT: htmlPath, GH_TOKEN: '', GITHUB_TOKEN: '', BREVO_API_KEY: '', MANDRILL_API_KEY: '', OPINIONSYSTEM_API_KEY: '' };
  try {
    const report = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(bootstrap)}`, 'scripts/sync-verify.mjs', '--target', 'pujol', '--daily', '--no-email'], { cwd: root, env, encoding: 'utf8' });
    assert.ifError(report.error);
    const html = readFileSync(htmlPath, 'utf8');
    for (const name of ['Alertes : dernière exécution du moteur', 'Alertes : dernière nouvelle alerte']) {
      assert.ok(html.includes(`color:#c62828">${name}</td>`));
    }
    assert.match(html, /Europe\/Paris/);
    const manual = spawnSync(process.execPath, ['--import', `data:text/javascript,${encodeURIComponent(bootstrap)}`, 'scripts/health-check.mjs'], { cwd: root, env, encoding: 'utf8' });
    assert.ifError(manual.error);
    assert.match(manual.stdout, /❌  Alertes : dernière exécution du moteur:/);
    assert.match(manual.stdout, /❌  Alertes : dernière nouvelle alerte:/);
    assert.equal(manual.status, 1);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
