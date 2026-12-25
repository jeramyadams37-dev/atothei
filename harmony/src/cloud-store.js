// Cloud store — Firestore-backed twin of store.js with the SAME interface
// (state, save, uid, hashPin, export/import helpers) so app.js can swap its
// import line once the UI wiring lands. Until initCloud() succeeds the module
// behaves exactly like the local store: state is mirrored to a localStorage
// cache and save() only writes that cache.
//
// Model: one family = families/{familyId} plus a subcollection per vault
// collection (members, memories, ...). Firestore is the source of truth once
// signed in; save() write-through diffs state against the last-synced shadow
// and batch-writes changes. Presence stays device-local (never synced).
// Settings stay device-local too, EXCEPT the owner-only secrets document
// (families/{familyId}/settings/owner — ElevenLabs key), which lives in
// Firestore behind the owner role; see getOwnerSettings/setOwnerSettings.
//
// Identity: Firebase anonymous auth gives every device a uid. Claiming a
// profile writes claimedByUid + a uidIndex/{uid} doc the security rules use
// in place of custom claims (no Cloud Functions on the Spark plan).
// PINs are family-grade convenience, NOT strong auth — see the plan doc.
import { initFirebase } from './firebase.js';
import { uid, hashPin, normalizeImport, importCounts } from './store.js';
import { buildRosterProjection } from './seed.js';
export { buildRosterProjection };

export { uid, hashPin, normalizeImport, importCounts };

const FS_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
const AUTH_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js';
let fsP = null, authP = null;
const fs = () => (fsP ||= import(FS_URL));
const authMod = () => (authP ||= import(AUTH_URL));

export const SYNCED = ['members', 'memories', 'letters', 'events', 'chores', 'groceries', 'messages', 'invites', 'connections', 'calls'];
const CACHE_KEY = 'harmony-vault-cloud-v1';
const SESSION_KEY = 'harmony-cloud-session';

const blank = () => ({
  members: [], memories: [], letters: [], events: [], chores: [], groceries: [],
  messages: [], invites: [], connections: [], calls: [],
  presence: {}, settings: { geminiKey: '' },
});

export const state = blank();
function syncEvent(ok, error, syncState) {
  const state = syncState || (ok ? 'synced' : 'problem');
  try {
    window.dispatchEvent(new CustomEvent('harmony:sync', {
      detail: error ? { ok, state, error: String(error?.message || error) } : { ok, state },
    }));
  } catch { /* no window (tests) */ }
}
let setupState = 'unknown'; // 'unknown' | 'not-setup' | 'setup'
let isMemberDevice = false;
let fullSyncStarted = false;
let rosterMembersCache = [];
export const cloudSetupState = () => setupState;
export const rosterMembers = () => rosterMembersCache;
export const isMember = () => isMemberDevice;
let fb = null;              // { app, auth, db, storage } from initFirebase()
let familyId = null;
let shadow = {};            // collection -> Map(id -> JSON) last-synced contents
let unsubs = [];
let flushChain = Promise.resolve();

function cacheLocal() {
  try {
    const { presence, settings, ...collections } = state;
    localStorage.setItem(CACHE_KEY, JSON.stringify({ familyId, collections, settings }));
  } catch (e) { console.warn('cloud cache failed', e); }
}
function loadCache() {
  try {
    const raw = JSON.parse(localStorage.getItem(CACHE_KEY));
    if (!raw?.collections) return false;
    for (const c of SYNCED) state[c] = Array.isArray(raw.collections[c]) ? raw.collections[c] : [];
    if (raw.settings) state.settings = raw.settings;
    return true;
  } catch { return false; }
}
loadCache();

export const cloudReady = () => !!fb && !!familyId;
export const currentFamilyId = () => familyId;
export const currentUid = () => fb?.auth?.currentUser?.uid || '';

