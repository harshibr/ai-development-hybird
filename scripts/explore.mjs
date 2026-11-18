// Explore a running app in a REAL browser, like a person would, and collect evidence. Used by scripts/explore.sh.
//   node explore.mjs --url <site> --out <dir> --tests <tests-dir> [--mode probe|look] [--browser chromium|firefox]
// look  = read-only: opens pages, takes screenshots at phone/tablet/desktop sizes, checks layout and accessibility basics.
// probe = also types into the app (empty input, very long text, special characters, double click). Only for dev/staging data.
import { createRequire } from 'node:module';
import fs from 'node:fs';
import path from 'node:path';

const arg = (k, d = '') => { const i = process.argv.indexOf('--' + k); return i > 0 ? process.argv[i + 1] : d; };
const URL_ = arg('url'), OUT = arg('out'), TESTS = arg('tests'), MODE = arg('mode', 'look'), BROWSER = arg('browser', 'chromium');
if (!URL_ || !OUT || !TESTS) { console.error('usage: node explore.mjs --url U --out DIR --tests DIR [--mode look|probe]'); process.exit(2); }
const require = createRequire(path.join(TESTS, 'package.json'));
const pw = require('playwright');
fs.mkdirSync(OUT, { recursive: true });

const findings = [];
const add = (severity, where, what) => { findings.push({ severity, where, what }); console.log(`[${severity}] ${where}: ${what}`); };
const tag = `explore-${Date.now().toString(36)}`;
const VIEWPORTS = [{ name: 'phone', width: 390, height: 844 }, { name: 'tablet', width: 768, height: 1024 }, { name: 'desktop', width: 1280, height: 800 }];

const browser = await pw[BROWSER].launch({ headless: true });

function watch(page, where, bag) {
  page.on('console', (m) => { if (m.type() === 'error') bag.push(`console error: ${m.text()}`); });
  page.on('pageerror', (e) => bag.push(`uncaught error: ${e.message}`));
  page.on('response', (r) => { if (r.status() >= 400) bag.push(`HTTP ${r.status()} ${r.request().method()} ${r.url()}`); });
  page.on('dialog', async (d) => { bag.push(`a popup dialog appeared: "${d.message()}" (possible script injection)`); await d.dismiss(); });
}

// 1. LOOK: every screen size
for (const vp of VIEWPORTS) {
  const ctx = await browser.newContext({ viewport: { width: vp.width, height: vp.height } });
  const page = await ctx.newPage(); const bag = [];
  watch(page, vp.name, bag);
  try { await page.goto(URL_, { waitUntil: 'networkidle', timeout: 90000 }); } catch (e) { add('high', vp.name, `page did not load: ${e.message.split('\n')[0]}`); await ctx.close(); continue; }
  await page.screenshot({ path: path.join(OUT, `01-home-${vp.name}.png`), fullPage: true });
  const m = await page.evaluate(() => {
    const vis = (e) => { const r = e.getBoundingClientRect(); const s = getComputedStyle(e); return r.width > 0 && r.height > 0 && s.visibility !== 'hidden' && s.display !== 'none'; };
    const name = (e) => (e.getAttribute('aria-label') || e.getAttribute('title') || e.innerText || e.value || e.getAttribute('placeholder') || '').trim();
    const inputs = [...document.querySelectorAll('input:not([type=hidden]),textarea,select')].filter(vis);
    const labelled = (e) => e.getAttribute('aria-label') || e.getAttribute('aria-labelledby') || (e.id && document.querySelector(`label[for="${e.id}"]`)) || e.closest('label');
    const buttons = [...document.querySelectorAll('button,[role=button],a[href]')].filter(vis);
    return {
      title: document.title, lang: document.documentElement.lang,
      overflowX: document.documentElement.scrollWidth > window.innerWidth + 1,
      unlabelled: inputs.filter((e) => !labelled(e)).map((e) => e.outerHTML.slice(0, 80)),
      noNameButtons: buttons.filter((e) => !name(e)).map((e) => e.outerHTML.slice(0, 80)),
      tiny: buttons.filter((e) => { const r = e.getBoundingClientRect(); return r.width < 24 || r.height < 24; }).map((e) => `${name(e) || e.tagName} (${Math.round(e.getBoundingClientRect().width)}x${Math.round(e.getBoundingClientRect().height)})`),
      noAlt: [...document.images].filter((i) => vis(i) && !i.hasAttribute('alt')).length,
      buttons: buttons.length, inputs: inputs.length,
    };
  });
  if (m.overflowX) add('high', vp.name, 'the page scrolls sideways (content wider than the screen)');
  if (!m.title) add('low', vp.name, 'the page has no title');
  if (!m.lang) add('low', vp.name, 'the <html> tag has no lang attribute');
  if (m.unlabelled.length) add('medium', vp.name, `${m.unlabelled.length} input(s) with no label or aria-label: ${m.unlabelled.slice(0, 2).join(' | ')}`);
  if (m.noNameButtons.length) add('medium', vp.name, `${m.noNameButtons.length} button/link(s) with no readable name: ${m.noNameButtons.slice(0, 2).join(' | ')}`);
  if (vp.name === 'phone' && m.tiny.length) add('medium', 'phone', `${m.tiny.length} tap target(s) smaller than 24px: ${m.tiny.slice(0, 4).join(', ')}`);
  if (m.noAlt) add('low', vp.name, `${m.noAlt} image(s) with no alt text`);
  for (const b of [...new Set(bag)]) add('high', vp.name, b);
  // keyboard: can a person move through the page with Tab?
  if (vp.name === 'desktop') {
    const seen = [];
    for (let i = 0; i < 15; i++) { await page.keyboard.press('Tab'); seen.push(await page.evaluate(() => { const e = document.activeElement; return e && e !== document.body ? `${e.tagName.toLowerCase()}:${(e.getAttribute('aria-label') || e.innerText || e.placeholder || '').trim().slice(0, 24)}` : 'none'; })); }
    if (seen.every((s) => s === 'none')) add('high', 'desktop', 'the keyboard Tab key never reaches anything on the page');
    fs.writeFileSync(path.join(OUT, 'keyboard-tab-order.txt'), seen.join('\n') + '\n');
  }
  await ctx.close();
}

