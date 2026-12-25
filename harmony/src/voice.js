// Harmony's real voice — ElevenLabs "Sarah".
//
// Bring-your-own-key, same pattern as the Gemini key in ai.js: the key is
// entered by the owner in-app and stored in the owner-only Firestore settings
// document (families/{familyId}/settings/owner, field elevenLabsKey). It is
// never in code, never logged, and error text is scrubbed of it. The key IS
// readable by client code running as the owner (that is how the browser/app
// calls ElevenLabs directly) — family-grade BYOK, stated plainly in the plan.
//
// speakHarmony() tries Sarah first and falls back to the device voice on ANY
// failure (no key, offline, quota) so Harmony is never mute.

export const SARAH_VOICE_ID = 'EXAVITQu4vr4xnSDxMaL';
export const SARAH_MODEL = 'eleven_multilingual_v2';

function scrub(text, key) {
  let out = String(text || '');
  if (key) out = out.split(key).join('[key]');
  return out.replace(/\s+/g, ' ').slice(0, 200);
}

/* Synthesize `text` in Sarah's voice. Returns an object URL for an MP3.
   Caller owns revoking it (URL.revokeObjectURL) after playback. */
export async function synthesizeSarah(text, key) {
  if (!key) throw new Error('No ElevenLabs key saved yet.');
  let res;
  try {
    res = await fetch(
      `https://api.elevenlabs.io/v1/text-to-speech/${SARAH_VOICE_ID}?output_format=mp3_44100_128`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'xi-api-key': key },
        body: JSON.stringify({
          text: String(text || ''),
          model_id: SARAH_MODEL,
          voice_settings: { stability: 0.5, similarity_boost: 0.75 },
        }),
        // 10s cap: a stalled synthesis must reject so speakHarmony's
        // device-voice fallback engages instead of hanging Harmony.
        signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout
          ? AbortSignal.timeout(10000)
          : (() => { const c = new AbortController(); setTimeout(() => c.abort(), 10000); return c.signal; })(),
      });
  } catch (e) {
    throw new Error('ElevenLabs could not be reached — ' + scrub(e?.message || e, key));
  }
  if (!res.ok) {
    const body = await res.text().catch(() => '');
    throw new Error(`ElevenLabs request failed (${res.status}): ` + scrub(body, key));
  }
  const blob = await res.blob();
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') throw new Error('Audio playback is unavailable here.');
  return URL.createObjectURL(blob);
}

/* Speak with the device's built-in voice (the fallback engine). Resolves
   when speech ends or if speech synthesis is unavailable. */
export function speakWithDevice(text) {
  return new Promise(resolve => {
    try {
      const synth = window.speechSynthesis;
      if (!synth) return resolve(false);
      const u = new SpeechSynthesisUtterance(String(text || ''));
      try {
        const pref = localStorage.getItem('harmony-device-voice-uri');
        if (pref) { const match = synth.getVoices().find(voice => voice.voiceURI === pref); if (match) u.voice = match; }
      } catch { /* no stored preference */ }
      u.onend = () => resolve(true);
      u.onerror = () => resolve(false);
      synth.speak(u);
      // Some WebViews never fire onend for long text; don't hang the caller.
      setTimeout(() => resolve(true), 30000);
    } catch { resolve(false); }
  });
}

/* Play Sarah audio through a shared Audio element. Returns true on success. */
async function playSarah(text, key) {
  const url = await synthesizeSarah(text, key);
  try {
    if (typeof Audio === 'undefined') return false;
    const audio = new Audio(url);
    await audio.play();
    await new Promise(res => { audio.onended = res; audio.onerror = res; setTimeout(res, 60000); });
    return true;
  } finally {
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} }, 5000);
  }
}

/* speakHarmony(text, { key }) → { engine: 'sarah' | 'device' }.
   `key` comes from the owner settings doc (cloud-store getOwnerSettings). */
export async function speakHarmony(text, { key = '' } = {}) {
  if (key) {
    try { if (await playSarah(text, key)) return { engine: 'sarah' }; }
    catch (e) { console.warn('Sarah voice failed, using device voice:', e.message); }
  }
  await speakWithDevice(text);
  return { engine: 'device' };
}
