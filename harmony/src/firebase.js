// Optional Firebase sync. Copy .env.example values into src/firebase-config.js
// (git-ignored) or inject window.HARMONY_FIREBASE_CONFIG at deploy time.
// With no config the app is fully local-first. No real keys live in this repo.
export async function initFirebase() {
  let cfg = typeof window !== 'undefined' ? window.HARMONY_FIREBASE_CONFIG : undefined;
  if (!cfg) { try { cfg = (await import('./firebase-config.js')).default; } catch { return null; } }
  if (!cfg?.apiKey) return null;
  const { initializeApp } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js');
  const { getAuth } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js');
  const { getFirestore } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js');
  const { getStorage } = await import('https://www.gstatic.com/firebasejs/10.14.1/firebase-storage.js');
  const app = initializeApp(cfg);
  return { app, auth: getAuth(app), db: getFirestore(app), storage: getStorage(app) };
}
