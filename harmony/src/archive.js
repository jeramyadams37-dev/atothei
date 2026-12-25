// archive.js — one-tap full archive export for AI Harmony Legacy Keeper.
//
// Builds a plain ZIP (STORED / no compression, no dependencies) containing:
//   README.txt, index.html, memories/<id>.html, letters/<id>.html,
//   media/<itemId>-photo|voice.<ext>, and vault.json (the exact exportData()
//   object, so it round-trips through normalizeImport in store.js).
//
// No DOM, no window/localStorage, no imports from other app modules — this
// file is importable in plain Node for testing.
//
// Trade-off (stated plainly): ZIP entries are STORED, not deflated. The
// archive is larger than a compressed one, but the writer is tiny,
// dependency-free, and the result is readable by every unzip tool.

const MIME_EXT = {
  'image/jpeg': 'jpg',
  'image/png': 'png',
  'image/webp': 'webp',
  'image/gif': 'gif',
  'audio/webm': 'webm',
  'audio/mp4': 'm4a',
  'audio/mpeg': 'mp3',
  'audio/ogg': 'ogg',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
};

const encoder = new TextEncoder();

function utf8Length(str) {
  return encoder.encode(str).length;
}

function sanitizeId(id) {
  const s = String(id == null ? '' : id).replace(/[^a-zA-Z0-9-_]/g, '-');
  return s || 'item';
}

function escapeHtml(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

// ---------- data URL decoding ----------

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const table = new Int16Array(128).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i++) table[B64_CHARS.charCodeAt(i)] = i;
  return table;
})();

function decodeBase64(input) {
  const clean = String(input).replace(/\s+/g, '');
  // Validate: only base64 chars, optional trailing padding.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) return null;
  let padding = 0;
  if (clean.endsWith('==')) padding = 2;
  else if (clean.endsWith('=')) padding = 1;
  const effectiveLen = clean.length - padding;
  if (effectiveLen % 4 === 1) return null; // impossible base64 length
  const byteLen = Math.floor(effectiveLen * 3 / 4);
  const bytes = new Uint8Array(byteLen);
  let acc = 0, accBits = 0, out = 0;
  for (let i = 0; i < effectiveLen; i++) {
    const code = clean.charCodeAt(i);
    if (code > 127) return null;
    const val = B64_LOOKUP[code];
    if (val < 0) return null;
    acc = (acc << 6) | val;
    accBits += 6;
    if (accBits >= 8) {
      accBits -= 8;
      if (out < byteLen) bytes[out++] = (acc >> accBits) & 0xff;
    }
  }
  return bytes;
}

// Returns { mime, bytes } or null for anything malformed. Never throws.
function decodeDataUrl(value) {
  try {
    if (typeof value !== 'string' || !value.startsWith('data:')) return null;
    const comma = value.indexOf(',');
    if (comma < 0) return null;
    const header = value.slice(5, comma);
    const data = value.slice(comma + 1);
    const parts = header.split(';');
    const mime = (parts[0] || '').trim().toLowerCase() || 'application/octet-stream';
    const isBase64 = parts.slice(1).some(p => p.trim().toLowerCase() === 'base64');
    let bytes;
    if (isBase64) {
      bytes = decodeBase64(data);
      if (!bytes) return null;
    } else {
      let decoded;
      try { decoded = decodeURIComponent(data); } catch { decoded = data; }
      bytes = encoder.encode(decoded);
    }
    return { mime, bytes };
  } catch {
    return null;
  }
}

// ---------- 1. extractMedia ----------

