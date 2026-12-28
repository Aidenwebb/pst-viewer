// Shows untrusted email HTML. Three layers: dangerous elements are removed, the
// frame is sandboxed without scripts, and its policy blocks every remote load,
// so opening a message never contacts its sender.

const REMOVE = 'script,iframe,frame,frameset,object,embed,applet,form,input,button,select,textarea,link,meta,base,audio,video,source,svg,math,portal,template';
const POLICY = "default-src 'none'; img-src data: blob:; style-src 'unsafe-inline'";

/** cids: Map of content id to blob URL. Returns { html, blocked }. */
export function cleanHtml(source, cids) {
  const doc = new DOMParser().parseFromString(source, 'text/html');
  doc.querySelectorAll(REMOVE).forEach((el) => el.remove());
  let blocked = 0;
  for (const el of doc.querySelectorAll('*')) {
    for (const { name, value } of [...el.attributes]) {
      if (/^on/i.test(name) || name === 'srcset' || name === 'ping') el.removeAttribute(name);
      if (name === 'src' || name === 'background') {
        const cid = value.match(/^\s*cid:(.*)$/i)?.[1];
        const local = cid && cids.get(decodeSafe(cid.trim()));
        if (local) el.setAttribute(name, local);
        else if (!/^\s*data:image\//i.test(value)) {
          if (/^\s*(https?:)?\/\//i.test(value)) blocked++;
          el.removeAttribute(name);
        }
      }
    }
  }
  const styles = [...doc.head.querySelectorAll('style')].map((s) => s.outerHTML).join('');
  const html = `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${POLICY}">` +
    '<style>body{font:15px/1.5 system-ui,sans-serif;color:#1c2126;background:#fff;margin:20px;overflow-wrap:anywhere}img{max-width:100%;height:auto}</style>' +
    `${styles}</head>${doc.body.outerHTML}</html>`;
  return { html, blocked };
}

function decodeSafe(s) {
  try { return decodeURIComponent(s); } catch { return s; }
}

/** Mount in a sandboxed frame. onLink(url) runs instead of following links. */
export function mountMail(host, html, onLink) {
  const frame = document.createElement('iframe');
  frame.title = 'Message body';
  frame.sandbox = 'allow-same-origin'; // no allow-scripts: this only lets us catch clicks
  frame.referrerPolicy = 'no-referrer';
  frame.srcdoc = html;
  frame.addEventListener('load', () => {
    const catchLink = (e) => {
      const a = e.target.closest?.('a[href],area[href]');
      if (!a) return;
      e.preventDefault();
      const href = a.getAttribute('href');
      if (href.startsWith('#')) frame.contentDocument.getElementById(href.slice(1))?.scrollIntoView();
      else onLink(href);
    };
    frame.contentDocument.addEventListener('click', catchLink);
    frame.contentDocument.addEventListener('auxclick', catchLink);
  });
  host.replaceChildren(frame);
}
