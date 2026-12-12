// Shared Claude call for every AI step in the backend.
//
// Model comes from ANTHROPIC_MODEL so a retirement is a one-line env change,
// not a code hunt (every route was still asking for claude-3-5-sonnet after
// it was shut off, which silently dropped matching to keyword search).
//
// askJSON() returns the parsed JSON object, or throws an Error whose message
// says what went wrong. Callers decide whether to fall back, and should tell
// the admin when they do.

export const MODEL = process.env.ANTHROPIC_MODEL || 'claude-sonnet-5-5';
export const aiConfigured = () => !!process.env.ANTHROPIC_API_KEY;

export async function askJSON({ system, prompt, maxTokens = 2000, timeoutMs = 25000 }) {
  if (!aiConfigured()) throw new Error('ANTHROPIC_API_KEY not set on Vercel');
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), timeoutMs);
  let r, data;
  try {
    r = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'x-api-key': process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        model: MODEL,
        max_tokens: maxTokens,
        ...(system ? { system } : {}),
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    data = await r.json().catch(() => ({}));
  } catch (e) {
    throw new Error(e.name === 'AbortError' ? 'AI timed out' : `AI request failed: ${e.message}`);
  } finally {
    clearTimeout(t);
  }
  if (!r.ok) throw new Error(`AI error ${r.status}: ${(data.error && data.error.message) || 'unknown'}`);
  const text = (data.content || []).filter((c) => c.type === 'text').map((c) => c.text).join('');
  const m = text.match(/\{[\s\S]*\}/);
  if (!m) throw new Error('AI returned no JSON');
  try { return JSON.parse(m[0]); }
  catch { throw new Error('AI returned malformed JSON'); }
}
