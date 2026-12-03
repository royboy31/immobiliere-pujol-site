import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contactSubject, agendaDestination, trackConversion } from '../src/lib/conversion-tracking.ts';

test('only fixed subject categories are collected, never free text', () => {
  assert.equal(contactSubject('Gestion locative : demande'), 'gestion_locative');
  assert.equal(contactSubject('Location : demande'), 'location');
  assert.equal(contactSubject('Vente/achat : demande'), 'vente_achat');
  assert.equal(contactSubject('Client syndic : demande'), 'client_syndic');
  assert.equal(contactSubject('Syndic : demande'), 'devis_syndic');
  assert.equal(contactSubject('private@example.com'), 'autre');
  assert.equal(contactSubject(null), 'autre');
});

test('agenda matching is restricted to Google appointment pages and strips queries', () => {
  assert.equal(agendaDestination('https://calendar.app.google/AQNCAq3LfwSz3Zux9?email=private@example.com'), 'https://calendar.app.google/AQNCAq3LfwSz3Zux9');
  assert.equal(agendaDestination('https://calendar.app.google.evil.test/abc'), null);
  assert.equal(agendaDestination('https://calendar.google.com/calendar/appointments/schedules/abc?email=private@example.com'), 'https://calendar.google.com/calendar/appointments/schedules/abc');
  assert.equal(agendaDestination('https://calendar.google.com/calendar/u/0/appointments/schedules/abc'), 'https://calendar.google.com/calendar/u/0/appointments/schedules/abc');
  for (const href of ['javascript:alert(1)', 'https://calendar.google.com.evil.test/calendar/appointments/schedules/x', 'https://calendar.google.com/calendar/', 'http://calendar.google.com/calendar/appointments/schedules/x']) assert.equal(agendaDestination(href), null);
});

test('dataLayer receives one named event and pathname only; explicit refusal blocks it', () => {
  globalThis.window = {};
  globalThis.location = { pathname: '/contact/', search: '?email=private@example.com' };
  let choice = null;
  globalThis.localStorage = { getItem: () => choice };
  trackConversion('guide_download', { guide: 'guide-bailleur' });
  assert.deepEqual(window.dataLayer, [{ event: 'guide_download', guide: 'guide-bailleur', page_path: '/contact/', link_url: '', section: '', objet: '' }]);
  choice = '{"analytics":false}';
  trackConversion('phone_click', { link_url: 'tel:0491373839' });
  assert.equal(window.dataLayer.length, 1);
  choice = '{"analytics":true}';
  trackConversion('agenda_click');
  assert.equal(window.dataLayer.length, 2);
  choice = 'bad json';
  assert.doesNotThrow(() => trackConversion('agenda_click'));
  assert.equal(window.dataLayer.length, 2);
});

test('form events live only in HTTP and application success branches; old events retained', () => {
  for (const path of ['src/components/lp/GuideDownload.astro', 'src/components/lp/PropositionForm.astro', 'src/pages/contact-immobiliere-pujol.astro', 'src/pages/services/[slug].astro']) {
    const source = readFileSync(new URL('../' + path, import.meta.url), 'utf8');
    assert.match(source, /if \(res.ok && data.ok\) \{[\s\S]*?trackConversion\('/);
    assert.match(source, /event: '(?:form_submit|guide_request)'/);
    assert.doesNotMatch(source, /event: 'generate_lead'/);
  }
  const service = readFileSync(new URL('../src/pages/services/[slug].astro', import.meta.url), 'utf8');
  assert.match(service, /data-conversion-contact=\{contactExpert \? 'true' : undefined\}/);
  assert.match(service, /if \(form.dataset.conversionContact === 'true'\)/);
});
