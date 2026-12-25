// Family digest — a pure, dependency-free module for AI Harmony Legacy
// Keeper (Forum gap #1: relatives who will never install an app).
//
// Everything here takes the vault `state` as an argument and returns plain
// data or strings. No DOM, no storage, no imports from other app modules,
// so this file can be imported in plain Node for testing.
//
// Exports:
//   digestWindow(mode, now, lastBuiltAt) -> { since, until, label }
//   buildDigest(state, { since, until, now }) -> digest model object
//   digestScript(digest) -> plain-text narration script for Harmony's voice
//   digestToHtml(digest, state) -> standalone HTML document string

const DAY_MS = 86400000;
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

/* ---------------- small helpers ---------------- */

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

function parseYMD(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  if (!m) return null;
  const y = +m[1], mo = +m[2], d = +m[3];
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  return { y, mo, d };
}

function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }

const pad2 = n => String(n).padStart(2, '0');

// Local-calendar 'YYYY-MM-DD' for a Date (string compare == date compare).
function toYMD(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function ymdString(p) { return `${p.y}-${pad2(p.mo)}-${pad2(p.d)}`; }

function addDaysYMD(ymd, days) {
  const p = parseYMD(ymd);
  const t = new Date(Date.UTC(p.y, p.mo - 1, p.d) + days * DAY_MS);
  return `${t.getUTCFullYear()}-${pad2(t.getUTCMonth() + 1)}-${pad2(t.getUTCDate())}`;
}

function fmtShort(p) { return `${MONTHS_SHORT[p.mo - 1]} ${p.d}`; }
function fmtShortYMD(ymd) { const p = parseYMD(ymd); return p ? fmtShort(p) : String(ymd || ''); }
function fmtLongYMD(ymd) {
  const p = parseYMD(ymd);
  return p ? `${MONTHS_LONG[p.mo - 1]} ${p.d}, ${p.y}` : String(ymd || '');
}

function windowLabel(since, until) {
  const a = { y: since.getFullYear(), mo: since.getMonth() + 1, d: since.getDate() };
  const b = { y: until.getFullYear(), mo: until.getMonth() + 1, d: until.getDate() };
  if (a.y !== b.y) return `${fmtShort(a)}, ${a.y} – ${fmtShort(b)}, ${b.y}`;
  return `${fmtShort(a)} – ${fmtShort(b)}`;
}

function excerpt(s, n = 140) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t;
}

// Next occurrence of a birthday on/after the given 'YYYY-MM-DD' day.
// Feb 29 birthdays are observed on Feb 28 in non-leap years.
function nextBirthdayOccurrence(birthday, fromYMD) {
  const b = parseYMD(birthday);
  const from = parseYMD(fromYMD);
  if (!b || !from) return null;
  const occurrence = year => {
    let d = b.d;
    if (b.mo === 2 && d === 29 && !isLeap(year)) d = 28;
    return { y: year, mo: b.mo, d };
  };
  let occ = occurrence(from.y);
  if (occ.mo < from.mo || (occ.mo === from.mo && occ.d < from.d)) occ = occurrence(from.y + 1);
  const daysAway = Math.round(
    (Date.UTC(occ.y, occ.mo - 1, occ.d) - Date.UTC(from.y, from.mo - 1, from.d)) / DAY_MS);
  return { date: ymdString(occ), turning: occ.y - b.y, daysAway };
}

function memberName(state, id) {
  const m = (state?.members || []).find(x => x && x.id === id);
  return m && m.name ? String(m.name) : 'Family';
}

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/* ---------------- 1. digestWindow ---------------- */

export function digestWindow(mode, now = new Date(), lastBuiltAt = null) {
  const until = now instanceof Date && !Number.isNaN(now.getTime()) ? new Date(now.getTime()) : new Date();
  let since = null;
  if (mode === 'since-last' && lastBuiltAt != null) {
    const prev = lastBuiltAt instanceof Date ? lastBuiltAt : new Date(lastBuiltAt);
    if (!Number.isNaN(prev.getTime()) && prev.getTime() < until.getTime()) {
      since = new Date(prev.getTime());
    }
  }
  if (!since) since = new Date(until.getTime() - 7 * DAY_MS);
  return { since, until, label: windowLabel(since, until) };
}

/* ---------------- 2. buildDigest ---------------- */

