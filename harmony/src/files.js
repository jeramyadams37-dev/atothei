// files.js — save or share an arbitrary Blob where the family can find it.
//
// Mirrors store.js saveJsonFile's strategy, generalized to any Blob:
//   (a) Capacitor app: write the file with the Filesystem plugin (trying
//       DOCUMENTS, then CACHE, then DATA — first success wins), then open
//       the Share sheet if the Share plugin is present.
//   (b) Plain browser: Web Share with a File when the browser can share
//       files, otherwise an anchor download via an object URL.
// Never throws. Returns { status: 'shared'|'saved'|'download'|'failed',
// error? } — on 'failed', error is the real first error encountered.

function blobToBase64(blob) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const url = String(reader.result || '');
      const comma = url.indexOf(',');
      resolve(comma >= 0 ? url.slice(comma + 1) : url);
    };
    reader.onerror = () => reject(reader.error || new Error('Could not read the file data.'));
    reader.readAsDataURL(blob);
  });
}

export async function saveOrShareFile(filename, blob, { dialogTitle } = {}) {
  let firstErr = '';
  const noteErr = e => {
    if (!firstErr) firstErr = (e && (e.message || e.code)) || String(e || '');
  };

  const Plugins = (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins) || {};

  // (a) Capacitor: Filesystem write, then Share sheet.
  if (Plugins.Filesystem) {
    const FS = Plugins.Filesystem;
    let uri = '';
    try {
      const data = await blobToBase64(blob);
      for (const dir of ['DOCUMENTS', 'CACHE', 'DATA']) {
        try {
          await FS.writeFile({ path: filename, data, directory: dir });
          ({ uri } = await FS.getUri({ path: filename, directory: dir }));
          if (uri) break;
        } catch (e) { noteErr(e); }
      }
    } catch (e) { noteErr(e); }

    if (uri && Plugins.Share) {
      try {
        await Plugins.Share.share({ title: filename, url: uri, dialogTitle: dialogTitle || 'Save or share this file' });
        return { status: 'shared' };
      } catch (e) {
        // Share sheet dismissed or unavailable — the file is still written.
        return { status: 'saved' };
      }
    }
    if (uri) return { status: 'saved' };
    // No write succeeded — fall through to the browser path below.
  }

  // (b) Browser: Web Share with a File first, then anchor download.
  try {
    const file = new File([blob], filename, { type: blob.type || 'application/octet-stream' });
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: filename });
      return { status: 'shared' };
    }
  } catch (e) {
    // User cancelled the share sheet or share is unsupported — fall
    // through to the anchor download.
  }

  try {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 0);
    return { status: 'download' };
  } catch (e) {
    noteErr(e);
  }

  return { status: 'failed', error: firstErr || 'Saving the file failed.' };
}
