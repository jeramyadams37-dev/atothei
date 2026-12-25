// Harmony — the family archivist tab (standalone port of the Muse Space tab).
//
// Exports exactly two functions for src/app.js to integrate:
//   archivistView(ctx)  -> HTML string for the tab content
//   bindArchivist(ctx)  -> wires all events inside the rendered view
//
// ctx: { state, me, memberById(id), esc(s), save(), uid(), toast(msg),
//        rerender(), speak(text) -> Promise<'sarah'|'device'>,
//        draftStory(args)?, geminiKey()? -> string }
//
// Design notes:
// - Vault answers are deterministic and offline: a small rule engine over
//   ctx.state (birthdays, people, memory search, counts, events, on-this-day).
// - Anything the rule engine can't answer becomes an interview: Harmony asks
//   a story-drawing question, and a substantive answer becomes a MEMORY DRAFT
//   card. Nothing is written to state.memories until the user taps
//   "Save to Timeline" — drafts are sacred until approved.
// - Chat history persists per signed-in member in localStorage.
// - Portrait frames live in assets/harmony-{idle,thinking,speaking,blink,laugh}.webp

const FRAMES = {
  idle: 'assets/harmony-idle.webp',
  thinking: 'assets/harmony-thinking.webp',
  speaking: 'assets/harmony-speaking.webp',
  blink: 'assets/harmony-blink.webp',
  laugh: 'assets/harmony-laugh.webp',
};
const BACKDROPS = [
  { id: 'library', label: '📚 Library' },
  { id: 'garden', label: '🌿 Garden' },
  { id: 'dusk', label: '🌆 Dusk' },
  { id: 'plain', label: 'Plain' },
];
const CHAT_CAP = 60;
const LS_BACKDROP = 'harmony-archivist-backdrop';
const LS_MUTED = 'harmony-archivist-muted';
const LS_PROMPT = 'harmony-archivist-prompt-idx';

const PROMPTS = [
  { topic: 'first words', q: 'Tell me about a first — first words, first steps, a first day. Who was it, and what happened?' },
  { topic: 'favorite foods', q: 'What is a food that instantly means family to you? Who makes it best, and when do you have it?' },
  { topic: 'funny sayings', q: 'What is a funny saying or joke in this family that always gets a laugh? Who says it?' },
  { topic: 'proud moments', q: 'Tell me about a moment you felt really proud of someone in this family. What did they do?' },
  { topic: 'little moments', q: 'What is a small, ordinary moment from lately that you never want to forget?' },
  { topic: 'childhood', q: 'What is one of your favorite childhood memories? Take me there — where were you, who was with you?' },
  { topic: 'traditions', q: 'Is there a family tradition — big or small — you want kept alive? How does it go?' },
  { topic: 'lessons', q: 'What is something an older family member taught you that you still carry with you?' },
];

/* ---------------- module runtime state (survives rerenders) ---------------- */
let lastCtx = null;
let mode = 'idle';               // idle | thinking | speaking | laugh
let timers = [];                 // blink / laugh timeouts owned by the latest bind
let history = null;              // [{who:'harmony'|'me', text}] for current member
let historyFor = null;           // member id the loaded history belongs to
let awaitingStory = null;        // {topic} while an interview question is open
let pendingDraft = null;         // {title, story, memberId} — NOT saved yet
let engineNote = '';             // "Sarah's voice" / "device voice"

const $ = s => document.querySelector(s);
const later = (fn, ms) => { const t = setTimeout(fn, ms); timers.push(t); return t; };
function clearTimers() { timers.forEach(t => { clearTimeout(t); clearInterval(t); }); timers = []; }

function meId(ctx) { return typeof ctx.me === 'string' ? ctx.me : (ctx.me && ctx.me.id) || 'guest'; }
function meMember(ctx) { try { return ctx.memberById(meId(ctx)); } catch { return null; } }
function escOf(ctx, s) {
  if (ctx && typeof ctx.esc === 'function') return ctx.esc(s);
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}
const firstName = n => String(n || '').trim().split(/\s+/)[0] || '';

