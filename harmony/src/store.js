// Local-first store. When Firebase is configured (see firebase.js / .env.example)
// the same shapes sync to Firestore; without config everything stays on-device.
const KEY = 'harmony-vault-v1';
const sample = () => ({
  members: [
    { id: 'owner', name: 'Owner', relation: 'Parent', role: 'owner', color: '#f2b544', birthday: '', email: '', phone: '', pinHash: '', memorial: false },
    { id: 'partner', name: 'Partner', relation: 'Parent', role: 'parent', color: '#e56b9f', birthday: '', email: '', phone: '', pinHash: '', memorial: false },
    { id: 'child1', name: 'Child One', relation: 'Child', role: 'child', color: '#39c2a5', birthday: '', email: '', phone: '', pinHash: '', memorial: false },
    { id: 'grandparent', name: 'Grandparent', relation: 'Grandparent', role: 'member', color: '#8fd14f', birthday: '', email: '', phone: '', pinHash: '', memorial: false },
  ],
  memories: [], letters: [], events: [], chores: [], groceries: [],
  messages: [], invites: [], connections: [], calls: [],
  presence: {}, settings: { geminiKey: '' },
});
let db;
try { db = JSON.parse(localStorage.getItem(KEY)) || sample(); } catch { db = sample(); }
// Shape guard: a valid-JSON-but-wrong-shape or partially-written vault must
// not crash renders — fill any missing collection from the sample defaults.
if (!db || typeof db !== 'object' || Array.isArray(db)) db = sample();
{ const s = sample(); for (const k of Object.keys(s)) if (db[k] === undefined) db[k] = s[k];
  for (const k of ['members','memories','letters','events','chores','groceries','messages','invites','connections','calls']) if (!Array.isArray(db[k])) db[k] = [];
  if (!db.settings || typeof db.settings !== 'object') db.settings = { geminiKey: '' };
  if (!db.presence || typeof db.presence !== 'object') db.presence = {}; }
export const state = db;
export function save() {
  try { localStorage.setItem(KEY, JSON.stringify(db)); }
  catch (e) { console.warn('save failed (storage full?)', e); throw e; }
  try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('harmony:changed')); } catch {}
}
export const uid = () => Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
export async function hashPin(pin, salt) {
  // crypto.subtle requires a secure context (https / localhost / native app).
  // On plain http:// or a very old WebView it is missing and the bare call
  // threw, locking the user out of PIN claim/login entirely.
  if (typeof crypto !== 'undefined' && crypto.subtle && typeof crypto.subtle.digest === 'function') {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(salt + ':' + pin));
    return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, '0')).join('');
  }
  // FALLBACK (security note, stated honestly): this is a fast, non-crypto
  // iterated hash — NOT equivalent to SHA-256 and NOT a security boundary.
  // PINs here are a family-grade convenience lock (see CLOUD-SYNC-PLAN), so
  // the fallback keeps the app usable on insecure contexts; it must never be
  // relied on as real credential hashing. Output is 64 hex chars so its shape
  // matches the SHA-256 path, but hashes are NOT interchangeable between the
  // two paths (a PIN set under one must be verified under the same one).
  let out = '';
  let h1 = 0x811c9dc5, h2 = 0x01000193;
  const s = String(salt) + ':' + String(pin);
  for (let round = 0; round < 64 && out.length < 64; round++) {
    for (let i = 0; i < s.length; i++) {
      h1 = Math.imul(h1 ^ s.charCodeAt(i), 0x01000193) >>> 0;
      h2 = Math.imul(h2 ^ (s.charCodeAt(i) + round), 0x85ebca6b) >>> 0;
    }
    out += h1.toString(16).padStart(8, '0') + h2.toString(16).padStart(8, '0');
  }
  return out.slice(0, 64);
}
export async function exportVault() {
  return saveJsonFile('harmony-legacy-vault-export.json', JSON.stringify(exportData(), null, 2));
}

/* Save a JSON file where the family can actually find it. Inside the Android
   app the old browser-download trick silently went nowhere (WebView has no
   download handler), so in the app we write the file with the Filesystem
   plugin and open the share sheet; in a plain browser we keep the download.
   Tries Documents, then Cache, then Data, then the Web Share API, and always
   reports the real error instead of swallowing it. */