export function extractMedia(state) {
  const out = [];
  const seen = new Map(); // baseKey (sanitizedId + '-' + kindSuffix) -> count

  function add(rawValue, itemId, kindSuffix, fromKind, ownerId) {
    if (!rawValue || typeof rawValue !== 'string') return;
    const decoded = decodeDataUrl(rawValue);
    if (!decoded) return;
    const safeId = sanitizeId(itemId);
    const baseKey = safeId + '-' + kindSuffix;
    const count = (seen.get(baseKey) || 0) + 1;
    seen.set(baseKey, count);
    const suffix = count > 1 ? '-' + count : '';
    const ext = MIME_EXT[decoded.mime] || 'bin';
    out.push({
      path: 'media/' + baseKey + suffix + '.' + ext,
      mime: decoded.mime,
      bytes: decoded.bytes,
      fromKind,
      ownerId: ownerId != null ? String(ownerId) : safeId,
    });
  }

  const memories = Array.isArray(state && state.memories) ? state.memories : [];
  for (const m of memories) {
    if (!m) continue;
    add(m.photo, m.id, 'photo', 'memory-photo', m.id);
    add(m.voice, m.id, 'voice', 'memory-voice', m.id);
  }
  const messages = Array.isArray(state && state.messages) ? state.messages : [];
  for (const msg of messages) {
    if (!msg) continue;
    add(msg.voice, msg.id, 'voice', 'message-voice', msg.id);
  }
  return out;
}

// ---------- HTML helpers ----------

const CSS = [
  'body{font-family:Georgia,"Times New Roman",serif;background:#fdf6ec;color:#3d2c1e;margin:0;padding:24px;line-height:1.55}',
  'main{max-width:760px;margin:0 auto;background:#fffaf2;border:1px solid #e8d5b5;border-radius:12px;padding:28px 32px;box-shadow:0 2px 10px rgba(90,60,20,.08)}',
  'h1{color:#8a5a1e;margin-top:0}h2{color:#8a5a1e;border-bottom:1px solid #e8d5b5;padding-bottom:6px}',
  'a{color:#a35c12}ul{padding-left:20px}li{margin:6px 0}',
  '.meta{color:#7a6650;font-size:.95em}.fav{color:#b8860b;font-weight:bold}',
  '.story{white-space:pre-wrap}.back{font-size:.9em}',
  'img.photo{max-width:100%;border-radius:8px;border:1px solid #e8d5b5}',
].join('\n');

function pageShell(title, bodyHtml) {
  return '<!DOCTYPE html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
    '<meta name="viewport" content="width=device-width, initial-scale=1">\n' +
    '<title>' + escapeHtml(title) + '</title>\n<style>\n' + CSS + '\n</style>\n</head>\n<body>\n<main>\n' +
    bodyHtml + '\n</main>\n</body>\n</html>\n';
}

// ---------- 2. buildArchiveFiles ----------

