// Virtual list: only the rows on screen exist in the DOM, and only a few pages
// of row data are kept.

const ROW = 60;
const PAGE = 100;
const MAX_PAGES = 12;
const MAX_HEIGHT = 8_000_000; // browsers cap element height, so taller lists are scaled

export class VirtualList {
  /** fetchRows(start, end) -> Promise<row[]>; render(el, row); onSelect(row, index). */
  constructor(root, { render, onSelect }) {
    Object.assign(this, { root, render, onSelect });
    this.spacer = document.createElement('div');
    this.spacer.className = 'spacer';
    root.append(this.spacer);
    this.nodes = new Map();
    this.reset(0, null);
    root.addEventListener('scroll', () => this.draw());
    new ResizeObserver(() => this.draw()).observe(root);
    root.addEventListener('click', (e) => {
      const el = e.target.closest('.row');
      if (el) this.select(Number(el.dataset.index));
    });
    root.addEventListener('keydown', (e) => {
      const page = Math.max(1, Math.floor(root.clientHeight / ROW) - 1);
      const step = { ArrowDown: 1, ArrowUp: -1, PageDown: page, PageUp: -page, Home: -Infinity, End: Infinity }[e.key];
      if (!step || !this.count) return;
      e.preventDefault();
      this.select(Math.min(this.count - 1, Math.max(0, this.selected + step)));
    });
  }

  reset(count, fetchRows) {
    this.count = count;
    this.fetchRows = fetchRows;
    this.pages = new Map();
    this.selected = -1;
    this.root.scrollTop = 0;
    this.nodes.forEach((n) => n.remove());
    this.nodes.clear();
    this.root.removeAttribute('aria-activedescendant');
    this.resize();
  }

  /** The selected row, if it is loaded. */
  current() {
    return this.selected < 0 ? undefined : this.pages.get(Math.floor(this.selected / PAGE))?.rows?.[this.selected % PAGE];
  }
  /** Put selection and scrolling back after a reset, without opening anything. */
  restore(selected, scrollTop) {
    this.selected = selected;
    this.root.scrollTop = scrollTop;
    this.draw();
  }

  /** The list grew, e.g. while search results arrive. */
  grow(count) {
    this.count = count;
    this.pages.clear();
    this.resize();
  }

  resize() {
    this.height = Math.min(this.count * ROW, MAX_HEIGHT);
    this.spacer.style.height = `${this.height}px`;
    this.draw();
  }

  /** First visible row, as a fraction, allowing for scaled lists. */
  top() {
    const real = this.count * ROW - this.root.clientHeight;
    const shown = this.height - this.root.clientHeight;
    return shown > 0 ? (this.root.scrollTop / shown) * real / ROW : 0;
  }

  row(index) {
    const p = Math.floor(index / PAGE);
    let page = this.pages.get(p);
    if (!page) {
      page = { rows: null };
      this.pages.set(p, page);
      const { fetchRows, pages } = this;
      fetchRows(p * PAGE, Math.min((p + 1) * PAGE, this.count)).then((rows) => {
        page.rows = rows;
        if (pages === this.pages) this.draw();
      }, () => pages.delete(p));
    } else {
      this.pages.delete(p);
      this.pages.set(p, page);
    }
    for (const key of this.pages.keys()) {
      if (this.pages.size <= MAX_PAGES) break;
      this.pages.delete(key);
    }
    return page.rows?.[index % PAGE];
  }

  draw() {
    const top = this.top();
    const first = Math.max(0, Math.floor(top) - 3);
    const last = Math.min(this.count, Math.ceil(top + this.root.clientHeight / ROW) + 3);
    for (const [i, el] of this.nodes) {
      if (i < first || i >= last) { el.remove(); this.nodes.delete(i); }
    }
    for (let i = first; i < last; i++) {
      let el = this.nodes.get(i);
      if (!el) {
        el = document.createElement('div');
        el.className = 'row';
        el.id = `row-${i}`;
        el.dataset.index = i;
        el.setAttribute('role', 'option');
        el.setAttribute('aria-posinset', i + 1);
        this.nodes.set(i, el);
        this.spacer.append(el);
      }
      el.setAttribute('aria-setsize', this.count);
      el.setAttribute('aria-selected', i === this.selected);
      el.style.transform = `translateY(${Math.round(this.root.scrollTop + (i - top) * ROW)}px)`;
      const row = this.row(i);
      if (row && el.shown !== row) { this.render(el, row); el.shown = row; }
    }
  }

  async select(index) {
    this.selected = index;
    const top = this.top(), visible = this.root.clientHeight / ROW;
    const target = index < top ? index : index + 1 > top + visible ? index + 1 - visible : null;
    if (target !== null) {
      const real = this.count * ROW - this.root.clientHeight;
      this.root.scrollTop = (target * ROW / real) * (this.height - this.root.clientHeight);
    }
    this.draw();
    this.root.setAttribute('aria-activedescendant', `row-${index}`);
    const { pages } = this;
    let row = this.row(index);
    if (!row) row = (await this.fetchRows(index, index + 1).catch(() => []))[0];
    if (row && this.selected === index && pages === this.pages) this.onSelect(row, index);
  }
}
