import * as LocalStore from './store.js';
import * as CloudStore from './cloud-store.js';
import { draftStory } from './ai.js';
import { initFirebase } from './firebase.js';
import { archivistView, bindArchivist } from './archivist.js';
import { speakHarmony, synthesizeSarah } from './voice.js';
import { digestWindow, buildDigest, digestScript, digestToHtml } from './digest.js';
import { buildArchiveFiles, zipStore, archiveFilename } from './archive.js';
import { NOTIF_PRIMER_TEXT, primeThenRequest, getPermissionState, scheduleFamilyReminders, scheduleDigestNudge, notifyNow, initPushTokenCapture } from './notify.js';
import { saveOrShareFile } from './files.js';
import { createInvite, lookupInvite, redeemInvite, revokeInvite, inviteLink, shareBase, codeFromLocation, normalizeCode } from './invites.js';
import { seedFamily, migrateExport, SEED_FAMILY_ID } from './seed.js';

/* ---------- store boot: cloud if Firebase config exists, else local ---------- */
let Store = LocalStore;
let cloudMode = false;
let fb = null;
let cloudTimedOut = false;
try {
  const cloudPromise = CloudStore.initCloud(SEED_FAMILY_ID);
  let timer = null;
  const timeout = new Promise(res => { timer = setTimeout(() => res('__timeout'), 5000); });
  const result = await Promise.race([cloudPromise, timeout]);
  clearTimeout(timer);
  if (result && result !== '__timeout') {
    Store = CloudStore; cloudMode = true; fb = result;
    window.__harmonyFirebase = fb;
  } else if (result === '__timeout') {
    cloudTimedOut = true;
    cloudPromise.then(v => { if (v) CloudStore.stopCloud(); }).catch(() => {});
  }
} catch (e) { console.warn('cloud boot failed, staying local', e); }
const { state, save, uid, hashPin, exportVault, exportData, normalizeImport, importCounts, importData } = Store;
const backupBeforeImport = Store.backupBeforeImport || (() => {});
if (!cloudMode && !cloudTimedOut) {
  initFirebase().then(f => { window.__harmonyFirebase = f; if (f) toast('Firebase sync connected'); }).catch(() => {});
}
try { navigator.storage?.persist?.()?.catch?.(() => {}); } catch {}
try { if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && !(typeof window !== 'undefined' && window.Capacitor)) navigator.serviceWorker.register('sw.js').catch(() => {}); } catch {}
let lastChangeSig = '';
function changeSig() {
  return [state.members.length, state.memories.length, state.messages.length, state.letters.length, state.invites.length, state.messages[state.messages.length - 1]?.id || ''].join(':');
}
lastChangeSig = changeSig();
window.addEventListener('harmony:changed', () => {
  if (!me) return;
  const sig = changeSig();
  if (sig === lastChangeSig) return;
  lastChangeSig = sig;
  render();
  scheduleNotifyReschedule();
  checkWhileAliveAlerts();
});
/* Cloud session restore: result stashed, applied once `me` is declared below. */
var bootRestoredId = null;
if (cloudMode) {
  try {
    const restored = await CloudStore.restoreCloudSession();
    if (restored && !state.members.some(m => m.id === restored.id)) await new Promise(r => setTimeout(r, 600));
    if (restored && state.members.some(m => m.id === restored.id)) bootRestoredId = restored.id;
  } catch (e) { console.warn('cloud session restore failed', e); }
}
async function harmonySpeak(text) {
  const key = cloudMode
    ? (((await CloudStore.getOwnerSettings().catch(() => null))?.elevenLabsKey) || '')
    : (state.settings.elevenLabsKey || '');
  return (await speakHarmony(text, { key })).engine;
}
function archivistCtx() {
  return { state, me, memberById: member, esc, save, uid, toast, rerender: render, speak: harmonySpeak, draftStory, geminiKey: () => state.settings.geminiKey || '' };
}
/* One-line in-app primer before the browser's own mic/camera prompt.
   Promise-based; resolves true on Continue, false on Not now. */
function showMediaPrimer(kind) {
  return new Promise(resolve => {
    document.querySelector('#mediaPrimer')?.remove();
    const d = document.createElement('div'); d.className = 'call'; d.id = 'mediaPrimer';
    const copy = kind === 'camera'
      ? 'Your camera is only used for video calls and photos you choose to take.'
      : 'Your microphone is only used when you tap record or answer a call — never in the background.';
    d.innerHTML = `<div><h2>${kind === 'camera' ? '🎥' : '🎙️'} One quick thing</h2><p>${esc(copy)}</p>
    <div class="row" style="justify-content:center"><button class="primary" id="primerGo">Continue</button>
    <button id="primerNo">Not now</button></div></div>`;
    document.body.append(d);
    d.querySelector('#primerGo').onclick = () => { d.remove(); resolve(true); };
    d.querySelector('#primerNo').onclick = () => { d.remove(); resolve(false); };
  });
}
async function getMic(constraints) {
  if (typeof navigator === 'undefined' || !navigator.mediaDevices?.getUserMedia) throw new Error('Microphone/camera unavailable.');
  const kind = constraints?.video ? 'camera' : 'mic';
  let alreadyGranted = false;
  try {
    if (navigator.permissions?.query) {
      const st = await navigator.permissions.query({ name: kind === 'camera' ? 'camera' : 'microphone' });
      if (st?.state === 'granted') alreadyGranted = true;
    }
  } catch { /* permissions.query unavailable for this kind — use the primed flag alone */ }
  if (!alreadyGranted) {
    const flag = 'harmony-primed-' + kind;
    let primed = false;
    try { primed = !!localStorage.getItem(flag); } catch {}
    if (!primed) {
      const ok = await showMediaPrimer(kind);
      if (!ok) throw new Error(kind === 'camera'
        ? 'Camera not enabled — you can allow it next time you tap the camera.'
        : 'Microphone not enabled — you can allow it next time you tap record.');
      try { localStorage.setItem(flag, '1'); } catch {}
    }
  }
  return navigator.mediaDevices.getUserMedia(constraints);
}

/* ---------- notifications wiring (Stream E) ---------- */
function markMeaningful() { try { localStorage.setItem('harmony-meaningful', '1'); } catch {} }
const canManageMe = () => ['owner', 'parent'].includes(member(me)?.role);
let notifyBootChecked = false;
let notifyDebounce = null;
let prevMsgIds = null, prevInviteUses = null;
function inviteUseCount(inv) { return inv.uses != null ? inv.uses : (inv.usedBy ? 1 : 0); }
async function afterNotifyGranted() {
  try { await scheduleFamilyReminders(state, me); } catch {}
  if (canManageMe()) { try { await scheduleDigestNudge(); } catch {} }
  try {
    await initPushTokenCapture({
      onToken: token => {
        // Store the token only — never log its value.
        if (cloudMode) { const m = member(me); if (m) { m.pushToken = token; save(); } }
        else { try { localStorage.setItem('harmony-push-token', token); } catch {} }
      },
      onError: () => {},
    });
  } catch {}
}
function maybeNotifyBoot() {
  if (!me || notifyBootChecked) return;
  notifyBootChecked = true;
  getPermissionState().then(st => { if (st === 'granted') afterNotifyGranted(); }).catch(() => {});
}
function scheduleNotifyReschedule() {
  if (!me) return;
  clearTimeout(notifyDebounce);
  notifyDebounce = setTimeout(async () => {
    try { if ((await getPermissionState()) === 'granted') scheduleFamilyReminders(state, me); } catch {}
  }, 2000);
}
/* While-alive alerts: diff messages/invites on change. notifyNow() itself
   checks permission and never prompts; a false return is ignored. */
function checkWhileAliveAlerts() {
  if (!me) return;
  if (prevMsgIds === null) {
    prevMsgIds = new Set(state.messages.map(m => m.id));
    prevInviteUses = new Map(state.invites.map(i => [i.id, inviteUseCount(i)]));
    return; // initialize on first run without firing
  }
  for (const m of state.messages) {
    if (prevMsgIds.has(m.id)) continue;
    prevMsgIds.add(m.id);
    if (m.to === me && m.from !== me && (document.hidden || threadWith !== m.from)) {
      notifyNow({ title: member(m.from)?.name || 'A family member', body: 'Sent you a message' });
    }
  }
  for (const inv of state.invites) {
    const now = inviteUseCount(inv);
    const before = prevInviteUses.get(inv.id);
    prevInviteUses.set(inv.id, now);
    if (before != null && now > before && inv.createdBy === me) {
      notifyNow({ title: 'Good news', body: 'Your invite was used — the family just grew.' });
    }
  }
}
function notifyPrimerCardHtml() {
  if (!me) return '';
  try {
    if (!localStorage.getItem('harmony-meaningful')) return '';
    if (localStorage.getItem('harmony-notify-primed')) return '';
  } catch { return ''; }
  return `<div class="wrap" style="padding-bottom:0"><div class="card"><p>${esc(NOTIF_PRIMER_TEXT)}</p>
  <div class="row"><button class="primary" id="notifyPrimerYes">Sounds good</button><button class="ghost" id="notifyPrimerNo">Not now</button></div></div></div>`;
}

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const today = () => new Date().toISOString().slice(0, 10);
const getSessionMe = () => { try { return sessionStorage.getItem('harmony-me') || null; } catch { return null; } };
const setSessionMe = v => { try { if (v) sessionStorage.setItem('harmony-me', v); else sessionStorage.removeItem('harmony-me'); } catch {} };
let me = getSessionMe();
if (bootRestoredId) { me = bootRestoredId; setSessionMe(me); }
let tab = 'home', filterMember = 'everyone', threadWith = null, searchQ = '';
let renderedTab = null;
let quickMember = 'everyone', pendingQuick = null, pendingImport = null;
const PALETTE = ['#f2b544','#e56b9f','#39c2a5','#5aa9e6','#9b7ede','#f28bb4','#8fd14f','#d9b380'];
const colorOf = m => m.color || PALETTE[Math.max(0, state.members.indexOf(m)) % PALETTE.length];
const firstName = n => String(n || '').split(/\s+/)[0];
const orbName = n => String(n || '').replace(/^(Grandma|Grandpa|Grandmother|Grandfather)\s+/i, '').split(/\s+/)[0];
const member = id => state.members.find(m => m.id === id);
const baseInitials = n => String(n || '').split(/\s+/).filter(Boolean).map(w => w[0]).slice(0, 2).join('').toUpperCase();
/* E11: when two members would render identical initials (Jeramy/James -> JA),
   differentiate with first-name 2nd letter + surname initial (JeA vs JaA). */
const initials = n => {
  const base = baseInitials(n);
  if (!base) return base;
  const collides = state.members.some(m => m.name !== n && baseInitials(m.name) === base);
  if (!collides) return base;
  const words = String(n || '').split(/\s+/).filter(Boolean);
  const alt = ((words[0]?.[0] || '') + (words[0]?.[1] || '') + (words[1]?.[0] || words[0]?.[0] || '')).toUpperCase();
  return alt || base;
};

function toast(msg, onclick, opts = {}) {
  if (opts && opts.error) {
    const t = document.createElement('div'); t.className = 'toast toast-error'; t.setAttribute('role', 'alert');
    t.innerHTML = `<span class="toast-main">${esc(msg)}</span>${opts.detail ? `<span class="toast-detail">${esc(opts.detail)}</span>` : ''}<button class="toast-x" aria-label="Dismiss">✕</button>`;
    t.querySelector('.toast-x').onclick = e => { e.stopPropagation(); t.remove(); };
    t.onclick = () => { t.remove(); onclick && onclick(); };
    $('#toasts').append(t); // sticky: no auto-dismiss; tap or ✕ dismisses
    if (notifyGranted() && document.hidden) { try { new Notification('AI Harmony', { body: msg }); } catch (e) { /* WebView has no Web Notifications */ } }
    return;
  }
  const t = document.createElement('button'); t.className = 'toast'; t.textContent = msg;
  t.onclick = () => { t.remove(); onclick && onclick(); };
  $('#toasts').append(t); setTimeout(() => t.remove(), 6000);
  if (notifyGranted() && document.hidden) { try { new Notification('AI Harmony', { body: msg }); } catch (e) { /* WebView has no Web Notifications */ } }
}
/* ---- E3 sync-status pill ---- */
let lastSyncOk = true;
let syncState = (cloudMode && CloudStore.cloudSetupState() === 'not-setup') ? 'not-setup' : 'synced'; // 'synced' | 'not-setup' | 'problem' (cloud only)
let lastSyncError = '';
let replaceSnapshot = null, replaceUndoVisible = false;
/* F1 guard: navigator.onLine read defensively — a throw here would kill
   the sync pill (and the render that includes it). Unknown = treat as online. */
