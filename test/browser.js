// Drive the real app in headless Chrome over the DevTools protocol.
// `folders` times the largest folders, now and after a reload. It prints no names or mail.
// Usage: node test/browser.js <scale|ui|folders> <out dir> <file.pst>...
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, existsSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

const [scenario, outDir, ...files] = process.argv.slice(2);
const chrome = process.env.CHROME || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const port = 8200 + (process.pid % 700);
const profile = mkdtempSync(join(tmpdir(), 'pst-chrome-'));
mkdirSync(outDir, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (what, fn, ms = 15000) => {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(50)) { const v = await fn(); if (v) return v; }
  throw new Error(`Timed out waiting for ${what}`);
};

const server = spawn(process.execPath, [new URL('serve.js', import.meta.url).pathname.replace(/^\/(\w:)/, '$1')], { env: { ...process.env, PORT: port }, stdio: 'ignore' });
const browser = spawn(chrome, ['--headless=new', '--remote-debugging-port=0', `--user-data-dir=${profile}`, '--no-first-run', '--window-size=1360,850', 'about:blank'], { stdio: 'ignore' });
let monitor, diagnose;
const failures = [];
const expect = (what, ok, detail = '') => { console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail === '' ? '' : `: ${detail}`}`); if (!ok) failures.push(what); };

try {
  const portFile = join(profile, 'DevToolsActivePort');
  await until('Chrome', () => existsSync(portFile) && readFileSync(portFile, 'utf8').includes('\n'));
  const [debugPort, path] = readFileSync(portFile, 'utf8').split('\n');
  const ws = new WebSocket(`ws://127.0.0.1:${debugPort}${path.trim()}`);
  await new Promise((r) => { ws.onopen = r; });
  let id = 0;
  const waiting = new Map();
  const workers = [];
  const logs = [];
  ws.onmessage = ({ data }) => {
    const m = JSON.parse(data);
    if (m.id) { const w = waiting.get(m.id); waiting.delete(m.id); m.error ? w[1](new Error(m.error.message)) : w[0](m.result); return; }
    if (m.method === 'Target.attachedToTarget' && m.params.targetInfo.type === 'worker') workers.push(m.params.sessionId);
    if (m.method === 'Runtime.exceptionThrown') logs.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
    if (m.method === 'Log.entryAdded' && m.params.entry.level === 'error' && !/^Loading the (font|image|stylesheet) .* violates/.test(m.params.entry.text)) logs.push(m.params.entry.text);
  };
  const send = (method, params = {}, sessionId) => new Promise((ok, no) => { waiting.set(++id, [ok, no]); ws.send(JSON.stringify({ id, method, params, sessionId })); });
  const { targetId } = await send('Target.createTarget', { url: 'about:blank' });
  const { sessionId } = await send('Target.attachToTarget', { targetId, flatten: true });
  const page = (method, params) => send(method, params, sessionId);
  await page('Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: false, flatten: true });
  for (const d of ['Page', 'Runtime', 'DOM', 'Log']) await page(`${d}.enable`);
  await send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: resolve(outDir) });
  const js = async (expression, session = sessionId) => {
    const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, session);
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
    return r.result.value;
  };
  const shot = async (name) => writeFileSync(join(outDir, `${name}.png`), Buffer.from((await page('Page.captureScreenshot', { format: 'png' })).data, 'base64'));
  diagnose = async () => console.log(`     toast: ${await text("#toast")}; status: ${await text("#list-status")}; logs: ${logs.slice(0, 5).join(" | ")}`);
  const text = (sel) => js(`document.querySelector(${JSON.stringify(sel)})?.textContent ?? ''`);
  const clickFolder = (name, nth = 0) => js(`[...document.querySelectorAll('.folder')].filter(b => b.firstChild.textContent === ${JSON.stringify(name)})[${nth}].click()`);
  const listed = () => until('the message list', async () => /message|empty/.test(await text('#list-status')) && !/Loading/.test(await text('#list-status')) && js("!!document.querySelector('.row .from') || document.querySelector('#list-status').textContent.includes('empty')"));
  const timed = async (fn) => { const t = performance.now(); await fn(); return Math.round(performance.now() - t); };

  // Private memory of every Chrome process in this profile, sampled twice a second.
  const samples = [];
  let phase = 'start';
  if (scenario === 'scale') {
    const { processInfo } = await send('SystemInfo.getProcessInfo');
    const root = processInfo.find((p) => p.type === 'browser').id;
    monitor = spawn('pwsh', ['-NoProfile', '-Command', `while ($true) { $p = @(${root}) + @(Get-CimInstance Win32_Process -Filter "ParentProcessId=${root}" | ForEach-Object ProcessId); $g = Get-Process -Id $p -ErrorAction SilentlyContinue; [Console]::Out.WriteLine((($g | Measure-Object PrivateMemorySize64 -Sum).Sum).ToString() + ' ' + (($g | Measure-Object PrivateMemorySize64 -Maximum).Maximum).ToString()); Start-Sleep -Milliseconds 250 }`], { stdio: ['ignore', 'pipe', 'ignore'] });
    monitor.stdout.on('data', (d) => { for (const l of String(d).trim().split(/\r?\n/)) { const [total, max] = l.split(' ').map(Number); if (total) samples.push({ phase, total, max }); } });
    await until('memory samples', () => samples.length > 1);
  }

  await page('Page.navigate', { url: `http://127.0.0.1:${port}/` });
  await until('the page', () => js("document.readyState === 'complete' && !!document.querySelector('#list .spacer')"));
  if (scenario === 'ui') await shot('1-welcome');
  const { root } = await page('DOM.getDocument');
  const { nodeId } = await page('DOM.querySelector', { nodeId: root.nodeId, selector: '#picker' });
  if (scenario === 'scale') await sleep(1200);

  phase = 'open';
  const openMs = await timed(async () => {
    await page('DOM.setFileInputFiles', { nodeId, files: files.map((f) => resolve(f)) });
    await until('folders', async () => (await js("document.querySelectorAll('.tree').length")) === files.length);
  });
  expect(`opened ${files.length} files at once`, true, `${openMs} ms`);

  if (scenario === 'scale') {
    phase = 'list';
    expect('listed 60,000 messages by date', true, `${await timed(async () => { await clickFolder('Inbox'); await listed(); })} ms`);
    expect('count', (await text('#list-status')) === '60,000 messages', await text('#list-status'));
    expect('newest first', (await text('.row .subject')).endsWith(' 60000'), await text('.row .subject'));
    phase = 'scroll';
    for (let i = 1; i <= 40; i++) { await js(`document.querySelector('#list').scrollTop = document.querySelector('#list').scrollHeight * ${i / 40}`); await sleep(40); }
    await until('the last row', () => js("[...document.querySelectorAll('.row .subject')].some(s => / 1$/.test(s.textContent))"));
    expect('scrolled to the oldest message', true, `${await js("document.querySelectorAll('.row').length")} rows in the page`);
    phase = 'attachment';
    await js("[...document.querySelectorAll('.row')].find(r => / 1$/.test(r.querySelector('.subject').textContent)).click()");
    await until('the attachment', () => js("!!document.querySelector('.files button')"));
    const saved = join(outDir, 'attachment-1.bin');
    const ms = await timed(async () => { await js("document.querySelector('.files button').click()"); await until('the download', () => existsSync(saved), 70000); });
    expect('saved a 2.2 GB attachment', statSync(saved).size === 2200 * 1048576, `${ms} ms`);
    phase = 'search';
    await js("document.querySelector('#query').value = 'MSG000777'; document.querySelector('#search').requestSubmit()");
    const searchMs = await timed(() => until('search', async () => /newest first|No matches/.test(await text('#list-status')), 60000));
    expect('searched the text of every message', (await text('#list-status')).startsWith('1 match'), `${searchMs} ms, ${await text('#list-status')}`);
    await sleep(600);
    const peak = (list, key) => Math.round(Math.max(...list.map((s) => s[key])) / 1048576);
    const base = Math.round(Math.min(...samples.filter((s) => s.phase === 'start').slice(-3).map((s) => s.total)) / 1048576);
    for (const p of ['start', 'open', 'list', 'scroll', 'attachment', 'search']) {
      const list = samples.filter((s) => s.phase === p);
      if (list.length) console.log(`     memory, ${p}: all Chrome ${peak(list, 'total')} MB, largest process ${peak(list, 'max')} MB (${list.length} samples)`);
    }
    const worst = peak(samples, 'total');
    expect('memory stayed far below file size', worst - base < 1200, `${base} MB idle, ${worst} MB peak`);
    for (const w of workers) { const h = await send('Runtime.getHeapUsage', {}, w); console.log(`     worker heap: ${Math.round(h.usedSize / 1048576)} MB, buffers ${Math.round((h.backingStorageSize || 0) / 1048576)} MB`); }
  } else if (scenario === 'folders') {
    const pick = `(() => { const files = [...document.querySelectorAll('.file')]; return files.flatMap((f, k) => [...f.querySelectorAll('.folder')].map((b, i) => [k, i, Number((b.querySelector('.n')?.textContent || '0').replace(/\\D/g, ''))]).sort((a, b) => b[2] - a[2]).slice(0, 2)); })()`;
    const targets = (await js(pick)).filter((t) => t[2]);
    const visit = async ([k, i, n], label) => {
      const t0 = performance.now();
      const since = () => Math.round(performance.now() - t0);
      await js(`document.querySelectorAll('.file')[${k}].querySelectorAll('.folder')[${i}].click()`);
      const rows = () => js("!!document.querySelector('.row .from')");
      await until('first rows', rows, 60000);
      const first = since();
      await until('the full list', async () => /^[\d,]+ messages?$/.test(await text('#list-status')) && rows(), 60000);
      console.log(`     ${label}, file ${k + 1}, ${n} messages: first rows ${first} ms, whole list ${since()} ms`);
      return first;
    };
    for (const t of targets) { await visit(t, 'first visit'); await sleep(300); }
    // Jump to the middle, where nothing has been read yet.
    await js("(() => { const l = document.querySelector('#list'); l.scrollTop = l.scrollHeight / 2; })()");
    console.log(`     jump to the middle: ${await timed(() => until('rows', () => js("(() => { const r = [...document.querySelectorAll('.row')]; return r.length && r.every(x => x.querySelector('.from')); })()")))} ms`);
    const wait = Number(process.env.PREPARE_MS || 15000);
    await sleep(wait);
    console.log(`     ${await text('#cache-text')} (after ${wait} ms more)`);
    await page('Page.navigate', { url: `http://127.0.0.1:${port}/?again` });
    await until('the page', () => js("location.search === '?again' && !!document.querySelector('#list .spacer')"));
    const again = await page('DOM.getDocument');
    const input = await page('DOM.querySelector', { nodeId: again.root.nodeId, selector: '#picker' });
    await page('DOM.setFileInputFiles', { nodeId: input.nodeId, files: files.map((f) => resolve(f)) });
    await until('folders', async () => (await js("document.querySelectorAll('.tree').length")) === files.length);
    const later = [];
    for (const t of targets) later.push(await visit(t, 'after a reload'));
    expect('folders open at once after a reload', later.every((ms) => ms < 1500), later.join(', '));
    await js("document.querySelector('#forget').click()");
    await until('the saved lists to go', async () => js("navigator.storage.getDirectory().then(async (d) => { for await (const n of d.keys()) if (n === 'pst-viewer-cache') return false; return true; })"));
    expect('saved lists can be deleted', true);
  } else {
    // Security policy, checked by trying to break it.
    const probe = `fetch('http://127.0.0.1:${port}/README.md').then(() => 'allowed', () => 'blocked')`;
    expect('page network requests', (await js(probe)) === 'blocked');
    expect('worker network requests', workers.length === files.length && (await Promise.all(workers.map((w) => js(probe, w)))).every((r) => r === 'blocked'), `${workers.length} workers`);
    logs.length = 0;

    const folders = await js("[...document.querySelectorAll('.folder')].map((b, i) => [i, b.firstChild.textContent, Number(b.querySelector('.n')?.textContent || 0)]).filter(f => f[2])");
    let opened = 0, htmlSeen = 0, unreadable = 0, shotHtml = false;
    for (const [i, name] of folders.slice(0, 14)) {
      await js(`document.querySelectorAll('.folder')[${i}].click()`);
      await listed();
      const rows = Math.min(6, await js("document.querySelectorAll('.row').length"));
      for (let r = 0; r < rows; r++) {
        await js(`document.querySelector('#row-${r}').click()`);
        await until(`message ${r} in ${name}`, () => js("!/^Loading/.test(document.querySelector('#message').textContent) && (!!document.querySelector('.body')?.firstChild || !!document.querySelector('.hint'))"));
        opened++;
        if (await js("!!document.querySelector('#message .hint')")) unreadable++;
        if (await js("!!document.querySelector('.body iframe')")) {
          htmlSeen++;
          if (!shotHtml && (await js("document.querySelectorAll('.files li').length"))) { shotHtml = true; await sleep(300); await shot('2-html-message'); }
        }
      }
    }
    expect('opened messages across folders', opened > 20 && !unreadable, `${opened} opened, ${htmlSeen} HTML, ${unreadable} unreadable`);

    // A hostile email, through the same code path.
    const hostile = await js(`(async () => {
      const { cleanHtml, mountMail } = await import('./src/mailframe.js');
      const src = '<html><head><meta http-equiv="refresh" content="0;url=http://127.0.0.1:${port}/x"><link rel="dns-prefetch" href="//evil.test"></head><body onload="top.hacked=1"><script>top.hacked=1</scr' + 'ipt><img src="http://evil.test/p.gif" onerror="top.hacked=1"><img src=x onerror="top.hacked=1"><svg onload="top.hacked=1"></svg><a href="javascript:top.hacked=1">a</a><a id="phish" href="https://evil.test/login">Your bank</a><div style="background:url(http://evil.test/b.gif)">x</div></body></html>';
      const { html, blocked } = cleanHtml(src, new Map());
      const host = document.createElement('div'); document.body.append(host);
      const links = []; mountMail(host, html, (u) => links.push(u));
      const f = host.firstChild; await new Promise((r) => f.addEventListener('load', r));
      f.contentDocument.querySelectorAll('a').forEach((a) => a.click());
      await new Promise((r) => setTimeout(r, 500));
      const res = { hacked: !!window.hacked, blocked, links, where: f.contentWindow.location.href, left: /onerror|<script|<svg|<link|refresh/.test(f.contentDocument.documentElement.outerHTML) };
      host.remove(); return res;
    })()`);
    expect('hostile email is inert', !hostile.hacked && !hostile.left && hostile.where === 'about:srcdoc' && hostile.links.length === 2 && hostile.blocked === 1, JSON.stringify(hostile));
    logs.length = 0; // the policy reports what it blocked above

    // Search across files, then export the results.
    await js("document.querySelector('#query').value = 'has:attachment'; document.querySelector('#search').requestSubmit()");
    await until('search', async () => /newest first|No matches/.test(await text('#list-status')));
    expect('search across files', /^\d+ matches/.test(await text('#list-status')), await text('#list-status'));
    await js("document.querySelector('#row-0').click()");
    await until('a result', () => js("!!document.querySelector('.body')?.firstChild"));
    await shot('3-search');
    await js("document.querySelector('#export').click()");
    const mbox = join(outDir, 'search results.mbox');
    await until('the export', () => existsSync(mbox));
    const count = (readFileSync(mbox, 'latin1').match(/^From MAILER-DAEMON /gm) || []).length;
    expect('export holds every result', count === parseInt(await text('#list-status'), 10), `${count} messages`);

    // Keyboard, sorting, encoding, closing.
    await clickFolder('Inbox');
    await listed();
    await js("document.querySelector('#list').focus()");
    for (const key of ['Home', 'ArrowDown', 'ArrowDown']) await page('Input.dispatchKeyEvent', { type: 'keyDown', key });
    expect('arrow keys move the selection', (await js("document.querySelector('[aria-selected=true]')?.id")) === 'row-2');
    await js("document.querySelector('#sort').value = 'subject:0'; document.querySelector('#sort').onchange()");
    await listed();
    expect('sorting by subject', await js("(() => { const s = [...document.querySelectorAll('.row')].sort((a, b) => a.dataset.index - b.dataset.index).map(r => r.querySelector('.subject').textContent); return s.every((x, i) => !i || new Intl.Collator(undefined, {sensitivity:'base',numeric:true}).compare(s[i-1].replace('(no subject)', ''), x.replace('(no subject)', '')) <= 0); })()"));
    if (await js("!!document.querySelector('.file-info select')")) {
      await js("(() => { const s = document.querySelector('.file-info select'); s.value = '932'; s.onchange(); })()");
      await until('re-reading in Japanese', () => js("[...document.querySelectorAll('.folder')].some(b => b.textContent.includes('\u9023\u7d61\u5148'))"));
      expect('text encoding can be changed', true);
    }
    await page('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: 'dark' }] });
    await clickFolder('Inbox');
    await listed();
    await js("document.querySelector('#row-1').click()");
    await sleep(400);
    await shot('4-dark');
    await page('Emulation.setEmulatedMedia', { features: [] });
    await page('Emulation.setDeviceMetricsOverride', { width: 390, height: 780, deviceScaleFactor: 1, mobile: true });
    await sleep(300);
    await shot('5-phone-message');
    await js("document.querySelector('#reader .back').click()");
    await sleep(200);
    await shot('6-phone-list');
    expect('no sideways scroll on a phone', await js('document.documentElement.scrollWidth <= 390'), await js('document.documentElement.scrollWidth'));
    await page('Emulation.clearDeviceMetricsOverride');
    await js("[...document.querySelectorAll('.file-head button')].forEach(b => b.click())");
    while (await js("!!document.querySelector('.file-head button')")) await js("document.querySelector('.file-head button').click()");
    expect('closing every file returns to the start', await js("document.body.classList.contains('empty')"));
  }
  expect('no page errors', !logs.length, logs.slice(0, 4).join(' | '));
} catch (err) {
  console.log(`FAIL ${err.message}`);
  await diagnose?.();
  failures.push(err.message);
} finally {
  monitor?.kill();
  browser.kill();
  server.kill();
  await sleep(500);
  try { rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); } catch { /* Chrome can hold a lock briefly */ }
}
process.exit(failures.length ? 1 : 0);
