// Where saved files are assembled. Small ones are Blobs. Browsers keep Blobs in
// memory, so anything large is written to the origin private file system (a
// hidden on-disk area) and handed over as a disk-backed File.

const IN_MEMORY = 16 * 1024 * 1024;
const PREFIX = 'pst-viewer-tab-';

/** Worker side. `expected` is the likely size in bytes. */
export async function openOutput(dir, expected) {
  let name, file, handle;
  if (expected > IN_MEMORY) {
    try {
      const folder = await (await navigator.storage.getDirectory()).getDirectoryHandle(dir, { create: true });
      name = `${crypto.randomUUID()}.tmp`;
      file = await folder.getFileHandle(name, { create: true });
      handle = await file.createSyncAccessHandle();
    } catch (err) {
      console.warn(`No on-disk storage, using memory: ${err.message}`); // e.g. private windows
      handle = null;
    }
  }
  const parts = [];
  let at = 0;
  return {
    emit(bytes) {
      if (!handle) { parts.push(bytes); return; }
      if (handle.write(bytes, { at }) !== bytes.length) throw new Error('There is not enough free disk space');
      at += bytes.length;
    },
    async finish(type) {
      if (!handle) return new Blob(parts, { type });
      handle.close();
      return file.getFile();
    },
    async discard() {
      parts.length = 0;
      if (!handle) return;
      handle.close();
      await (await (await navigator.storage.getDirectory()).getDirectoryHandle(dir)).removeEntry(name).catch(() => {});
    },
  };
}

/** Page side: this tab's temporary folder, plus clean-up of closed tabs' folders. */
export function temporaryFolder() {
  const dir = PREFIX + crypto.randomUUID();
  // The lock lasts as long as the tab, which marks the folder as in use.
  const held = new Promise((ready) => { navigator.locks.request(dir, () => { ready(); return new Promise(() => {}); }).catch(ready); });
  held.then(async () => {
    const root = await navigator.storage.getDirectory();
    const inUse = new Set((await navigator.locks.query()).held.map((l) => l.name));
    for await (const name of root.keys()) {
      if (name.startsWith(PREFIX) && !inUse.has(name)) await root.removeEntry(name, { recursive: true }).catch(() => {});
    }
  }).catch(() => {});
  return {
    dir,
    async remove(blob) {
      if (!(blob instanceof File)) return;
      try {
        await (await (await navigator.storage.getDirectory()).getDirectoryHandle(dir)).removeEntry(blob.name);
      } catch { /* cleared on the next visit instead */ }
    },
  };
}
