// Seed + migration for the cloud family vault.
//
// seedFamily() creates the Adams family in Firestore exactly once (existing
// docs are never overwritten, so re-running it is safe). Member ids are
// stable slugs so imports and invites can refer to people deterministically.
//
// The one memory is the "Ilah and Gemma in the Stroller" keepsake from the
// web vault. Its PHOTO lives in that vault and cannot be moved by code here —
// photo stays '' and photoNote records where the picture lives; a person
// re-attaches it from the Timeline once, on any device.
//
// migrateExport() pushes a normalized vault export (store.js
// normalizeImport output — from the local vault or the web vault) into a
// family, for the one-time move into the cloud home.
import { normalizeImport } from './store.js';

const FS_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
let fsP = null;
const fs = () => (fsP ||= import(FS_URL));

export const SEED_FAMILY_ID = 'adams-family';

export const SEED_MEMBERS = [
  { id: 'jeramy',  name: 'Jeramy Adams',      relation: 'Dad',                  role: 'owner',  color: '#f2b544', birthday: '1986-01-09', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'ella',    name: 'Ella Reed',         relation: 'Mom',                  role: 'parent', color: '#e56b9f', birthday: '2002-08-16', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'adelynn', name: 'Adelynn',           relation: 'Daughter',             role: 'child',  color: '#39c2a5', birthday: '2017-05-20', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'cadence', name: 'Cadence',           relation: 'Son',                  role: 'child',  color: '#5aa9e6', birthday: '2020-02-29', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'ilah',    name: 'Ilah Reed',         relation: 'Daughter',             role: 'child',  color: '#9b7ede', birthday: '2024-11-12', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'gemma',   name: 'Gemma Reed',        relation: 'Daughter',             role: 'child',  color: '#f28bb4', birthday: '2026-04-22', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'vicki',   name: 'Vicki Lynn Cordray', relation: 'Grandmother',         role: 'member', color: '#8fd14f', birthday: '1957-09-14', email: '', phone: '', pinHash: '', memorial: false },
  { id: 'james',   name: 'James Ray Adams',   relation: 'Grandfather · in memory', role: 'viewer', color: '#d9b380', birthday: '1951-04-29', email: '', phone: '', pinHash: '', memorial: true },
];
// Nicknames the family actually uses — invite name-matching checks these too.
export const SEED_NICKNAMES = { adelynn: ['Addy'], cadence: ['Cade'], jeramy: ['Jeramy'] };

export const SEED_MEMORIES = [
  {
    id: 'stroller-2026-10-17', memberId: 'ilah', kind: 'Photo memory',
    title: 'Ilah and Gemma in the Stroller',
    story: 'Here are Ilah and Gemma, seated in the stroller and posing for a photo. We saved this picture because we want to remember you just like this. Years from now, we hope it brings this moment back to you.',
    date: '2026-10-17', photo: '', voice: '', favorite: true,
    photoNote: 'Photo lives in the Muse web vault; re-attach it here once from the Timeline.',
  },
];

/* Roster projection builder (PURE, exported for tests): whitelisted fields
   ONLY — id, name, nickname, color, role, memorial, claimed. No birthdays,
   no email/phone, no pinHash. `claimed` is a boolean derived from pinHash /
   claimedByUid, never the values themselves. */
export function buildRosterProjection(members) {
  const list = (Array.isArray(members) ? members : []).map(m => ({
    id: String(m?.id || ''),
    name: String(m?.name || ''),
    nickname: Array.isArray(m?.nicknames) && m.nicknames.length ? String(m.nicknames[0]) : String(m?.nickname || ''),
    color: String(m?.color || ''),
    role: String(m?.role || 'member'),
    memorial: !!m?.memorial,
    claimed: !!(m?.pinHash || m?.claimedByUid),
  })).filter(m => m.id);
  return { members: list, updatedAt: Date.now() };
}

async function setIfAbsent(db, ref, data) {
  const { getDoc, setDoc } = await fs();
  const snap = await getDoc(ref);
  if (snap.exists()) return false;
  await setDoc(ref, data);
  return true;
}

/* Create the family doc, the 8 members, and the stroller memory.
   ownerUid is the anonymous-auth uid of the device doing the seeding; it is
   recorded on the family doc for the rules' owner checks. Returns a summary
   of what was created vs already present. */
export async function seedFamily(fb, { familyId = SEED_FAMILY_ID, ownerUid = '' } = {}) {
  const { doc } = await fs();
  const db = fb.db;
  const made = { family: false, members: 0, memories: 0, roster: false, uidIndex: false };
  // (1) Family doc first (create allowed for any signed-in device).
  made.family = await setIfAbsent(db, doc(db, 'families', familyId),
    { name: 'Adams Family', ownerUid, createdAt: Date.now(), seededBy: 'seed.js' });
  // (2) uidIndex for the seeding (owner) device BEFORE any members-gated
  // write — the rules prove membership via this doc, so without it the
  // member writes below would be denied (the original chicken-and-egg bug).
  const ownerSeed = SEED_MEMBERS.find(m => m.role === 'owner') || SEED_MEMBERS[0];
  if (ownerUid) {
    // Direct write, NO existence pre-read: a set-if-absent get() here is a
    // READ of a doc whose readability depends on membership state — that
    // read is what killed the first live setup attempt. This doc is the
    // seeder's own index entry; writing it unconditionally is idempotent.
    const { setDoc } = await fs();
    await setDoc(doc(db, 'families', familyId, 'uidIndex', ownerUid),
      { memberId: ownerSeed.id, role: 'owner', at: Date.now() });
    made.uidIndex = true;
  }
  // (3) The 8 member docs (set-if-absent; existing docs never overwritten).
  for (const m of SEED_MEMBERS) {
    const nicknames = SEED_NICKNAMES[m.id] || [];
    if (await setIfAbsent(db, doc(db, 'families', familyId, 'members', m.id), { ...m, nicknames })) made.members++;
  }
  // (4) Roster projection — the pre-claim-readable roster (whitelisted only).
  const projectionMembers = SEED_MEMBERS.map(m => ({ ...m, nicknames: SEED_NICKNAMES[m.id] || [] }));
  made.roster = await setIfAbsent(db, doc(db, 'families', familyId, 'roster', 'main'), buildRosterProjection(projectionMembers));
  // (5) The stroller memory.
  for (const mem of SEED_MEMORIES) {
    if (await setIfAbsent(db, doc(db, 'families', familyId, 'memories', mem.id), mem)) made.memories++;
  }
  await setIfAbsent(db, doc(db, 'families', familyId, 'settings', 'main'), { seededAt: Date.now() });
  return { familyId, ...made };
}

/* One-time migration: write every collection of a vault export into the
   family. Existing docs with the same id are left alone (safe to re-run
   after a partial attempt). PIN hashes are never imported (exports strip
   them); everyone claims a fresh PIN in the cloud home. */
export async function migrateExport(fb, familyId, rawExport) {
  const { doc } = await fs();
  const data = normalizeImport(rawExport);
  const counts = {};
  for (const c of ['members', 'memories', 'letters', 'events', 'chores', 'groceries', 'messages']) {
    counts[c] = 0;
    for (const item of data[c] || []) {
      if (await setIfAbsent(fb.db, doc(fb.db, 'families', familyId, c, item.id), item)) counts[c]++;
    }
  }
  return counts;
}
