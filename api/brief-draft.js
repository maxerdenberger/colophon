// /api/brief-draft
//
// Paste-to-brief agent (admin only). Nothing is sent from here.
//
// 1. Takes raw text exactly as pasted (a LinkedIn post, a forwarded email,
//    a DM) and turns it into a structured brief. The summary is anonymized:
//    no client, company, agency or person names, no contact details, so it
//    is safe to show talent.
// 2. Shortlists bench talent for it. Fit comes first; availability and how
//    reliably each person replies to pings break ties, so the shortlist
//    favors people who will actually answer.
//
// POST { raw: string, topN?: number (default 12, max 40), rates?: ['$$','$$$'] }
// ->   { ok, brief, redacted, missing, matches, matchMode, aiError? }

import { readBench } from './_utils/sheets-v2.js';
import { readPings, statsFor, fmtLatency } from './_utils/reliability.js';
import { askJSON, aiConfigured } from './_utils/ai.js';
import { isAdmin } from './_utils/auth.js';

const rateTier = (hr) => hr >= 400 ? '$$$$' : hr >= 250 ? '$$$' : hr >= 150 ? '$$' : hr > 0 ? '$' : '';

// Contact details never reach talent, AI or not.
const scrub = (s) => String(s || '')
  .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[email]')
  .replace(/https?:\/\/\S+|www\.\S+/g, '[link]')
  .replace(/\+?\d[\d\s().-]{8,}\d/g, '[phone]');

const STOP = new Set('the and for with that this from they have your you our who not are will but into about when over only just like need want some looking best work team make help is it be do go us we also very creative hiring role project anyone know looking dm reach out please share'.split(' '));
const tokens = (s) => [...new Set(String(s || '').toLowerCase().split(/[^a-z0-9+]+/).filter((t) => t.length > 2 && !STOP.has(t)))];

