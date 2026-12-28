// Check the app in headless Firefox over WebDriver BiDi.
// Usage: node test/firefox.js <out dir> <file.pst>...
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const [outDir, ...files] = process.argv.slice(2);
const firefox = process.env.FIREFOX || 'C:/Program Files/Mozilla Firefox/firefox.exe';
const port = 9000 + (process.pid % 400);
const profile = mkdtempSync(join(tmpdir(), 'pst-firefox-'));
mkdirSync(outDir, { recursive: true });
// Automation normally relaxes the rules for file:// pages. Keep what users get.
writeFileSync(join(profile, 'user.js'), 'user_pref("remote.prefs.recommended", false);\nuser_pref("security.fileuri.strict_origin_policy", true);\nuser_pref("dom.file.createInChild", true);\nuser_pref("browser.shell.checkDefaultBrowser", false);\nuser_pref("datareporting.policy.dataSubmissionEnabled", false);\nuser_pref("app.update.disabledForTesting", true);\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 12000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(100)) { const v = await fn(); if (v) return v; }
  throw new Error(`Timed out waiting for ${what}`);
};
const server = spawn(process.execPath, [fileURLToPath(new URL('serve.js', import.meta.url))], { env: { ...process.env, PORT: port }, stdio: 'ignore' });
const browser = spawn(firefox, ['--headless', '--no-remote', '--profile', profile, '--remote-debugging-port', String(port + 500)], { stdio: 'ignore' });
let failed = 0;
const logs = [];
const expect = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail === '' ? '' : `: ${detail}`}`); if (!ok) failed++; };
let ws;
try {
  ws = await until('Firefox', () => new Promise((r) => {
    const w = new WebSocket(`ws://127.0.0.1:${port + 500}/session`);
    w.onopen = () => r(w);
    w.onerror = () => r(null);
  }), 25000);
  let id = 0;
  const waiting = new Map();
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); if (!w) return; m.type === 'error' ? w[1](new Error(m.message)) : w[0](m.result); } else if (m.method === 'log.entryAdded' && m.params.level === 'error') logs.push(m.params.text);
  };
  const send = (method, params = {}) => new Promise((ok, no) => { waiting.set(++id, [ok, no]); ws.send(JSON.stringify({ id, method, params })); });
  await send('session.new', { capabilities: {} });
  await send('session.subscribe', { events: ['log.entryAdded'] });
  const { contexts: [{ context }] } = await send('browsingContext.getTree');
  const go = (url) => send('browsingContext.navigate', { context, url, wait: 'complete' });
  const raw = async (expression) => {
    const r = await send('script.evaluate', { expression, target: { context }, awaitPromise: true });
    if (r.type === 'exception') throw new Error(r.exceptionDetails.text);
    return r.result;
  };
  const js = async (e) => JSON.parse((await raw(`(async () => JSON.stringify((await (${e})) ?? null))()`)).value);
  const text = (s) => js(`document.querySelector(${JSON.stringify(s)})?.textContent ?? ''`);
  const shot = async (n) => writeFileSync(join(outDir, `${n}.png`), Buffer.from((await send('browsingContext.captureScreenshot', { context })).data, 'base64'));

  await go(pathToFileURL(fileURLToPath(new URL('../index.html', import.meta.url))).href);
  await sleep(1800);
  expect('opened from disk, it explains what to do', await js("(() => { const s = document.querySelector('#not-started'); return !!s && getComputedStyle(s).visibility === 'visible' && s.offsetHeight > 0; })()"));
  await shot('from-disk');
  console.log(`     Firefox said: ${logs.slice(0, 2).join(' | ')}`);

  logs.length = 0;
  await go(`http://127.0.0.1:${port}/`);
  await until('the app', () => js("!!document.querySelector('#list .spacer')"));
  expect('served, the message is gone', await js("!document.querySelector('#not-started')"));
  await js("(() => { window.picked = 0; const p = document.querySelector('#picker'); p.click = () => { window.picked++; }; document.querySelector('#open-big').click(); delete p.click; })()");
  expect('Choose files opens the picker', (await js('window.picked')) === 1);
  const { sharedId } = await raw("document.querySelector('#picker')");
  await send('input.setFiles', { context, element: { sharedId }, files: files.map((f) => resolve(f)) });
  await until('folders', () => js(`document.querySelectorAll('.tree').length === ${files.length}`));
  expect('opened files', true, await js("[...document.querySelectorAll('.file-head h2')].map(h => h.textContent).join(', ')"));

  await js("[...document.querySelectorAll('.folder')].find(b => b.querySelector('.n')).click()");
  await until('rows', () => js("!!document.querySelector('.row .from')"));
  await js("document.querySelector('.row').click()");
  await until('a message', () => js("!!document.querySelector('.body')?.firstChild"));
  expect('read a message', true, await text('.msg-head h2'));
  await js("(() => { document.querySelector('#query').value = 'has:attachment'; document.querySelector('#search').requestSubmit(); })()");
  await until('search', async () => /newest first|No matches/.test(await text('#list-status')));
  expect('search', /^\d+ matches/.test(await text('#list-status')), await text('#list-status'));
  // Catch the saved file at the point the download starts.
  await js("(() => { window.saved = null; const make = URL.createObjectURL; URL.createObjectURL = (b) => { window.saved = b; return make.call(URL, b); }; HTMLAnchorElement.prototype.click = function () { window.savedName = this.download; }; })()");
  await js("document.querySelector('#export').click()");
  await until('the export', () => js('!!window.savedName'));
  const entries = await js("window.saved.text().then(t => (t.match(/^From MAILER-DAEMON /gm) || []).length)");
  expect('export through on-disk storage', entries === parseInt(await text('#list-status'), 10), `${entries} messages, ${await js('window.savedName')}`);
  await js("document.querySelector('.row').click()");
  await sleep(600);
  await shot('app');
  const errors = logs.filter((l) => !/Content-Security-Policy/i.test(l));
  expect('no page errors', !errors.length, errors.slice(0, 3).join(' | '));
} catch (err) {
  console.log(`FAIL ${err.message} | ${logs.slice(0, 5).join(' | ')}`);
  failed++;
} finally {
  if (ws) { try { ws.send(JSON.stringify({ id: 99999, method: 'browser.close', params: {} })); } catch { /* already closed */ } await sleep(800); }
  browser.kill();
  server.kill();
  await sleep(400);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* still locked */ }
}
process.exit(failed ? 1 : 0);
