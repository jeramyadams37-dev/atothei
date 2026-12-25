// notify.js — Legacy Keeper notifications (local + push-token groundwork).
//
// PRODUCT RULE (user-directed, do not soften): NEVER prompt for any
// permission at first launch or on page load. Notifications are requested
// just-in-time, only after the member has claimed a profile AND done one
// meaningful thing, and always behind a one-line in-app primer first
// (see NOTIF_PRIMER_TEXT + primeThenRequest). Nothing in this module runs
// at import time, and no function in this module shows the system prompt
// except requestSystemPermission(), which callers must only call after
// priming (directly, or via primeThenRequest).
//
// Plugins are accessed ONLY through window.Capacitor?.Plugins at call
// time (the pattern src/store.js uses), so this module no-ops gracefully
// on web/PWA or before a plugin dependency lands.
//
// Managed local-notification ID scheme (stable integers, safe int range):
//   IDs are derived from a djb2 string hash of `kind + ':' + itemId`,
//   mapped into a per-kind block of 9,999 IDs:
//     letters:   10001–19999   (hash of 'letter:'   + letter.id)
//     birthdays: 20001–29999   (hash of 'birthday:' + member.id)
//     events:    30001–39999   (hash of 'event:'    + event.id)
//     chores:    40001         (fixed — one Sunday check-in only)
//     digest:    50001         (fixed — one weekly repeating nudge)
//   Managed range for cancellation: 10000–59999 inclusive.
//   Immediate notifyNow() notifications use IDs >= 990000, OUTSIDE the
//   managed range, so cancelFamilyReminders() never eats a live one.
//   scheduleFamilyReminders() cancels every pending managed ID first
//   (which also clears stale reminders for deleted/changed items) and
//   then schedules the fresh set — cancel-then-schedule, idempotent.

export const NOTIF_PRIMER_TEXT =
  'Get a nudge when family posts, a letter opens, or someone messages you — nothing else.';

// ---- internal helpers (no window/document access at module top level) ----

function getPlugins() {
  try {
    return (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) || {};
  } catch {
    return {};
  }
}

function getLocal() {
  return getPlugins().LocalNotifications || null;
}

function getPush() {
  return getPlugins().PushNotifications || null;
}

function hasWebNotification() {
  try {
    return typeof window !== 'undefined' && !!window.Notification;
  } catch {
    return false;
  }
}

// Map a native permission string onto our enum.
function mapNativePermission(value) {
  if (value === 'granted') return 'granted';
  if (value === 'denied') return 'denied';
  if (value === 'prompt' || value === 'prompt-with-rationale') return 'prompt';
  return null;
}

function mapWebPermission(value) {
  if (value === 'granted') return 'granted';
  if (value === 'denied') return 'denied';
  if (value === 'default' || value === 'prompt') return 'prompt';
  return null;
}

// djb2 — small, stable string hash (same family as store.js's fp()).
function hashString(s) {
  let h = 5381;
  const str = String(s);
  for (let i = 0; i < str.length; i++) h = ((h << 5) + h + str.charCodeAt(i)) >>> 0;
  return h;
}

const ID_BASE = { letter: 10000, birthday: 20000, event: 30000 };
const CHORE_ID = 40001;
const DIGEST_ID = 50001;
const MANAGED_MIN = 10000;
const MANAGED_MAX = 59999;

function managedId(kind, itemId) {
  return ID_BASE[kind] + 1 + (hashString(kind + ':' + String(itemId)) % 9999);
}

function isManagedId(id) {
  return Number.isInteger(id) && id >= MANAGED_MIN && id <= MANAGED_MAX;
}

// Parse a local 'YYYY-MM-DD' string without UTC shifting. Returns
// { y, m, d } or null.
function parseDateOnly(value) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function atNineLocal({ y, m, d }) {
  return new Date(y, m - 1, d, 9, 0, 0, 0);
}

