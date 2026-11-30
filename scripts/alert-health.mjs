// Shared by the daily/post-deploy report and the manual health check.
const MAX_AGE_MS = 48 * 60 * 60 * 1000;
const RUN_OUTCOMES = new Set(['no_new', 'no_active_alerts', 'no_active_new', 'no_matches', 'throttled', 'sent']);

function dateCheck(name, timestamp, now) {
  if (typeof timestamp !== 'number' || !Number.isFinite(timestamp) || timestamp <= 0 || timestamp > now) {
    return { name, status: 'FAIL', detail: 'Date absente, invalide ou future' };
  }
  const age = now - timestamp;
  const date = new Date(timestamp).toLocaleString('fr-FR', { timeZone: 'Europe/Paris' });
  return {
    name,
    status: age > MAX_AGE_MS ? 'FAIL' : 'OK',
    detail: `${date} (Europe/Paris), il y a ${(age / 3600000).toFixed(1)} h${age > MAX_AGE_MS ? ', seuil de 48 h dépassé' : ''}`,
  };
}

export function alertHealthChecks(data, now = Date.now()) {
  const checks = [
    dateCheck('Alertes : dernière exécution du moteur', data?.last_run_at, now),
    dateCheck('Alertes : dernière nouvelle alerte', data?.last_created_at, now),
  ];
  const run = data?.last_run;
  // A fresh run that failed must never make the report green. A backfill skip
  // is deliberately blocked by the matcher and still needs an operator's look.
  const status = run && RUN_OUTCOMES.has(run.outcome) && run.failed === 0 ? 'OK'
    : run?.outcome === 'backfill_skip' && run.failed === 0 ? 'WARN' : 'FAIL';
  const outcome = run && (RUN_OUTCOMES.has(run.outcome) || ['backfill_skip', 'partial', 'failed', 'unconfigured', 'error'].includes(run.outcome))
    ? run.outcome : 'inconnu';
  checks.push({ name: 'Alertes : résultat du dernier passage', status, detail: outcome });
  return checks;
}

export async function fetchAlertHealthChecks(cronWorker, { fetchFn = fetch, now = Date.now() } = {}) {
  try {
    const response = await fetchFn(`${cronWorker}/alerts-health`, { signal: AbortSignal.timeout(15000) });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return alertHealthChecks(await response.json(), now);
  } catch {
    // Both required dates remain explicitly visible, even during an outage.
    return alertHealthChecks(null, now).map(check => ({ ...check, detail: 'Indisponible : /alerts-health inaccessible ou réponse invalide' }));
  }
}