export function buildDigest(state, { since, until, now = new Date() } = {}) {
  const safeNow = now instanceof Date && !Number.isNaN(now.getTime()) ? now : new Date();
  const win = (since instanceof Date && until instanceof Date && !Number.isNaN(since.getTime()) && !Number.isNaN(until.getTime()))
    ? { since, until }
    : digestWindow('7d', safeNow);
  const sinceYMD = toYMD(win.since);
  const untilYMD = toYMD(win.until);
  const todayYMD = toYMD(safeNow);
  const horizonYMD = addDaysYMD(todayYMD, 30);
  const s = state || {};

  const memories = (s.memories || [])
    .filter(m => m && parseYMD(m.date) && m.date >= sinceYMD && m.date <= untilYMD)
    .slice()
    .sort((a, b) => String(b.date).localeCompare(String(a.date)) || String(a.title || '').localeCompare(String(b.title || '')))
    .map(m => ({
      id: m.id,
      title: String(m.title || 'A family moment'),
      kind: String(m.kind || ''),
      date: m.date,
      byName: memberName(s, m.memberId),
      photo: m.photo || '',
      storyExcerpt: excerpt(m.story, 140),
      favorite: !!m.favorite,
    }));

  const lettersReady = (s.letters || [])
    .filter(l => l && parseYMD(l.openDate) && l.openDate > sinceYMD && l.openDate <= untilYMD)
    .slice()
    .sort((a, b) => String(a.openDate).localeCompare(String(b.openDate)))
    .map(l => ({
      id: l.id,
      toName: memberName(s, l.to),
      fromName: memberName(s, l.from),
      occasion: String(l.occasion || ''),
      openDate: l.openDate,
    }));

  const birthdays = (s.members || [])
    .filter(m => m && parseYMD(m.birthday))
    .map(m => {
      const occ = nextBirthdayOccurrence(m.birthday, todayYMD);
      return occ ? { name: String(m.name || 'Family'), date: occ.date, turning: occ.turning, daysAway: occ.daysAway } : null;
    })
    .filter(x => x && x.daysAway <= 30)
    .sort((a, b) => a.daysAway - b.daysAway || a.name.localeCompare(b.name))
    .map(({ name, date, turning }) => ({ name, date, turning }));

  const events = (s.events || [])
    .filter(e => e && parseYMD(e.date) && e.date >= todayYMD && e.date <= horizonYMD)
    .slice()
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.title || '').localeCompare(String(b.title || '')))
    .map(e => ({ title: String(e.title || 'Family event'), date: e.date }));

  const choreCounts = new Map();
  for (const c of s.chores || []) {
    if (!c || !c.done) continue;
    choreCounts.set(c.assignee, (choreCounts.get(c.assignee) || 0) + 1);
  }
  const choreStars = [...choreCounts.entries()]
    .map(([id, stars]) => ({ name: memberName(s, id), stars }))
    .filter(x => x.stars > 0)
    .sort((a, b) => b.stars - a.stars || a.name.localeCompare(b.name));

  const counts = {
    memories: memories.length,
    lettersReady: lettersReady.length,
    birthdays: birthdays.length,
    events: events.length,
    choreStarsTotal: choreStars.reduce((sum, x) => sum + x.stars, 0),
  };

  const isQuiet = counts.memories === 0 && counts.lettersReady === 0;

  let harmonyNote;
  if (isQuiet) {
    harmonyNote = 'A quiet week — the vault is still here, holding everything safe.';
  } else {
    const parts = [];
    if (counts.memories) parts.push(`${plural(counts.memories, 'new memory').replace('memorys', 'memories')} saved`);
    if (counts.lettersReady) parts.push(`${counts.lettersReady === 1 ? 'a letter' : counts.lettersReady + ' letters'} ready to open`);
    if (counts.birthdays) parts.push(`${counts.birthdays === 1 ? 'a birthday' : counts.birthdays + ' birthdays'} coming up`);
    if (counts.events) parts.push(`${plural(counts.events, 'family event')} on the calendar`);
    const list = parts.length > 1
      ? parts.slice(0, -1).join(', ') + ' and ' + parts[parts.length - 1]
      : (parts[0] || '');
    harmonyNote = `This stretch brought ${list} — the family's story keeps growing, one little moment at a time.`;
  }

  return {
    windowLabel: windowLabel(win.since, win.until),
    generatedAt: safeNow.toISOString(),
    isQuiet,
    memories,
    lettersReady,
    birthdays,
    events,
    choreStars,
    harmonyNote,
    counts,
  };
}