const isOnline = () => { try { return typeof navigator === 'undefined' || navigator.onLine !== false; } catch { return true; } };
function syncPillText() {
  if (!cloudMode) return 'On this device only';
  if (!isOnline()) return 'Offline — will sync later';
  if (syncState === 'not-setup') return 'Family not set up yet';
  if (syncState === 'problem' || !lastSyncOk) return 'Sync problem';
  return 'Synced';
}
function syncPillHtml() { return `<div class="sync-pill" id="syncPill" role="button" tabindex="0" title="What does this mean?">${esc(syncPillText())}</div>`; }
function updateSyncPill() { const el = document.getElementById('syncPill'); if (el) el.textContent = syncPillText(); }
function pillExplanation() {
  if (!cloudMode) return 'This device keeps its own vault — no cloud sync is set up.';
  if (!isOnline()) return "You're offline — changes are kept on this device and will sync later.";
  if (syncState === 'not-setup') return "This family isn't set up yet — the owner sets it up once from the sign-in screen.";
  if (syncState === 'problem' || !lastSyncOk) return "Something's wrong with the family cloud connection." + (lastSyncError ? ' ' + lastSyncError : '') + ' Check your connection and try again.';
  return 'Everything is saved to the family cloud.';
}
function bindSyncPill() {
  const el = document.getElementById('syncPill');
  if (el) el.onclick = () => toast(pillExplanation());
}
window.addEventListener('harmony:sync', e => {
  const d = e.detail || {};
  const prev = syncState;
  if (d.state === 'not-setup') { syncState = 'not-setup'; lastSyncOk = false; }
  else if (d.ok) { syncState = 'synced'; lastSyncOk = true; lastSyncError = ''; }
  else { syncState = 'problem'; lastSyncOk = false; lastSyncError = d.error || ''; }
  updateSyncPill();
  // Re-render the sign-in screen ONLY on a setup-state transition, so the
  // setup card / roster appears when setup completes without wiping text
  // the user is typing into the join card on every snapshot.
  if (!me && prev !== syncState) { try { loginScreen(); } catch {} }
});
window.addEventListener('online', updateSyncPill);
window.addEventListener('offline', updateSyncPill);
function heartbeat() { if (me) { state.presence[me] = Date.now(); saveQuiet(); } }
setInterval(heartbeat, 30000);
const online = id => Date.now() - (state.presence[id] || 0) < 90000;
const hasNotify = () => typeof Notification !== 'undefined';
/* Guarded Notification.permission: hasNotify() alone is not enough — in some
   WebViews the identifier exists but reading .permission throws, which used
   to kill toast() and the Messages render. */
const notifyPerm = () => { try { return hasNotify() ? Notification.permission : 'unsupported'; } catch { return 'unsupported'; } };
const notifyGranted = () => notifyPerm() === 'granted';
/* save() wrappers (F1): local save() throws on storage-full. Background saves
   must never kill a render/interval; user-initiated saves must tell the truth. */
function saveQuiet() { try { save(); } catch (e) { console.warn('background save failed', e); } }
function trySave() { try { save(); return true; } catch (e) { toast('Could not save — device storage may be full. Export the vault, then try again.', null, { error: true, detail: e?.message || String(e) }); return false; } }
const unread = () => state.messages.filter(m => m.to === me && !m.read).length;

/* ---------- PIN login ---------- */
/* Local-vault shadowing (#5): a cloud-mode device may still hold a local
   vault under the local store's key. Sample placeholders are the 4 starter
   profiles from store.js; anything beyond them, or any memory, is real. */
const LOCAL_SAMPLE_NAMES = ['Owner', 'Partner', 'Child One', 'Grandparent'];
function localVaultInfo() {
  if (!cloudMode) return null;
  try {
    const raw = localStorage.getItem('harmony-vault-v1');
    if (!raw) return null;
    const v = JSON.parse(raw);
    if (!v || typeof v !== 'object') return null;
    const memCount = Array.isArray(v.memories) ? v.memories.length : 0;
    const members = Array.isArray(v.members) ? v.members : [];
    const beyondSamples = members.filter(m => !LOCAL_SAMPLE_NAMES.includes(m.name)).length;
    if (!(memCount > 0 || beyondSamples > 0)) return null;
    return { data: v, memories: memCount, members: members.length };
  } catch { return null; }
}
function localMigratedDone() { try { return !!localStorage.getItem('harmony-local-migrated'); } catch { return false; } }
function migrationCardHtml(info) {
  return `<div class="card"><b>Bring this device's memories in?</b>
  <p class="mut small">This device has ${info.memories} ${info.memories === 1 ? 'memory' : 'memories'} saved locally. Bring them into the family cloud? Your local copy stays on this device either way.</p>
  <button class="primary" id="migrateLocalBtn">Bring them in</button></div>`;
}
function bindMigrationCard() {
  const b = document.getElementById('migrateLocalBtn');
  if (b) b.onclick = () => doLocalMigration(b);
}
async function doLocalMigration(btn) {
  const info = localVaultInfo();
  if (!info) return toast('No local memories found on this device.');
  if (btn) { btn.disabled = true; btn.textContent = 'Bringing them in…'; }
  try {
    const counts = await migrateExport(fb, CloudStore.currentFamilyId() || SEED_FAMILY_ID, info.data);
    try { localStorage.setItem('harmony-local-migrated', '1'); } catch {}
    const parts = Object.entries(counts).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(' · ') || 'nothing new (already in the cloud)';
    toast('Brought in: ' + parts + ' ✓');
    render();
  } catch (e) {
    toast('Bringing local memories in failed.', null, { error: true, detail: e?.message || String(e) });
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Bring them in'; }
  }
}
async function doCloudSetup(btn) {
  if (btn) { btn.disabled = true; btn.textContent = 'Setting up…'; }
  try {
    const r = await seedFamily(fb, { ownerUid: CloudStore.currentUid() });
    await CloudStore.beginFullSyncAfterSetup();
    syncState = 'synced'; lastSyncOk = true;
    toast(`Family set up: ${r.members} profiles ready to claim ✓`);
    render(); // !me -> loginScreen with the fresh roster (+ migration offer)
  } catch (e) {
    toast('Family setup failed.', null, { error: true, detail: e?.message || String(e) });
    if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Set up this family'; }
  }
}
/* Join-form drafts: the invite code/link captured at boot plus whatever the
   person types. loginScreen() re-renders on sync-state transitions, which
   used to wipe a half-typed code/name; drafts survive the re-render. The
   #join= fragment is consumed ONCE here and cleared from the URL, so a
   copied/refreshed URL never re-offers a possibly-used code. */
