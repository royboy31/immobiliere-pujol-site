// Only fixed categories and public link destinations belong in Analytics.
export function contactSubject(value: unknown): string {
  const text = String(value || '');
  if (text.startsWith('Gestion locative')) return 'gestion_locative';
  if (text.startsWith('Location')) return 'location';
  if (text.startsWith('Vente/achat')) return 'vente_achat';
  if (text.startsWith('Client syndic')) return 'client_syndic';
  if (text.startsWith('Syndic')) return 'devis_syndic';
  return 'autre';
}

export function agendaDestination(href: string): string | null {
  try {
    const url = new URL(href);
    if (url.protocol !== 'https:') return null;
    if (url.hostname === 'calendar.app.google' && /^\/[A-Za-z0-9]+\/?$/.test(url.pathname)) return url.origin + url.pathname;
    if (url.hostname !== 'calendar.google.com') return null;
    if (!/^\/calendar\/(?:u\/\d+\/)?appointments\/schedules\/[^/]+\/?$/.test(url.pathname)) return null;
    return url.origin + url.pathname;
  } catch { return null; }
}

export function trackConversion(event: 'phone_click' | 'agenda_click' | 'guide_download' | 'contact_conseiller_submit', params: Record<string, string> = {}): void {
  try {
    // Preserve the site's existing default, but never override an explicit refusal.
    const consent = JSON.parse(localStorage.getItem('pujol-cookie-consent') || 'null');
    if (consent && !consent.analytics) return;
    const target = window as Window & { dataLayer?: Record<string, string>[] };
    target.dataLayer = target.dataLayer || [];
    // Reset optional values: GTM data-layer variables otherwise retain older events.
    target.dataLayer.push({ link_url: '', section: '', guide: '', objet: '', ...params, event, page_path: location.pathname });
  } catch { /* Analytics must never interrupt a visitor action. */ }
}

export function installConversionClicks(): void {
  document.addEventListener('click', (event) => {
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement)) return;
    const href = link.getAttribute('href') || '';
    const agenda = agendaDestination(link.href);
    const name = /^tel:[+\d\s().-]+$/i.test(href) ? 'phone_click' : agenda ? 'agenda_click' : null;
    if (!name) return;
    const section = link.closest('section[id], header, footer');
    trackConversion(name, {
      link_url: agenda || href.replace(/\s/g, ''),
      section: section?.id || section?.tagName.toLowerCase() || 'content',
    });
  });
}