/* ---------- connect + subscribe ---------- */
function applyRosterProjection(rows) {
  rosterMembersCache = Array.isArray(rows) ? rows : [];
  if (fullSyncStarted) return;
  // Pre-claim, the sign-in roster renders from the projection. Map it onto
  // the members shape app.js expects; `claimed` becomes a pinHash sentinel
  // (never a real hash) so the UI shows Enter PIN vs Claim correctly.
  state.members = rosterMembersCache.map(r => ({
    id: r.id, name: r.name, nicknames: r.nickname ? [r.nickname] : [],
    relation: '', role: r.role || 'member', color: r.color || '',
    birthday: '', email: '', phone: '', pinHash: r.claimed ? '__claimed__' : '', memorial: !!r.memorial,
  }));
}
export async function startFullSync() {
  if (!fb || !familyId || fullSyncStarted) return;
  fullSyncStarted = true;
  const { collection, onSnapshot } = await fs();
  for (const c of SYNCED) {
    if (!shadow[c]) shadow[c] = new Map();
    const unsub = onSnapshot(collection(fb.db, 'families', familyId, c), snap => {
      const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }));
      state[c] = rows;
      shadow[c] = new Map(rows.map(r => [r.id, JSON.stringify(r)]));
      cacheLocal();
      try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('harmony:changed')); } catch {}
      if (setupState !== 'not-setup') syncEvent(true);
    }, err => {
      // Pre-claim, a members permission-denied is EXPECTED (not setup / not
      // a member yet) — never surface it as a sync problem.
      if (!isMemberDevice) { console.warn('pre-claim subscribe denied (expected)', c, err?.code || err); return; }
      console.warn('cloud subscribe failed for', c, err); syncEvent(false, err);
    });
    unsubs.push(unsub);
  }
}
/* (Re)write families/{id}/roster/main from current members. Members-only
   write: pre-claim failures are swallowed quietly by design. */
export async function syncRosterProjection() {
  if (!cloudReady() || !isMemberDevice) return false;
  try {
    const { doc, setDoc } = await fs();
    await setDoc(doc(fb.db, 'families', familyId, 'roster', 'main'), buildRosterProjection(state.members));
    return true;
  } catch (e) { console.warn('roster projection write skipped', e?.code || e); return false; }
}
/* Called by app.js right after seedFamily() succeeds on the sign-in screen:
   the seeding device wrote its own uidIndex inside seed, so it is now a
   member — start full sync and refresh the projection. */
export async function beginFullSyncAfterSetup() {
  setupState = 'setup'; isMemberDevice = true;
  await startFullSync();
  await syncRosterProjection();
  syncEvent(true);
}
export async function initCloud(fid) {
  fb = await initFirebase();
  if (!fb) return null;                       // no config → stay local
  const { signInAnonymously } = await authMod();
  if (!fb.auth.currentUser) await signInAnonymously(fb.auth);
  familyId = fid;
  try {
    const { enableIndexedDbPersistence } = await fs();
    await enableIndexedDbPersistence(fb.db);
  } catch (e) {
    if (e?.code !== 'failed-precondition' && e?.code !== 'unimplemented') console.warn('Firestore persistence unavailable', e);
  }
  shadow = {};
  for (const c of SYNCED) shadow[c] = new Map();
  // --- Pre-claim reads (readable by any signed-in device under the live
  // rules): family doc existence + roster projection. These decide setup
  // state BEFORE any membership-gated subscription is attempted.
  const { doc, getDoc, onSnapshot } = await fs();
  let familyExists = false, rosterEmpty = true, preReadError = null;
  try {
    const famSnap = await getDoc(doc(fb.db, 'families', familyId));
    familyExists = famSnap.exists();
  } catch (e) { preReadError = e; console.warn('family doc pre-read failed', e); }
  try {
    const rSnap = await getDoc(doc(fb.db, 'families', familyId, 'roster', 'main'));
    if (rSnap.exists()) { const rows = rSnap.data()?.members || []; rosterEmpty = !rows.length; applyRosterProjection(rows); }
  } catch (e) { if (!preReadError) preReadError = e; console.warn('roster pre-read failed', e); }
  // Membership check: our own uidIndex doc (written at claim / seed).
  try {
    const idx = await getDoc(doc(fb.db, 'families', familyId, 'uidIndex', currentUid()));
    isMemberDevice = idx.exists();
  } catch { isMemberDevice = false; }
  // Live roster updates pre-claim (second device sees claims flip).
  try {
    const unsub = onSnapshot(doc(fb.db, 'families', familyId, 'roster', 'main'), snap => {
      if (!snap.exists()) return;
      const rows = snap.data()?.members || [];
      if (rows.length) { rosterEmpty = false; if (setupState === 'not-setup') { setupState = 'setup'; syncEvent(true); } }
      applyRosterProjection(rows);
      try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('harmony:changed')); } catch {}
    }, err => { console.warn('roster subscribe failed (expected pre-setup)', err?.code || err); });
    unsubs.push(unsub);
  } catch {}
  if (!familyExists || rosterEmpty) {
    // NOT a sync failure — the family simply has not been set up yet.
    setupState = 'not-setup';
    syncEvent(false, null, 'not-setup');
    return fb;
  }
  setupState = 'setup';
  if (preReadError && !isMemberDevice) console.warn('pre-read error ignored for set-up family', preReadError);
  if (isMemberDevice) { await startFullSync(); syncEvent(true); }
  else syncEvent(true); // set up + reachable; roster is showing pre-claim
  return fb;
}
export function stopCloud() {
  unsubs.forEach(u => { try { u(); } catch {} });
  unsubs = []; fb = null; familyId = null; fullSyncStarted = false; isMemberDevice = false; setupState = 'unknown'; rosterMembersCache = [];
}