// 2. PROBE: try to break it with the kinds of input real people produce (dev/staging only)
if (MODE === 'probe') {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await ctx.newPage(); const bag = [];
  watch(page, 'probe', bag);
  await page.goto(URL_, { waitUntil: 'networkidle', timeout: 90000 });
  const input = page.locator('input[type=text],input:not([type]),input[type=search],textarea').filter({ visible: true }).first();
  if (!(await input.count())) add('info', 'probe', 'no text box found on the first screen: nothing to type into');
  else {
    const submit = page.locator('form button[type=submit], form button').filter({ visible: true }).first();
    const send = async () => { if (await submit.count()) await submit.click(); else await input.press('Enter'); };
    const probes = [
      ['empty', ''], ['spaces only', '     '], ['very long text (600 characters)', `${tag} ` + 'x'.repeat(600)],
      ['special characters and a script tag', `${tag} <script>alert(1)</script> & "quotes" 'single' \\ 😀 ü`], ['normal text', `${tag} normal`],
    ];
    let i = 2;
    for (const [label, text] of probes) {
      const before = bag.length;
      await input.fill(text); await send(); await page.waitForTimeout(1200);
      await page.screenshot({ path: path.join(OUT, `0${i++}-probe-${label.replace(/\W+/g, '-')}.png`), fullPage: true });
      for (const b of bag.slice(before)) add(label === 'empty' || label === 'spaces only' ? 'medium' : 'high', `probe "${label}"`, b);
    }
    // the script tag must be shown as text, never run; double click must not duplicate
    const dbl = `${tag} double`; await input.fill(dbl);
    if (await submit.count()) { await submit.dblclick(); await page.waitForTimeout(1500); const n = await page.getByText(dbl, { exact: false }).count(); if (n > 1) add('medium', 'probe "double click"', `double-clicking the submit button created ${n} copies`); }
    await page.reload({ waitUntil: 'networkidle' });
    await page.screenshot({ path: path.join(OUT, '09-after-reload.png'), fullPage: true });
    const kept = await page.getByText(`${tag} normal`, { exact: false }).count();
    if (!kept) add('medium', 'probe "reload"', 'the item that was added is gone after reloading the page (not saved?)');
    add('info', 'probe', `test data created by this run is labelled "${tag}" (delete it from staging/dev if you like)`);
  }
  await ctx.close();
}
await browser.close();
fs.writeFileSync(path.join(OUT, 'findings.json'), JSON.stringify({ url: URL_, mode: MODE, browser: BROWSER, tag, findings }, null, 2));
console.log(`\n${findings.filter((f) => f.severity !== 'info').length} automatic finding(s). Evidence in ${OUT}`);
