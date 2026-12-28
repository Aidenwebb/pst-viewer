// Remembers folder lists between visits, in the browser's private on-disk
// storage. Holds senders, recipients, subjects, dates and sizes, never message
// text or attachments. Everything here is optional: failures mean "not cached".

const ROOT = 'pst-viewer-cache';
const KEEP_DAYS = 30;

async function root(create) {
  return (await navigator.storage.getDirectory()).getDirectoryHandle(ROOT, { create });
}

/** Worker side. A file that has changed in any way gets a fresh cache. */
export async function openCache(file, codepage) {
  try {
    const identity = JSON.stringify([file.name, file.size, file.lastModified, codepage || 0]);
    const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity)));
    const key = [...hash.subarray(0, 16)].map((b) => b.toString(16).padStart(2, '0')).join('');
    const dir = await (await root(true)).getDirectoryHandle(key, { create: true });
    const saved = new Set();
    for await (const name of dir.keys()) saved.add(name);
    const cache = {
      has: (name) => saved.has(`${name}.json`),
      async read(name) {
        if (!cache.has(name)) return null;
        try { return await (await (await dir.getFileHandle(`${name}.json`)).getFile()).text(); } catch { return null; }
      },
      async write(name, text) {
        try {
          const handle = await (await dir.getFileHandle(`${name}.json`, { create: true })).createSyncAccessHandle();
          try {
            const bytes = new TextEncoder().encode(text);
            handle.truncate(0);
            if (handle.write(bytes, { at: 0 }) !== bytes.length) { handle.truncate(0); return false; }
          } finally {
            handle.close();
          }
          saved.add(`${name}.json`);
          return true;
        } catch {
          return false; // full disk, or the same file is open in another tab
        }
      },
    };
    await cache.write('used', String(Date.now()));
    return cache;
  } catch {
    return null; // private window or no storage
  }
}

/** Page side: drop caches not used for a while. Returns true if any remain. */
export async function pruneCache() {
  let kept = false;
  try {
    const dir = await root(false);
    for await (const [name, handle] of dir.entries()) {
      let used = 0;
      try { used = Number(await (await (await handle.getFileHandle('used.json')).getFile()).text()); } catch { /* incomplete */ }
      if (Date.now() - used > KEEP_DAYS * 86_400_000) await dir.removeEntry(name, { recursive: true }).catch(() => { kept = true; });
      else kept = true;
    }
  } catch { /* nothing saved */ }
  return kept;
}

export async function forgetCache() {
  await (await navigator.storage.getDirectory()).removeEntry(ROOT, { recursive: true });
}