export function buildArchiveFiles(state, exportObj) {
  const safeState = state && typeof state === 'object' ? state : {};
  const members = Array.isArray(safeState.members) ? safeState.members : [];
  const memories = Array.isArray(safeState.memories) ? safeState.memories : [];
  const letters = Array.isArray(safeState.letters) ? safeState.letters : [];

  const media = extractMedia(safeState);
  const mediaBytes = media.reduce((n, m) => n + m.bytes.length, 0);

  const memberName = (id) => {
    const found = members.find(m => m && String(m.id) === String(id));
    return found ? String(found.name || found.id || '') : (id != null && id !== '' ? String(id) : '');
  };

  // Media lookup per item, consumed in order so duplicates line up.
  const mediaByKey = new Map(); // ownerId + '|' + fromKind -> [paths...]
  for (const m of media) {
    const key = m.ownerId + '|' + m.fromKind;
    if (!mediaByKey.has(key)) mediaByKey.set(key, []);
    mediaByKey.get(key).push(m.path);
  }
  const takeMedia = (ownerId, fromKind) => {
    const list = mediaByKey.get(String(ownerId) + '|' + fromKind);
    return list && list.length ? list.shift() : '';
  };

  // Unique page paths for memories / letters.
  const pagePath = (folder, id, seenMap) => {
    const base = sanitizeId(id);
    const count = (seenMap.get(base) || 0) + 1;
    seenMap.set(base, count);
    return folder + '/' + base + (count > 1 ? '-' + count : '') + '.html';
  };
  const memorySeen = new Map();
  const memoryPaths = memories.map(m => pagePath('memories', m && m.id, memorySeen));
  const letterSeen = new Map();
  const letterPaths = letters.map(l => pagePath('letters', l && l.id, letterSeen));

  const files = [];

  // README.txt
  const readme = [
    'AI Harmony Legacy Keeper — Family Archive',
    '==========================================',
    '',
    'What this is',
    '------------',
    'This archive is a complete copy of your family\'s Legacy Keeper vault:',
    'the people, memories, letters, and the original photo and voice files,',
    'saved in open, ordinary formats that any computer can read.',
    '',
    'This archive belongs to the family. Keep it somewhere safe, and feel',
    'free to make extra copies for the people you love.',
    '',
    'How to open it',
    '--------------',
    '1. Unzip this file (double-click it, or right-click and choose Extract).',
    '2. Open index.html in any browser — double-click it. No internet,',
    '   no account, and no app are needed. From there you can read every',
    '   memory and letter, and open every photo and voice recording.',
    '3. vault.json holds the complete vault data in a standard format.',
    '   The media files are in the media folder, the memory pages in the',
    '   memories folder, and the letter pages in the letters folder.',
    '',
    'How to get it back into the app',
    '-------------------------------',
    'Open Legacy Keeper, go to the Family tab, tap Import JSON, and choose',
    'vault.json from this archive. Your family, memories, and letters will',
    'be restored.',
    '',
    'What is NOT in here',
    '-------------------',
    'PINs and app keys are never included in this archive. There are no',
    'passwords, PIN hashes, or secret keys in any of these files, so this',
    'archive is safe to store and share with family.',
    '',
    'A note on permanence',
    '--------------------',
    'This archive was made to outlast any single app or company: plain HTML,',
    'plain JSON, and ordinary photo and audio files.',
    'Remember: if this app ever goes away, this archive still opens.',
    'Your family\'s stories stay yours.',
    '',
    'Contents: ' + members.length + ' family member(s), ' + memories.length +
      ' memory page(s), ' + letters.length + ' letter(s), ' + media.length + ' media file(s).',
    '',
  ].join('\n');
  files.push({ path: 'README.txt', content: readme });

  // index.html
  {
    const memberItems = members.map(m => {
      if (!m) return '';
      const bits = [escapeHtml(m.name || '')];
      if (m.relation) bits.push(escapeHtml(m.relation));
      let line = bits.filter(Boolean).join(' — ');
      if (m.birthday) line += ' <span class="meta">(born ' + escapeHtml(m.birthday) + ')</span>';
      return '<li>' + line + '</li>';
    }).join('\n');
    const memoryItems = memories.map((m, i) => {
      if (!m) return '';
      const label = escapeHtml(m.title || 'A family moment') +
        (m.date ? ' <span class="meta">(' + escapeHtml(m.date) + ')</span>' : '') +
        (m.favorite ? ' <span class="fav">&#9733; Favorite</span>' : '');
      return '<li><a href="' + escapeHtml(memoryPaths[i]) + '">' + label + '</a></li>';
    }).join('\n');
    const letterItems = letters.map((l, i) => {
      if (!l) return '';
      const label = 'Letter to ' + escapeHtml(memberName(l.to) || 'family') +
        (l.occasion ? ' — ' + escapeHtml(l.occasion) : '') +
        (l.openDate ? ' <span class="meta">(opens ' + escapeHtml(l.openDate) + ')</span>' : '');
      return '<li><a href="' + escapeHtml(letterPaths[i]) + '">' + label + '</a></li>';
    }).join('\n');
    const mediaItems = media.map(m =>
      '<li><a href="' + escapeHtml(m.path) + '">' + escapeHtml(m.path) + '</a> ' +
      '<span class="meta">(' + escapeHtml(m.mime) + ', ' + m.bytes.length + ' bytes)</span></li>'
    ).join('\n');

    const body =
      '<h1>Our Family Archive</h1>\n' +
      '<p>Welcome to your family&rsquo;s Legacy Keeper archive. Everything here opens ' +
      'in any browser, with no app and no internet needed. If this app ever goes away, ' +
      'this archive still opens.</p>\n' +
      '<p class="meta">' + members.length + ' family member(s) &middot; ' + memories.length +
      ' memory page(s) &middot; ' + letters.length + ' letter(s) &middot; ' + media.length +
      ' media file(s)</p>\n' +
      '<h2>Family</h2>\n<ul>\n' + memberItems + '\n</ul>\n' +
      '<h2>Memories</h2>\n<ul>\n' + memoryItems + '\n</ul>\n' +
      '<h2>Letters</h2>\n<ul>\n' + letterItems + '\n</ul>\n' +
      '<h2>Media files</h2>\n<ul>\n' + mediaItems + '\n</ul>\n' +
      '<p class="meta">The complete vault data is in vault.json, ready to import back ' +
      'into Legacy Keeper from the Family tab.</p>';
    files.push({ path: 'index.html', content: pageShell('Our Family Archive', body) });
  }

  // memories/<id>.html
  memories.forEach((m, i) => {
    if (!m) return;
    const photoPath = takeMedia(m.id, 'memory-photo');
    const voicePath = takeMedia(m.id, 'memory-voice');
    const about = memberName(m.memberId);
    let body =
      '<p class="back"><a href="../index.html">&larr; Back to the archive</a></p>\n' +
      '<h1>' + escapeHtml(m.title || 'A family moment') + '</h1>\n' +
      '<p class="meta">' +
      (m.date ? escapeHtml(m.date) : '') +
      (m.kind ? (m.date ? ' &middot; ' : '') + escapeHtml(m.kind) : '') +
      (about ? ' &middot; About ' + escapeHtml(about) : '') +
      (m.favorite ? ' &middot; <span class="fav">&#9733; Favorite</span>' : '') +
      '</p>\n';
    if (photoPath) {
      const file = photoPath.slice('media/'.length);
      body += '<p><img class="photo" src="../media/' + escapeHtml(file) + '" alt="' +
        escapeHtml(m.title || 'Memory photo') + '"></p>\n' +
        '<p><a href="../media/' + escapeHtml(file) + '">Open the original photo file</a></p>\n';
    }
    if (m.story) body += '<div class="story">' + escapeHtml(m.story) + '</div>\n';
    if (voicePath) {
      const file = voicePath.slice('media/'.length);
      body += '<p><a href="../media/' + escapeHtml(file) + '">Listen to the voice recording</a></p>\n';
    }
    files.push({ path: memoryPaths[i], content: pageShell(m.title || 'A family moment', body) });
  });

  // letters/<id>.html
  letters.forEach((l, i) => {
    if (!l) return;
    const fromName = memberName(l.from);
    const toName = memberName(l.to);
    let body =
      '<p class="back"><a href="../index.html">&larr; Back to the archive</a></p>\n' +
      '<h1>A letter for ' + escapeHtml(toName || 'family') + '</h1>\n' +
      '<p class="meta">' +
      (fromName ? 'From ' + escapeHtml(fromName) : '') +
      (toName ? (fromName ? ' &middot; ' : '') + 'To ' + escapeHtml(toName) : '') +
      (l.occasion ? ' &middot; ' + escapeHtml(l.occasion) : '') +
      (l.openDate ? ' &middot; Opens ' + escapeHtml(l.openDate) : '') +
      '</p>\n';
    if (l.body) body += '<div class="story">' + escapeHtml(l.body) + '</div>\n';
    files.push({ path: letterPaths[i], content: pageShell('A letter for ' + (toName || 'family'), body) });
  });

  // media files (bytes)
  for (const m of media) files.push({ path: m.path, content: m.bytes });

  // vault.json — exactly the object we were given, serialized.
  files.push({ path: 'vault.json', content: JSON.stringify(exportObj, null, 2) });

  const totalBytes = files.reduce((n, f) =>
    n + (typeof f.content === 'string' ? utf8Length(f.content) : f.content.length), 0);

  return {
    files,
    counts: {
      members: members.length,
      memories: memories.length,
      letters: letters.length,
      mediaFiles: media.length,
      mediaBytes,
      totalBytes,
    },
  };
}