let joinDraftCode = (() => { try { return codeFromLocation(); } catch { return ''; } })();
let joinDraftName = '';
if (joinDraftCode) {
  try { history.replaceState(null, '', location.pathname + location.search); } catch { /* hash stays; draft still works */ }
}
function loginScreen() {
  $('#app').innerHTML = `<div class="wrap"><div class="hero"><img class="emblem" src="assets/emblem.jpg" alt="Legacy Keeper emblem">
  <h1>AI Harmony<br>Legacy Keeper</h1>
  <p class="sub">Memories · Family · Harmony · Love · Friends · Communication</p>
  <p class="sub">Who's stepping into the rings?</p>
  <p class="mut small sync-note">${cloudMode ? 'Connected to the family cloud.' : 'This device keeps its own vault — no cloud sync is set up.'}</p></div>
  ${syncPillHtml()}
  ${cloudMode && (syncState === 'not-setup' || CloudStore.cloudSetupState() === 'not-setup' || !state.members.length) ? `<div class="card setup"><b>Set up this family</b>
  <p>This family isn't set up yet — the owner sets it up once, right here.</p>
  <p class="mut small">One-time setup, done by the family owner. It creates the family and everyone's profiles, ready to claim.</p>
  <button class="primary" id="setupFamilyBtn" style="width:100%">Set up this family</button></div>` : ''}
  ${(() => { const info = localVaultInfo(); return info ? `<div class="card"><p class="mut">This device has ${info.memories} ${info.memories === 1 ? 'memory' : 'memories'} saved locally — they're safe. After setup, you'll be offered to bring them into the family cloud.</p></div>` : ''; })()}
  ${(() => { const info = localVaultInfo(); const isSetup = cloudMode && syncState !== 'not-setup' && CloudStore.cloudSetupState() !== 'not-setup' && state.members.length; return info && isSetup && !localMigratedDone() ? migrationCardHtml(info) : ''; })()}
  ${state.members.map(m => m.memorial
    ? `<div class="card row"><span class="orb" style="position:static;transform:none;background:${m.color};display:grid;place-items:center">${initials(m.name)}<small>${esc(firstName(m.name))}</small></span>
    <div class="grow"><b>${esc(m.name)}</b><div class="mut small">${esc(m.relation)} · In memory 🕊️</div></div></div>`
    : `<div class="card row"><button class="orb" style="position:static;transform:none;background:${m.color}" data-login="${m.id}">${initials(m.name)}<small>${esc(firstName(m.name))}</small></button>
    <div class="grow"><b>${esc(m.name)}</b><div class="mut small">${esc(m.relation)} · ${m.role}</div></div>
    <button data-login="${m.id}">${m.pinHash ? 'Enter PIN' : 'Claim profile'}</button></div>`).join('')}
  ${cloudMode ? `<div class="card"><b>Joining the family?</b><label>Invite code or link</label>
  <div class="row"><input id="joinCode" class="grow" placeholder="HARMONY-XXXX-XXXX" value="${esc(joinDraftCode)}"><button class="primary" id="joinBtn">Join</button></div>
  <label>Your name</label><input id="joinName" placeholder="Your name" value="${esc(joinDraftName)}">
  <p class="mut small" id="joinStatus"></p></div>` : `<div class="card"><b>Joining the family?</b><label>Invite code</label>
  <div class="row"><input id="joinCode" class="grow" placeholder="HARMONY-XXXX-XXXX" value="${esc(joinDraftCode)}"><button class="primary" id="joinBtn">Join</button></div>
  <label>Your name</label><input id="joinName" placeholder="Your name" value="${esc(joinDraftName)}"></div>`}</div>`;
  document.querySelectorAll('[data-login]').forEach(b => b.onclick = () => pinPad(member(b.dataset.login)));
  bindSyncPill(); bindMigrationCard();
  const setupBtn = document.getElementById('setupFamilyBtn');
  if (setupBtn) setupBtn.onclick = () => doCloudSetup(setupBtn);
  $('#joinBtn').onclick = cloudMode ? joinWithCloudCode : joinWithCode;
  const jcEl = $('#joinCode'); if (jcEl) jcEl.addEventListener('input', () => { joinDraftCode = jcEl.value; });
  const jnEl = $('#joinName'); if (jnEl) jnEl.addEventListener('input', () => { joinDraftName = jnEl.value; });
  if (cloudMode) {
    const jc = $('#joinCode'); let deb = null;
    const lookup = async () => {
      const st = $('#joinStatus'); if (!st) return;
      const code = normalizeCode(extractJoinCode(jc.value));
      if (!code) { st.textContent = ''; return; }
      try {
        const r = await lookupInvite(fb.db, code);
        st.textContent = r.status === 'ok' ? 'That invite looks good — tap Join to continue.'
          : r.status === 'used' ? 'That invite has already been used up.'
          : r.status === 'revoked' ? 'That invite was cancelled.'
          : 'No match for that code — check it and try again.';
      } catch { st.textContent = 'Could not check that code right now — check your connection and try again.'; }
    };
    jc.addEventListener('input', () => { clearTimeout(deb); deb = setTimeout(lookup, 350); });
    if (jc.value.trim()) lookup();
  }
}
function extractJoinCode(raw) {
  const v = String(raw || '').trim();
  const m = v.match(/#join=([^&\s]+)/) || v.match(/join=([^&\s]+)/);
  return m ? decodeURIComponent(m[1]) : v.toUpperCase();
}
async function joinWithCloudCode() {
  const code = normalizeCode(extractJoinCode($('#joinCode').value));
  if (!code) return toast('Enter an invite code first.');
  let look;
  try { look = await lookupInvite(fb.db, code); } catch (e) { return toast('Could not check that invite right now — check your connection and try again.'); }
  if (look.status === 'used') return toast('That invite has already been used up.');
  if (look.status === 'revoked') return toast('That invite was cancelled.');
  if (look.status === 'not_found') return toast('No match for that code — check it and try again.');
  const forMember = look.invite?.forMemberId ? member(look.invite.forMemberId) : null;
  let name = '';
  if (!forMember) { name = $('#joinName')?.value.trim() || ''; if (!name) return toast('Add your name under the code, then tap Join.'); }
  const knownNames = [];
  for (const m of state.members) { knownNames.push(m.name, firstName(m.name)); if (Array.isArray(m.nicknames)) knownNames.push(...m.nicknames); }
  try {
    const res = await redeemInvite(fb.db, code, { name, newMemberId: uid(), knownNames });
    if (res.status === 'claim') {
      markMeaningful();
      const target = member(res.memberId);
      if (target) return pinPad(target);
      toast('That invite is for a profile that is still loading — pick your name above in a moment.');
      return render();
    }
    if (res.status === 'already-member') {
      const target = state.members.find(m => m.name.trim().toLowerCase() === name.trim().toLowerCase())
        || state.members.find(m => firstName(m.name).toLowerCase() === firstName(name).toLowerCase());
      toast('You are already in this family — claim your existing profile with its PIN instead of joining again.');
      if (target) return pinPad(target);
      return;
    }
    if (res.status === 'joined') {
      markMeaningful();
      const target = res.member ? (member(res.member.id) || res.member) : null;
      if (target) return pinPad(target);
      toast('You joined — pick your new profile above to claim it.');
      return render();
    }
    if (res.status === 'needs-name') return toast('That invite needs your name — enter it and try again.');
    if (res.status === 'used') return toast('That invite has already been used up.');
    if (res.status === 'revoked') return toast('That invite was cancelled.');
    return toast('No match for that code — check it and try again.');
  } catch (e) { toast('Joining did not work — check your connection and try again. If it keeps happening, ask the family owner for a fresh invite.'); }
}
function pinPad(m) {
  if (!m || m.memorial) return loginScreen();
  joinDraftCode = ''; joinDraftName = ''; // any join attempt is finished once we're at the PIN pad
  let pin = ''; const claiming = !m.pinHash; let first = '';
  let wrongAttempts = 0, ownerConfirmed = !(claiming && m.role === 'owner');
  const ownerMember = state.members.find(x => x.role === 'owner');
  const forgotLine = `Forgot your PIN? Ask ${ownerMember ? esc(firstName(ownerMember.name)) : 'the family owner'} — they can reset it from the Family tab`;
  const wrongPinMsg = `That PIN doesn't match — try again, or ask ${ownerMember ? firstName(ownerMember.name) : 'the family owner'} to reset it from the Family tab.`;
  let recoveryHint = cloudMode ? '' : (state.settings.recoveryHint || '');
  if (cloudMode) CloudStore.getOwnerSettings().then(o => { recoveryHint = o?.recoveryHint || ''; if (wrongAttempts >= 3) draw(); }).catch(() => {});
  const draw = msg => {
    if (!ownerConfirmed) {
      $('#app').innerHTML = `<div class="wrap"><div class="hero"><h1>Claiming the owner profile</h1>
      <p class="sub">You're claiming the <b>OWNER</b> profile, ${esc(m.name)}. The owner controls this family's vault: invites, PIN resets, API keys, and cloud setup. Only claim this if you are setting up this family.</p></div>
      <div class="card"><button class="primary" id="ownerYes" style="width:100%">Yes, I'm setting up this family</button>
      <p style="text-align:center"><button class="ghost" id="back">Go back</button></p></div></div>`;
      $('#ownerYes').onclick = () => { ownerConfirmed = true; draw(); };
      $('#back').onclick = loginScreen;
      return;
    }
    const slots = Math.max(4, claiming ? 0 : (m.pinLength || 0), pin.length);
    const dots = '●'.repeat(pin.length) + '○'.repeat(slots - pin.length);
    $('#app').innerHTML = `<div class="wrap"><div class="hero"><h1>${claiming ? 'Claim' : 'Welcome back'}, ${esc(m.name)}</h1>
    <p class="sub">${claiming ? (first ? 'Enter that PIN once more' : 'Choose a 4–8 digit PIN') : 'Enter your PIN'}</p>
    <div class="dots" role="status" aria-live="polite" aria-label="${pin.length} digits entered">${dots} <span class="mut small">${pin.length} digit${pin.length === 1 ? '' : 's'}</span></div>${msg ? `<p class="err">${esc(msg)}</p>` : ''}
    ${!claiming ? `<p class="mut small" style="text-align:center">${forgotLine}</p>` : ''}
    ${wrongAttempts >= 3 ? `<p class="err" style="text-align:center"><b>${forgotLine}</b></p>${recoveryHint ? `<p class="mut" style="text-align:center">Hint: ${esc(recoveryHint)}</p>` : ''}` : ''}</div>
    <div class="pinpad">${[1,2,3,4,5,6,7,8,9,'⌫',0,'✓'].map(k => `<button data-k="${k}" ${k === '⌫' ? 'aria-label="Delete digit"' : k === '✓' ? 'aria-label="Confirm PIN"' : `aria-label="Digit ${k}"`}>${k}</button>`).join('')}</div>
    <p style="text-align:center"><button class="ghost" id="back">Back</button></p></div>`;
    $('#back').onclick = loginScreen;
    document.querySelectorAll('[data-k]').forEach(b => b.onclick = async () => {
      const k = b.dataset.k;
      if (k === '⌫') pin = pin.slice(0, -1);
      else if (k === '✓') return submit();
      else if (pin.length < 8) pin += k;
      if (!claiming && m.pinLength && pin.length === m.pinLength) return submit();
      draw();
    });
  };
  async function submit() {
    if (pin.length < 4) return draw('PIN needs at least 4 digits.');
    if (claiming && !first) { first = pin; pin = ''; return draw(); }
    if (claiming && first !== pin) { first = ''; pin = ''; return draw('PINs did not match — start again.'); }
    if (cloudMode) {
      try {
        if (claiming) await CloudStore.claimProfile(m.id, pin);
        else await CloudStore.loginWithPin(m.id, pin);
      } catch (e) {
        pin = '';
        if (!claiming) wrongAttempts++;
        return draw(/wrong pin/i.test(e.message || '') ? wrongPinMsg : 'Something went wrong signing in — check your connection and try again.');
      }
    } else {
    const h = await hashPin(pin, m.id);
    if (claiming) { m.pinHash = h; try { save(); } catch { m.pinHash = ''; pin = ''; return draw('Could not save — device storage may be full. Export the vault, then try again.'); } }
    else if (h !== m.pinHash) { pin = ''; wrongAttempts++; return draw(wrongPinMsg); }
    }
    if (m.pinLength !== pin.length) { m.pinLength = pin.length; try { save(); } catch { /* pinLength is a hint field only */ } }
    me = m.id; setSessionMe(me); heartbeat(); /* splash: painted tree, like the webapp */
(function splash(){
  const d=document.createElement('div'); d.className='splash';
  d.innerHTML='<div><img src="assets/hero-tree.jpg" alt=""><h1>Opening the family vault…</h1></div>';
  document.body.append(d);
  setTimeout(()=>{ d.style.opacity='0'; setTimeout(()=>d.remove(),650); }, claiming ? 1400 : 600);
})();
render();
    // First-run welcome: once per member, right after a successful
    // claim/login, timed to land just after the splash fades.
    setTimeout(() => maybeShowWelcome(m.id), claiming ? 1500 : 700);
  }
  draw();
}
/* ---------- first-run welcome (once per member) ---------- */
const WELCOME_CARDS = [
  { img: 'assets/hero-tree.jpg', alt: 'The family tree', icon: '🌳', title: "This is your family's home",
    body: "Your profile is claimed and you're signed in. The memories, letters, and messages your family shares live here, kept safe in the vault." },
  { img: 'assets/emblem.jpg', alt: 'Legacy Keeper emblem', icon: '📸', title: 'Post a memory',
    body: "Tap Timeline, then “Keep a memory”, to save a photo, a voice note, or just a few words. A sentence is enough — future you will be glad it's here." },
  { img: 'assets/harmony-idle.webp', alt: 'Harmony, the family archivist', icon: '💬', title: 'Message the family',
    body: "Tap Messages to chat with anyone in the family, or tap 📞 to call them. And Harmony, your family archivist, waits on her own tab whenever you want a story kept." },
];
function maybeShowWelcome(memberId) {
  if (!memberId || !me || me !== memberId) return;
  const key = 'harmony-welcomed-' + memberId;
  try { if (localStorage.getItem(key)) return; localStorage.setItem(key, '1'); } catch { return; } // shown once, marked at show time
  if (document.querySelector('#welcomeOverlay')) return;
  let idx = 0;
  const d = document.createElement('div'); d.className = 'call'; d.id = 'welcomeOverlay';
  const close = () => d.remove(); // skipping/finishing lands exactly where render() already put the user
  const drawCard = () => {
    const c = WELCOME_CARDS[idx];
    const last = idx === WELCOME_CARDS.length - 1;
    d.innerHTML = `<div style="max-width:min(92vw,430px)"><img class="mem" src="${c.img}" alt="${esc(c.alt)}" style="max-height:30vh;object-fit:cover">
    <h2>${c.icon} ${esc(c.title)}</h2><p>${esc(c.body)}</p>
    <p class="mut small">${idx + 1} of ${WELCOME_CARDS.length}</p>
    <div class="row" style="justify-content:center"><button class="primary" id="welcomeNext">${last ? 'Start exploring' : 'Next'}</button>
    <button class="ghost" id="welcomeSkip">Skip</button></div></div>`;
    d.querySelector('#welcomeSkip').onclick = close;
    d.querySelector('#welcomeNext').onclick = () => { if (last) close(); else { idx++; drawCard(); } };
  };
  document.body.append(d);
  drawCard();
}
function joinWithCode() {
  const code = normalizeCode($('#joinCode').value);
  const anyInv = state.invites.find(i => normalizeCode(i.code) === code);
  if (!anyInv) return toast('No match for that code — check the letters and try again.');
  if (anyInv.revoked) return toast('That invite was cancelled.');
  if (anyInv.usedBy || (anyInv.maxUses && (anyInv.uses || 0) >= anyInv.maxUses)) return toast('That invite has already been used up.');
  const inv = anyInv;
  if (inv.forMemberId) { const target = member(inv.forMemberId); if (target) { inv.usedBy = target.id; if (!trySave()) return; markMeaningful(); return pinPad(target); } }
  const name = $('#joinName')?.value.trim() || '';
  if (!name) return toast('Add your name under the code, then tap Join.');
  const existing = state.members.find(x => x.name.trim().toLowerCase() === name.toLowerCase())
    || state.members.find(x => firstName(x.name).toLowerCase() === firstName(name).toLowerCase())
    || state.members.find(x => Array.isArray(x.nicknames) && x.nicknames.some(n => n.toLowerCase() === name.toLowerCase()));
  if (existing) { toast("You're already in this family — claim your profile instead of joining again."); return pinPad(existing); }
  const m = { id: uid(), name, relation: inv.relation || 'Family', role: inv.role || 'member',
    color: PALETTE[state.members.length % PALETTE.length], birthday: '', email: inv.email || '', phone: inv.phone || '', pinHash: '', memorial: false };
  state.members.push(m); inv.usedBy = m.id; if (!trySave()) { state.members.pop(); return; } markMeaningful(); pinPad(m);
}

/* ---------- shell ---------- */
const NAV_ICONS = {
  home: '<path d="M4 11.5 12 4l8 7.5"/><path d="M6.5 9.5V20h11V9.5"/><path d="M10 20v-5h4v5"/>',
  timeline: '<path d="M6 3.5h12A1.5 1.5 0 0 1 19.5 5v14A1.5 1.5 0 0 1 18 20.5H6A1.5 1.5 0 0 1 4.5 19V5A1.5 1.5 0 0 1 6 3.5Z"/><path d="M12 16.2s-3.4-2-3.4-4.3A1.9 1.9 0 0 1 12 10a1.9 1.9 0 0 1 3.4 1.9c0 2.3-3.4 4.3-3.4 4.3Z"/>',
  messages: '<path d="M4 5.5A1.5 1.5 0 0 1 5.5 4h13A1.5 1.5 0 0 1 20 5.5v9A1.5 1.5 0 0 1 18.5 16H9l-5 4.5Z"/>',
  letters: '<rect x="3.5" y="6" width="17" height="12.5" rx="1.5"/><path d="m4.5 7.5 7.5 6 7.5-6"/>',
  planner: '<rect x="4" y="6" width="16" height="14.5" rx="1.5"/><path d="M4 10.5h16M8.5 3.5V7M15.5 3.5V7"/>',
  harmony: '<path d="M12 3.5 13.9 8.6 19 10.5l-5.1 1.9L12 17.5l-1.9-5.1L5 10.5l5.1-1.9Z"/><path d="M18.8 15.2l.7 1.8 1.8.7-1.8.7-.7 1.8-.7-1.8-1.8-.7 1.8-.7Z"/>',
  family: '<circle cx="9" cy="8.5" r="3.2"/><path d="M3.5 20c.6-3.2 2.7-5 5.5-5s4.9 1.8 5.5 5"/><circle cx="17" cy="9.5" r="2.6"/><path d="M16.5 15.2c2.3.2 3.7 1.8 4.1 4.3"/>',
};
function render() {
  if (!me || !member(me)) return loginScreen();
  const views = { home: homeView, timeline: timelineView, letters: lettersView, harmony: () => archivistView(archivistCtx()), messages: messagesView, family: familyView, planner: plannerView, digest: digestView };
  maybeNotifyBoot();
  $('#app').innerHTML = `${syncPillHtml()}
  ${notifyPrimerCardHtml()}
  ${replaceUndoVisible ? `<div class="wrap" style="padding-bottom:0"><div class="undo-banner" role="alert"><span>Vault replaced — tap to undo</span><button class="primary" id="undoReplaceBtn">Undo</button><button class="ghost" id="dismissUndoBtn" aria-label="Dismiss">✕</button></div></div>` : ''}
  <div class="wrap ${tab === 'home' ? 'wrap-home' : ''}">${views[tab]()}</div>
  ${tab === 'home' ? '<button class="fab" id="fabAdd" aria-label="Keep a memory">+</button>' : ''}
  <nav class="tabs">${[['home','Home'],['timeline','Timeline'],['messages','Messages'],['letters','Letters'],['harmony','Harmony'],['planner','Planner'],['family','Family']]
    .map(([t, l]) => `<button data-tab="${t}" class="${tab === t ? 'on' : ''}">
      <svg class="ic" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${NAV_ICONS[t]}</svg>
      <span>${l}${t === 'messages' && unread() ? ` <span class="badge">${unread()}</span>` : ''}</span></button>`).join('')}</nav>`;
  if (renderedTab !== tab) { renderedTab = tab; window.scrollTo(0, 0); document.documentElement.scrollTop = 0; if (document.body) document.body.scrollTop = 0; }
  document.querySelectorAll('[data-tab]').forEach(b => b.onclick = () => { tab = b.dataset.tab; render(); });
  bind();
}
function upcoming() {
  const out = [];
  for (const m of state.members) if (m.birthday) {
    const d = new Date(m.birthday), now = new Date();
    let next = new Date(now.getFullYear(), d.getMonth(), d.getDate());
    if (next < now) next.setFullYear(now.getFullYear() + 1);
    out.push({ label: `🎂 ${m.name}'s birthday`, date: next.toISOString().slice(0, 10) });
  }
  for (const e of state.events) if (e.date >= today()) out.push({ label: `📅 ${e.title}`, date: e.date });
  return out.sort((a, b) => a.date.localeCompare(b.date)).slice(0, 5);
}
function homeView() {
  const now = new Date();
  const dateLine = now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' });
  const greet = now.getHours() < 12 ? 'Good morning' : now.getHours() < 18 ? 'Good afternoon' : 'Good evening';
  const memN = state.memories.length;
  const sealedN = state.letters.filter(l => !l.openDate || l.openDate > today()).length;
  const onThisDay = state.memories.filter(m => m.date?.slice(5) === today().slice(5));
  const sampleNames = ['Owner','Partner','Child One','Grandparent'];
  const needsSetup = state.members.some(m => sampleNames.includes(m.name));
  const kids = state.members.filter(m => m.role === 'child');
  const placeholder = kids.length >= 2
    ? `What just happened? First steps, a funny thing ${firstName(kids[0].name)} said, ${firstName(kids[1].name)} helping out...`
    : 'What just happened? First steps, a funny thing they said, helping out...';
  const meM = member(me);
  return `<section class="home-hero">
    <div class="hero-top"><span class="hero-date">${esc(dateLine)}</span>
      <button class="me-chip" data-goto-family="1"><span class="mini-orb" style="background:${colorOf(meM)}">${initials(meM.name)}</span>${esc(firstName(meM.name))}<span class="chev">›</span></button></div>
    <h1 class="greeting">${greet},<br>${esc(firstName(meM.name))}</h1>
    <p class="hero-counts">${memN} ${memN === 1 ? 'memory' : 'memories'} kept safe · ${sealedN} ${sealedN === 1 ? 'letter' : 'letters'} sealed for the future</p>
    <div class="orb-row">${state.members.map(m => `<button class="orb-cell" data-orb="${m.id}" aria-label="${esc(m.name)} timeline">
      <span class="orb-lg" style="background:${colorOf(m)}">${initials(m.name)}</span>
      <span class="orb-name">${esc(orbName(m.name))}</span></button>`).join('')}</div>
  </section>
  <div class="home-body">
  ${needsSetup ? `<div class="card setup"><b>🌳 Make it yours</b><p class="mut">These are starter profiles. Rename them to your real family and add birthdays on the Family tab — then keep your first memory.</p>
    <button class="primary" data-goto-family="1">Set up my family</button></div>` : ''}
  <div class="card save-moment"><h2 class="save-title">Save a little moment</h2>
    <p class="mut save-sub">Before it slips away — a sentence is enough.</p>
    <div class="chip-row">
      <button class="mchip ${quickMember === 'everyone' ? 'on' : ''}" data-quick-member="everyone">Whole family</button>
      ${state.members.map(m => `<button class="mchip ${quickMember === m.id ? 'on' : ''}" data-quick-member="${m.id}">
        <span class="mini-orb" style="background:${colorOf(m)}">${initials(m.name)}</span>${esc(m.name)}</button>`).join('')}
    </div>
    <textarea id="quick" rows="3" placeholder="${esc(placeholder)}"></textarea>
    <button class="primary keep-btn" id="quickBtn">✨ Keep it — add photo, voice, or AI story</button></div>
  ${onThisDay.length ? `<div class="card"><b>On this day</b>${onThisDay.map(m => `<p>📸 ${esc(m.title)} <span class="mut">(${m.date})</span></p>`).join('')}</div>` : ''}
  <div class="card"><b>Coming up</b>${upcoming().map(u => `<p>${esc(u.label)} <span class="mut">${u.date}</span></p>`).join('') || '<p class="mut">Add birthdays on the Family tab.</p>'}</div>
  <div class="card"><b>📰 This week in our family</b><p class="mut">A warm little roundup of new memories, letters, birthdays, and chore stars — ready to hear in Harmony's voice or share with family anywhere.</p>
    <button class="primary" data-goto-digest="1">See the digest</button></div>
  <div class="card"><b>Today</b><p class="mut">${state.chores.filter(c => !c.done).length} chores open · ${state.groceries.filter(g => !g.done).length} grocery items · ${unread()} unread messages</p></div>
  </div>`;
}

/* ---------- timeline / memories ---------- */
function timelineView() {
  const list = state.memories
    .filter(m => filterMember === 'everyone' || m.memberId === filterMember)
    .filter(m => !searchQ || (m.title + m.story).toLowerCase().includes(searchQ.toLowerCase()))
    .sort((a, b) => b.date.localeCompare(a.date));
  return `<h2>Timeline</h2><div class="row">
    <button class="chip ${filterMember === 'everyone' ? 'on' : ''}" data-filter="everyone">Everyone</button>
    ${state.members.map(m => `<button class="chip ${filterMember === m.id ? 'on' : ''}" data-filter="${m.id}">${esc(m.name)}</button>`).join('')}</div>
  <input id="memSearch" placeholder="Search memories…" value="${esc(searchQ)}">
  <div class="card"><b>Keep a memory</b>
    <label>Who is it about?</label><select id="memMember">${state.members.map(m => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
    <label>Kind</label><select id="memKind"><option>Little moment</option><option>Milestone</option><option>Story</option><option>Photo memory</option><option>Voice note</option></select>
    <label>Title</label><input id="memTitle" placeholder="A day at the park" value="${esc(memDraft.title)}">
    <label>The moment, in your words</label><textarea id="memWords" rows="4">${esc(memDraft.words)}</textarea>
    <button class="ghost" id="aiBtn">✨ Turn my words into a story with AI</button>
    <div class="row" style="margin-top:10px"><label class="grow">📷 Photo<input type="file" id="memPhoto" accept="image/*"></label>
    <button id="voiceBtn">🎙️ Record voice</button></div><div id="memPreview">${pendingPhoto ? `<img class="mem" src="${pendingPhoto}">` : ''}${pendingVoice ? `<audio controls src="${pendingVoice}"></audio>` : ''}</div>
    <label>When did it happen?</label><input type="date" id="memDate" value="${today()}">
    <button class="primary" id="memSave" style="width:100%">Keep this memory</button><p id="memErr"></p></div>
  ${list.map(m => `<div class="card"><div class="row"><b class="grow">${esc(m.title)}</b>
    <button data-fav="${m.id}">${m.favorite ? '⭐' : '☆'}</button><button data-del-mem="${m.id}">🗑️</button></div>
    <p class="mut small">${esc(member(m.memberId)?.name || '')} · ${esc(m.kind)} · ${m.date}</p>
    ${m.photo ? `<img class="mem" src="${m.photo}" alt="">` : ''}<p>${esc(m.story).replace(/\n/g, '<br>')}</p>
    ${m.voice ? `<audio controls src="${m.voice}"></audio>` : ''}</div>`).join('') || (state.memories.length
      ? '<div class="card"><p>Nothing matches — no memories fit that search or filter.</p><button class="primary" id="clearMemFilter">Clear</button></div>'
      : '<div class="card empty-state"><span class="empty-icon">🌱</span><b>No memories yet</b><p>The first one is yours to make — use “Keep a memory” above.</p></div>')}`;
}
let pendingPhoto = '', pendingVoice = '', recorder = null;
/* Composer draft text: a re-render (e.g. a cloud sync event) used to wipe a
   half-typed memory. Title/words are mirrored here on every keystroke and
   restored by timelineView; photo/voice already live in the pending vars
   above and their preview is re-rendered from them. Cleared on save. */
let memDraft = { title: '', words: '' };
let recTimer = null, recCancel = false, recStream = null;
function readPhoto(file) {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      const scale = Math.min(1, 1280 / Math.max(img.width, img.height));
      const c = document.createElement('canvas');
      c.width = img.width * scale; c.height = img.height * scale;
      c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
      resolve(c.toDataURL('image/jpeg', 0.82));
    };
    img.onerror = reject;
    const r = new FileReader(); // read bytes immediately; Android can revoke file refs
    r.onload = () => { img.src = r.result; }; r.onerror = reject; r.readAsDataURL(file);
  });
}