/* ---------- save: local cache + write-through diff ---------- */
export function save() {
  cacheLocal();
  try { if (typeof window !== 'undefined') window.dispatchEvent(new CustomEvent('harmony:changed')); } catch {}
  if (!cloudReady()) return Promise.resolve({ synced: false });
  flushChain = flushChain.then(flushDiffs).catch(e => { console.warn('cloud flush failed', e); syncEvent(false, e); });
  return flushChain;
}
async function flushDiffs() {
  const { doc, writeBatch } = await fs();
  let batch = writeBatch(fb.db), ops = 0;
  // Shadow is updated ONLY after a commit succeeds. (Before this fix the
  // shadow was updated optimistically while staging the batch: a failed
  // commit then looked 'synced' and that change was never retried — silent
  // data loss. Duplicates were never possible either way: writes are
  // batch.set by stable item id, so a retry is an idempotent overwrite.)
  let pendingShadow = [];
  const applyPending = () => { for (const [c, id, json] of pendingShadow) { if (json === null) shadow[c].delete(id); else shadow[c].set(id, json); } pendingShadow = []; };
  let membersTouched = false;
  const commitIfBig = async () => { if (ops >= 400) { await batch.commit(); applyPending(); batch = writeBatch(fb.db); ops = 0; } };
  for (const c of SYNCED) {
    const seen = new Set();
    for (const item of state[c]) {
      if (!item?.id) continue;
      seen.add(item.id);
      const json = JSON.stringify(item);
      if (shadow[c].get(item.id) !== json) {
        if (c === 'members') membersTouched = true;
        batch.set(doc(fb.db, 'families', familyId, c, item.id), { ...item });
        pendingShadow.push([c, item.id, json]); ops++;
        await commitIfBig();
      }
    }
    for (const id of [...shadow[c].keys()]) {
      if (!seen.has(id)) {
        if (c === 'members') membersTouched = true;
        batch.delete(doc(fb.db, 'families', familyId, c, id));
        pendingShadow.push([c, id, null]); ops++;
        await commitIfBig();
      }
    }
  }
  if (ops) { await batch.commit(); applyPending(); }
  const membersChanged = membersTouched;
  syncEvent(true);
  if (membersChanged) syncRosterProjection(); // quiet no-op pre-claim
  return { synced: true };
}