async function saveJsonFile(filename, text) {
  const Plugins = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) || {};
  if (Plugins.Filesystem) {
    const FS = Plugins.Filesystem;
    let uri = '', firstErr = '';
    for (const dir of ['DOCUMENTS', 'CACHE', 'DATA']) {
      try {
        await FS.writeFile({ path: filename, data: text, directory: dir, encoding: 'utf8' });
        ({ uri } = await FS.getUri({ path: filename, directory: dir }));
        if (uri) break;
      } catch (e) { if (!firstErr) firstErr = (e && (e.message || e.code)) || String(e); }
    }
    if (uri && Plugins.Share) {
      try { await Plugins.Share.share({ title: filename, url: uri, dialogTitle: 'Save or share your vault file' }); return { status: 'shared' }; }
      catch (e) { /* share sheet dismissed or unavailable — the file is still written */ }
    }
    if (uri) return { status: 'saved' };
    // fall through to Web Share with the real error in hand
    try {
      const file = new File([text], filename, { type: 'application/json' });
      if (navigator.canShare && navigator.canShare({ files: [file] })) { await navigator.share({ files: [file], title: filename }); return { status: 'shared' }; }
    } catch (e) { /* user cancelled or share unsupported */ }
    return { status: 'failed', error: firstErr || 'Filesystem write failed on every directory' };
  }
  // Plain browser (e.g. iOS PWA): Web Share with a File first — a programmatic
  // anchor download of a Blob URL is unreliable on iOS Safari — then anchor.
  try {
    const file = new File([text], filename, { type: 'application/json' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: filename });
      return { status: 'shared' };
    }
  } catch (e) { /* share cancelled or unsupported — fall back to download */ }
  try {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = filename; a.click();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 0);
    return { status: 'download' };
  } catch (e) { return { status: 'failed', error: (e && (e.message || e.code)) || String(e) }; }
}

/* ---------- Export / Import JSON (move vault between webapp & standalone) ---------- */
export function exportData() {
  const { settings, presence, ...rest } = db;
  return { app: 'ai-harmony-legacy-keeper', version: 1, exportedAt: new Date().toISOString(),
    ...rest, members: db.members.map(({ pinHash, ...m }) => m) };
}
const COLLECTIONS = ['members','memories','letters','events','chores','groceries','messages','invites','connections'];
const ALIASES = { events: ['events','calendar'], groceries: ['groceries','grocery','groceryList'],
  memories: ['memories','memory'], letters: ['letters','letter'], chores: ['chores','chore'],
  messages: ['messages','message','dms'], members: ['members','member','family'] };
const pick = (o, keys) => { for (const k of keys) if (o?.[k] !== undefined && o?.[k] !== null && o?.[k] !== '') return o[k]; return ''; };
const fp = s => { let h = 5381; s = String(s); for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) >>> 0; return h.toString(36); };
const dateOnly = v => { const s = String(v || ''); const m = s.match(/\d{4}-\d{2}-\d{2}/); return m ? m[0] : (s ? new Date(s).toISOString?.().slice(0,10) || '' : ''); };