function isLeapYear(y) {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

async function cancelManagedPending(local, extraIds = []) {
  const ids = new Set(extraIds);
  try {
    if (typeof local.getPending === 'function') {
      const pending = await local.getPending();
      for (const n of (pending && pending.notifications) || []) {
        if (n && isManagedId(n.id)) ids.add(n.id);
      }
    }
  } catch {
    /* pending list unavailable — still cancel the ids we know about */
  }
  if (ids.size && typeof local.cancel === 'function') {
    await local.cancel({ notifications: [...ids].map((id) => ({ id })) });
  }
  return ids.size;
}

// ---- 1. support ----

export function notifySupport() {
  const plugins = getPlugins();
  return {
    local: !!plugins.LocalNotifications,
    push: !!plugins.PushNotifications,
    web: hasWebNotification(),
  };
}

// ---- 2. permission state (never prompts) ----

export async function getPermissionState() {
  const local = getLocal();
  if (local && typeof local.checkPermissions === 'function') {
    try {
      const res = await local.checkPermissions();
      const mapped = mapNativePermission(res && res.display);
      if (mapped) return mapped;
    } catch {
      /* fall through to web */
    }
  }
  if (hasWebNotification()) {
    try {
      const mapped = mapWebPermission(window.Notification.permission);
      if (mapped) return mapped;
    } catch {
      /* fall through */
    }
  }
  return 'unsupported';
}

// ---- 3. raw system prompt ----

// RAW system prompt. Callers MUST prime first — show the one-line in-app
// primer (NOTIF_PRIMER_TEXT) and get a "yes" before calling this, ideally
// via primeThenRequest(). Never call this at launch or on page load.
export async function requestSystemPermission() {
  const local = getLocal();
  if (local && typeof local.requestPermissions === 'function') {
    try {
      const res = await local.requestPermissions();
      const mapped = mapNativePermission(res && res.display);
      if (mapped) return mapped;
    } catch {
      /* fall through to web */
    }
  }
  if (hasWebNotification()) {
    try {
      const result = await window.Notification.requestPermission();
      const mapped = mapWebPermission(result);
      if (mapped) return mapped;
    } catch {
      /* fall through */
    }
  }
  return 'unsupported';
}

// ---- 4. primer flow ----

export async function primeThenRequest(showPrimer) {
  const state = await getPermissionState();
  if (state === 'granted') return true;
  // Denied/unsupported: return false so the caller can show inline
  // guidance (e.g. "turn notifications on in Settings") — never a dead end,
  // and never re-show a system prompt the OS will not display anyway.
  if (state === 'denied' || state === 'unsupported') return false;
  if (typeof showPrimer !== 'function') return false;
  let ok = false;
  try {
    ok = await showPrimer();
  } catch {
    return false;
  }
  if (!ok) return false; // user declined the primer — NO system prompt.
  const after = await requestSystemPermission();
  return after === 'granted';
}

// ---- 5. family reminders ----

export async function scheduleFamilyReminders(state, meId) {
  const local = getLocal();
  if (!local || typeof local.schedule !== 'function') {
    return { scheduled: 0, unsupported: true };
  }
  // Never prompt from inside this function.
  const perm = await getPermissionState();
  if (perm !== 'granted') return { scheduled: 0, denied: true };

  const now = new Date();
  const todayParts = { y: now.getFullYear(), m: now.getMonth() + 1, d: now.getDate() };
  const todayMidnight = new Date(todayParts.y, todayParts.m - 1, todayParts.d);
  const notifications = [];

  const members = Array.isArray(state && state.members) ? state.members : [];
  const letters = Array.isArray(state && state.letters) ? state.letters : [];
  const events = Array.isArray(state && state.events) ? state.events : [];
  const chores = Array.isArray(state && state.chores) ? state.chores : [];

  // Letters: addressed to me only (none when meId is falsy). The letter
  // body text is NEVER included in the notification.
  if (meId) {
    for (const letter of letters) {
      if (!letter || letter.to !== meId) continue;
      const parts = parseDateOnly(letter.openDate);
      if (!parts) continue;
      if (new Date(parts.y, parts.m - 1, parts.d) < todayMidnight) continue;
      const at = atNineLocal(parts);
      if (at <= now) continue; // never schedule in the past
      notifications.push({
        id: managedId('letter', letter.id),
        title: 'A letter is ready to open',
        body: 'A sealed letter for you is ready to open in Legacy Keeper.',
        schedule: { at, allowWhileIdle: true },
      });
    }
  }

  // Birthdays: next occurrence at 9:00 (this year, else next year).
  // Feb 29 birthdays are observed on Feb 28 in non-leap years.
  for (const member of members) {
    if (!member || !member.birthday || !member.name) continue;
    const parts = parseDateOnly(member.birthday);
    if (!parts) continue;
    let at = null;
    for (const year of [now.getFullYear(), now.getFullYear() + 1]) {
      let day = parts.d;
      if (parts.m === 2 && parts.d === 29 && !isLeapYear(year)) day = 28;
      const candidate = new Date(year, parts.m - 1, day, 9, 0, 0, 0);
      if (candidate > now) {
        at = candidate;
        break;
      }
    }
    if (!at) continue;
    notifications.push({
      id: managedId('birthday', member.id),
      title: `🎂 ${member.name}'s birthday today`,
      body: `Wish ${member.name} a happy birthday in Legacy Keeper.`,
      schedule: { at, allowWhileIdle: true },
    });
  }

  // Events: day-of 9:00, only today/future within 60 days.
  for (const ev of events) {
    if (!ev || !ev.title) continue;
    const parts = parseDateOnly(ev.date);
    if (!parts) continue;
    const eventMidnight = new Date(parts.y, parts.m - 1, parts.d);
    const diffDays = Math.round((eventMidnight - todayMidnight) / 86400000);
    if (diffDays < 0 || diffDays > 60) continue;
    const at = atNineLocal(parts);
    if (at <= now) continue; // never schedule in the past
    notifications.push({
      id: managedId('event', ev.id),
      title: String(ev.title),
      body: 'Today in Legacy Keeper.',
      schedule: { at, allowWhileIdle: true },
    });
  }

  // Chores: LIMITATION — chores have NO due dates in the data model, so
  // we do not invent per-chore dates. Instead, if any undone chores are
  // assigned to me, there is ONE weekly check-in on the coming Sunday
  // at 17:00 local (today if it is Sunday and 17:00 is still ahead,
  // otherwise next Sunday).
  if (meId && chores.some((c) => c && !c.done && c.assignee === meId)) {
    const daysUntilSunday = (7 - now.getDay()) % 7;
    let at = new Date(todayParts.y, todayParts.m - 1, todayParts.d + daysUntilSunday, 17, 0, 0, 0);
    if (at <= now) at = new Date(at.getTime() + 7 * 86400000);
    notifications.push({
      id: CHORE_ID,
      title: 'Chore chart check-in — a few jobs are still open.',
      body: 'Chore chart check-in — a few jobs are still open.',
      schedule: { at, allowWhileIdle: true },
    });
  }

  // Cancel-then-schedule: clear all pending managed IDs (including stale
  // ones for items that no longer exist), then schedule the fresh set.
  try {
    await cancelManagedPending(local, notifications.map((n) => n.id));
  } catch {
    /* cancellation is best-effort; scheduling with stable IDs overwrites */
  }

  if (!notifications.length) return { scheduled: 0 };
  try { await local.schedule({ notifications }); }
  catch { return { scheduled: 0, failed: true }; }
  return { scheduled: notifications.length };
}

// ---- 6. weekly digest nudge ----

export async function scheduleDigestNudge() {
  const local = getLocal();
  if (!local || typeof local.schedule !== 'function') return { scheduled: false };
  const perm = await getPermissionState();
  if (perm !== 'granted') return { scheduled: false };

  // Next Wednesday 18:00 local (today if Wednesday and 18:00 is ahead).
  const now = new Date();
  const WEDNESDAY = 3; // Date.getDay(): 0 = Sunday
  const daysUntil = (WEDNESDAY - now.getDay() + 7) % 7;
  let at = new Date(now.getFullYear(), now.getMonth(), now.getDate() + daysUntil, 18, 0, 0, 0);
  if (at <= now) at = new Date(at.getTime() + 7 * 86400000);

  try {
    // Idempotent: cancel the fixed digest ID before rescheduling it.
    if (typeof local.cancel === 'function') {
      try {
        await local.cancel({ notifications: [{ id: DIGEST_ID }] });
      } catch {
        /* not pending yet — fine */
      }
    }
    await local.schedule({
      notifications: [
        {
          id: DIGEST_ID,
          title: "This week's family digest is ready to build",
          body: 'Open Legacy Keeper to see what the family has been up to.',
          schedule: { at, every: 'week', allowWhileIdle: true },
        },
      ],
    });
    return { scheduled: true };
  } catch {
    return { scheduled: false };
  }
}

// ---- 7. cancel everything we manage ----

export async function cancelFamilyReminders() {
  const local = getLocal();
  if (!local || typeof local.cancel !== 'function') {
    return { cancelled: 0, unsupported: true };
  }
  try {
    const cancelled = await cancelManagedPending(local);
    return { cancelled };
  } catch {
    return { cancelled: 0 };
  }
}

// ---- 8. immediate notification (never prompts) ----

export async function notifyNow({ title, body } = {}) {
  const perm = await getPermissionState();
  if (perm !== 'granted') return false;

  const local = getLocal();
  if (local && typeof local.schedule === 'function') {
    try {
      const id = 990000 + (Date.now() % 999);
      await local.schedule({
        notifications: [
          {
            id,
            title: String(title || ''),
            body: String(body || ''),
            schedule: { at: new Date(Date.now() + 1000), allowWhileIdle: true },
          },
        ],
      });
      return true;
    } catch {
      return false;
    }
  }

  if (hasWebNotification()) {
    try {
      // eslint-disable-next-line no-new
      new window.Notification(String(title || ''), { body: String(body || '') });
      return true;
    } catch {
      return false;
    }
  }
  return false;
}

// ---- 9. remote push: token capture ONLY ----

let pushListenersRegistered = false;
let pushCallbacks = { onToken: null, onError: null };

// Remote-push GROUNDWORK ONLY: this captures the device push token and
// hands it to the caller via onToken. The caller stores the token on the
// member's cloud record. Nothing in this module sends pushes, and there
// is no sender / server key anywhere in this module.
export async function initPushTokenCapture({ onToken, onError } = {}) {
  const push = getPush();
  if (!push || typeof push.register !== 'function') {
    return { registered: false, reason: 'plugin-absent' };
  }

  // Permission must already be granted — never prompt from here.
  let granted = false;
  if (typeof push.checkPermissions === 'function') {
    try {
      const res = await push.checkPermissions();
      granted = !!res && (res.receive === 'granted' || res.display === 'granted');
    } catch {
      granted = false;
    }
  }
  if (!granted) {
    // Fall back to the local-notification permission state.
    granted = (await getPermissionState()) === 'granted';
  }
  if (!granted) return { registered: false, reason: 'permission' };

  // Latest callbacks win; listeners themselves are registered only once.
  pushCallbacks = {
    onToken: typeof onToken === 'function' ? onToken : null,
    onError: typeof onError === 'function' ? onError : null,
  };

  if (!pushListenersRegistered && typeof push.addListener === 'function') {
    try {
      await push.addListener('registration', (token) => {
        if (pushCallbacks.onToken && token) pushCallbacks.onToken(token.value);
      });
      await push.addListener('registrationError', (err) => {
        if (pushCallbacks.onError) pushCallbacks.onError(err);
      });
      pushListenersRegistered = true;
    } catch (err) {
      if (pushCallbacks.onError) pushCallbacks.onError(err);
      return { registered: false, reason: 'listener-failed' };
    }
  }

  try {
    await push.register();
    return { registered: true };
  } catch (err) {
    if (pushCallbacks.onError) pushCallbacks.onError(err);
    return { registered: false, reason: 'register-failed' };
  }
}