/* ---------- PIN claim / login (Firestore member docs) ---------- */
async function memberDoc(id) {
  const { doc, getDoc } = await fs();
  const snap = await getDoc(doc(fb.db, 'families', familyId, 'members', id));
  return snap.exists() ? { id: snap.id, ...snap.data() } : null;
}
async function writeUidIndex(member) {
  const { doc, setDoc } = await fs();
  await setDoc(doc(fb.db, 'families', familyId, 'uidIndex', currentUid()),
    { memberId: member.id, role: member.role || 'member', at: Date.now() });
}
function setSession(memberId) {
  try { localStorage.setItem(SESSION_KEY, JSON.stringify({ familyId, memberId, uid: currentUid() })); } catch {}
}
export function cloudSession() {
  try { return JSON.parse(localStorage.getItem(SESSION_KEY)); } catch { return null; }
}
export function clearCloudSession() { try { localStorage.removeItem(SESSION_KEY); } catch {} }

/* Claim an unclaimed profile: set its PIN (hashed, salted with the member id,
   same scheme as the local store) and bind this device's uid to it. */
export async function claimProfile(memberId, pin) {
  if (!cloudReady()) throw new Error('Cloud is not connected.');
  let m = null;
  try { m = await memberDoc(memberId); } catch { m = null; } // pre-claim read may be denied — roster knows the role
  if (m && m.pinHash) throw new Error('That profile is already claimed — enter its PIN instead.');
  const rosterEntry = rosterMembersCache.find(r => r.id === memberId);
  if (!m && !rosterEntry) throw new Error('That profile is not in this family.');
  if (rosterEntry?.claimed && !m) throw new Error('That profile is already claimed — enter its PIN instead.');
  const role = m?.role || rosterEntry?.role || 'member';
  const pinHash = await hashPin(pin, memberId);
  // uidIndex FIRST: it is the membership proof the rules check, and a device
  // may write its own index doc pre-membership. Only then can the members
  // write below pass the rules.
  await writeUidIndex({ id: memberId, role });
  isMemberDevice = true;
  const { doc, updateDoc } = await fs();
  await updateDoc(doc(fb.db, 'families', familyId, 'members', memberId),
    { pinHash, claimedByUid: currentUid(), claimedAt: Date.now() });
  setSession(memberId);
  await startFullSync();
  // Give the members snapshot a beat to land, then flip `claimed` in the
  // projection from the freshest state we have.
  const claimedMember = { ...(m || {}), id: memberId, name: rosterEntry?.name || m?.name || '', role, pinHash, claimedByUid: currentUid() };
  if (!state.members.some(x => x.id === memberId)) state.members = [...state.members.filter(x => !rosterMembersCache.length || x.id !== memberId), claimedMember];
  else state.members = state.members.map(x => x.id === memberId ? { ...x, pinHash, claimedByUid: currentUid() } : x);
  await syncRosterProjection();
  return { ...(m || claimedMember), pinHash };
}

/* Log in to an already-claimed profile with its PIN. */
export async function loginWithPin(memberId, pin) {
  if (!cloudReady()) throw new Error('Cloud is not connected.');
  // The member doc is membership-gated, so a fresh device cannot read it to
  // check the PIN until it is in the index. Write our own index entry first
  // (the rules allow a device to write its own), then read + verify, and
  // roll the entry back out if the PIN is wrong or the profile is not
  // claimable — a wrong PIN must never leave a device holding membership.
  const rosterEntry = rosterMembersCache.find(r => r.id === memberId);
  await writeUidIndex({ id: memberId, role: rosterEntry?.role || 'member' });
  let m = null;
  try { m = await memberDoc(memberId); } catch { m = null; }
  const h = m?.pinHash ? await hashPin(pin, memberId) : null;
  if (!m || !m.pinHash || h !== m.pinHash) {
    try { const { doc, deleteDoc } = await fs(); await deleteDoc(doc(fb.db, 'families', familyId, 'uidIndex', currentUid())); } catch {}
    isMemberDevice = false;
    if (m && !m.pinHash) throw new Error('That profile has not been claimed yet — claim it first.');
    if (m && m.pinHash) throw new Error('Wrong PIN.');
    throw new Error('That profile is not in this family.');
  }
  isMemberDevice = true;
  setSession(memberId);
  await startFullSync();
  await syncRosterProjection();         // heals a stale projection quietly
  return m;
}

