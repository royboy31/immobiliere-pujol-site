import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import puppeteer from 'puppeteer';

const source = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const js = text => ts.transpileModule(text.replace(/^\s*import .*;$/gm, '').replace(/export /g, ''), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;

test('browser: nested link clicks, consent refusal, guide failure/success and contact success', async () => {
  const browser = await puppeteer.launch({ headless: true });
  try {
    const page = await browser.newPage();
    await page.setRequestInterception(true);
    page.on('request', request => request.respond({ status: 200, contentType: 'text/html', body: '<html><body></body></html>' }));
    await page.goto('https://tracking-test.invalid/');
    await page.setContent(`<section id="gestion"><a href="tel:0491373839"><span id="phone">Appeler</span></a><a id="agenda" href="https://calendar.google.com/calendar/appointments/schedules/test?email=private@example.com">Agenda</a></section>`);
    await page.addScriptTag({ content: js(source('src/lib/conversion-tracking.ts')) + '\ninstallConversionClicks(); document.addEventListener("click", e => e.preventDefault());' });
    await page.click('#phone');
    await page.click('#agenda');
    let events = await page.evaluate(() => window.dataLayer);
    assert.deepEqual(events.map(e => e.event), ['phone_click', 'agenda_click']);
    assert.equal(events[0].section, 'gestion');
    assert.equal(events[1].link_url.includes('?'), false);
    await page.evaluate(() => localStorage.setItem('pujol-cookie-consent', '{"analytics":false}'));
    await page.click('#phone');
    assert.equal(await page.evaluate(() => window.dataLayer.length), 2);
    await page.evaluate(() => localStorage.setItem('pujol-cookie-consent', '{"analytics":true}'));
    await page.setContent(`<form data-guide-form action="/guide"><input name="guide" value="bailleur"><input name="prenom" value="Test"><input name="nom" value="Test"><input type="email" name="email" value="test@example.com"><input type="checkbox" name="consent" checked><button type="submit">Recevoir</button><p class="prop-guidedl__msg"></p></form>`);
    await page.evaluate(() => { window.response = { ok: false, json: async () => ({ ok: false }) }; window.fetch = async () => window.response; });
    const guideScript = source('src/components/lp/GuideDownload.astro').match(/<script>([\s\S]*?)<\/script>/)[1];
    await page.addScriptTag({ content: js(guideScript) });
    await page.click('button');
    await page.waitForFunction(() => !document.querySelector('button').disabled);
    assert.equal(await page.evaluate(() => window.dataLayer.filter(e => e.event === 'guide_download').length), 0);
    await page.evaluate(() => { window.response = { ok: true, json: async () => ({ ok: true }) }; });
    await page.click('button');
    await page.waitForFunction(() => document.querySelector('input[name=email]').disabled);
    events = await page.evaluate(() => window.dataLayer);
    assert.equal(events.filter(e => e.event === 'guide_download').length, 1);
    assert.equal(events.filter(e => e.event === 'guide_request').length, 1);
    assert.equal(JSON.stringify(events).includes('test@example.com'), false);
    await page.setContent(`<form data-ajax-form action="/contact"><select name="input_10"><option>Gestion locative : demande</option></select><button type="submit" class="svc-form__submit">Envoyer</button></form>`);
    const contactScript = source('src/pages/contact-immobiliere-pujol.astro').match(/<script>([\s\S]*?)<\/script>/)[1];
    await page.addScriptTag({ content: js(contactScript) });
    await page.click('button');
    await page.waitForSelector('.svc-form__success');
    events = await page.evaluate(() => window.dataLayer);
    assert.equal(events.filter(e => e.event === 'contact_conseiller_submit').length, 1);
    assert.equal(events.filter(e => e.event === 'form_submit').length, 1);
    assert.equal(events.find(e => e.event === 'contact_conseiller_submit').objet, 'gestion_locative');
  } finally { await browser.close(); }
});
