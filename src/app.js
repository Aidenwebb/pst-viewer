import { forgetCache, pruneCache } from './cache.js';
import { PstClient } from './client.js';
import { VirtualList } from './list.js';
import { cleanHtml, mountMail } from './mailframe.js';
import { temporaryFolder } from './output.js';
import { parseQuery } from './pst/query.js';

const MAX_RESULTS = 5000;
const INLINE_IMAGE_LIMIT = 20 * 1024 * 1024;
const ENCODINGS = [
  [1252, 'Western European'], [1250, 'Central European'], [1251, 'Cyrillic'], [1253, 'Greek'], [1254, 'Turkish'],
  [1255, 'Hebrew'], [1256, 'Arabic'], [1257, 'Baltic'], [1258, 'Vietnamese'], [874, 'Thai'],
  [932, 'Japanese'], [936, 'Chinese, simplified'], [950, 'Chinese, traditional'], [949, 'Korean'],
];

const $ = (id) => document.getElementById(id);
const body = document.body;
const clients = [];
const temp = temporaryFolder();
let view = null; // what the list shows: { client, folder } or { results }
let shown = 0; // increments per message opened, so late replies are dropped
let job = null; // running search or export
let loading = []; // calls reading the folder on screen
let urls = []; // blob URLs used by the open message

// Small helpers