function keywordScore(c, terms, wantsNow) {
  const discHay = c.disciplines.join(' ');
  const otherHay = [...c.clients, c.note].join(' ');
  const discHits = terms.filter((t) => discHay.includes(t));
  const otherHits = terms.filter((t) => otherHay.includes(t) && !discHay.includes(t));
  let s = discHits.length * 15 + otherHits.length * 4;
  if (wantsNow && /immediate|ready/i.test(c.availability)) s += 12;
  if ((c.yoe || 0) >= 12) s += 4; else if ((c.yoe || 0) >= 8) s += 2;
  return { score: s, hits: [...new Set([...discHits, ...otherHits])] };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method not allowed' });
  }
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });

  const body = req.body || {};
  const raw = String(body.raw || '').trim();
  const topN = Math.min(40, Math.max(1, Number(body.topN) || 12));
  const rates = Array.isArray(body.rates) ? body.rates.filter(Boolean) : [];
  if (raw.length < 20) return res.status(400).json({ error: 'paste the brief text first' });

  let aiError = null;

  // ── 1. Structure + anonymize ─────────────────────────────────────────────
  let brief = null, redacted = [], missing = [], notes = [], notABrief = false;
  if (aiConfigured()) {
    try {
      const out = await askJSON({
        maxTokens: 1500,
        system: 'You turn messy hiring asks into clean briefs for Colophon, a private bench of senior freelance creatives (creative directors, art directors, designers, copywriters, strategists, motion, experiential, producers). You are precise and never invent facts.',
        prompt:
`Here is a raw ask, pasted as-is (it may be a LinkedIn post, an email thread or a DM):

"""${raw.slice(0, 8000)}"""

Extract the brief. Rules:
- summary: 2 to 4 plain sentences, written as the brief itself, the way a talent partner would describe the job to a freelancer. It goes straight to talent, word for word.
  - Never talk about the source. No "the source text", "the message", "the post", "this reads as", "it appears", "it is unclear", "the brief does not say". If something is uncertain, leave it out of the summary and put it in notes.
  - Anonymize hard: no client, brand, company, agency or person names, no contact details, no links. Describe the client only by broad category ("a global consumer brand", "a technology company", "a mid-size agency"). Drop details that point to one company, such as nationality plus size, a quoted mission statement, or a famous product. Never copy the company's own descriptive wording.
  - No rates, budgets or media spend in the summary or mustHaves.
  - Plain language, no em dashes.
- Only include facts stated or clearly implied. Use "" or [] when unknown. Do not guess budgets or dates.
- disciplines: the roles needed, in Colophon's words (creative direction, art direction, design, brand identity, copywriting, strategy, motion, experiential, production, etc).
- redacted: the specific names or details you removed from the summary.
- notes: short private notes for Max only, never shown to talent. Use it for doubts about the ask, e.g. "salaried role, may not be freelance", "recruiter outreach template, no real scope".
- notABrief: true if the text is outreach, a template or anything without a real role and scope to send. Otherwise false.
- missing: up to 3 short questions Max should ask the client before sending (only if truly missing, e.g. budget, start date, remote or onsite).

Return only JSON:
{"title":"<short role headline, no client name>","disciplines":[],"seniority":"","summary":"","timing":"","budget":"","location":"","mustHaves":[],"niceToHaves":[],"redacted":[],"notes":[],"notABrief":false,"missing":[]}`,
      });
      brief = {
        title: String(out.title || '').slice(0, 120),
        disciplines: Array.isArray(out.disciplines) ? out.disciplines.slice(0, 6) : [],
        seniority: String(out.seniority || ''),
        summary: scrub(out.summary),
        timing: String(out.timing || ''),
        budget: String(out.budget || ''),
        location: String(out.location || ''),
        mustHaves: Array.isArray(out.mustHaves) ? out.mustHaves.slice(0, 8) : [],
        niceToHaves: Array.isArray(out.niceToHaves) ? out.niceToHaves.slice(0, 8) : [],
      };
      redacted = Array.isArray(out.redacted) ? out.redacted.slice(0, 12) : [];
      missing = Array.isArray(out.missing) ? out.missing.slice(0, 3) : [];
      notes = Array.isArray(out.notes) ? out.notes.slice(0, 4).map(String) : [];
      notABrief = out.notABrief === true;
    } catch (e) { aiError = e.message; }
  } else {
    aiError = 'ANTHROPIC_API_KEY not set on Vercel';
  }
  if (!brief) {
    // Without AI: contact details scrubbed, but names may remain. Flag it.
    brief = { title: '', disciplines: [], seniority: '', summary: scrub(raw).slice(0, 1200), timing: '', budget: '', location: '', mustHaves: [], niceToHaves: [] };
    missing = ['AI was unavailable, so client and brand names were not removed. Edit the summary before sending.'];
  }

  // Talent reads the summary word for word, so catch analyst talk and
  // leftovers that slipped through: commentary about the source, rates.
  const META = /\b(source text|the (message|post|email|text) (says|gives|describes|offers|reads)|this reads as|reads like a|it (appears|seems)|is unclear|does not (say|specify|mention)|recruiter[- ]style|outreach template|candidate outreach)\b/i;
  const MONEY = /\$\s?\d|\b\d+\s?\/\s?hr\b|\bper hour\b|\bmedia budget\b|\b(hundreds of )?millions?\b/i;
  const talentText = [brief.title, brief.summary, ...brief.mustHaves].join(' \n ');
  const warnings = [];
  if (notABrief) warnings.push('this does not look like a real brief. hold it.');
  if (META.test(talentText)) warnings.push('the summary talks about the source instead of the job. rewrite it before sending.');
  if (MONEY.test(talentText)) warnings.push('the summary mentions money. take it out before sending.');
  if (/\u2014/.test(talentText)) brief.summary = brief.summary.replace(/\s*\u2014\s*/g, ', ');

  // ── 2. Candidates, with reply behavior attached ──────────────────────────
  let candidates;
  try {
    const [{ rows }, pings] = await Promise.all([readBench(), readPings()]);
    const now = Date.now();
    candidates = rows
      .filter((r) => r.status === 'bench' && r.email && !/booked|waitlist/i.test(r.availability || ''))
      .filter((r) => !rates.length || rates.includes(rateTier(r.hourlyRate || 0) || '$$'))
      .map((r) => {
        const st = statsFor(pings.get(r.email.toLowerCase()), now);
        return {
          name: r.name || '',
          email: r.email,
          disciplines: String(r.disciplines || '').split(/[,;\/]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
          clients: String(r.topClients || '').split(/[,;\/\n]+/).map((s) => s.trim().toLowerCase()).filter(Boolean),
          availability: r.availability || '',
          rate: r.hourlyRate ? `$${r.hourlyRate}/hr` : '',
          rateTier: rateTier(r.hourlyRate || 0),
          yoe: r.yoe || 0,
          note: String(r.valueProp || '').toLowerCase(),
          isTeam: !!(r.partners && String(r.partners).trim()),
          reliability: { score: st.score, typicalHours: st.typicalHours, replyRate: st.replyRate, tier: st.tier, answered: st.pingsAnswered, closed: st.pingsClosed },
        };
      });
  } catch (err) {
    return res.status(502).json({ error: 'bench read failed: ' + err.message });
  }

  const terms = tokens([brief.title, brief.disciplines.join(' '), brief.summary, brief.mustHaves.join(' ')].join(' ') || raw);
  const wantsNow = /immediate|asap|now|this week|urgent|right away/i.test(`${brief.timing} ${raw}`);
  for (const c of candidates) {
    const k = keywordScore(c, terms, wantsNow);
    c._kw = k.score; c._hits = k.hits;
  }

  // ── 3. Rank ──────────────────────────────────────────────────────────────
  let matches = [], matchMode = 'keyword';
  if (aiConfigured() && candidates.length) {
    try {
      // Send the AI the most plausible 120 so the prompt stays small.
      const pool = [...candidates].sort((a, b) => b._kw - a._kw).slice(0, 160);
      const roster = pool.map((c) => ({
        id: c.email, name: c.name, disciplines: c.disciplines, clients: c.clients.slice(0, 5),
        yoe: c.yoe, rate: c.rate, availability: c.availability, team: c.isTeam || undefined,
        about: c.note.slice(0, 160), replies: fmtLatency(c.reliability.typicalHours),
      }));
      const out = await askJSON({
        maxTokens: 4000,
        timeoutMs: 32000,
        system: 'You are Colophon\'s matching agent. You pick the freelancers a sharp human talent partner would call first.',
        prompt:
`Brief:
${JSON.stringify(brief)}

Bench (${roster.length} people):
${JSON.stringify(roster)}

Pick the best ${topN}. Judge craft fit first (disciplines, seniority, relevant clients and categories). Then prefer people who are available now and who reply quickly. Fill the list with real fits: strong matches first, then solid adjacent ones (neighboring discipline or category). Only stop short of ${topN} if the rest clearly do not fit.

Return only JSON:
{"matches":[{"id":"<email>","score":0-100,"reason":"<under 12 words, specific to this brief>"}]}`,
      });
      const byEmail = new Map(candidates.map((c) => [c.email, c]));
      matches = (Array.isArray(out.matches) ? out.matches : [])
        .filter((m) => byEmail.has(m.id))
        .map((m) => ({ ...byEmail.get(m.id), score: Math.round(+m.score || 0), reason: String(m.reason || '') }));
      if (matches.length) matchMode = 'ai';
    } catch (e) { aiError = aiError || e.message; }
  }
  if (!matches.length) {
    matches = candidates
      .filter((c) => c._kw > 0)
      .map((c) => ({ ...c, score: c._kw + Math.round((c.reliability.score || 0) / 10), reason: c._hits.slice(0, 3).join(', ') }))
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
  }

  const clean = matches.map(({ _kw, _hits, note, clients, ...m }) => ({
    ...m,
    discipline: m.disciplines[0] || '',
    replies: fmtLatency(m.reliability.typicalHours),
  }));

  return res.status(200).json({ ok: true, brief, redacted, missing, notes, warnings, matches: clean, matchMode, pool: candidates.length, ...(aiError ? { aiError } : {}) });
}