/* ---------------- dates ---------------- */
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
function parseYMD(s) {
  const m = String(s || '').match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? { y: +m[1], mo: +m[2], d: +m[3] } : null;
}
function todayYMD() {
  const n = new Date();
  return { y: n.getFullYear(), mo: n.getMonth() + 1, d: n.getDate() };
}
function fmtDate(s) {
  const p = parseYMD(s); if (!p) return String(s || '');
  return `${MONTHS[p.mo - 1]} ${p.d}, ${p.y}`;
}
function fmtMonthDay(p) { return `${MONTHS[p.mo - 1]} ${p.d}`; }
function isLeap(y) { return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0; }
// Next occurrence of a birthday on/after today. Feb 29 is observed on Feb 28
// in non-leap years so leap-day birthdays never vanish.
function nextBirthday(birthday, from = todayYMD()) {
  const b = parseYMD(birthday); if (!b) return null;
  const occurrence = year => {
    let d = b.d;
    if (b.mo === 2 && d === 29 && !isLeap(year)) d = 28;
    return { y: year, mo: b.mo, d };
  };
  let occ = occurrence(from.y);
  const before = occ.mo < from.mo || (occ.mo === from.mo && occ.d < from.d);
  if (before) occ = occurrence(from.y + 1);
  const days = Math.round((Date.UTC(occ.y, occ.mo - 1, occ.d) - Date.UTC(from.y, from.mo - 1, from.d)) / 86400000);
  return { ...occ, turningAge: occ.y - b.y, daysAway: days };
}
function ageNow(birthday, from = todayYMD()) {
  const b = parseYMD(birthday); if (!b) return null;
  let age = from.y - b.y;
  const bd = (b.mo === 2 && b.d === 29 && !isLeap(from.y)) ? 28 : b.d;
  if (from.mo < b.mo || (from.mo === b.mo && from.d < bd)) age--;
  return age;
}

/* ---------------- persistence ---------------- */
const chatKey = ctx => 'harmony-archivist-chat-' + meId(ctx);
function loadHistory(ctx) {
  const id = meId(ctx);
  if (history && historyFor === id) return history;
  historyFor = id; history = [];
  try {
    const raw = JSON.parse(localStorage.getItem(chatKey(ctx)) || '[]');
    if (Array.isArray(raw)) history = raw.filter(m => m && typeof m.text === 'string').slice(-CHAT_CAP);
  } catch { /* corrupted storage -> start fresh */ }
  return history;
}
function persistHistory(ctx) {
  try { localStorage.setItem(chatKey(ctx), JSON.stringify((history || []).slice(-CHAT_CAP))); } catch { /* storage full — chat just won't persist */ }
}
function pushMsg(ctx, who, text) {
  const h = loadHistory(ctx);
  h.push({ who, text });
  while (h.length > CHAT_CAP) h.shift();
  persistHistory(ctx);
  return h[h.length - 1];
}
// F1 guard: localStorage access itself can throw (storage disabled /
// WebView restrictions). backdrop() and muted() run inside archivistView's
// render, so a bare getItem throw used to kill the whole Harmony tab.
const lsGet = k => { try { return localStorage.getItem(k); } catch { return null; } };
const backdrop = () => { const b = lsGet(LS_BACKDROP); return BACKDROPS.some(x => x.id === b) ? b : 'library'; };
const muted = () => lsGet(LS_MUTED) === '1';

/* ---------------- greeting ---------------- */
function greeting(ctx) {
  const me = meMember(ctx);
  const name = firstName(me?.name) || 'friend';
  const bits = [`Hello, ${name} 💛 I'm Harmony, your family archivist. Ask me about birthdays, memories, letters, or what's coming up — I keep it all right here in the vault.`];
  const nexts = upcomingBirthdays(ctx, 1);
  if (nexts.length) {
    const { member, occ } = nexts[0];
    bits.push(occ.daysAway === 0
      ? `And today is ${firstName(member.name)}'s birthday — turning ${occ.turningAge}! 🎂`
      : `Next up: ${firstName(member.name)}'s birthday on ${fmtMonthDay(occ)} (turning ${occ.turningAge}, ${occ.daysAway} day${occ.daysAway === 1 ? '' : 's'} away).`);
  }
  bits.push('Or tap “Ask me a question” and tell me a story — I\'ll draft it as a memory, and it only saves when you say so.');
  return bits.join(' ');
}

