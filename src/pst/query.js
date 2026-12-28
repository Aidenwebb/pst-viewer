// Search syntax: words, "quoted phrases", from: to: subject: has:attachment
// before:YYYY-MM-DD after:YYYY-MM-DD. All terms must match.

export function parseQuery(input) {
  const q = { terms: [], from: [], to: [], subject: [], attach: false, before: null, after: null };
  for (const m of input.matchAll(/(?:(from|to|subject|has|before|after):)?(?:"([^"]*)"|(\S+))/gi)) {
    const key = m[1]?.toLowerCase();
    const value = (m[2] ?? m[3]).toLowerCase();
    if (!value) continue;
    if (key === 'from' || key === 'to' || key === 'subject') q[key].push(value);
    else if (key === 'has' && value.startsWith('attach')) q.attach = true;
    else if (key === 'before' || key === 'after') {
      const t = Date.parse(value);
      if (Number.isNaN(t)) throw new Error(`"${value}" is not a date. Use YYYY-MM-DD.`);
      q[key] = t;
    } else q.terms.push(key ? `${key}:${value}` : value);
  }
  return q;
}

/** `deep()` loads full text and is only called when the summary cannot decide. */
export function matches(q, s, deep) {
  if (q.attach && !s.attach) return false;
  if (q.before !== null && !(s.date !== null && s.date < q.before)) return false;
  if (q.after !== null && !(s.date !== null && s.date >= q.after)) return false;
  const has = (text, words) => words.every((w) => text.includes(w));
  const subject = s.subject.toLowerCase();
  if (!has(subject, q.subject)) return false;

  let from = s.from.toLowerCase(), to = s.to.toLowerCase();
  let all = `${subject}\n${from}\n${to}`;
  if (has(from, q.from) && has(to, q.to) && has(all, q.terms)) return true;
  if (!deep) return false;
  const d = deep();
  from += `\n${d.from.toLowerCase()}`;
  to += `\n${d.to.toLowerCase()}`;
  if (!has(from, q.from) || !has(to, q.to)) return false;
  all += `\n${from}\n${to}\n${d.all.toLowerCase()}`;
  return has(all, q.terms);
}
