// Invite codes + links for the cloud family vault.
//
// Codes are validated against Firestore (top-level /invites/{normalizedCode})
// so a code minted on one phone redeems on any other phone or the web build,
// before the redeemer is a family member. Matching is forgiving on purpose —
// codes get read aloud, typed by kids, and OCR'd off screenshots:
//   - case does not matter
//   - dashes, spaces and other separators are ignored
//   - classic look-alikes fold together (0/O, 1/I, 2/Z, 5/S, 8/B)
// Minted codes avoid look-alike glyphs entirely (see CODE_ALPHABET), so a
// misread is unlikely in the first place; the folding also rescues codes from
// the older local generator, which could mint any letter or digit.
//
// An invite may target an existing profile (forMemberId): redeeming it routes
// the person to claim THAT profile with a PIN instead of creating a duplicate
// — the exact failure Addy hit. Otherwise redeeming creates a fresh member.

const FS_URL = 'https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js';
let fsP = null;
const fs = () => (fsP ||= import(FS_URL));

// Unambiguous glyphs only: no 0 1 2 5 8, no B I L O Q S V Z.
export const CODE_ALPHABET = 'ACDEFHJKMNPRTUWXY34679';
const FOLD = { '0': 'O', '1': 'I', '2': 'Z', '5': 'S', '8': 'B' };

export function normalizeCode(input) {
  return String(input || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .split('')
    .map(c => FOLD[c] || c)
    .join('');
}

export function mintCode(random = Math.random) {
  const pick = () => CODE_ALPHABET[Math.floor(random() * CODE_ALPHABET.length)];
  const group = n => Array.from({ length: n }, pick).join('');
  return `HARMONY-${group(4)}-${group(4)}`;
}

/* The public web address of this app. Inside the Android app the page's
   own origin is https://localhost — dead on any other phone — so invite
   links shared from the app are built on the public address instead. */
export const PUBLIC_APP_URL = 'https://jeramyadams37-dev.github.io/atothei/harmony/';
export function shareBase(here) {
  return /localhost|127\.0\.0\.1/.test(String(here || '')) ? PUBLIC_APP_URL : here;
}

/* Shareable link form: <app base>#join=HARMONY-XXXX-XXXX */
export function inviteLink(baseUrl, code) {
  const base = String(baseUrl || '').split('#')[0];
  return `${base}#join=${encodeURIComponent(code)}`;
}
export function codeFromLocation(loc = (typeof location !== 'undefined' ? location : null)) {
  const m = String(loc?.hash || '').match(/join=([^&]+)/);
  return m ? decodeURIComponent(m[1]) : '';
}

const inviteRef = async (db, code) => {
  const { doc } = await fs();
  return doc(db, 'invites', normalizeCode(code));
};

/* Create an invite. Writes the top-level lookup doc AND a mirror under the
   family (so the family's own invite list, state.invites in cloud mode,
   shows it). createdBy is the member id of the creator. */
export async function createInvite(db, { familyId, name = '', relation = '', role = 'member', email = '', phone = '', forMemberId = '', createdBy = '' }) {
  const { setDoc, doc } = await fs();
  let code = mintCode();
  // Collision retry: doc id is the normalized code; check before overwrite.
  for (let i = 0; i < 5; i++) {
    const { getDoc } = await fs();
    const snap = await getDoc(await inviteRef(db, code));
    if (!snap.exists()) break;
    code = mintCode();
  }
  const invite = {
    id: normalizeCode(code), code, familyId, name, relation, role, email, phone,
    forMemberId, createdBy, revoked: false, usedBy: '', uses: 0, maxUses: 1,
    createdAt: Date.now(),
  };
  await setDoc(await inviteRef(db, code), invite);
  if (familyId) await setDoc(doc(db, 'families', familyId, 'invites', invite.id), invite);
  return invite;
}

/* Look a code up without consuming it. Returns { status, invite? } with
   status one of: ok | not_found | revoked | used. */
export async function lookupInvite(db, codeInput) {
  const { getDoc } = await fs();
  const snap = await getDoc(await inviteRef(db, codeInput));
  if (!snap.exists()) return { status: 'not_found' };
  const invite = snap.data();
  if (invite.revoked) return { status: 'revoked', invite };
  if (invite.maxUses && (invite.uses || 0) >= invite.maxUses) return { status: 'used', invite };
  return { status: 'ok', invite };
}

/* Redeem a code.
   - If the invite targets an existing profile (forMemberId), nothing is
     created: returns { status:'claim', memberId } and the caller routes the
     person to the PIN claim for that profile.
   - Else, if `knownNames` (lowercased names/nicknames already in the family)
     contains the joiner's name, returns { status:'already-member' } and does
     NOT consume the invite — they should claim their existing profile.
   - Otherwise creates a new unclaimed member in the family and consumes the
     invite. `newMemberId` lets the caller supply the id (cloud-store's uid).
   Returns { status:'joined', member } on success. */
export async function redeemInvite(db, codeInput, { name, newMemberId, knownNames = [] }) {
  const { getDoc, setDoc, doc, updateDoc } = await fs();
  const ref = await inviteRef(db, codeInput);
  const snap = await getDoc(ref);
  if (!snap.exists()) return { status: 'not_found' };
  const invite = snap.data();
  if (invite.revoked) return { status: 'revoked', invite };
  if (invite.maxUses && (invite.uses || 0) >= invite.maxUses) return { status: 'used', invite };

  const cleanName = String(name || '').trim();
  if (!invite.forMemberId && cleanName &&
      knownNames.map(n => String(n).trim().toLowerCase()).includes(cleanName.toLowerCase())) {
    return { status: 'already-member', invite };
  }

  const consumed = { uses: (invite.uses || 0) + 1, usedAt: Date.now() };
  if (invite.forMemberId) {
    await updateDoc(ref, { ...consumed, usedBy: invite.forMemberId });
    const mirror = doc(db, 'families', invite.familyId, 'invites', invite.id);
    await updateDoc(mirror, { ...consumed, usedBy: invite.forMemberId }).catch(e => console.warn('invite mirror update failed (primary doc already written)', e));
    return { status: 'claim', invite, memberId: invite.forMemberId };
  }

  if (!cleanName) return { status: 'needs-name', invite };
  const member = {
    id: newMemberId, name: cleanName, relation: invite.relation || 'Family',
    role: invite.role || 'member', color: '', birthday: '',
    email: invite.email || '', phone: invite.phone || '', pinHash: '', memorial: false,
  };
  await setDoc(doc(db, 'families', invite.familyId, 'members', member.id), member);
  await updateDoc(ref, { ...consumed, usedBy: member.id });
  const mirror = doc(db, 'families', invite.familyId, 'invites', invite.id);
  await updateDoc(mirror, { ...consumed, usedBy: member.id }).catch(e => console.warn('invite mirror update failed (primary doc already written)', e));
  return { status: 'joined', invite, member };
}

/* Owner/parent-side revoke. Keeps the docs (audit trail), flips the flag. */
export async function revokeInvite(db, familyId, inviteId) {
  const { doc, updateDoc } = await fs();
  await updateDoc(doc(db, 'invites', inviteId), { revoked: true });
  if (familyId) await updateDoc(doc(db, 'families', familyId, 'invites', inviteId), { revoked: true }).catch(e => console.warn('invite mirror update failed (primary doc already written)', e));
}