/* ---------------- vault rule engine ---------------- */
function upcomingBirthdays(ctx, n = 3) {
  return (ctx.state.members || [])
    .map(member => ({ member, occ: nextBirthday(member.birthday) }))
    .filter(x => x.occ)
    .sort((a, b) => a.occ.daysAway - b.occ.daysAway)
    .slice(0, n);
}
function findMember(ctx, text) {
  const t = ' ' + String(text || '').toLowerCase() + ' ';
  let best = null;
  for (const m of ctx.state.members || []) {
    const full = String(m.name || '').toLowerCase();
    const first = firstName(m.name).toLowerCase();
    if (full && t.includes(' ' + full + ' ')) return m;
    if (first && first.length > 2 && t.includes(' ' + first + ' ') && !best) best = m;
  }
  return best;
}
function memoriesOf(ctx, memberId) {
  return (ctx.state.memories || []).filter(m => m.memberId === memberId)
    .slice().sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
}
function excerpt(s, n = 90) {
  const t = String(s || '').replace(/\s+/g, ' ').trim();
  return t.length > n ? t.slice(0, n - 1) + '…' : t;
}
function listMemories(ctx, list, emptyText) {
  if (!list.length) return emptyText;
  return list.slice(0, 5).map(m =>
    `• “${m.title}” (${m.date ? fmtDate(m.date) : 'no date'})${m.story ? ' — ' + excerpt(m.story) : ''}`).join('\n') +
    (list.length > 5 ? `\n…and ${list.length - 5} more in the Timeline.` : '');
}