export function normalizeImport(raw) {
  let root = raw;
  if (root && typeof root === 'object' && !COLLECTIONS.some(c => Array.isArray(root[c])))
    root = root.vault || root.data || root.state || root.export || root;
  if (!root || typeof root !== 'object' || Array.isArray(root)) throw new Error('That file is not a Legacy Keeper vault JSON.');
  const get = c => { for (const k of (ALIASES[c] || [c])) if (Array.isArray(root[k])) return root[k]; return []; };
  const out = {};
  out.members = get('members').filter(m => m && (m.name || m.id)).map(m => ({
    id: String(m.id || 'imp-m-' + fp(m.name)), name: String(m.name || 'Family member'),
    relation: String(m.relation || m.relationship || 'Family'), role: ['owner','parent','member','child','viewer'].includes(m.role) ? m.role : 'member',
    color: String(m.color || ''), birthday: dateOnly(m.birthday || m.birthDate), email: String(m.email || ''),
    phone: String(m.phone || ''), pinHash: '', memorial: !!m.memorial }));
  out.memories = get('memories').filter(m => m && (m.title || m.story || m.body || m.text)).map(m => {
    const story = String(pick(m, ['story','body','text','words'])), title = String(m.title || story.slice(0, 60) || 'A family moment');
    const date = dateOnly(pick(m, ['date','createdAt','created_at'])) || new Date().toISOString().slice(0,10);
    return { id: String(m.id || 'imp-' + fp(title + story + date)), memberId: String(pick(m, ['memberId','member_id','aboutId','about']) || ''),
      kind: String(m.kind || m.type || 'Little moment'), title, story, date,
      photo: String(pick(m, ['photo','photoUrl','photo_url','image','imageUrl'])),
      voice: String(pick(m, ['voice','voiceUrl','voice_url','audio','audioUrl'])), favorite: !!m.favorite };
  });
  out.letters = get('letters').filter(l => l && (l.body || l.text)).map(l => ({
    id: String(l.id || 'imp-l-' + fp((l.body || l.text) + (l.openDate || ''))),
    to: String(pick(l, ['to','toId','recipientId'])), from: String(pick(l, ['from','fromId','senderId'])),
    openDate: dateOnly(pick(l, ['openDate','open_date','unlockDate'])), occasion: String(l.occasion || ''),
    body: String(l.body || l.text) }));
  out.events = get('events').filter(e => e && e.title).map(e => ({
    id: String(e.id || 'imp-e-' + fp(e.title + e.date)), title: String(e.title), date: dateOnly(e.date || e.start) }));
  out.chores = get('chores').filter(c => c && c.title).map(c => ({
    id: String(c.id || 'imp-c-' + fp(c.title + (c.assignee || ''))), title: String(c.title),
    assignee: String(pick(c, ['assignee','assigneeId','memberId'])), done: !!c.done }));
  out.groceries = get('groceries').filter(g => g && (g.item || g.name)).map(g => ({
    id: String(g.id || 'imp-g-' + fp(g.item || g.name)), item: String(g.item || g.name), done: !!(g.done || g.checked) }));
  out.messages = get('messages').filter(m => m && (m.body || m.text || m.voice)).map(m => ({
    id: String(m.id || 'imp-msg-' + fp((m.from||'') + (m.to||'') + (m.body||m.text||'') + (m.at||m.createdAt||''))),
    from: String(pick(m, ['from','fromId','senderId'])), to: String(pick(m, ['to','toId','recipientId'])),
    body: String(m.body || m.text || ''), voice: String(pick(m, ['voice','voiceUrl','audio'])),
    at: Number(m.at) || Date.parse(m.createdAt || '') || Date.now(), read: !!m.read }));
  out.invites = Array.isArray(root.invites) ? root.invites : [];
  out.connections = Array.isArray(root.connections) ? root.connections : [];
  const total = COLLECTIONS.reduce((n, c) => n + out[c].length, 0);
  if (!total) throw new Error('No members, memories, letters, or other vault data found in that file.');
  return out;
}
export function importCounts(data) {
  return Object.fromEntries(COLLECTIONS.map(c => [c, data[c]?.length || 0]));
}
const fingerprint = (c, x) => fp(JSON.stringify(
  c === 'memories' ? [x.memberId, x.title, x.story, x.date] :
  c === 'letters' ? [x.to, x.from, x.body, x.openDate] :
  c === 'messages' ? [x.from, x.to, x.body, x.at] :
  c === 'events' ? [x.title, x.date] :
  c === 'chores' ? [x.title, x.assignee] :
  c === 'groceries' ? [x.item] : [x.id]));
export function backupBeforeImport() {
  try { localStorage.setItem('harmony-vault-backup-' + Date.now(), JSON.stringify(exportData())); } catch {}
  saveJsonFile('harmony-vault-backup-before-import.json', JSON.stringify(exportData(), null, 2));
}
export function importData(data, mode = 'merge') {
  const added = {}, skipped = {};
  const nameKey = n => String(n || '').trim().toLowerCase();
  if (mode === 'replace') {
    const pins = new Map(db.members.map(m => [m.id, m.pinHash]));
    const pinsByName = new Map(db.members.map(m => [nameKey(m.name), m.pinHash]));
    for (const c of COLLECTIONS) {
      if (data[c]?.length) { db[c] = data[c]; added[c] = data[c].length; } else skipped[c] = 0;
    }
    db.members = db.members.map(m => ({ ...m, pinHash: pins.get(m.id) || pinsByName.get(nameKey(m.name)) || '' }));
    save();
    return { added, skipped, mode };
  }
  // merge: map imported member ids onto existing people (by id, then name)
  const idMap = new Map();
  added.members = 0; skipped.members = 0;
  for (const m of data.members) {
    const existing = db.members.find(x => x.id === m.id) || db.members.find(x => nameKey(x.name) === nameKey(m.name));
    if (existing) { idMap.set(m.id, existing.id); skipped.members++; }
    else { db.members.push(m); idMap.set(m.id, m.id); added.members++; }
  }
  const remap = id => idMap.get(id) || id;
  for (const c of COLLECTIONS.filter(c => c !== 'members')) {
    added[c] = 0; skipped[c] = 0;
    const seenIds = new Set(db[c].map(x => x.id));
    const seenFp = new Set(db[c].map(x => fingerprint(c, x)));
    for (let x of data[c]) {
      x = { ...x };
      if (x.memberId) x.memberId = remap(x.memberId);
      if (x.assignee) x.assignee = remap(x.assignee);
      if (x.to) x.to = remap(x.to);
      if (x.from) x.from = remap(x.from);
      if (seenIds.has(x.id) || seenFp.has(fingerprint(c, x))) { skipped[c]++; continue; }
      db[c].push(x); seenIds.add(x.id); seenFp.add(fingerprint(c, x)); added[c]++;
    }
  }
  save();
  return { added, skipped, mode };
}