/* ---------------- 3. digestScript ---------------- */

export function digestScript(digest) {
  // Spoken text: strip any HTML tags from vault text so Harmony never
  // reads markup aloud.
  const plain = s => String(s ?? '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim();
  const d = digest || {};
  const memories = d.memories || [];
  const letters = d.lettersReady || [];
  const birthdays = d.birthdays || [];
  const events = d.events || [];
  const stars = d.choreStars || [];

  if (d.isQuiet) {
    const lines = [
      'Hello, family. This is Harmony, with a gentle check-in.',
      'It has been a quiet week in the vault, and that is perfectly all right.',
      'Everything you have saved is still here, safe and sound, right where you left it.',
    ];
    if (birthdays.length) {
      const b = birthdays[0];
      lines.push(`Coming up, ${plain(b.name)} turns ${b.turning} on ${fmtLongYMD(b.date).replace(/, \d{4}$/, '')}.`);
    }
    lines.push('When a new moment comes along, I will be here to keep it. With love, until next time.');
    return lines.join(' ');
  }

  const lines = [];
  lines.push("Here's what our family has been up to.");
  if (d.windowLabel) lines.push(`This is Harmony, looking back at ${d.windowLabel}.`);

  if (memories.length) {
    lines.push(memories.length === 1
      ? 'We added one new memory to the vault.'
      : `We added ${memories.length} new memories to the vault.`);
    for (const m of memories) {
      let line = `${plain(m.title)}, shared by ${plain(m.byName)}`;
      if (m.storyExcerpt) line += `. ${plain(m.storyExcerpt)}`;
      if (!/[.!?]$/.test(line)) line += '.';
      lines.push(line);
    }
  }

  for (const l of letters) {
    let line = `A letter became ready to open, for ${plain(l.toName)}, from ${plain(l.fromName)}`;
    if (l.occasion) line += `, for ${plain(l.occasion)}`;
    lines.push(line + '.');
  }

  for (const b of birthdays) {
    lines.push(`Coming up, ${plain(b.name)} turns ${b.turning} on ${fmtLongYMD(b.date).replace(/, \d{4}$/, '')}.`);
  }
  for (const e of events) {
    lines.push(`On the family calendar, ${plain(e.title)} is coming up on ${fmtLongYMD(e.date).replace(/, \d{4}$/, '')}.`);
  }

  if (stars.length) {
    const shout = stars.map(x => `${plain(x.name)} with ${plural(x.stars, 'star')}`).join(', and ');
    lines.push(`And a big thank you to our chore stars this week: ${shout}. Every little job helps keep this family running.`);
  }

  lines.push("That's our family, keeping every little moment safe. Until next time, with love, from Harmony.");
  return lines.join(' ');
}

/* ---------------- 4. digestToHtml ---------------- */

export function digestToHtml(digest, state) {
  const d = digest || {};
  void state; // names are already resolved in the digest model
  const generated = d.generatedAt ? new Date(d.generatedAt) : new Date();
  const generatedLabel = Number.isNaN(generated.getTime())
    ? ''
    : `${MONTHS_LONG[generated.getMonth()]} ${generated.getDate()}, ${generated.getFullYear()}`;
  const script = digestScript(d);

  const section = (title, inner) => inner
    ? `\n  <section class="card">\n    <h2>${title}</h2>\n${inner}\n  </section>`
    : '';

  let memoriesHtml = '';
  if (!d.isQuiet && (d.memories || []).length) {
    memoriesHtml = (d.memories || []).map(m => `
    <article class="memory">
      ${m.photo ? `<img class="memory-photo" src="${esc(m.photo)}" alt="">` : ''}
      <h3>${esc(m.title)}${m.favorite ? ' <span class="fav" aria-label="favorite">★</span>' : ''}</h3>
      <p class="meta">${esc(m.byName)} · ${esc(fmtLongYMD(m.date))}${m.kind ? ` · ${esc(m.kind)}` : ''}</p>
      ${m.storyExcerpt ? `<p>${esc(m.storyExcerpt)}</p>` : ''}
    </article>`).join('');
  }

  let lettersHtml = '';
  if (!d.isQuiet && (d.lettersReady || []).length) {
    lettersHtml = '<ul class="plain">' + (d.lettersReady || []).map(l => `
      <li><strong>For ${esc(l.toName)}</strong>, from ${esc(l.fromName)}${l.occasion ? ` — ${esc(l.occasion)}` : ''} <span class="meta">(ready ${esc(fmtLongYMD(l.openDate))})</span></li>`).join('') + '\n    </ul>';
  }

  const comingUp = [];
  for (const b of d.birthdays || []) {
    comingUp.push(`<li><strong>${esc(b.name)}</strong> turns ${esc(b.turning)} — ${esc(fmtLongYMD(b.date))}</li>`);
  }
  for (const e of d.events || []) {
    comingUp.push(`<li><strong>${esc(e.title)}</strong> — ${esc(fmtLongYMD(e.date))}</li>`);
  }
  const comingUpHtml = comingUp.length ? '<ul class="plain">\n      ' + comingUp.join('\n      ') + '\n    </ul>' : '';

  let starsHtml = '';
  if ((d.choreStars || []).length) {
    starsHtml = '<ul class="plain">' + (d.choreStars || []).map(x => `
      <li><strong>${esc(x.name)}</strong> — ${esc('★'.repeat(Math.min(x.stars, 10)))} ${esc(plural(x.stars, 'chore'))} done</li>`).join('') + '\n    </ul>';
  }

  const quietCard = d.isQuiet
    ? `\n  <section class="card quiet">
    <h2>A quiet week</h2>
    <p>No new memories or letters this time — and that is all right. Everything your family has saved is still here, kept safe in the vault, ready for the next little moment.</p>
  </section>`
    : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Family Digest — ${esc(d.windowLabel || '')}</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; padding: 24px 14px 40px; background: #fdf6ec; color: #3d2c1e;
    font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    line-height: 1.55; }
  .wrap { max-width: 640px; margin: 0 auto; }
  header { text-align: center; padding: 18px 8px 6px; }
  header h1 { margin: 0 0 4px; font-size: 1.7rem; color: #8a5a1d; }
  header .window { font-size: 1.05rem; font-weight: 600; color: #a3701f; }
  header .generated { color: #8b7a63; font-size: 0.9rem; }
  .card { background: #fffaf2; border: 1px solid #f0dfc2; border-radius: 16px;
    padding: 16px 18px; margin: 14px 0; box-shadow: 0 1px 3px rgba(138, 90, 29, 0.08); }
  .card h2 { margin: 0 0 10px; font-size: 1.15rem; color: #8a5a1d; }
  .note { background: #fdeed3; border-color: #ecc987; font-size: 1.05rem; }
  .memory { padding: 10px 0; border-top: 1px dashed #ecd9b8; }
  .memory:first-of-type { border-top: none; padding-top: 0; }
  .memory h3 { margin: 0 0 2px; font-size: 1.05rem; }
  .memory p { margin: 4px 0; }
  .memory-photo { display: block; width: 100%; max-height: 340px; object-fit: cover;
    border-radius: 12px; margin-bottom: 8px; }
  .meta { color: #8b7a63; font-size: 0.88rem; }
  .fav { color: #d99a26; }
  ul.plain { list-style: none; margin: 0; padding: 0; }
  ul.plain li { padding: 6px 0; border-top: 1px dashed #ecd9b8; }
  ul.plain li:first-child { border-top: none; padding-top: 0; }
  .quiet p { margin: 0; }
  .hear p { white-space: pre-wrap; margin: 0; }
  footer { text-align: center; color: #8b7a63; font-size: 0.85rem; margin-top: 22px; }
</style>
</head>
<body>
<div class="wrap">
  <header>
    <h1>Our Family Digest</h1>
    <div class="window">${esc(d.windowLabel || '')}</div>
    <div class="generated">Put together ${esc(generatedLabel)}</div>
  </header>
  <section class="card note">
    <h2>From Harmony</h2>
    <p>${esc(d.harmonyNote || '')}</p>
  </section>${d.isQuiet ? quietCard : ''}${section('New memories', memoriesHtml)}${section('Letters ready to open', lettersHtml)}${section('Coming up', comingUpHtml)}${section('Chore stars', starsHtml)}
  <section class="card hear">
    <h2>Hear it</h2>
    <p>${esc(script)}</p>
  </section>
  <footer>Made with AI Harmony Legacy Keeper — a private family vault.</footer>
</div>
</body>
</html>`;
}