// Returns {text, laugh?} or null when nothing matches (-> interview mode).
function vaultAnswer(ctx, raw) {
  const text = String(raw || '');
  const t = ' ' + text.toLowerCase().replace(/[?!.,]/g, ' ') + ' ';
  const today = todayYMD();
  const todayStr = `${today.y}-${String(today.mo).padStart(2, '0')}-${String(today.d).padStart(2, '0')}`;

  // Greetings / thanks
  if (/^\s*(hi|hello|hey|good morning|good afternoon|good evening)\b/i.test(text.trim()))
    return { text: `Hello, ${firstName(meMember(ctx)?.name) || 'friend'} 💛 Lovely to see you. Ask me about the family, or tap “Ask me a question” and tell me a story.`, laugh: true };
  if (/\b(thank you|thanks)\b/i.test(text))
    return { text: 'You\'re so welcome. Keeping this family\'s story safe is my favorite job. 💛' };

  // On this day
  if (/\bon this day\b/.test(t) || (/\btoday\b/.test(t) && /\bmemor/.test(t))) {
    const hits = (ctx.state.memories || []).filter(m => {
      const p = parseYMD(m.date); return p && p.mo === today.mo && p.d === today.d;
    });
    return { text: hits.length
      ? `On this day in the vault:\n${listMemories(ctx, hits, '')}`
      : `No memories in the vault fall on ${fmtMonthDay(today)} yet — today could be the day we add one. Tell me a story?` };
  }

  // Birthdays
  if (/\bbirthday/.test(t)) {
    const who = findMember(ctx, text);
    if (who && parseYMD(who.birthday)) {
      const occ = nextBirthday(who.birthday);
      const age = ageNow(who.birthday);
      return { text: `${who.name}'s birthday is ${fmtDate(who.birthday)}${age != null ? ` — currently ${age}` : ''}. Next celebration: ${fmtMonthDay(occ)}, turning ${occ.turningAge}${occ.daysAway === 0 ? ' — that\'s today! 🎂' : ` (${occ.daysAway} day${occ.daysAway === 1 ? '' : 's'} away)`}.` };
    }
    const list = upcomingBirthdays(ctx, 5);
    if (!list.length) return { text: 'No birthdays are saved in the vault yet — add them on the Family tab and I\'ll keep track of every one.' };
    return { text: 'Upcoming birthdays:\n' + list.map(({ member, occ }) =>
      `• ${member.name} — ${fmtMonthDay(occ)}, turning ${occ.turningAge}${occ.daysAway === 0 ? ' (today! 🎂)' : ` (${occ.daysAway}d)`}`).join('\n') };
  }

  // Letters
  if (/\bletter/.test(t)) {
    const letters = ctx.state.letters || [];
    const ready = letters.filter(l => !l.openDate || l.openDate <= todayStr);
    const sealed = letters.filter(l => l.openDate && l.openDate > todayStr);
    const nameOf = id => { const m = ctx.memberById(id); return m ? m.name : 'someone'; };
    let out = `The vault holds ${letters.length} letter${letters.length === 1 ? '' : 's'}: ${ready.length} ready to open, ${sealed.length} still sealed.`;
    if (ready.length) out += '\nReady now:\n' + ready.slice(0, 5).map(l => `• To ${nameOf(l.to)} from ${nameOf(l.from)}${l.occasion ? ' — ' + l.occasion : ''}`).join('\n');
    if (sealed.length) out += '\nStill sealed:\n' + sealed.slice(0, 5).map(l => `• To ${nameOf(l.to)} — opens ${fmtDate(l.openDate)}`).join('\n');
    return { text: out };
  }

  // Counts
  if (/\bhow many\b/.test(t) || /\bcount/.test(t)) {
    const letters = ctx.state.letters || [];
    const sealed = letters.filter(l => l.openDate && l.openDate > todayStr).length;
    return { text: `In the vault right now: ${(ctx.state.memories || []).length} memories, ${letters.length} letters (${sealed} still sealed), ${(ctx.state.events || []).filter(e => e.date >= todayStr).length} upcoming events, and ${(ctx.state.members || []).length} family members.` };
  }

  // Upcoming events
  if (/\bevent/.test(t) || /\bcoming up\b/.test(t) || /\bupcoming\b/.test(t) || /\bcalendar\b/.test(t)) {
    const evs = (ctx.state.events || []).filter(e => e.date >= todayStr)
      .slice().sort((a, b) => String(a.date).localeCompare(String(b.date)));
    const bds = upcomingBirthdays(ctx, 1);
    let out = evs.length
      ? 'Coming up:\n' + evs.slice(0, 5).map(e => `• ${e.title} — ${fmtDate(e.date)}`).join('\n')
      : 'No upcoming events on the calendar right now.';
    if (bds.length) out += `\nNext birthday: ${bds[0].member.name}, ${fmtMonthDay(bds[0].occ)}.`;
    return { text: out };
  }

  // Tell me about <person>
  const aboutMatch = text.match(/tell me about\s+(.+)/i) || text.match(/who is\s+(.+)/i);
  const who = aboutMatch ? findMember(ctx, aboutMatch[1]) : (/\babout\b/.test(t) ? findMember(ctx, text) : null);
  if (who) {
    const mems = memoriesOf(ctx, who.id);
    const age = ageNow(who.birthday);
    let out = `${who.name} — ${who.relation || 'family'}${who.memorial ? ', remembered with love' : ''}.`;
    if (parseYMD(who.birthday)) out += ` Born ${fmtDate(who.birthday)}${age != null ? ` (age ${age})` : ''}.`;
    out += ` There ${mems.length === 1 ? 'is 1 memory' : `are ${mems.length} memories`} about ${firstName(who.name)} in the vault.`;
    if (mems.length) out += `\nMost recent: “${mems[0].title}” (${mems[0].date ? fmtDate(mems[0].date) : 'no date'})${mems[0].story ? ' — ' + excerpt(mems[0].story) : ''}`;
    return { text: out };
  }

  // Memory search: "memories about Ilah", "remember the park", "search memories for ..."
  if (/\bmemor/.test(t) || /\bremember\b/.test(t) || /\bsearch\b/.test(t) || /\bfind\b/.test(t)) {
    const target = findMember(ctx, text);
    if (target) {
      const mems = memoriesOf(ctx, target.id);
      return { text: mems.length
        ? `Memories about ${target.name}:\n${listMemories(ctx, mems, '')}`
        : `No memories about ${target.name} yet — a perfect reason to tell me one. Tap “Ask me a question” and I'll draft it for you.` };
    }
    const stop = new Set(['memories', 'memory', 'remember', 'search', 'find', 'about', 'show', 'tell', 'what', 'were', 'there', 'any', 'the', 'and', 'for', 'with']);
    const words = [...new Set(text.toLowerCase().replace(/[^a-z0-9\s']/g, ' ').split(/\s+/).filter(w => w.length > 2 && !stop.has(w)))];
    if (words.length) {
      const hits = (ctx.state.memories || []).filter(m => {
        const hay = (m.title + ' ' + m.story + ' ' + (m.kind || '')).toLowerCase();
        return words.some(w => hay.includes(w));
      }).sort((a, b) => String(b.date || '').localeCompare(String(a.date || '')));
      if (hits.length) return { text: `I found ${hits.length} matching memor${hits.length === 1 ? 'y' : 'ies'}:\n${listMemories(ctx, hits, '')}` };
      return { text: `I couldn't find a memory matching “${excerpt(text, 60)}” yet. Maybe it's a story that hasn't been told — tell me, and I'll draft it as a new memory.` };
    }
  }

  return null;
}

/* ---------------- interview mode ---------------- */
function nextPrompt() {
  let idx = 0;
  try { idx = parseInt(localStorage.getItem(LS_PROMPT) || '0', 10) || 0; } catch { /* ignore */ }
  const p = PROMPTS[idx % PROMPTS.length];
  try { localStorage.setItem(LS_PROMPT, String((idx + 1) % PROMPTS.length)); } catch { /* ignore */ }
  return p;
}
function guessTitle(story, topic) {
  const first = String(story || '').split(/[.!?\n]/)[0].trim();
  const words = first.split(/\s+/).filter(Boolean).slice(0, 7).join(' ');
  if (words.length >= 8) return words.charAt(0).toUpperCase() + words.slice(1);
  return topic ? `A story about ${topic}` : 'A family moment';
}
function makeDraft(ctx, storyText) {
  const mentioned = findMember(ctx, storyText);
  return {
    title: guessTitle(storyText, awaitingStory?.topic),
    story: String(storyText).trim(),
    memberId: (mentioned || meMember(ctx) || {}).id || meId(ctx),
  };
}

/* ---------------- portrait / status ---------------- */
function setMode(ctx, next, statusText) {
  mode = next;
  const img = $('#arcPortrait');
  if (img && FRAMES[next]) img.src = FRAMES[next];
  const st = $('#arcStatus');
  if (st && statusText != null) st.textContent = statusText;
}
function startBlink(ctx) {
  const loop = () => {
    later(() => {
      if (mode === 'idle') {
        setMode(ctx, 'blink');
        later(() => { if (mode === 'blink') setMode(ctx, 'idle', defaultStatus()); }, 120);
      }
      loop();
    }, 3500 + Math.random() * 1500);
  };
  loop();
}
function defaultStatus() {
  return engineNote ? `Harmony is here · ${engineNote}` : 'Harmony is here, listening.';
}
function laughBriefly(ctx) {
  if (mode === 'speaking' || mode === 'thinking') return;
  setMode(ctx, 'laugh');
  later(() => { if (mode === 'laugh') setMode(ctx, 'idle', defaultStatus()); }, 1600);
}

/* ---------------- speech ---------------- */
function cleanForSpeech(text) {
  return String(text || '')
    .replace(/[\u{1F000}-\u{1FAFF}\u{2600}-\u{27BF}\u{2190}-\u{21FF}\u{FE0F}]/gu, '')
    .replace(/[•*#>_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 600);
}
async function speakReply(ctx, text) {
  if (muted() || typeof ctx.speak !== 'function') return;
  const clean = cleanForSpeech(text);
  if (!clean) return;
  setMode(ctx, 'speaking', 'Harmony is speaking…');
  const startedAt = Date.now();
  // Speech-stall handling: at 4s pending, say so; the 10s device fallback
  // itself happens inside speakHarmony (voice.js fetch timeout).
  const stallTimer = setTimeout(() => {
    if (mode === 'speaking') setMode(ctx, 'speaking', 'Getting her voice ready…');
  }, 4000);
  let engine = '';
  try {
    engine = await ctx.speak(clean);
    engineNote = engine === 'sarah' ? "Sarah's voice" : 'device voice';
  } catch { engineNote = 'device voice'; engine = 'device'; }
  clearTimeout(stallTimer);
  const elapsed = Date.now() - startedAt;
  const stallNote = (elapsed > 10000 || (engine === 'device' && elapsed >= 4000))
    ? "Switched to the device voice so she doesn't keep you waiting." : '';
  if (mode === 'speaking') setMode(ctx, 'idle', stallNote || defaultStatus());
}

/* ---------------- chat DOM ---------------- */
function bubbleHTML(ctx, m) {
  const esc = s => escOf(ctx, s);
  const body = esc(m.text).replace(/\n/g, '<br>');
  return m.who === 'me'
    ? `<div class="arc-msg arc-me"><div class="arc-bubble">${body}</div></div>`
    : `<div class="arc-msg arc-her"><div class="arc-bubble"><span class="arc-who">Harmony</span>${body}</div></div>`;
}
function insertInList(list, html) {
  // #arcDraftSlot lives inside the scroll region and stays last, so new
  // bubbles / the typing indicator go in just before it.
  const slot = list.querySelector('#arcDraftSlot');
  if (slot) slot.insertAdjacentHTML('beforebegin', html);
  else list.insertAdjacentHTML('beforeend', html);
}
function appendBubble(ctx, m) {
  const list = $('#arcList');
  if (!list) return;
  insertInList(list, bubbleHTML(ctx, m));
  list.scrollTop = list.scrollHeight;
}
function showTyping(ctx) {
  const list = $('#arcList');
  if (!list || $('#arcTyping')) return;
  insertInList(list,
    '<div class="arc-msg arc-her" id="arcTyping"><div class="arc-bubble arc-typing" aria-label="Harmony is typing"><span></span><span></span><span></span></div></div>');
  list.scrollTop = list.scrollHeight;
}
function removeTyping() { $('#arcTyping')?.remove(); }
function renderDraft(ctx) {
  const slot = $('#arcDraftSlot');
  if (!slot) return;
  if (!pendingDraft) { slot.innerHTML = ''; return; }
  const esc = s => escOf(ctx, s);
  const about = ctx.memberById(pendingDraft.memberId);
  const canPolish = typeof ctx.draftStory === 'function' && typeof ctx.geminiKey === 'function' && !!ctx.geminiKey();
  slot.innerHTML = `<div class="arc-draft">
    <div class="arc-draft-tag">📝 Memory draft — not saved yet</div>
    <label>Title<input id="arcDraftTitle" value="${esc(pendingDraft.title)}"></label>
    <label>About<select id="arcDraftMember">${(ctx.state.members || []).map(m =>
      `<option value="${esc(m.id)}" ${m.id === pendingDraft.memberId ? 'selected' : ''}>${esc(m.name)}</option>`).join('')}</select></label>
    <label>Story<textarea id="arcDraftStory" rows="4">${esc(pendingDraft.story)}</textarea></label>
    <div class="arc-draft-row">
      <button type="button" class="arc-btn arc-primary" id="arcDraftSave">Save to Timeline</button>
      ${canPolish ? '<button type="button" class="arc-btn" id="arcDraftPolish">✨ Polish with AI</button>' : ''}
      <button type="button" class="arc-btn arc-ghost" id="arcDraftDiscard">Discard</button>
    </div>
    ${about ? `<div class="arc-draft-note">About ${esc(about.name)} · saves only when you tap Save.</div>` : ''}
  </div>`;
  const titleEl = $('#arcDraftTitle'), storyEl = $('#arcDraftStory'), memberEl = $('#arcDraftMember');
  if (titleEl) titleEl.oninput = () => { pendingDraft.title = titleEl.value; };
  if (storyEl) storyEl.oninput = () => { pendingDraft.story = storyEl.value; };
  if (memberEl) memberEl.onchange = () => { pendingDraft.memberId = memberEl.value; renderDraft(ctx); };
  const saveBtn = $('#arcDraftSave');
  if (saveBtn) saveBtn.onclick = () => saveDraft(ctx);
  const discardBtn = $('#arcDraftDiscard');
  if (discardBtn) discardBtn.onclick = () => {
    pendingDraft = null; renderDraft(ctx);
    const reply = 'No problem — that draft is gone, nothing was saved. Tell me another one whenever you\'re ready.';
    pushMsg(ctx, 'harmony', reply); appendBubble(ctx, { who: 'harmony', text: reply });
  };
  const polishBtn = $('#arcDraftPolish');
  if (polishBtn) polishBtn.onclick = () => polishDraft(ctx, polishBtn);
}
async function polishDraft(ctx, btn) {
  if (!pendingDraft) return;
  btn.disabled = true; btn.textContent = '✨ Polishing…';
  try {
    const about = ctx.memberById(pendingDraft.memberId);
    const d = await ctx.draftStory({ key: ctx.geminiKey(), memberName: about?.name || '', title: pendingDraft.title, words: pendingDraft.story });
    if (d && (d.title || d.story)) {
      pendingDraft = { ...pendingDraft, title: d.title || pendingDraft.title, story: d.story || pendingDraft.story };
      ctx.toast('Draft polished — check it over, then Save when it sounds right.');
    }
  } catch (e) {
    ctx.toast((e && e.message) || 'Polish failed — your draft is unchanged.');
  } finally {
    renderDraft(ctx); // failure path leaves pendingDraft exactly as it was
  }
}
function saveDraft(ctx) {
  if (!pendingDraft) return;
  const today = todayYMD();
  const mem = {
    id: ctx.uid(), memberId: pendingDraft.memberId, kind: 'Little moment',
    title: pendingDraft.title.trim() || 'A family moment', story: pendingDraft.story.trim(),
    date: `${today.y}-${String(today.mo).padStart(2, '0')}-${String(today.d).padStart(2, '0')}`,
    photo: '', voice: '', favorite: false,
  };
  if (!mem.story) { ctx.toast('The draft story is empty — add a few words first.'); return; }
  ctx.state.memories.push(mem);
  try { ctx.save(); } catch { ctx.state.memories.pop(); ctx.toast('Could not save — device storage may be full.'); return; }
  pendingDraft = null; awaitingStory = null;
  renderDraft(ctx);
  laughBriefly(ctx);
  const reply = `Saved 💛 “${mem.title}” is now on the Timeline, kept safe in the vault.`;
  pushMsg(ctx, 'harmony', reply); appendBubble(ctx, { who: 'harmony', text: reply });
  speakReply(ctx, reply);
}

/* ---------------- conversation flow ---------------- */
async function deliver(ctx, reply) {
  removeTyping();
  const text = typeof reply === 'string' ? reply : reply.text;
  pushMsg(ctx, 'harmony', text);
  appendBubble(ctx, { who: 'harmony', text });
  if (reply && reply.laugh) laughBriefly(ctx);
  await speakReply(ctx, text);
}
async function handleUserText(ctx, rawText) {
  const text = String(rawText || '').trim();
  if (!text) return;
  pushMsg(ctx, 'me', text);
  appendBubble(ctx, { who: 'me', text });
  showTyping(ctx);

  // Interview answer? A substantive reply while a question is open becomes a
  // draft — unless it's really a vault question, which the engine answers.
  const substantive = text.split(/\s+/).filter(Boolean).length >= 4 && text.length >= 15;
  if (awaitingStory && substantive && !vaultAnswer(ctx, text)) {
    pendingDraft = makeDraft(ctx, text);
    awaitingStory = null;
    renderDraft(ctx);
    const slot = $('#arcDraftSlot');
    if (slot) slot.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    await deliver(ctx, 'What a lovely thing to keep. I\'ve drafted it as a memory below — read it over, change anything, and tap “Save to Timeline” when it sounds right. Nothing saves until you do.');
    return;
  }

  setMode(ctx, 'thinking', 'Harmony is thinking…');
  await new Promise(r => setTimeout(r, 450));
  if (mode === 'thinking') setMode(ctx, 'idle', defaultStatus());

  const answer = vaultAnswer(ctx, text);
  if (answer) { awaitingStory = null; await deliver(ctx, answer); return; }

  // Interview mode: ask the next story-drawing question.
  const p = nextPrompt();
  awaitingStory = { topic: p.topic };
  await deliver(ctx, `I'd love to hear that story. Let me ask you this: ${p.q}`);
}

/* ---------------- view ---------------- */
export function archivistView(ctx) {
  lastCtx = ctx;
  const esc = s => escOf(ctx, s);
  const h = loadHistory(ctx);
  const msgs = h.length ? h : [{ who: 'harmony', text: greeting(ctx) }];
  const bd = backdrop();
  const hasMic = typeof window !== 'undefined' && !!(window.SpeechRecognition || window.webkitSpeechRecognition);
  return `<div class="arc-wrap">
  <section class="arc-stage backdrop-${bd}" id="arcStage">
    <img class="arc-portrait" id="arcPortrait" src="${FRAMES.idle}" alt="Harmony, the family archivist">
    <div class="arc-status" id="arcStatus">${esc(defaultStatus())}</div>
    <details class="arc-settings-details">
      <summary>🎨 Backdrop &amp; voice</summary>
      <div class="arc-settings" role="group" aria-label="Portrait backdrop">
        ${BACKDROPS.map(b => `<button type="button" class="arc-chip ${b.id === bd ? 'arc-on' : ''}" data-arc-backdrop="${b.id}">${b.label}</button>`).join('')}
        <button type="button" class="arc-chip" id="arcMute">${muted() ? '🔇 Voice off' : '🔊 Voice on'}</button>
      </div>
    </details>
  </section>
  <section class="arc-chat">
    <div class="arc-list" id="arcList">${msgs.map(m => bubbleHTML(ctx, m)).join('')}<div id="arcDraftSlot"></div></div>
    <div class="arc-chips">
      <button type="button" class="arc-chip" data-arc-ask="When is the next birthday?">🎂 Next birthday</button>
      <button type="button" class="arc-chip" data-arc-ask="How many memories, letters and events are in the vault?">🗄️ Vault counts</button>
      <button type="button" class="arc-chip" data-arc-ask="What happened on this day?">📅 On this day</button>
      <button type="button" class="arc-chip" id="arcInterview">💬 Ask me a question</button>
    </div>
    <div class="arc-composer">
      <input id="arcInput" type="text" placeholder="Ask Harmony, or tell her a story…" autocomplete="off" enterkeyhint="send">
      ${hasMic ? '<button type="button" class="arc-btn arc-mic" id="arcMic" aria-label="Speak your message">🎤</button>' : ''}
      <button type="button" class="arc-btn arc-primary" id="arcSend">Send</button>
    </div>
  </section>
</div>`;
}

/* ---------------- bind ---------------- */
export function bindArchivist(ctx) {
  lastCtx = ctx;
  clearTimers();
  mode = 'idle';
  const list = $('#arcList');
  if (!list) return; // archivist tab not on screen

  // First open: persist the greeting the view rendered.
  if (!loadHistory(ctx).length) pushMsg(ctx, 'harmony', greeting(ctx));
  list.scrollTop = list.scrollHeight;

  startBlink(ctx);
  renderDraft(ctx);

  // Backdrop choices
  document.querySelectorAll('[data-arc-backdrop]').forEach(b => {
    b.onclick = () => {
      try { localStorage.setItem(LS_BACKDROP, b.dataset.arcBackdrop); } catch { /* ignore */ }
      const stage = $('#arcStage');
      if (stage) { stage.className = 'arc-stage backdrop-' + b.dataset.arcBackdrop; }
      document.querySelectorAll('[data-arc-backdrop]').forEach(x => x.classList.toggle('arc-on', x === b));
    };
  });

  // Mute toggle
  const muteBtn = $('#arcMute');
  if (muteBtn) muteBtn.onclick = () => {
    const next = !muted();
    try { localStorage.setItem(LS_MUTED, next ? '1' : '0'); } catch { /* ignore */ }
    muteBtn.textContent = next ? '🔇 Voice off' : '🔊 Voice on';
    ctx.toast(next ? 'Harmony\'s voice is off.' : 'Harmony\'s voice is on.');
  };

  // Composer
  const input = $('#arcInput');
  const send = () => {
    const v = input ? input.value : '';
    if (input) input.value = '';
    handleUserText(ctx, v);
  };
  const sendBtn = $('#arcSend');
  if (sendBtn) sendBtn.onclick = send;
  if (input) input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); send(); } };

  // Suggestion chips
  document.querySelectorAll('[data-arc-ask]').forEach(b => {
    b.onclick = () => handleUserText(ctx, b.dataset.arcAsk);
  });
  const interviewBtn = $('#arcInterview');
  if (interviewBtn) interviewBtn.onclick = async () => {
    const p = nextPrompt();
    awaitingStory = { topic: p.topic };
    showTyping(ctx);
    setMode(ctx, 'thinking', 'Harmony is thinking…');
    await new Promise(r => setTimeout(r, 350));
    if (mode === 'thinking') setMode(ctx, 'idle', defaultStatus());
    await deliver(ctx, p.q);
  };

  // Mic (only rendered when the API exists)
  const micBtn = $('#arcMic');
  if (micBtn) {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) micBtn.onclick = () => {
      try {
        const rec = new SR();
        rec.lang = 'en-US'; rec.interimResults = false; rec.maxAlternatives = 1;
        micBtn.textContent = '🎙️';
        rec.onresult = e => {
          const said = e.results?.[0]?.[0]?.transcript || '';
          if (input) input.value = said;
          if (said.trim()) send();
        };
        rec.onend = () => { micBtn.textContent = '🎤'; };
        rec.onerror = () => { micBtn.textContent = '🎤'; ctx.toast('Microphone did not catch that — try again or type it.'); };
        rec.start();
      } catch { ctx.toast('Voice input is not available here.'); }
    };
  }
}