function el(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children.filter((c) => c !== null && c !== undefined && c !== ''));
  return node;
}
const number = new Intl.NumberFormat();
const plural = (n, word) => `${number.format(n)} ${word}${n === 1 ? '' : 's'}`;
const fullDate = new Intl.DateTimeFormat(undefined, { dateStyle: 'full', timeStyle: 'short' });
const dayDate = new Intl.DateTimeFormat(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
function bytes(n) {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let i = -1;
  do { n /= 1024; i++; } while (n >= 1024 && i < 3);
  return `${n < 10 ? n.toFixed(1) : Math.round(n)} ${units[i]}`;
}
let toastTimer;
function toast(text) {
  $('toast').textContent = text;
  $('toast').hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { $('toast').hidden = true; }, 8000);
}
const safeName = (s, fallback) => s.replace(/[\u0000-\u001f<>:"/\\|?*\u202a-\u202e\u2066-\u2069]+/g, ' ').trim().replace(/[. ]+$/, '').slice(0, 120) || fallback;
function save(blob, name, sources = [blob]) {
  const url = URL.createObjectURL(blob);
  el('a', { href: url, download: name }).click();
  // Long enough for the browser to copy a very large file into Downloads.
  setTimeout(() => { URL.revokeObjectURL(url); sources.forEach(temp.remove); }, 15 * 60_000);
}
const pane = (name) => { body.dataset.pane = name; };

// Files and folders

async function openFiles(files) {
  const wanted = [...files].filter((f) => /\.(pst|ost)$/i.test(f.name));
  if (files.length && !wanted.length) toast('Only .pst and .ost files can be opened here.');
  await Promise.all(wanted.map(async (file) => {
    if (clients.some((c) => c.name === file.name && c.file.size === file.size && c.file.lastModified === file.lastModified)) {
      toast(`${file.name} is already open.`);
      return;
    }
    const client = new PstClient(file, temp.dir);
    client.onEvent = (e) => { client.prepared = e; drawPreparing(); };
    clients.push(client);
    drawFiles();
    try {
      await client.open();
    } catch (err) {
      clients.splice(clients.indexOf(client), 1);
      client.close();
      toast(`${file.name}: ${err.message}`);
    }
    drawFiles();
  }));
}

const flatten = (folder) => folder.children.flatMap((f) => [f, ...flatten(f)]);

function drawFiles() {
  body.classList.toggle('empty', !clients.length);
  $('folders').replaceChildren(...clients.map((client) => {
    const head = el('div', { className: 'file-head' }, el('h2', { textContent: client.name }));
    if (!client.tree) return el('div', { className: 'file' }, head, el('p', { className: 'file-info', textContent: 'Reading folders\u2026' }));
    head.append(el('button', { type: 'button', textContent: 'Close', ariaLabel: `Close ${client.name}`, onclick: () => closeFile(client) }));
    const info = el('div', { className: 'file-info' }, `${bytes(client.size)}, ${client.format}`);
    if (client.ansi) info.append(encodingPicker(client));
    const branch = (folders, className = '') => el('ul', { className }, ...folders.map((f) => {
      const button = el('button', { type: 'button', className: 'folder', onclick: () => openFolder(client, f) },
        el('span', { textContent: f.name }), f.count ? el('span', { className: 'n', textContent: number.format(f.count) }) : null);
      button.ariaCurrent = String(view?.client === client && view.folder?.nid === f.nid);
      return el('li', {}, button, f.children.length ? branch(f.children) : null);
    }));
    return el('div', { className: 'file' }, head, info, branch(client.tree.children, 'tree'));
  }));
}

function encodingPicker(client) {
  const select = el('select', { ariaLabel: `Text encoding for ${client.name}`, title: 'Older files do not record their text encoding. Change this if names look garbled.' },
    ...ENCODINGS.map(([value, textContent]) => el('option', { value, textContent, selected: value === (client.codepage || 1252) })));
  select.onchange = async () => {
    try {
      await client.open(Number(select.value));
    } catch (err) {
      toast(err.message);
    }
    if (view?.client === client) clearView();
    drawFiles();
  };
  return select;
}

/** Progress of the background reading, and the way to undo it. */
function drawPreparing() {
  const all = clients.map((c) => c.prepared).filter(Boolean);
  const done = all.reduce((n, p) => n + p.done, 0), total = all.reduce((n, p) => n + p.total, 0);
  $('cache').hidden = !saved && !total;
  $('cache-text').textContent = done < total
    ? `Preparing folders so they open quickly: ${number.format(done)} of ${number.format(total)}.`
    : 'Folder lists are saved in this browser, so they open quickly next time.';
}
let saved = false;
$('forget').onclick = async () => {
  clients.forEach((c) => { c.call('forget').catch(() => {}); c.prepared = null; });
  try {
    await forgetCache();
    toast('Saved folder lists deleted.');
  } catch (err) {
    if (err.name !== 'NotFoundError') { toast(`The saved folder lists could not be deleted. Try again in a moment. ${err.message}`); return; }
  }
  saved = false;
  drawPreparing();
};

function closeFile(client) {
  if (job?.clients.has(client)) stopJob();
  clients.splice(clients.indexOf(client), 1);
  client.close();
  drawPreparing();
  if (view?.client === client) clearView();
  else if (view?.results) {
    const kept = view.results.filter((r) => r.client !== client);
    if (kept.length !== view.results.length) showResults(kept, view.title, `${plural(kept.length, 'match').replace(/chs$/, 'ches')} in the files still open`);
  }
  drawFiles();
}

function clearView() {
  stopLoading();
  view = null;
  list.reset(0, null);
  $('list-title').textContent = '';
  status('Choose a folder.');
  clearMessage('Choose a message to read it here.');
  toggleTools();
  pane('folders');
}

// Message list

const list = new VirtualList($('list'), {
  render(node, r) {
    node.classList.toggle('unread', r.unread);
    const info = [r.attach ? 'File' : '', view?.results ? r.folder : ''].filter(Boolean).join(', ');
    node.replaceChildren(
      el('span', { className: 'from', textContent: r.from || r.to || '(no sender)' }),
      el('span', { className: 'date', textContent: r.date === null ? '' : dayDate.format(r.date) }),
      el('span', { className: 'subject', textContent: r.subject || '(no subject)' }),
      el('span', { className: 'info', textContent: info, title: r.attach ? 'Has attachments' : '' }),
    );
  },
  onSelect: (r) => showMessage(r.client || view.client, { nid: r.nid }),
});

function status(text, action) {
  $('list-status').replaceChildren(text, ...(action ? [el('button', { type: 'button', textContent: action.label, onclick: action.run })] : []));
}
function toggleTools() {
  $('sort').hidden = !view?.folder;
  $('export').disabled = !!job || !list.count;
}

function stopLoading() {
  loading.forEach((c) => c.cancel());
  loading = [];
}

async function openFolder(client, folder) {
  stopJob();
  stopLoading();
  const mine = { client, folder };
  view = mine;
  list.reset(0, null);
  $('list-title').textContent = folder.name;
  status('Loading\u2026');
  clearMessage('Choose a message to read it here.');
  drawFiles();
  toggleTools();
  pane('list');
  const [sort, descending] = $('sort').value.split(':');
  try {
    const listing = client.call('list', { folder: folder.nid, count: folder.count, sort, descending: descending === '1' }, ({ preview }) => {
      if (view !== mine || !preview.length) return;
      list.reset(preview.length, async (start, end) => preview.slice(start, end));
      status(`Loading ${plural(folder.count, 'message')}. Recent ones are shown first.`);
    });
    loading.push(listing);
    const { count } = await listing;
    if (view !== mine) return;
    // Keep the place of someone already reading from the preview.
    const chosen = list.current()?.nid;
    const at = chosen === undefined ? -1 : await client.call('position', { nid: chosen });
    if (view !== mine) return;
    const { scrollTop } = $('list');
    list.reset(count, (start, end) => client.call('rows', { start, end }));
    list.restore(at, scrollTop);
    const rest = client.call('ready', { folder: folder.nid });
    rest.catch(() => {}); // rows are still read as they are scrolled to
    loading.push(rest);
    status(count ? plural(count, 'message') : 'This folder is empty.');
  } catch (err) {
    if (view === mine) status(`This folder could not be read. ${err.message}`);
  }
  toggleTools();
}

// Search

function stopJob() {
  job?.calls.forEach((c) => c.cancel());
  job = null;
}

function showResults(results, title, text) {
  view = { results, title };
  list.reset(results.length, async (start, end) => view.results.slice(start, end));
  $('list-title').textContent = title;
  status(text);
  toggleTools();
}

async function search(query) {
  try {
    parseQuery(query);
  } catch (err) {
    toast(err.message);
    return;
  }
  const here = $('scope').value === 'folder';
  if (here && !view?.folder) { toast('Choose a folder first, or search all open files.'); return; }
  const targets = here
    ? [{ client: view.client, folders: [view.folder] }]
    : clients.filter((c) => c.tree).map((client) => ({ client, folders: flatten(client.tree) }));
  stopJob();
  stopLoading();
  const results = [];
  const mine = { calls: [], clients: new Set(targets.map((t) => t.client)) };
  job = mine;
  showResults(results, `\u201c${query}\u201d`, 'Searching\u2026');
  clearMessage('Choose a result to read it here.');
  drawFiles();
  pane('list');

  const progress = targets.map(() => ({ scanned: 0, total: 0 }));
  const sum = (key) => progress.reduce((n, p) => n + p[key], 0);
  const matchText = () => `${number.format(results.length)} ${results.length === 1 ? 'match' : 'matches'}`;
  const update = () => {
    if (job !== mine) return;
    if (list.count !== results.length) list.grow(results.length);
    status(`${matchText()}, searched ${number.format(sum('scanned'))} of ${number.format(Math.max(sum('scanned'), sum('total')))}`, {
      label: 'Stop',
      run: () => { stopJob(); status(`${matchText()}. Stopped after ${plural(sum('scanned'), 'message')}.`); toggleTools(); },
    });
  };
  const outcome = await Promise.allSettled(targets.map(({ client, folders }, i) => {
    const call = client.call('search', {
      query, deep: $('deep').checked, limit: Math.ceil(MAX_RESULTS / targets.length),
      folders: folders.map(({ nid, name, count }) => ({ nid, name, count })),
    }, (p) => {
      progress[i] = p;
      if (job === mine) for (const r of p.batch) results.push({ ...r, client });
      update();
    });
    mine.calls.push(call);
    return call;
  }));
  if (job !== mine) return;
  job = null;
  const done = outcome.filter((o) => o.status === 'fulfilled').map((o) => o.value);
  const failed = outcome.find((o) => o.status === 'rejected');
  const unreadable = done.reduce((n, d) => n + d.unreadable, 0);
  results.sort((a, b) => (b.date ?? -Infinity) - (a.date ?? -Infinity) || 0);
  const notes = [
    results.length ? `${matchText()}, newest first` : 'No matches',
    done.some((d) => d.capped) ? 'There are more: narrow the search to see them' : '',
    unreadable ? `${plural(unreadable, 'message')} could not be read` : '',
    failed ? failed.reason.message : '',
  ].filter(Boolean);
  list.reset(results.length, async (start, end) => results.slice(start, end));
  status(`${notes.join('. ')}.`);
  toggleTools();
}

// Export

async function exportList() {
  const groups = view.results
    ? [...Map.groupBy(view.results, (r) => r.client)].map(([client, rows]) => ({ client, nids: rows.map((r) => r.nid) }))
    : [{ client: view.client }];
  const name = view.results ? 'search results' : view.folder.name;
  const before = $('list-status').textContent;
  const mine = { calls: [], clients: new Set(groups.map((g) => g.client)) };
  job = mine;
  toggleTools();
  const finish = (text) => { if (job === mine) { job = null; status(text); toggleTools(); } };
  try {
    const parts = [];
    let skipped = 0;
    for (const { client, nids } of groups) {
      const call = client.call('mbox', { nids }, ({ done, total }) => {
        if (job === mine) status(`Exporting ${number.format(done)} of ${number.format(total)}`, { label: 'Stop', run: () => { stopJob(); status(before); toggleTools(); } });
      });
      mine.calls.push(call);
      const r = await call;
      if (job !== mine) return;
      parts.push(r.blob);
      skipped += r.skipped;
    }
    save(new Blob(parts, { type: 'application/mbox' }), `${safeName(name, 'export')}.mbox`, parts);
    if (skipped) toast(`${plural(skipped, 'message')} could not be read and ${skipped === 1 ? 'was' : 'were'} left out of the export.`);
    finish(before);
  } catch (err) {
    if (job === mine) toast(`Export failed. ${err.message}`);
    finish(before);
  }
}

// Reading a message

function clearMessage(hint) {
  shown++;
  urls.forEach((u) => URL.revokeObjectURL(u));
  urls = [];
  $('message').replaceChildren(el('p', { className: 'hint', textContent: hint }));
}

const person = ({ name, email }) => {
  const same = !email || email.toLowerCase() === name.toLowerCase();
  return el('span', {}, name || email, name && !same ? el('span', { className: 'email', textContent: ` <${email}>` }) : null);
};
function people(who) {
  const dd = el('dd', { className: who.length > 6 ? 'long' : '' });
  who.forEach((p, i) => dd.append(i ? ', ' : '', person(p)));
  return dd;
}

async function showMessage(client, ref, back = null) {
  clearMessage('Loading\u2026');
  const token = shown;
  pane('message');
  let m;
  try {
    m = await client.call('message', { ref });
  } catch (err) {
    if (token === shown) clearMessage(`This message could not be read. ${err.message}`);
    return;
  }
  if (token !== shown) return;

  const facts = el('dl');
  const fact = (label, value) => facts.append(el('dt', { textContent: label }), value instanceof Node ? value : el('dd', { textContent: value }));
  if (m.from.name || m.from.email) fact('From', people([m.from]));
  if (m.sentBy) fact('Sent by', people([m.sentBy]));
  for (const [label, who] of [['To', m.to], ['Cc', m.cc], ['Bcc', m.bcc]]) if (who.length) fact(label, people(who));
  if (m.sent !== null) fact('Sent', fullDate.format(m.sent));
  if (m.received !== null && (m.sent === null || Math.abs(m.received - m.sent) > 60_000)) fact('Received', fullDate.format(m.received));
  for (const d of m.details) fact(d.label, d.date === undefined ? String(d.value) : fullDate.format(d.date));

  const content = el('div', { className: 'body' });
  const notices = el('div');
  const linkNotice = el('div', { className: 'notice link', hidden: true });
  const views = [];
  if (m.html) views.push(['Formatted', () => showHtml(client, m, content, notices, linkNotice, token)]);
  if (m.text || !m.html) views.push(['Plain text', () => content.replaceChildren(el('pre', { textContent: m.text || 'This message has no text.' }))]);
  if (m.headers) views.push(['Headers', () => content.replaceChildren(el('div', { className: 'headers', textContent: m.headers }))]);

  const actions = el('div', { className: 'actions' });
  if (back) actions.append(el('button', { type: 'button', textContent: 'Back to parent message', onclick: back }));
  actions.append(el('button', {
    type: 'button', textContent: 'Save as .eml',
    onclick: () => download(client.call('eml', { ref }), `${safeName(m.subject, 'message')}.eml`),
  }));
  if (views.length > 1) {
    const tabs = views.map(([label, run]) => el('button', {
      type: 'button', textContent: label, ariaPressed: 'false',
      onclick: (e) => { tabs.forEach((t) => { t.ariaPressed = String(t === e.currentTarget); t.disabled = t === e.currentTarget; }); notices.replaceChildren(); linkNotice.hidden = true; run(); },
    }));
    tabs[0].ariaPressed = 'true';
    tabs[0].disabled = true;
    actions.append(...tabs);
  }

  const used = new Set((m.html.match(/cid:[^"'\s>)]+/gi) || []).map((c) => c.slice(4)));
  const files = m.attachments.filter((a) => !(a.inline && used.has(a.cid)));
  const fileList = files.length ? el('ul', { className: 'files' }, ...files.map((a) => {
    const open = () => (a.message
      ? showMessage(client, { nid: ref.nid, path: [...(ref.path || []), a.nid] }, () => showMessage(client, ref, back))
      : download(client.call('attachment', { ref, nid: a.nid, mime: 'application/octet-stream' }), safeName(a.name, 'attachment')));
    return el('li', {}, el('button', {
      type: 'button', disabled: !a.stored, title: a.stored ? (a.message ? `Open ${a.name}` : `Save ${a.name}`) : 'The contents were not stored in this file', onclick: open,
    }, el('span', { className: 'name', textContent: a.name }), el('span', { className: 'size', textContent: a.message ? 'Message' : a.stored ? bytes(a.size) : 'Not stored' })));
  })) : null;

  $('message').replaceChildren(
    el('div', { className: 'msg-head' }, el('h2', { textContent: m.subject || '(no subject)' }), facts, fileList, actions),
    notices, linkNotice, content,
  );
  $('reader').scrollTop = 0;
  views[0][1]();
}

async function showHtml(client, m, content, notices, linkNotice, token) {
  const cids = new Map();
  let budget = INLINE_IMAGE_LIMIT;
  for (const a of m.attachments) {
    if (!a.cid || a.message || !a.stored || !m.html.includes(a.cid) || a.size > budget) continue;
    budget -= a.size;
    try {
      const mime = /^image\/(png|jpe?g|gif|bmp|webp)$/i.test(a.mime) ? a.mime : imageType(a.name);
      if (!mime) continue;
      const blob = await client.call('attachment', { ref: m.ref, nid: a.nid, mime });
      if (token !== shown) return;
      const url = URL.createObjectURL(blob);
      urls.push(url);
      cids.set(a.cid, url);
    } catch { /* the image stays blank */ }
  }
  const { html, blocked } = cleanHtml(m.html, cids);
  if (blocked) notices.replaceChildren(el('p', { className: 'notice', textContent: `${plural(blocked, 'remote image')} blocked, so the sender cannot tell this was opened.` }));
  mountMail(content, html, (url) => {
    linkNotice.hidden = false;
    linkNotice.replaceChildren('Links do not open from here. This one goes to:', el('code', { textContent: url }),
      el('button', { type: 'button', textContent: 'Copy address', onclick: () => navigator.clipboard.writeText(url).then(() => toast('Address copied.'), () => toast('Copying was blocked. Select the address instead.')) }));
  });
}
const imageType = (name) => ({ png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', bmp: 'image/bmp', webp: 'image/webp' })[name.split('.').pop().toLowerCase()];

async function download(call, name) {
  const slow = setTimeout(() => toast(`Preparing ${name}. Large files can take a minute.`), 1500);
  try {
    save(await call, name);
  } catch (err) {
    toast(`${name} could not be saved. ${err.message}`);
  } finally {
    clearTimeout(slow);
  }
}

// Wiring

$('open').onclick = $('open-big').onclick = () => $('picker').click();
$('picker').onchange = (e) => { openFiles([...e.target.files]); e.target.value = ''; };
$('search').onsubmit = (e) => {
  e.preventDefault();
  const q = $('query').value.trim();
  if (q) search(q);
};
$('query').title = $('search-help').textContent;
$('sort').onchange = () => { if (view?.folder) openFolder(view.client, view.folder); };
$('export').onclick = exportList;
document.querySelectorAll('.back').forEach((b) => { b.onclick = () => pane(b.dataset.to); });

let dragDepth = 0;
const hasFiles = (e) => e.dataTransfer?.types.includes('Files');
addEventListener('dragenter', (e) => { if (hasFiles(e)) { dragDepth++; $('drop').hidden = false; } });
addEventListener('dragleave', (e) => { if (hasFiles(e) && --dragDepth <= 0) { dragDepth = 0; $('drop').hidden = true; } });
addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault();
  dragDepth = 0;
  $('drop').hidden = true;
  openFiles([...e.dataTransfer.files]);
});

$('not-started').remove();
pruneCache().then((kept) => { saved = kept; drawPreparing(); });
clearView();
