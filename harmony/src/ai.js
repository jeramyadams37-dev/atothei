// AI storyteller — bring your own Gemini key. The key is stored only on this
// device (settings), never in the repo and never sent anywhere except Google.
//
// Model fallback: Google retires/renames models over time, and a retired model
// returns HTTP 404 even with a perfectly good key (this is what happened with
// gemini-2.0-flash; gemini-2.5-flash is also deprecated/routed since Dec 1, 2026,
// so the chain starts at the current models his other AtotheI apps use).
// On a 404 we try the next model in the chain instead of
// failing the draft. Any other error (bad key, quota, permission) is surfaced
// immediately with Google's real error message — no silent retries.
const GEMINI_MODELS = [
  'gemini-3.8-flash',
  'gemini-3.5-flash-lite',
  'gemini-flash-latest',
];

function cleanErrorText(text, key) {
  let out = String(text || '').trim();
  // Defensive: never echo the user's key back into a toast/log, even if an
  // upstream error body somehow contained it.
  if (key) out = out.split(key).join('[key]');
  return out.replace(/\s+/g, ' ').slice(0, 300);
}

async function readGeminiError(res, key) {
  const raw = await res.text().catch(() => '');
  let message = '';
  let status = '';
  try {
    const data = JSON.parse(raw);
    message = data?.error?.message || data?.message || '';
    status = data?.error?.status || data?.status || '';
  } catch {
    message = raw;
  }
  return {
    message: cleanErrorText(message, key),
    status: cleanErrorText(status, key),
  };
}

export async function draftStory({ key, memberName, title, words }) {
  if (!key) {
    // Offline keepsake template so the feature still works with no key.
    return {
      title: title || `A moment with ${memberName}`,
      story: `${words.trim()}\n\nThat's the ${memberName} we want to remember from this day — kept safe in our family vault, exactly as it happened.`,
      offline: true,
    };
  }

  const prompt =
    `Turn these plain family notes into a warm, short keepsake story (120-180 words). ` +
    `Keep every fact, invent nothing. Reply as JSON {"title":"...","story":"..."}. ` +
    `Person: ${memberName}. Title hint: ${title || '(none)'}. Notes: ${words}`;
  const body = JSON.stringify({ contents: [{ parts: [{ text: prompt }] }] });

  const failures = [];
  for (const model of GEMINI_MODELS) {
    let res;
    try {
      res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(key)}`,
        { method: 'POST', headers: { 'Content-Type': 'application/json' }, body });
    } catch (e) {
      throw new Error('Gemini could not be reached — check your connection. Your words are untouched. (' +
        cleanErrorText(e?.message || e, key) + ')');
    }

    if (!res.ok) {
      const err = await readGeminiError(res, key);
      const detail = [err.status, err.message].filter(Boolean).join(': ');
      failures.push(`${model} → ${res.status}${detail ? ' ' + detail : ''}`);
      // Only a missing/retired model (404) falls through to the next model.
      // Key/quota/permission errors would fail the same on every model.
      if (res.status === 404) continue;
      throw new Error(`Gemini request failed (${res.status}) on ${model}` +
        (detail ? `: ${detail}` : '. Check your key in Family.'));
    }

    const data = await res.json().catch(() => null);
    const text = data?.candidates?.[0]?.content?.parts?.map(p => p?.text || '').join('') || '';
    const m = text.match(/\{[\s\S]*\}/);
    if (!m) throw new Error('AI reply could not be read — your words are untouched.');
    let parsed;
    try { parsed = JSON.parse(m[0]); } catch {
      throw new Error('AI reply could not be read — your words are untouched.');
    }
    return {
      title: String(parsed.title || title || `A moment with ${memberName}`),
      story: String(parsed.story || words),
      model,
    };
  }

  throw new Error('Gemini model not found (404) on every model tried — ' +
    failures.join(' · ') +
    '. Your key may be fine; the model names may have changed again. Your words are untouched.');
}