/* ---------- letters ---------- */
function lettersView() {
  const isOpen = l => !!(l.openDate && l.openDate <= today());
  const sealedHidden = state.letters.filter(l => !isOpen(l) && l.from !== me);
  const visible = state.letters.filter(l => isOpen(l) || l.from === me);
  return `<h2>Letters to the future</h2><div class="card"><b>Write a sealed letter</b>
  <label>For</label><select id="letTo">${state.members.map(m => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
  <label>Open on</label><input type="date" id="letDate"><label>Or occasion</label><input id="letOcc" placeholder="When you turn 18">
  <label>Letter</label><textarea id="letBody" rows="5"></textarea>
  <p class="mut small">Only you and the recipient will see this letter's contents — and only they see it after its day.</p>
  <button class="primary" id="letSave">Seal this letter</button></div>
  ${!state.letters.length ? '<div class="card empty-state"><span class="empty-icon">✉️</span><b>No letters yet</b><p>Write one today and seal it for a birthday, a graduation, a day they\'ll need it.</p></div>' : ''}
  ${visible.map(l => { const open = isOpen(l);
    return `<div class="card"><b>${open ? '💌' : '🔒'} For ${esc(member(l.to)?.name || '')}</b>
    <p class="mut small">From ${esc(member(l.from)?.name || '')} · ${l.openDate ? 'opens ' + l.openDate : esc(l.occasion || '')}</p>
    <p class="${open ? '' : 'sealed'}">${esc(open ? l.body : 'Sealed until its day. This text stays hidden in the app until then.')}</p></div>`; }).join('')}
  ${sealedHidden.length ? `<p class="mut">🔒 ${sealedHidden.length} sealed letter${sealedHidden.length === 1 ? '' : 's'} for the future.</p>` : ''}`;
}