/* Restore a session on this device: the saved member must still be bound to
   this device's anonymous uid. Returns the member or null. */
export async function restoreCloudSession() {
  const s = cloudSession();
  if (!s || !cloudReady() || s.familyId !== familyId) return null;
  const m = await memberDoc(s.memberId);
  if (!m || m.claimedByUid !== currentUid()) { clearCloudSession(); return null; }
  return m;
}

/* ---------- owner-only settings (ElevenLabs key lives here) ---------- */
export async function getOwnerSettings() {
  if (!cloudReady()) return {};
  const { doc, getDoc } = await fs();
  const snap = await getDoc(doc(fb.db, 'families', familyId, 'settings', 'owner'));
  return snap.exists() ? snap.data() : {};
}
export async function setOwnerSettings(patch) {
  if (!cloudReady()) throw new Error('Cloud is not connected.');
  const { doc, setDoc } = await fs();
  await setDoc(doc(fb.db, 'families', familyId, 'settings', 'owner'), patch, { merge: true });
}

/* ---------- export / import (same shapes as store.js) ---------- */
export function exportData() {
  const out = { app: 'ai-harmony-legacy-keeper', version: 1, exportedAt: new Date().toISOString(), familyId };
  for (const c of SYNCED) out[c] = state[c];
  out.members = state.members.map(({ pinHash, claimedByUid, ...m }) => m);
  return out;
}
export async function exportVault() {
  const text = JSON.stringify(exportData(), null, 2);
  const Plugins = (typeof window !== 'undefined' && window.Capacitor?.Plugins) || {};
  if (Plugins.Filesystem && Plugins.Share) {
    try {
      const r = await Plugins.Filesystem.writeFile({ path: 'harmony-legacy-vault-export.json', data: text, directory: 'DOCUMENTS', encoding: 'utf8' });
      await Plugins.Share.share({ title: 'harmony-legacy-vault-export.json', url: r.uri, dialogTitle: 'Save or share your vault file' });
      return { status: 'shared' };
    } catch (e) { console.warn('cloud export share failed, falling back', e); }
  }
  try {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    a.download = 'harmony-legacy-vault-export.json'; a.click();
    return { status: 'download' };
  } catch (e) { return { status: 'failed', error: (e && (e.message || e.code)) || String(e) }; }
}
/* Apply a normalized import (from store.js normalizeImport) to cloud state,
   then push via save(). Merge-by-id/name for members mirrors store.js. */
export function importData(data, mode = 'merge') {
  const nameKey = n => String(n || '').trim().toLowerCase();
  if (mode === 'replace') {
    for (const c of SYNCED) if (data[c]?.length) state[c] = data[c];
    save();
    return { mode };
  }
  const idMap = new Map();
  for (const m of data.members || []) {
    const existing = state.members.find(x => x.id === m.id) || state.members.find(x => nameKey(x.name) === nameKey(m.name));
    if (existing) idMap.set(m.id, existing.id);
    else { state.members.push(m); idMap.set(m.id, m.id); }
  }
  const remap = id => idMap.get(id) || id;
  for (const c of SYNCED.filter(c => c !== 'members')) {
    const seen = new Set(state[c].map(x => x.id));
    for (let x of data[c] || []) {
      x = { ...x };
      if (x.memberId) x.memberId = remap(x.memberId);
      if (x.assignee) x.assignee = remap(x.assignee);
      if (x.to) x.to = remap(x.to);
      if (x.from) x.from = remap(x.from);
      if (seen.has(x.id)) continue;
      state[c].push(x); seen.add(x.id);
    }
  }
  save();
  return { mode };
}
