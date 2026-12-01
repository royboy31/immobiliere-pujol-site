// pujol-leads: portal leads pilot worker (observation mode). Isolated from the website and
// from pujol-email: own deploys, own D1 database. Nothing is ever sent to candidates.
import { brevoInboundCount, handleBrevoInbound, leadsHealth, retryPendingNotifications } from './portal-leads.ts';

interface Env {
  DB: D1Database;
  BREVO_API_KEY?: string;
  LEADS_INBOUND_TOKEN?: string;
  LEADS_ALERT_TO?: string;
  LEADS_INBOUND_DOMAIN?: string;
  NOTIFY_FROM?: string;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]!));

// An unreadable copy goes to a human (LEADS_ALERT_TO) with its text, as received.
export function notifyUnreadLead(env: Env, fetchFn: typeof fetch = fetch) {
  return async (to: string, item: any) => {
    if (!env.BREVO_API_KEY) throw new Error('BREVO_API_KEY missing');
    const subject = `Demande portail non lue : ${String(item?.Subject || '(sans objet)').slice(0, 150)}`;
    const body = String(item?.RawTextBody || String(item?.RawHtmlBody || '').replace(/<[^>]*>/g, ' ')).slice(0, 20000);
    const res = await fetchFn('https://api.brevo.com/v3/smtp/email', {
      method: 'POST',
      headers: { 'api-key': env.BREVO_API_KEY, 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify({
        sender: { email: env.NOTIFY_FROM || 'notifications@immobiliere-pujol.fr', name: 'Demandes portails' },
        to: [{ email: to }],
        subject,
        htmlContent: `<p>Une demande reçue en copie n'a pas pu être lue automatiquement. La voici telle quelle :</p><pre style="white-space:pre-wrap">${esc(body)}</pre>`,
      }),
    });
    if (!res.ok) throw new Error(`Brevo send HTTP ${res.status}`);
  };
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const path = new URL(request.url).pathname.replace(/\/+$/, '');
    if (request.method === 'POST' && path === '/leads-inbound') {
      return handleBrevoInbound(request, env, notifyUnreadLead(env));
    }
    if (request.method === 'GET' && path === '/leads-health') {
      const reconcile = env.LEADS_INBOUND_DOMAIN && env.BREVO_API_KEY
        ? { domain: env.LEADS_INBOUND_DOMAIN, brevoCount: (since: number, now: number) => brevoInboundCount(env.BREVO_API_KEY!, env.LEADS_INBOUND_DOMAIN!, since, now) }
        : undefined;
      return new Response(JSON.stringify(await leadsHealth(env.DB, Date.now(), reconcile), null, 2), {
        headers: { 'Content-Type': 'application/json' },
      });
    }
    return new Response('Not found', { status: 404 });
  },

  // Hourly: re-send every unread-lead notification that never went out.
  async scheduled(_c: ScheduledController, env: Env): Promise<void> {
    await retryPendingNotifications(env, notifyUnreadLead(env));
  },
};