/* ---------- planner: calendar, chores, groceries ---------- */
function plannerView() {
  const stars = id => state.chores.filter(c => c.assignee === id && c.done).length;
  return `<h2>Planner</h2>
  <div class="card"><b>📅 Calendar</b><div class="row"><input id="evTitle" class="grow" placeholder="Event"><input type="date" id="evDate" style="width:auto"><button class="primary" id="evAdd">Add</button></div>
  ${state.events.sort((a, b) => a.date.localeCompare(b.date)).map(e => `<p>${e.date} — ${esc(e.title)} <button data-del-ev="${e.id}">✕</button></p>`).join('') || '<div class="empty-state"><span class="empty-icon">📅</span><p>Nothing planned yet — add the first event above.</p></div>'}</div>
  <div class="card"><b>⭐ Chore chart</b><div class="row"><input id="chTitle" class="grow" placeholder="Chore">
  <select id="chWho" style="width:auto">${state.members.map(m => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
  <button class="primary" id="chAdd">Add</button></div>
  ${state.members.map(m => `<p>${esc(m.name)} <span class="star">${'★'.repeat(Math.min(stars(m.id), 10))}</span> ${stars(m.id)}</p>`).join('')}
  ${state.chores.map(c => `<p><label><input type="checkbox" data-chore="${c.id}" ${c.done ? 'checked' : ''} style="width:auto"> ${esc(c.title)} — ${esc(member(c.assignee)?.name || '')}</label></p>`).join('') || '<div class="empty-state"><span class="empty-icon">⭐</span><p>No chores yet — add the first chore above.</p></div>'}</div>
  <div class="card"><b>🛒 Grocery list</b><div class="row"><input id="grItem" class="grow" placeholder="Item"><button class="primary" id="grAdd">Add</button></div>
  ${state.groceries.map(g => `<p><label><input type="checkbox" data-grocery="${g.id}" ${g.done ? 'checked' : ''} style="width:auto"> ${esc(g.item)}</label></p>`).join('') || '<div class="empty-state"><span class="empty-icon">🛒</span><p>The grocery list is empty — add the first item above.</p></div>'}</div>`;
}

/* ---------- messages + calls ---------- */
function messagesView() {
  if (threadWith) {
    const other = member(threadWith);
    const msgs = state.messages.filter(m => (m.from === me && m.to === threadWith) || (m.from === threadWith && m.to === me));
    msgs.forEach(m => { if (m.to === me) m.read = true; }); saveQuiet(); /* render path: a storage-full throw here used to blank Messages */
    return `<div class="dm-thread"><div class="row dm-header"><button id="backThreads">←</button><b class="grow">${esc(other.name)} ${online(other.id) ? '🟢' : '⚪'}</b>
    <button data-call="${other.id}:audio">📞</button><button data-call="${other.id}:video">🎥</button></div>
    <div class="dm-list" id="dmList">${msgs.map(m => `<div class="msg ${m.from === me ? 'me' : ''}">${esc(m.body)}${m.voice ? `<audio controls src="${m.voice}"></audio>` : ''}
      <div class="mut small">${new Date(m.at).toLocaleString()}${m.from === me ? (m.read ? ' · Read' : ' · Sent') : ''}</div></div>`).join('')}</div>
    <div class="row dm-composer"><input id="dmBody" class="grow" placeholder="Message ${esc(other.name)}"><button class="primary" id="dmSend">Send</button></div></div>`;
  }
  return `<h2>Messages</h2>
  ${notifyPerm() !== 'granted' && notifyPerm() !== 'unsupported' ? '<div class="card"><b>Turn on alerts</b><p class="mut">Get notified about DMs and calls while the app is open.</p><button class="primary" id="notifyBtn">Turn on alerts</button></div>' : ''}
  ${state.members.filter(m => m.id !== me).map(m => {
    const n = state.messages.filter(x => x.from === m.id && x.to === me && !x.read).length;
    return `<div class="card row"><button class="orb" style="position:static;transform:none;background:${m.color}" data-thread="${m.id}">${initials(m.name)}<small>${esc(firstName(m.name))}</small></button>
    <div class="grow" data-thread="${m.id}"><b>${esc(m.name)}</b> ${online(m.id) ? '🟢 online' : '<span class="mut small">last seen ' + (state.presence[m.id] ? new Date(state.presence[m.id]).toLocaleString() : 'never') + '</span>'}
    ${n ? `<span class="badge">${n}</span>` : ''}</div>
    <button data-call="${m.id}:audio">📞</button><button data-call="${m.id}:video">🎥</button></div>`; }).join('')}`;
}