// ---------- 3. zipStore (ZIP, STORED method) ----------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes) {
  let crc = 0xffffffff;
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function dosDateTime(date) {
  const d = date instanceof Date && !isNaN(date) ? date : new Date();
  const year = Math.min(2107, Math.max(1980, d.getFullYear()));
  const dosTime = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((Math.floor(d.getSeconds() / 2)) & 0x1f);
  const dosDate = (((year - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0x0f) << 5) | (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

export function zipStore(files) {
  const { dosTime, dosDate } = dosDateTime(new Date());
  const UTF8_FLAG = 0x0800;
  const chunks = [];
  const central = [];
  let offset = 0;

  const entries = (Array.isArray(files) ? files : []).map(f => {
    const nameBytes = encoder.encode(String(f.path));
    const data = typeof f.content === 'string' ? encoder.encode(f.content)
      : (f.content instanceof Uint8Array ? f.content : new Uint8Array(f.content || []));
    return { nameBytes, data, crc: crc32(data) };
  });

  for (const e of entries) {
    const local = new Uint8Array(30 + e.nameBytes.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);       // local file header signature
    lv.setUint16(4, 20, true);               // version needed
    lv.setUint16(6, UTF8_FLAG, true);        // UTF-8 filename flag
    lv.setUint16(8, 0, true);                // method: stored
    lv.setUint16(10, dosTime, true);
    lv.setUint16(12, dosDate, true);
    lv.setUint32(14, e.crc, true);
    lv.setUint32(18, e.data.length, true);   // compressed size
    lv.setUint32(22, e.data.length, true);   // uncompressed size
    lv.setUint16(26, e.nameBytes.length, true);
    lv.setUint16(28, 0, true);               // extra length
    local.set(e.nameBytes, 30);
    chunks.push(local, e.data);

    const cen = new Uint8Array(46 + e.nameBytes.length);
    const cv = new DataView(cen.buffer);
    cv.setUint32(0, 0x02014b50, true);       // central directory signature
    cv.setUint16(4, 20, true);               // version made by
    cv.setUint16(6, 20, true);               // version needed
    cv.setUint16(8, UTF8_FLAG, true);
    cv.setUint16(10, 0, true);               // method: stored
    cv.setUint16(12, dosTime, true);
    cv.setUint16(14, dosDate, true);
    cv.setUint32(16, e.crc, true);
    cv.setUint32(20, e.data.length, true);
    cv.setUint32(24, e.data.length, true);
    cv.setUint16(28, e.nameBytes.length, true);
    // extra(30), comment(32), disk start(34), internal attrs(36) stay 0
    cv.setUint32(38, 0, true);               // external attrs
    cv.setUint32(42, offset, true);          // local header offset
    cen.set(e.nameBytes, 46);
    central.push(cen);

    offset += local.length + e.data.length;
  }

  const centralOffset = offset;
  const centralSize = central.reduce((n, c) => n + c.length, 0);
  const end = new Uint8Array(22);
  const ev = new DataView(end.buffer);
  ev.setUint32(0, 0x06054b50, true);         // end of central directory
  ev.setUint16(4, 0, true);
  ev.setUint16(6, 0, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, centralOffset, true);
  ev.setUint16(20, 0, true);                 // comment length

  const total = offset + centralSize + end.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const chunk of [...chunks, ...central, end]) { out.set(chunk, pos); pos += chunk.length; }
  return out;
}

// ---------- 4. archiveFilename ----------

export function archiveFilename(date = new Date()) {
  const d = date instanceof Date && !isNaN(date) ? date : new Date();
  const pad = n => String(n).padStart(2, '0');
  return 'legacy-keeper-archive-' + d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + '.zip';
}