/* ---------- digest ---------- */
let digestMode = '7d';
let archiveBuilt = null; // { files, counts } after "Build full archive"
function currentDigest() {
  let lastDate = null;
  try { const raw = localStorage.getItem('harmony-digest-last-built'); if (raw) { const d = new Date(raw); if (!Number.isNaN(d.getTime())) lastDate = d; } } catch {}
  const win = digestWindow(digestMode === 'since-last' ? 'since-last' : '7d', new Date(), lastDate);
  return { win, digest: buildDigest(state, { since: win.since, until: win.until, now: new Date() }) };
}
function markDigestBuilt() { try { localStorage.setItem('harmony-digest-last-built', new Date().toISOString()); } catch {} }
function digestView() {
  const { digest } = currentDigest();
  const canManage = canManageMe();
  const withEmail = state.members.filter(m => m.email);
  return `<h2>Family digest</h2>
  <div class="chip-row">
    <button class="mchip ${digestMode === '7d' ? 'on' : ''}" data-digest-mode="7d">Last 7 days</button>
    <button class="mchip ${digestMode === 'since-last' ? 'on' : ''}" data-digest-mode="since-last">Since last digest</button>
  </div>
  <p class="mut small">${esc(digest.windowLabel)}</p>
  <div class="card"><b>💛 From Harmony</b><p>${esc(digest.harmonyNote)}</p>
    <button class="primary" id="digestListen">🔊 Listen — Harmony reads it</button></div>
  ${digest.isQuiet ? `<div class="card empty-state"><span class="empty-icon">🌿</span><b>A quiet week</b><p>No new memories or letters this time — and that is all right. Everything your family has saved is still here, kept safe in the vault, ready for the next little moment.</p></div>` : ''}
  ${digest.memories.length ? `<div class="card"><b>New memories</b>${digest.memories.map(m => `<div>${m.photo ? `<img class="mem" src="${m.photo}" alt="">` : ''}<p><b>${esc(m.title)}</b>${m.favorite ? ' ⭐' : ''}<br><span class="mut small">${esc(m.byName)} · ${esc(m.date)}${m.kind ? ' · ' + esc(m.kind) : ''}</span></p>${m.storyExcerpt ? `<p>${esc(m.storyExcerpt)}</p>` : ''}</div>`).join('')}</div>` : ''}
  ${digest.lettersReady.length ? `<div class="card"><b>💌 Letters ready to open</b>${digest.lettersReady.map(l => `<p>For <b>${esc(l.toName)}</b>, from ${esc(l.fromName)}${l.occasion ? ' — ' + esc(l.occasion) : ''} <span class="mut small">(ready ${esc(l.openDate)})</span></p>`).join('')}</div>` : ''}
  ${digest.birthdays.length || digest.events.length ? `<div class="card"><b>Coming up</b>${digest.birthdays.map(b => `<p>🎂 ${esc(b.name)} turns ${esc(b.turning)} — ${esc(b.date)}</p>`).join('')}${digest.events.map(e => `<p>📅 ${esc(e.title)} — ${esc(e.date)}</p>`).join('')}</div>` : ''}
  ${digest.choreStars.length ? `<div class="card"><b>⭐ Chore stars</b>${digest.choreStars.map(x => `<p>${esc(x.name)} <span class="star">${'★'.repeat(Math.min(x.stars, 10))}</span> ${x.stars}</p>`).join('')}</div>` : ''}
  ${canManage ? `<div class="card"><b>Share this digest</b>
    <p class="mut small">Send the digest to family anywhere — including relatives who don't have the app.</p>
    <div class="row"><button class="primary" id="digestShare">Share the visual digest</button>
    <button id="digestMp3">🎙️ Narration audio (MP3)</button></div>
    <p class="mut small" id="digestMp3Note"></p>
    <b>Email to family</b>
    ${withEmail.length ? `${withEmail.map(m => `<p><label><input type="checkbox" class="digest-email" value="${esc(m.email)}" checked style="width:auto"> ${esc(m.name)} <span class="mut small">${esc(m.email)}</span></label></p>`).join('')}
    <button class="primary" id="digestEmail">Email to family</button>
    <p class="mut small">This opens your mail app with the digest written out — sending happens there, and there is no mail sending built into this app. Tip: share the visual digest first, then attach family-digest.html to the email.</p>`
    : `<p class="mut">No email addresses yet — add one in the Family tab and the digest can travel by email.</p>`}
  </div>` : ''}`;
}
function fileOutcomeToast(r, what) {
  if (r.status === 'failed') toast(what + ' failed.', null, { error: true, detail: r.error || 'unknown error' });
  else if (r.status === 'shared') toast(what + ' ready — pick where to send it 📤');
  else if (r.status === 'saved') toast(what + ' saved on this device 📁');
  else toast(what + ' downloaded ⬇️');
  return r.status !== 'failed';
}
function bindDigest() {
  const on = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  document.querySelectorAll('[data-digest-mode]').forEach(b => b.onclick = () => { digestMode = b.dataset.digestMode; render(); });
  on('#digestListen', async () => {
    const btn = $('#digestListen'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Harmony is reading…'; }
    try { const { digest } = currentDigest(); await harmonySpeak(digestScript(digest)); }
    catch (e) { toast('Harmony could not read the digest.', null, { error: true, detail: e.message }); }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
  });
  on('#digestShare', async () => {
    const btn = $('#digestShare'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Preparing…'; }
    try {
      const { digest } = currentDigest();
      const blob = new Blob([digestToHtml(digest, state)], { type: 'text/html' });
      const r = await saveOrShareFile('family-digest.html', blob, { dialogTitle: 'Share the family digest' });
      if (fileOutcomeToast(r, 'Visual digest')) markDigestBuilt();
    } catch (e) { toast('Sharing the digest failed.', null, { error: true, detail: e.message }); }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
  });
  on('#digestMp3', async () => {
    const note = $('#digestMp3Note');
    let key = '';
    try {
      key = cloudMode
        ? (((await CloudStore.getOwnerSettings().catch(() => null))?.elevenLabsKey) || '')
        : (state.settings.elevenLabsKey || '');
    } catch { key = ''; }
    if (!key) { if (note) note.textContent = "Add the family voice key in the Family tab to attach Harmony's narration as an audio file."; return; }
    const btn = $('#digestMp3'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Harmony is recording…'; }
    let url = '';
    try {
      const { digest } = currentDigest();
      url = await synthesizeSarah(digestScript(digest), key);
      const blob = await (await fetch(url)).blob();
      const r = await saveOrShareFile('family-digest-narration.mp3', blob, { dialogTitle: 'Share the digest narration' });
      fileOutcomeToast(r, 'Narration audio');
    } catch (e) { toast('Narration audio failed.', null, { error: true, detail: e.message }); }
    finally { if (url) { try { URL.revokeObjectURL(url); } catch {} } if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
  });
  on('#digestEmail', () => {
    const emails = [...document.querySelectorAll('.digest-email')].filter(c => c.checked).map(c => c.value);
    if (!emails.length) return toast('Pick at least one family member to email.');
    const { digest } = currentDigest();
    const body = digestScript(digest) + '\n\nThe pretty visual version travels with the Share button above — attach family-digest.html to this email.';
    const href = 'mailto:' + emails.join(',') + '?subject=' + encodeURIComponent('Our family digest — ' + digest.windowLabel) + '&body=' + encodeURIComponent(body);
    markDigestBuilt();
    window.location.href = href;
  });
}

/* ---------- family: directory, invites, roles ---------- */
function familyView() {
  const q = searchQ.toLowerCase();
  const list = state.members.filter(m => !q || (m.name + m.relation + m.role + m.email + m.phone).toLowerCase().includes(q));
  const iAmOwner = member(me)?.role === 'owner';
  const canManage = ['owner', 'parent'].includes(member(me)?.role);
  return `<h2>Family</h2><p><button class="ghost" data-goto-digest="1">📰 See the family digest</button></p><input id="famSearch" placeholder="Search name, relation, email, phone…" value="${esc(searchQ)}">
  ${q && !list.length ? `<div class="card empty-state"><span class="empty-icon">🔍</span><b>No one matches “${esc(searchQ)}”</b><p>Check the spelling, or try a first name, relation, email, or phone number.</p></div>` : ''}
  ${list.map(m => `<div class="card"><div class="row"><span class="orb" style="position:static;transform:none;background:${m.color};display:grid;place-items:center">${initials(m.name)}</span>
    <div class="grow"><b>${esc(m.name)}</b> ${online(m.id) ? '🟢' : ''}<div class="mut small">${esc(m.relation)} · ${m.role}${m.birthday ? ' · 🎂 ' + m.birthday : ''}${m.pinHash ? ' · claimed' : ' · not claimed'}${iAmOwner && m.pushToken ? ' · 📱' : ''}</div></div>
    ${m.id !== me ? `<button data-thread="${m.id}">💬</button><button data-call="${m.id}:audio">📞</button>` : ''}</div>
    ${iAmOwner || m.id === me ? `<div class="row"><input data-edit-name="${m.id}" value="${esc(m.name)}" class="grow">
      <input type="email" data-edit-email="${m.id}" value="${esc(m.email || '')}" placeholder="Email" class="grow">
      <input type="date" data-edit-bday="${m.id}" value="${m.birthday || ''}" style="width:auto">
      ${iAmOwner ? `<select data-edit-role="${m.id}" style="width:auto">${['owner','parent','member','child','viewer'].map(r => `<option ${m.role === r ? 'selected' : ''}>${r}</option>`).join('')}</select>
      <button data-reset-pin="${m.id}">Reset PIN</button><button data-remove="${m.id}">Remove</button>` : ''}</div>` : ''}</div>`).join('')}
  <div class="card"><b>Add family member</b>
    <label>Name</label><input id="addName" placeholder="Full name">
    <label>Relation</label><input id="addRelation" placeholder="Mother, Son, Grandparent…">
    <label>Role</label><select id="addRole"><option>member</option><option>parent</option><option>child</option><option>viewer</option></select>
    <label>Birthday</label><input type="date" id="addBday">
    <label><input type="checkbox" id="addMemorial" style="width:auto"> Memorial profile — in memory, never signs in</label>
    <button class="primary" id="addMemberBtn">Add member</button>
    <p class="mut small">They join the family list right away and can claim their profile with a PIN at sign-in. No invite code needed.</p></div>
  ${cloudMode ? `<div class="card"><b>Invite family</b>
    <label>Name</label><input id="invName"><label>Relation</label><input id="invRelation" placeholder="Daughter, Son, Grandparent…"><label>Email or phone</label><input id="invContact">
    <label>Role</label><select id="invRole"><option>member</option><option>parent</option><option>child</option><option>viewer</option></select>
    <label>For an existing profile (optional)</label><select id="invForMember"><option value="">New person — create a profile</option>
    ${state.members.filter(m => !m.pinHash && !m.memorial).map(m => `<option value="${m.id}">${esc(m.name)}</option>`).join('')}</select>
    <button class="primary" id="invCreate">Create invite code</button>
    ${state.invites.filter(i => !i.revoked).map(i => { const link = inviteLink(shareBase(location.origin + location.pathname), i.code);
      return `<p><code>${esc(i.code)}</code> for ${esc(i.name || 'family')} ${i.usedBy ? '(joined)' : `<button data-revoke="${i.id}">Revoke</button>`}</p>
      <div class="row"><input class="grow" readonly value="${esc(link)}"><button data-copy-link="${esc(link)}">Copy link</button></div>`; }).join('')}</div>`
  : `<div class="card"><b>Invite family</b>
    <label>Name</label><input id="invName"><label>Email or phone</label><input id="invContact">
    <label>Role</label><select id="invRole"><option>member</option><option>parent</option><option>child</option><option>viewer</option></select>
    <button class="primary" id="invCreate">Create invite code</button>
    ${state.invites.filter(i => !i.revoked).map(i => `<p><code>${i.code}</code> for ${esc(i.name || 'family')} ${i.usedBy ? '(joined)' : `<button data-revoke="${i.id}">Revoke</button>`}</p>`).join('')}</div>`}
  <div class="card"><b>Cross-family connections</b>
    <div class="row"><input id="connName" class="grow" placeholder="Family / person name"><button id="connAsk">Request</button></div>
    ${state.connections.map(c => `<p>${esc(c.name)} — ${c.status} ${c.status === 'pending' ? `<button data-conn-ok="${c.id}">Approve</button><button data-conn-no="${c.id}">Decline</button>` : ''}</p>`).join('')}</div>
  ${canManage ? `<div class="card"><b>Your vault</b>
    <label>Gemini API key (bring your own — stored only on this device)</label>
    <p class="mut small">${state.settings.geminiKey ? 'Key saved ✓' : 'No key saved yet.'}</p>
    <input id="gemKey" type="password" value="" placeholder="${state.settings.geminiKey ? 'Paste a new key to replace the saved one' : 'AIza…'}">
    <div class="row"><button id="saveKey">${state.settings.geminiKey ? 'Replace key' : 'Save key'}</button>${state.settings.geminiKey ? '<button class="ghost" id="removeKey">Remove key</button>' : ''}</div>
    ${iAmOwner ? `<label>PIN recovery hint (owner only — shown on the PIN pad after 3 wrong tries)</label>
    <input id="recHint" type="text" value="${cloudMode ? '' : esc(state.settings.recoveryHint || '')}" placeholder="e.g. The year we moved to the lake house">
    <div class="row"><button id="saveHint">Save hint</button></div>` : ''}</div>` : ''}
  <div class="card"><div class="row"><button class="ghost" id="lockBtn">Lock / switch person</button></div></div>
  ${canManage ? `<div class="card"><b>Her real voice</b>
    <p class="mut small">ElevenLabs key for Harmony's Sarah voice — owner/parent only. <span id="voiceStatus">${cloudMode ? 'Checking…' : (state.settings.elevenLabsKey ? 'Configured ✓' : 'Not configured')}</span></p>
    <label>ElevenLabs API key</label><input id="elKey" type="password" placeholder="Paste key (not shown again)">
    <div class="row"><button id="saveElKey">Save / replace voice key</button><button class="ghost" id="removeElKey">Remove voice key</button></div>
    <label>Device voice (fallback)</label><select id="deviceVoice"><option value="">Default device voice</option></select>
    <p class="mut small">If Sarah can't speak, Harmony uses the device voice you pick here.</p></div>` : ''}
  ${(() => { const info = localVaultInfo(); return info && !localMigratedDone() ? migrationCardHtml(info) : ''; })()}
  ${iAmOwner && cloudMode ? `<div class="card"><b>Cloud family setup</b>
    <p class="mut small">One-time setup for the shared cloud family, plus a one-time import of a vault export into the cloud.</p>
    <div class="row"><button class="primary" id="seedFamilyBtn">Set up cloud family</button>
    <label class="import-label">⬆️ Import an export into the cloud<input type="file" id="cloudImportFile" accept=".json,application/json" hidden></label></div></div>` : ''}
  ${canManage ? `<div class="card"><b>Move your vault — Export / Import JSON</b>
    <p class="mut small">Export saves the whole vault (members, memories with photos/voice, letters, calendar, chores, groceries, messages) as one JSON file. Import brings a saved export in — for example from the webapp — with merge or replace. PINs and your Gemini key are never exported.</p>
    <div class="row"><button class="teal" id="exportBtn">⬇️ Export JSON</button>
    <label class="import-label">⬆️ Import JSON<input type="file" id="importFile" accept=".json,application/json" hidden></label></div>
    <div id="importPreview">${pendingImport ? importPreviewHtml() : ''}</div>
    <p class="mut small">Family-only. Export anytime — no lock-in. Alerts work while the app is open; closed-app push needs the Android build with FCM (see README).</p></div>` : ''}
  ${canManage ? `<div class="card"><b>Full archive — for keeping forever</b>
    <p class="mut small">Everything — the media files, readable pages for every memory and letter, and the vault JSON — in one ZIP that opens without this app, forever.</p>
    <button class="primary" id="archiveBuild">Build full archive</button>
    <div id="archiveInfo">${archiveBuilt ? archiveInfoHtml() : ''}</div></div>` : ''}`;
}
function archiveInfoHtml() {
  if (!archiveBuilt) return '';
  const c = archiveBuilt.counts;
  const mb = (c.totalBytes / 1048576).toFixed(1);
  return `<p>${c.memories} memories · ${c.letters} letters · ${c.mediaFiles} media files · about ${mb} MB</p>
  ${c.totalBytes > 150 * 1048576 ? '<p class="mut small">That is a very large archive — building and saving it may be slow on the phone.</p>' : ''}
  <button class="teal" id="archiveSave">💾 Save archive ZIP</button>`;
}


function importPreviewHtml() {
  const c = importCounts(pendingImport.data);
  const line = Object.entries(c).filter(([, n]) => n).map(([k, n]) => `${n} ${k}`).join(' · ');
  return `<div class="import-box"><b>Ready to import: ${esc(pendingImport.name)}</b>
  <p class="mut">${esc(line)}</p>
  <label><input type="radio" name="importMode" value="merge" checked style="width:auto"> <b>Merge</b> — add what's new, skip duplicates (recommended)</label><br>
  <label><input type="radio" name="importMode" value="replace" style="width:auto"> <b>Replace</b> — imported collections overwrite current ones (PINs kept for matching names; new profiles claim a PIN at sign-in)</label>
  <p class="mut small">A backup of your current vault downloads first, either way.</p>
  <div class="row"><button class="primary" id="importGo">Import now</button><button class="ghost" id="importCancel">Cancel</button></div></div>`;
}

/* ---------- WebRTC calls (signaling via Firestore when configured,
   otherwise same-device BroadcastChannel demo) ---------- */
const bc = (() => { try { return typeof window !== 'undefined' && 'BroadcastChannel' in window ? new BroadcastChannel('harmony-calls') : null; } catch { return null; } })();
let pc = null, localStream = null, callPeer = null;
async function startCall(peerId, kind) {
  callPeer = peerId;
  const peer = member(peerId);
  showCall(`Calling ${peer.name}…`, kind);
  try {
    localStream = await getMic({ audio: true, video: kind === 'video' });
  } catch (e) { return showCall(e?.message || 'Microphone/camera unavailable or blocked.', kind, true); }
  if (typeof RTCPeerConnection === 'undefined') { localStream.getTracks().forEach(t => t.stop()); return showCall('Calls are not supported in this browser/app version.', kind, true); }
  $('#localVid').srcObject = localStream;
  try {
    pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
    localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
    pc.ontrack = e => { $('#remoteVid').srcObject = e.streams[0]; };
    pc.onicecandidate = e => e.candidate && signal(peerId, { type: 'ice', candidate: e.candidate });
    const offer = await pc.createOffer(); await pc.setLocalDescription(offer);
    signal(peerId, { type: 'offer', kind, sdp: offer });
  } catch { endCall(); showCall('Could not start the call — connection setup failed.', kind, true); }
}
function signal(to, data) {
  const msg = { to, from: me, ...data };
  if (window.__harmonyFirebase) {
    import('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js').then(({ collection, addDoc }) =>
      addDoc(collection(window.__harmonyFirebase.db, 'callSignals'), { ...msg, at: Date.now() })).catch(() => { /* signaling is best-effort; BroadcastChannel still carries same-device calls */ });
  }
  bc?.postMessage(msg);
}
function showIncomingCall(m) {
  if (document.hidden) notifyNow({ title: 'Incoming call', body: (member(m.from)?.name || 'A family member') + ' is calling' });
  document.querySelector('#incCall')?.remove();
  try { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate([200, 100, 200]); } catch {}
  const d = document.createElement('div'); d.className = 'call inc-call'; d.id = 'incCall';
  d.innerHTML = `<div><h2>📞 Incoming ${esc(m.kind)} call</h2>
  <p><b>${esc(member(m.from)?.name || 'A family member')}</b> is calling…</p>
  <div class="row" style="justify-content:center"><button class="inc-answer" id="incAnswer">Answer</button>
  <button id="incDecline">Decline</button></div></div>`;
  document.body.append(d);
  $('#incDecline').onclick = () => { d.remove(); bc?.postMessage({ type: 'decline', to: m.from, from: me }); };
  $('#incAnswer').onclick = () => { d.remove(); answerIncomingCall(m); };
}
async function answerIncomingCall(m) {
    callPeer = m.from;
    showCall('Connected', m.kind);
    try {
      localStream = await getMic({ audio: true, video: m.kind === 'video' });
    } catch (e) {
      endCall();
      showCall(e?.message || 'Microphone/camera unavailable or blocked.', m.kind, true);
      return;
    }
    if (typeof RTCPeerConnection === 'undefined') { endCall(); showCall('Calls are not supported in this browser/app version.', m.kind, true); return; }
    $('#localVid').srcObject = localStream;
    try {
      pc = new RTCPeerConnection({ iceServers: [{ urls: 'stun:stun.l.google.com:19302' }] });
      localStream.getTracks().forEach(t => pc.addTrack(t, localStream));
      pc.ontrack = ev => { $('#remoteVid').srcObject = ev.streams[0]; };
      pc.onicecandidate = ev => ev.candidate && signal(m.from, { type: 'ice', candidate: ev.candidate });
      await pc.setRemoteDescription(m.sdp);
      const ans = await pc.createAnswer(); await pc.setLocalDescription(ans);
      signal(m.from, { type: 'answer', sdp: ans });
    } catch { endCall(); showCall('Could not answer the call — connection setup failed.', m.kind, true); return; }
    try { if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(200); } catch {}
}
bc && (bc.onmessage = async e => {
  const m = e.data; if (m.to !== me) return;
  if (m.type === 'offer') showIncomingCall(m);
  else if (m.type === 'answer' && pc) { try { await pc.setRemoteDescription(m.sdp); } catch {} }
  else if (m.type === 'ice' && pc) { try { await pc.addIceCandidate(m.candidate); } catch {} }
  else if (m.type === 'hangup') endCall();
});
function showCall(text, kind, fallback = false) {
  document.querySelector('#callUi')?.remove();
  const d = document.createElement('div'); d.className = 'call'; d.id = 'callUi';
  d.innerHTML = `<div><h2>📞 ${esc(text)}</h2>
  ${kind === 'video' ? '<video id="remoteVid" autoplay playsinline></video><video id="localVid" autoplay muted playsinline style="max-height:22vh"></video>' : '<video id="remoteVid" autoplay style="display:none"></video><video id="localVid" autoplay muted style="display:none"></video>'}
  ${fallback ? '<p>You can still send a written message from Messages — tap Hang up to go back to it.</p>' : ''}
  <div class="row" style="justify-content:center"><button id="muteBtn">Mute</button><button id="camBtn">Camera</button>
  <button class="primary" id="hangBtn">Hang up</button></div></div>`;
  document.body.append(d);
  $('#hangBtn').onclick = () => { if (callPeer) { bc?.postMessage({ type: 'hangup', to: callPeer, from: me }); signal(callPeer, { type: 'hangup' }); } endCall(); };
  $('#muteBtn').onclick = () => localStream?.getAudioTracks().forEach(t => t.enabled = !t.enabled);
  $('#camBtn').onclick = () => localStream?.getVideoTracks().forEach(t => t.enabled = !t.enabled);
}
function endCall() { pc?.close(); pc = null; callPeer = null; localStream?.getTracks().forEach(t => t.stop()); $('#callUi')?.remove(); }

/* ---------- event binding ---------- */
function bind() {
  // NOTE: `on` must be declared before its first use — it previously sat
  // below three on() calls, which threw a TDZ ReferenceError and aborted
  // bind() before any handler attached. Moved to the top (one-line move).
  const on = (id, fn) => { const el = $(id); if (el) el.onclick = fn; };
  bindSyncPill(); bindMigrationCard();
  if (tab === 'harmony') bindArchivist(archivistCtx());
  if (tab === 'digest') bindDigest();
  document.querySelectorAll('[data-goto-digest]').forEach(b => b.onclick = () => { tab = 'digest'; render(); });
  on('#notifyPrimerYes', async () => {
    try { localStorage.setItem('harmony-notify-primed', '1'); } catch {}
    render();
    // The card the member just tapped IS the primer (it showed
    // NOTIF_PRIMER_TEXT verbatim), so primeThenRequest's showPrimer
    // resolves true and it goes straight to requestSystemPermission().
    const granted = await primeThenRequest(async () => true).catch(() => false);
    if (granted) afterNotifyGranted();
  });
  on('#notifyPrimerNo', () => { try { localStorage.setItem('harmony-notify-primed', '1'); } catch {} render(); });
  on('#archiveBuild', async () => {
    const btn = $('#archiveBuild'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Building…'; }
    try { archiveBuilt = buildArchiveFiles(state, exportData()); }
    catch (e) { toast('Archive build failed — wait a moment and tap Build again.', null, { error: true, detail: e.message }); }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
    render();
  });
  on('#archiveSave', async () => {
    if (!archiveBuilt) return;
    const btn = $('#archiveSave'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Saving…'; }
    try {
      const zip = zipStore(archiveBuilt.files);
      const blob = new Blob([zip], { type: 'application/zip' });
      const r = await saveOrShareFile(archiveFilename(), blob, { dialogTitle: 'Save the family archive' });
      fileOutcomeToast(r, 'Archive');
    } catch (e) { toast('Archive save failed — check this device\'s storage space and try again.', null, { error: true, detail: e.message }); }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
  });
  on('#undoReplaceBtn', () => {
    if (!replaceSnapshot) { replaceUndoVisible = false; return render(); }
    try { importData(replaceSnapshot, 'replace'); toast('Vault restored from before the replace 💛'); }
    catch (e) { toast('Undo failed.', null, { error: true, detail: e.message }); }
    replaceSnapshot = null; replaceUndoVisible = false; render();
  });
  on('#dismissUndoBtn', () => { replaceUndoVisible = false; replaceSnapshot = null; render(); });
  on('#clearMemFilter', () => { searchQ = ''; filterMember = 'everyone'; render(); });
  const dmList = $('#dmList'); if (dmList) dmList.scrollTop = dmList.scrollHeight;
  document.querySelectorAll('[data-orb]').forEach(b => b.onclick = () => { filterMember = b.dataset.orb; tab = 'timeline'; render(); });
  document.querySelectorAll('[data-goto-family]').forEach(b => b.onclick = () => { tab = 'family'; render(); });
  document.querySelectorAll('[data-quick-member]').forEach(b => b.onclick = () => {
    quickMember = b.dataset.quickMember;
    const v = $('#quick')?.value || ''; render();
    const q = $('#quick'); if (q) { q.value = v; q.focus(); q.setSelectionRange(v.length, v.length); }
  });
  const openComposer = () => {
    pendingQuick = { memberId: quickMember === 'everyone' ? me : quickMember, words: $('#quick')?.value.trim() || '' };
    filterMember = 'everyone'; tab = 'timeline'; render();
  };
  on('#quickBtn', openComposer);
  on('#fabAdd', openComposer);
  if (tab === 'timeline' && pendingQuick) {
    const { memberId, words } = pendingQuick; pendingQuick = null;
    const sel = $('#memMember'), ta = $('#memWords'), ti = $('#memTitle');
    if (sel && member(memberId)) sel.value = memberId;
    if (ta && words) { ta.value = words; memDraft.words = words; }
    (words ? ti : ta)?.focus();
    ti?.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
  const memTitleEl = $('#memTitle'); if (memTitleEl) memTitleEl.oninput = () => { memDraft.title = memTitleEl.value; };
  const memWordsEl = $('#memWords'); if (memWordsEl) memWordsEl.oninput = () => { memDraft.words = memWordsEl.value; };
  document.querySelectorAll('[data-filter]').forEach(b => b.onclick = () => { filterMember = b.dataset.filter; render(); });
  const ms = $('#memSearch'); if (ms) ms.oninput = () => { searchQ = ms.value; const p = ms.selectionStart; render(); const n = $('#memSearch'); n.focus(); n.setSelectionRange(p, p); };
  const fs = $('#famSearch'); if (fs) fs.oninput = () => { searchQ = fs.value; const p = fs.selectionStart; render(); const n = $('#famSearch'); n.focus(); n.setSelectionRange(p, p); };
  const photo = $('#memPhoto');
  if (photo) photo.onchange = async () => {
    const prev = $('#memPreview'); if (prev) prev.innerHTML = '<p class="mut">Loading photo…</p>';
    try { pendingPhoto = await readPhoto(photo.files[0]);
      if (prev) prev.innerHTML = `<img class="mem" src="${pendingPhoto}">`;
    } catch { if (prev) prev.innerHTML = ''; $('#memErr').innerHTML = '<p class="err">That photo could not be read — tap the photo button and pick it again.</p>'; }
  };
  on('#voiceBtn', async () => {
    if (recorder?.state === 'recording') return recorder.stop();
    let stream;
    try { stream = await getMic({ audio: true }); }
    catch {
      const prev = $('#memPreview');
      if (prev) { prev.innerHTML = `<p class="err">The microphone is blocked, so recording can't start yet.</p>
        <p class="mut">To allow it: in the browser, tap the 🔒/ⓘ icon by the address bar → Site settings → Microphone → Allow. In the Android app, open Settings → Apps → Legacy Keeper → Permissions → Microphone → Allow. Then tap Try again.</p>
        <button id="voiceRetry">Try again</button>`;
        const rt = $('#voiceRetry'); if (rt) rt.onclick = () => $('#voiceBtn')?.click();
      } else toast('Microphone unavailable or blocked.');
      return;
    }
    recStream = stream; recCancel = false;
    const chunks = [];
    try { if (typeof MediaRecorder === 'undefined') throw new Error('unsupported'); recorder = new MediaRecorder(stream); }
    catch { stream.getTracks().forEach(tr => tr.stop()); recStream = null; const pv0 = $('#memPreview'); if (pv0) pv0.innerHTML = '<p class="err">Voice recording is not supported in this browser/app version — you can still add a photo or type the moment.</p>'; return; }
    recorder.ondataavailable = e => chunks.push(e.data);
    recorder.onstop = () => {
      if (recTimer) { clearInterval(recTimer); recTimer = null; }
      stream.getTracks().forEach(tr => tr.stop()); recStream = null;
      const vb = $('#voiceBtn'); if (vb) vb.textContent = '🎙️ Record voice';
      document.querySelector('.rec-live')?.remove();
      if (recCancel) { recCancel = false; return; } // discarded take: no preview audio
      const r = new FileReader();
      r.onload = () => { pendingVoice = r.result; const pv = $('#memPreview'); if (pv) pv.innerHTML += '<audio controls src="' + pendingVoice + '"></audio>'; };
      r.readAsDataURL(new Blob(chunks, { type: recorder.mimeType }));
    };
    recorder.start();
    const vb = $('#voiceBtn'); if (vb) vb.textContent = '⏹️ Stop recording';
    const pv = $('#memPreview');
    if (pv) {
      pv.insertAdjacentHTML('beforeend', '<p class="rec-live">🔴 Recording <span id="recTimer">0:00</span> <button id="voiceCancel">Cancel</button></p>');
      const started = Date.now();
      recTimer = setInterval(() => { const el = $('#recTimer'); if (!el) { clearInterval(recTimer); recTimer = null; return; }
        const s = Math.floor((Date.now() - started) / 1000); el.textContent = Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }, 500);
      const cancelBtn = $('#voiceCancel');
      if (cancelBtn) cancelBtn.onclick = () => { recCancel = true; if (recorder?.state === 'recording') recorder.stop(); };
    }
  });
  on('#aiBtn', async () => {
    const btn = $('#aiBtn'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Drafting…'; }
    try { const d = await draftStory({ key: state.settings.geminiKey, memberName: member($('#memMember').value)?.name || '',
      title: $('#memTitle').value, words: $('#memWords').value });
      $('#memTitle').value = d.title; $('#memWords').value = d.story;
      memDraft.title = d.title; memDraft.words = d.story;
      const errEl = $('#memErr'); if (errEl) errEl.innerHTML = '';
      toast(d.offline ? 'Offline draft ready — add a Gemini key in Family for AI drafts.' : 'AI draft ready — make it yours before saving.');
    } catch (e) { const errEl = $('#memErr'); if (errEl) errEl.innerHTML = '<p class="err">' + esc(e.message) + '</p>'; }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
  });
  on('#memSave', () => {
    const m = { id: uid(), memberId: $('#memMember').value, kind: $('#memKind').value,
      title: $('#memTitle').value.trim() || 'A family moment', story: $('#memWords').value.trim(),
      date: $('#memDate').value || today(), photo: pendingPhoto, voice: pendingVoice, favorite: false };
    state.memories.push(m);
    try { save(); } catch { state.memories.pop(); $('#memErr').innerHTML = '<p class="err">Could not save — device storage may be full. Export the vault, then try again.</p>'; return; }
    pendingPhoto = pendingVoice = ''; memDraft = { title: '', words: '' }; markMeaningful(); toast('Memory kept 💛'); render();
  });
  document.querySelectorAll('[data-fav]').forEach(b => b.onclick = () => { const m = state.memories.find(x => x.id === b.dataset.fav); m.favorite = !m.favorite; if (!trySave()) return; render(); });
  document.querySelectorAll('[data-del-mem]').forEach(b => b.onclick = () => { if (confirm('Delete this memory?')) { state.memories = state.memories.filter(x => x.id !== b.dataset.delMem); if (!trySave()) return; render(); } });
  on('#letSave', () => { state.letters.push({ id: uid(), to: $('#letTo').value, from: me, openDate: $('#letDate').value, occasion: $('#letOcc').value, body: $('#letBody').value }); if (!trySave()) { state.letters.pop(); return; } toast('Letter sealed 🔒'); render(); });
  on('#evAdd', () => { if ($('#evTitle').value) { state.events.push({ id: uid(), title: $('#evTitle').value, date: $('#evDate').value || today() }); if (!trySave()) { state.events.pop(); return; } render(); } });
  document.querySelectorAll('[data-del-ev]').forEach(b => b.onclick = () => { state.events = state.events.filter(x => x.id !== b.dataset.delEv); if (!trySave()) return; render(); });
  on('#chAdd', () => { if ($('#chTitle').value) { state.chores.push({ id: uid(), title: $('#chTitle').value, assignee: $('#chWho').value, done: false }); if (!trySave()) { state.chores.pop(); return; } render(); } });
  document.querySelectorAll('[data-chore]').forEach(c => c.onchange = () => { state.chores.find(x => x.id === c.dataset.chore).done = c.checked; if (!trySave()) return; render(); });
  on('#grAdd', () => { if ($('#grItem').value) { state.groceries.push({ id: uid(), item: $('#grItem').value, done: false }); if (!trySave()) { state.groceries.pop(); return; } render(); } });
  document.querySelectorAll('[data-grocery]').forEach(c => c.onchange = () => { state.groceries.find(x => x.id === c.dataset.grocery).done = c.checked; if (!trySave()) return; render(); });
  document.querySelectorAll('[data-thread]').forEach(b => b.onclick = () => { threadWith = b.dataset.thread; tab = 'messages'; render(); });
  on('#backThreads', () => { threadWith = null; render(); });
  on('#dmSend', () => { const v = $('#dmBody').value.trim(); if (!v) return;
    state.messages.push({ id: uid(), from: me, to: threadWith, body: v, at: Date.now(), read: false }); if (!trySave()) { state.messages.pop(); return; } markMeaningful(); render(); });
  on('#notifyBtn', async () => { if (hasNotify()) { try { await Notification.requestPermission(); } catch (e) { /* unsupported in WebView */ } } render(); });
  document.querySelectorAll('[data-call]').forEach(b => b.onclick = () => { const [id, kind] = b.dataset.call.split(':'); startCall(id, kind); });
  on('#addMemberBtn', () => {
    const name = $('#addName').value.trim(); if (!name) return toast('Give them a name first.');
    const memorial = $('#addMemorial').checked;
    state.members.push({ id: uid(), name, relation: $('#addRelation').value.trim() || 'Family',
      role: memorial ? 'viewer' : $('#addRole').value, color: PALETTE[state.members.length % PALETTE.length],
      birthday: $('#addBday').value || '', email: '', phone: '', pinHash: '', memorial });
    if (!trySave()) { state.members.pop(); return; } toast(memorial ? 'Memorial profile added 🕊️' : 'Family member added 💛'); render();
  });
  on('#invCreate', async () => {
    const invBtn = $('#invCreate'); const invOrig = invBtn ? invBtn.textContent : '';
    if (invBtn) { invBtn.disabled = true; invBtn.textContent = 'Creating…'; }
    try {
    if (cloudMode) {
      const contact = $('#invContact').value.trim();
      try {
        const inv = await createInvite(fb.db, { familyId: CloudStore.currentFamilyId() || SEED_FAMILY_ID,
          name: $('#invName').value.trim(), relation: $('#invRelation')?.value.trim() || '', role: $('#invRole').value,
          email: contact.includes('@') ? contact : '', phone: contact.includes('@') ? '' : contact,
          forMemberId: $('#invForMember')?.value || '', createdBy: me });
        toast('Invite code: ' + inv.code); render();
      } catch (e) { toast('Invite failed.', null, { error: true, detail: e.message }); }
      return;
    }
    const code = 'HARMONY-' + Math.random().toString(36).slice(2, 8).toUpperCase();
    const contact = $('#invContact').value.trim();
    state.invites.push({ id: uid(), code, name: $('#invName').value, role: $('#invRole').value,
      email: contact.includes('@') ? contact : '', phone: contact.includes('@') ? '' : contact, revoked: false, usedBy: '' });
    if (!trySave()) { state.invites.pop(); return; } toast('Invite code: ' + code); render();
    } finally { if (invBtn && invBtn.isConnected) { invBtn.disabled = false; invBtn.textContent = invOrig; } }
  });
  document.querySelectorAll('[data-revoke]').forEach(b => b.onclick = async () => {
    if (cloudMode) {
      try { await revokeInvite(fb.db, CloudStore.currentFamilyId() || SEED_FAMILY_ID, b.dataset.revoke); toast('Invite revoked.'); }
      catch (e) { toast('Revoke failed: ' + e.message); }
      render(); return;
    }
    state.invites.find(x => x.id === b.dataset.revoke).revoked = true; if (!trySave()) return; render();
  });
  document.querySelectorAll('[data-copy-link]').forEach(b => b.onclick = async () => {
    const link = b.dataset.copyLink;
    try { await navigator.clipboard.writeText(link); toast('Invite link copied 📋'); }
    catch { prompt('Copy this invite link:', link); }
  });
  on('#connAsk', () => { if ($('#connName').value) { state.connections.push({ id: uid(), name: $('#connName').value, status: 'pending' }); if (!trySave()) { state.connections.pop(); return; } render(); } });
  document.querySelectorAll('[data-conn-ok]').forEach(b => b.onclick = () => { state.connections.find(x => x.id === b.dataset.connOk).status = 'connected'; if (!trySave()) return; render(); });
  document.querySelectorAll('[data-conn-no]').forEach(b => b.onclick = () => { state.connections.find(x => x.id === b.dataset.connNo).status = 'declined'; if (!trySave()) return; render(); });
  document.querySelectorAll('[data-edit-name]').forEach(i => i.onchange = () => { member(i.dataset.editName).name = i.value; if (!trySave()) return; render(); });
  document.querySelectorAll('[data-edit-bday]').forEach(i => i.onchange = () => { member(i.dataset.editBday).birthday = i.value; trySave(); });
  document.querySelectorAll('[data-edit-email]').forEach(i => i.onchange = () => { member(i.dataset.editEmail).email = i.value.trim(); trySave(); });
  document.querySelectorAll('[data-edit-role]').forEach(i => i.onchange = () => { member(i.dataset.editRole).role = i.value; if (!trySave()) return; render(); });
  document.querySelectorAll('[data-reset-pin]').forEach(b => b.onclick = () => { member(b.dataset.resetPin).pinHash = ''; if (!trySave()) return; toast('PIN reset — they claim a new one at sign-in.'); render(); });
  document.querySelectorAll('[data-remove]').forEach(b => b.onclick = () => { if (!confirm('Remove this member and their DMs?')) return;
    const id = b.dataset.remove; state.members = state.members.filter(m => m.id !== id);
    state.messages = state.messages.filter(m => m.from !== id && m.to !== id); if (!trySave()) return; render(); });
  on('#saveKey', () => { state.settings.geminiKey = $('#gemKey').value.trim(); if (!trySave()) return; toast('Key saved on this device only.'); });
  if (cloudMode && $('#recHint')) {
    CloudStore.getOwnerSettings().then(o => { const el = $('#recHint'); if (el && o?.recoveryHint) el.value = o.recoveryHint; }).catch(() => {});
  }
  on('#saveHint', async () => {
    const v = $('#recHint').value.trim();
    try {
      if (cloudMode) await CloudStore.setOwnerSettings({ recoveryHint: v });
      else { state.settings.recoveryHint = v; save(); }
      toast('Recovery hint saved ✓');
    } catch (e) { toast('Hint save failed.', null, { error: true, detail: e.message }); }
  });
  on('#removeKey', () => { state.settings.geminiKey = ''; if (!trySave()) return; toast('Gemini key removed.'); render(); });
  on('#removeElKey', async () => {
    try {
      if (cloudMode) await CloudStore.setOwnerSettings({ elevenLabsKey: '' });
      else { state.settings.elevenLabsKey = ''; save(); }
      toast('Voice key removed.'); render();
    } catch (e) { toast('Voice key remove failed: ' + e.message); }
  });
  if (cloudMode && $('#voiceStatus')) {
    CloudStore.getOwnerSettings().then(o => { const el = $('#voiceStatus'); if (el) el.textContent = o?.elevenLabsKey ? 'Configured ✓' : 'Not configured'; }).catch(() => {});
  }
  on('#saveElKey', async () => {
    const v = $('#elKey').value.trim(); if (!v) return toast('Paste the ElevenLabs key first.');
    try {
      if (cloudMode) await CloudStore.setOwnerSettings({ elevenLabsKey: v });
      else { state.settings.elevenLabsKey = v; save(); }
      toast('Voice key saved ✓'); render();
    } catch (e) { toast('Voice key save failed: ' + e.message); }
  });
  const dvSel = $('#deviceVoice');
  if (dvSel && 'speechSynthesis' in window) {
    const fillVoices = () => {
      // F1 guard: getVoices() can throw in some WebViews; the select then
      // just keeps its default option instead of breaking bind().
      let cur = ''; try { cur = localStorage.getItem('harmony-device-voice-uri') || ''; } catch {}
      let voices = [];
      try { voices = speechSynthesis.getVoices() || []; } catch { voices = []; }
      dvSel.innerHTML = '<option value="">Default device voice</option>' + voices.map(v => `<option value="${esc(v.voiceURI)}" ${v.voiceURI === cur ? 'selected' : ''}>${esc(v.name)} (${esc(v.lang)})</option>`).join('');
    };
    fillVoices();
    speechSynthesis.onvoiceschanged = fillVoices;
    dvSel.onchange = () => { try { localStorage.setItem('harmony-device-voice-uri', dvSel.value); } catch {} toast('Device voice saved.'); };
  }
  on('#seedFamilyBtn', async () => {
    const btn = $('#seedFamilyBtn'); if (btn) { btn.disabled = true; btn.textContent = 'Setting up…'; }
    try { const r = await seedFamily(fb, { ownerUid: CloudStore.currentUid() });
      await CloudStore.beginFullSyncAfterSetup(); syncState = 'synced'; lastSyncOk = true;
      toast(`Cloud family ready: ${r.members} new members, ${r.memories} new memories${r.family ? ', family created' : ''} ✓`); render();
    } catch (e) { toast('Cloud setup failed.', null, { error: true, detail: e.message }); if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = 'Set up cloud family'; } }
  });
  const cif = $('#cloudImportFile');
  if (cif) cif.onchange = () => {
    const file = cif.files?.[0]; if (!file) return;
    const r = new FileReader();
    r.onload = async () => {
      try {
        const counts = await migrateExport(fb, CloudStore.currentFamilyId() || SEED_FAMILY_ID, JSON.parse(r.result));
        const total = Object.values(counts).reduce((a, b) => a + b, 0);
        toast(`Imported ${total} items into the cloud family ✓`);
      } catch (e) { toast('Cloud import failed: ' + e.message); }
      render();
    };
    r.onerror = () => toast('That file could not be read — pick it again.');
    r.readAsText(file);
  };
  on('#exportBtn', async () => {
    const btn = $('#exportBtn'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Preparing…'; }
    try {
      const r = await exportVault();
      if (r.status === 'failed') toast('Export failed.', null, { error: true, detail: r.error || 'unknown error' });
      else toast(r.status === 'shared' ? 'Vault export ready — pick where to save it 📤' : r.status === 'saved' ? 'Vault export saved on this device 📁' : 'Vault JSON exported ⬇️');
    } catch (e) { toast('Export failed.', null, { error: true, detail: e.message }); }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
  });
  const impFile = $('#importFile');
  if (impFile) impFile.onchange = () => {
    const file = impFile.files?.[0]; if (!file) return;
    const r = new FileReader(); // read bytes immediately; Android can revoke file refs
    r.onload = () => {
      try { pendingImport = { name: file.name, data: normalizeImport(JSON.parse(r.result)) }; }
      catch (e) { pendingImport = null; toast('Import failed.', null, { error: true, detail: e.message }); }
      render();
    };
    r.onerror = () => toast('That file could not be read — pick it again.');
    r.readAsText(file);
  };
  on('#importCancel', () => { pendingImport = null; render(); });
  on('#importGo', async () => {
    if (!pendingImport) return;
    const mode = document.querySelector('input[name="importMode"]:checked')?.value || 'merge';
    if (mode === 'replace' && !confirm('Replace current vault collections with the imported file? A backup downloads first.')) return;
    const btn = $('#importGo'); const orig = btn ? btn.textContent : '';
    if (btn) { btn.disabled = true; btn.textContent = 'Importing…'; }
    backupBeforeImport();
    // E1: snapshot the CURRENT vault via the active store before a Replace,
    // so Undo works in local AND cloud mode (cloud-store has no backupBeforeImport).
    if (mode === 'replace') { try { replaceSnapshot = exportData(); } catch { replaceSnapshot = null; } }
    try {
      const res = importData(pendingImport.data, mode);
      const added = res.added ? Object.values(res.added).reduce((a, b) => a + b, 0) : 0;
      const skipped = res.skipped ? Object.values(res.skipped).reduce((a, b) => a + b, 0) : 0;
      pendingImport = null;
      if (mode === 'replace' && replaceSnapshot) replaceUndoVisible = true;
      toast(mode === 'merge' ? `Imported ${added} new · ${skipped} duplicates skipped 💛` : `Vault replaced from import (${added} items) 💛`);
    } catch (e) { replaceSnapshot = null; toast('Import failed.', null, { error: true, detail: e.message }); }
    finally { if (btn && btn.isConnected) { btn.disabled = false; btn.textContent = orig; } }
    render();
  });
  on('#lockBtn', () => { me = null; setSessionMe(null); if (cloudMode) CloudStore.clearCloudSession(); render(); });
}
render();
