// /api/fire-brief
//
// One-shot brief-to-outreach pipeline (admin only).
//
// 1. Reads available creatives from the bench sheet.
// 2. Ranks them against the brief (Claude AI when ANTHROPIC_API_KEY is set,
//    otherwise keyword scoring).
// 3. Drafts a soft-availability email per top match.
// 4. Fires via Resend and stamps Last Pinged on each sent row.
//
// POST body:
//   {
//     brief:    string   — what the project needs
//     timing?:  string   — e.g. "immediate", "next 2 weeks"
//     budget?:  string   — e.g. "lean", "mid-range"
//     topN?:    number   — how many to reach out to (default 15, max 40)
//     recipients?: string[] — exact emails to send to, in order. Skips
//                            ranking: what the admin picked is what sends.
//     title?:   string   — short role headline for the brief log
//     dryRun?:  boolean  — skip send + stamp; returns each email (subject,
//                          text, html with inert buttons) for preview
//     drafts?:  [{ email, subject, body }] — send these exact emails (from a
//                          preview, possibly edited) instead of drafting anew
//   Every real send also mails ONE copy to ADMIN_EMAIL: who got it and
//   what each email said.
//   }
//
// Returns:
//   { ok, sent, failed, matched, dryRun, briefId, results }

import { Resend } from 'resend';
import crypto from 'crypto';
import { readBench } from './_utils/sheets-v2.js';
import { appendPingLog, logBrief } from './_utils/sheets.js';
import { askJSON, aiConfigured } from './_utils/ai.js';

const FROM      = 'Colophon <bench@colophon.contact>';
const REPLY_TO  = 'bench@colophon.contact';
const SITE      = 'https://colophon.contact';

function tokenFor(email) {
  const secret = process.env.AVAILABILITY_TOKEN_SECRET || process.env.ADMIN_KEY || process.env.ADMIN_SECRET || globalThis.crypto.randomUUID();
  return crypto.createHmac('sha256', secret).update(String(email).trim().toLowerCase()).digest('hex').slice(0, 32);
}

function responseLinks(email, briefId) {
  const tok = tokenFor(email);
  const base = `${SITE}/api/update-availability?email=${encodeURIComponent(email)}&token=${tok}&briefId=${encodeURIComponent(briefId)}`;
  return {
    yes:  `${base}&value=available`,
    no:   `${base}&value=booked`,
  };
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method not allowed' });
  }

  const auth     = req.headers.authorization || '';
  const adminKey = process.env.ADMIN_KEY || process.env.ADMIN_SECRET || globalThis.crypto.randomUUID();
  if (auth !== `Bearer ${adminKey}`) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  if (!process.env.RESEND_API_KEY) {
    return res.status(501).json({ error: 'RESEND_API_KEY not configured' });
  }

  const body         = req.body || {};
  const brief        = String(body.brief  || '').trim();
  const timing       = String(body.timing || '').trim();
  const rates        = Array.isArray(body.rates) ? body.rates.filter(Boolean) : [];
  const topN         = Math.min(40, Math.max(1, Number(body.topN) || 15));
  const dryRun       = body.dryRun === true || body.dryRun === 'true' || body.dryRun === '1';
  const includeTeams = body.includeTeams === true || body.includeTeams === 'true';
  const budget       = String(body.budget || '').trim();
  const title        = String(body.title  || '').trim();
  const recipients   = Array.isArray(body.recipients)
    ? body.recipients.map((e) => String(e || '').trim().toLowerCase()).filter(Boolean).slice(0, 40)
    : [];
  const givenDrafts  = Array.isArray(body.drafts)
    ? body.drafts
        .map((d) => ({ email: String(d && d.email || '').trim().toLowerCase(), subject: String(d && d.subject || '').trim().slice(0, 200), body: String(d && d.body || '').trim().slice(0, 4000) }))
        .filter((d) => d.email && d.subject && d.body)
    : [];

  if (!brief) return res.status(400).json({ error: 'missing brief' });

  const briefId = `brief_${Date.now()}`;

  // Log brief spec to Briefs sheet (skip on dry run — no emails sent yet)
  if (!dryRun) {
    logBrief({ briefId, brief: title ? `${title}\n\n${brief}` : brief, timing, rates }).catch(() => {});
  }

  // ── 1. Read bench ────────────────────────────────────────────────────────
  let candidates;
  try {
    const { rows } = await readBench();
    candidates = rows
      .filter((r) => {
        if (r.status !== 'bench' || !r.email) return false;
        if (recipients.length) return recipients.includes(String(r.email).trim().toLowerCase());
        if (/booked/i.test(r.availability || '')) return false;
        // teams: skip unless includeTeams param is set
        if (!includeTeams && r.partners && String(r.partners).trim()) return false;
        if (!rates.length) return true;
        const hr = r.hourlyRate || 0;
        const tier = hr >= 400 ? '$$$$' : hr >= 250 ? '$$$' : hr >= 150 ? '$$' : hr > 0 ? '$' : '$$';
        return rates.includes(tier);
      })
      .map((r) => {
        // disciplines and clients come back as comma-separated strings from the sheet
        const discs   = String(r.disciplines || '').split(/[,;\/]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
        const clients = String(r.topClients  || '').split(/[,;\/\n]+/).map(s => s.trim().toLowerCase()).filter(Boolean);
        return {
          rowNumber:   r.rowNumber,
          name:        r.name || '',
          email:       r.email || '',
          discipline:  discs[0] || '',
          disciplines: discs,
          clients,
          availability:r.availability || '',
          rate:        r.hourlyRate   ? `$${r.hourlyRate}` : '',
          yoe:         r.yoe          || 0,
          note:        (r.valueProp   || '').toLowerCase(),
          tz:          r.timezone     || '',
        };
      });
  } catch (err) {
    return res.status(502).json({ error: 'bench read failed: ' + err.message });
  }

  if (!candidates.length) {
    return res.status(200).json({ ok: true, sent: 0, failed: 0, matched: 0, briefId, results: [] });
  }

  // ── 2. Rank candidates ───────────────────────────────────────────────────
  let ranked = [];
  let matchMode = 'keyword';
  let aiError = null;

  if (recipients.length) {
    const byEmail = new Map(candidates.map((c) => [c.email.trim().toLowerCase(), c]));
    ranked = recipients.filter((e) => byEmail.has(e)).map((e) => ({ ...byEmail.get(e), score: null, reason: '' }));
    matchMode = 'picked';
  } else if (aiConfigured()) {
    try {
      const roster = candidates.slice(0, 250).map((c) => ({
        id:    c.email,
        name:  c.name,
        disciplines: c.disciplines,
        clients: c.clients.slice(0, 5),
        availability: c.availability,
        yoe:   c.yoe,
        note:  (c.note || '').slice(0, 120),
      }));
      const prompt =
`Rank creatives on a bench against this buyer brief. Return only the top ${topN} best matches.

Brief: """${brief}"""
Timing: ${timing || 'not specified'}
Budget: ${budget || 'not specified'}

Roster (${roster.length} people, JSON):
${JSON.stringify(roster)}

Return strictly JSON, nothing else:
{ "matches": [ { "id": "<email>", "score": 0-100, "reason": "<one short phrase>" } ] }`;

      const parsed = await askJSON({ prompt, maxTokens: 4000, timeoutMs: 30000 });
      if (Array.isArray(parsed.matches) && parsed.matches.length) {
        const byEmail = new Map(candidates.map((c) => [c.email, c]));
        ranked = parsed.matches
          .filter((m) => byEmail.has(m.id))
          .map((m) => ({ ...byEmail.get(m.id), score: m.score, reason: m.reason || '' }));
        if (ranked.length) matchMode = 'ai';
      }
    } catch (e) { aiError = e.message; }
  }

  if (!ranked.length) {
    const bl = brief.toLowerCase();
    // generic words that appear in every creative's profile — not useful signal
    const STOP = new Set('the and for with that this from they have your you our who not are will but into about when over only just like need want some looking best work team make help a an is it be do go us we also very creative'.split(' '));
    const signal = [...new Set(bl.split(/[^a-z0-9]+/).filter((t) => t.length > 2))].filter((t) => !STOP.has(t));

    ranked = candidates
      .map((c) => {
        let score = 0;
        // discipline matches are the strongest signal — score separately from bio/clients
        const discHay  = c.disciplines.join(' ');
        const otherHay = [...c.clients, c.note].join(' ');
        const discHits  = signal.filter((t) => discHay.includes(t));
        const otherHits = signal.filter((t) => otherHay.includes(t) && !discHay.includes(t));
        score += discHits.length * 15;  // discipline match: high weight
        score += otherHits.length * 4;  // client/bio match: secondary
        if (/immediate|asap|now|this week|urgent/.test(bl) && /immediate/i.test(c.availability)) score += 12;
        if (/booked/i.test(c.availability)) score -= 30;
        if ((c.yoe || 0) >= 12) score += 4;
        else if ((c.yoe || 0) >= 8) score += 2;
        const allHits = [...new Set([...discHits, ...otherHits])];
        return { ...c, score, reason: allHits.length ? allHits.slice(0, 2).join(', ') : '' };
      })
      .filter((c) => c.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, topN);
  }

  if (!ranked.length) {
    return res.status(200).json({ ok: true, sent: 0, failed: 0, matched: 0, matchMode, briefId, results: [] });
  }

  // ── 3. Draft outreach emails ─────────────────────────────────────────────
  // Soft-availability tone: brand redacted, discipline + timeline shared.
  // Replies come back to bench@colophon.contact.
  let drafts = [];
  const rankedEmails = new Set(ranked.map((c) => c.email.trim().toLowerCase()));
  if (givenDrafts.length) {
    // From a preview: send exactly what Max saw (only to people in this send)
    drafts = givenDrafts.filter((d) => rankedEmails.has(d.email))
      .map((d) => ({ ...d, email: ranked.find((c) => c.email.trim().toLowerCase() === d.email).email }));
  }

  if (!drafts.length && aiConfigured()) {
    try {
      const mini = ranked.map((c) => ({
        email: c.email,
        first: (c.name || '').split(' ')[0] || 'there',
        discipline: c.discipline,
        reason: c.reason,
      }));
      const draftPrompt =
`You are Colophon, a private bench for vetted creatives. Draft a direct availability-check email to each creative below. The email tells them they're a strong match and asks for a quick reply.

Brief (keep the client brand redacted): """${brief}"""
Timing: ${timing || 'not specified'}

Rules:
- 4-6 lines total, plain text, sentence case throughout
- Open with "Hey [first],"
- One sentence: "We think you'd be a great match for a project we're staffing" + one specific detail about the project (no brand name)
- One sentence on timing if provided
- Tell them: "If you're open, respond within 5 hours to be put in front of the hiring manager."
- Close with a line that just says: Colophon
- No exclamation marks, no em dashes, no marketing language, direct and professional

Creatives (JSON):
${JSON.stringify(mini)}

Return strictly JSON, nothing else:
{ "drafts": [ { "email": "...", "subject": "...", "body": "..." } ] }`;

      const parsed = await askJSON({ prompt: draftPrompt, maxTokens: 9000, timeoutMs: 50000 });
      if (Array.isArray(parsed.drafts) && parsed.drafts.length) drafts = parsed.drafts;
    } catch (e) { aiError = aiError || e.message; }
  }

  // Template fallback — one per creative
  if (!drafts.length) {
    // First sentence of the brief, never cut mid-word
    const first = (brief.match(/^[\s\S]*?[.!?](\s|$)/) || [brief])[0].trim();
    const excerpt = (first.length <= 240 ? first : first.slice(0, 240).replace(/\s+\S*$/, '') + '…').replace(/[.!?]$/, '').replace(/^A /, 'a ');
    drafts = ranked.map((c) => {
      const first = (c.name || '').split(' ')[0] || 'there';
      return {
        email:   c.email,
        subject: `A ${c.discipline || 'creative'} project that fits you`,
        body:    [
          `Hey ${first},`,
          '',
          `We think you'd be a great match for a project we're staffing: ${excerpt}${timing ? '. Timing: ' + timing : ''}.`,
          '',
          `If you're open, respond within 5 hours to be put in front of the hiring manager.`,
          '\nColophon',
        ].join('\n'),
      };
    });
  }

  // Response links are rendered as buttons in HTML; keep plain-text fallback
  for (const d of drafts) {
    d.body = String(d.body).replace(/\u2014/g, ',').replace(/ ,/g, ',');   // no em dashes, ever
    d.subject = String(d.subject).replace(/\s*\u2014\s*/g, ': ');
    d.plain = d.body;                       // what Max reads and edits in the preview
    const links = responseLinks(d.email, briefId);
    d._links = links; // stored for HTML template; not appended to plain text body
    d.body += `\n\n---\nyes, I'm open:     ${links.yes}\nnot right now:    ${links.no}`;
  }

  // Align drafts to ranked list by email
  const draftByEmail = new Map(drafts.map((d) => [d.email, d]));

  // ── 4. Fire via Resend ───────────────────────────────────────────────────
  const resend  = new Resend(process.env.RESEND_API_KEY);
  const nowIso  = new Date().toISOString();
  const results = [];

  for (const c of ranked) {
    const draft = draftByEmail.get(c.email);
    if (!draft || !draft.subject || !draft.body) {
      results.push({ email: c.email, error: 'no draft generated' });
      continue;
    }

    if (dryRun) {
      results.push({
        email: c.email, name: c.name, dryRun: true, score: c.score,
        subject: draft.subject,
        body: draft.plain,                                   // editable text
        html: wrapHtml(draft.body, { yes: '#', no: '#' }),   // inert buttons: a preview click must not count as a reply
      });
      continue;
    }

    let sentId = null;
    try {
      const html = wrapHtml(draft.body, draft._links);
      const out  = await resend.emails.send({
        from:    FROM,
        to:      c.email,
        replyTo: REPLY_TO,
        subject: draft.subject,
        text:    draft.body,
        html,
        tags: [
          { name: 'brief_id', value: briefId.slice(0, 80) },
          { name: 'channel',  value: 'email' },
        ],
      });
      sentId = out?.data?.id;
    } catch (err) {
      results.push({ email: c.email, name: c.name, error: err.message || 'send failed' });
      continue;
    }

    let stamped = false;
    try {
      await appendPingLog([{ name: c.name, email: c.email, emailId: sentId, status: 'sent', priorAvailability: c.availability, briefId }]);
      stamped = true;
    } catch {}
    results.push({ email: c.email, name: c.name, id: sentId, stamped, score: c.score, reason: c.reason });
  }

  const sent   = results.filter((x) => x.id || x.dryRun).length;
  const failed = results.filter((x) => x.error).length;

  // One copy to Max per brief: who got it and exactly what each email said.
  let copied = false;
  const copyTo = process.env.ADMIN_EMAIL;
  if (!dryRun && copyTo && results.some((x) => x.id)) {
    try {
      const sentTo = results.filter((x) => x.id);
      const sections = sentTo.map((x) => {
        const d = draftByEmail.get(x.email) || {};
        return `<tr><td style="padding:22px 0;border-top:1px solid #ddd5c8;">
          <div style="font-family:'IBM Plex Mono',Menlo,monospace;font-size:11px;letter-spacing:0.06em;color:#888580;text-transform:uppercase;margin:0 0 6px;">to ${escapeHtml(x.name || '')} &lt;${escapeHtml(x.email)}&gt;</div>
          <div style="font-family:'IBM Plex Mono',Menlo,monospace;font-size:12px;color:#0d1014;margin:0 0 10px;">subject: ${escapeHtml(d.subject || '')}</div>
          <div style="white-space:pre-wrap;font-family:Georgia,serif;font-size:15px;line-height:1.6;color:#0d1014;">${escapeHtml(d.plain || '')}</div>
        </td></tr>`;
      }).join('');
      const failedList = results.filter((x) => x.error).map((x) => `${escapeHtml(x.name || x.email)}: ${escapeHtml(x.error)}`).join('<br>');
      const html = `<!doctype html><html><body style="margin:0;background:#f4ede2;">
        <div style="max-width:620px;margin:0 auto;padding:40px 24px;color:#0d1014;">
          <div style="font-family:'Space Grotesk',Helvetica,Arial,sans-serif;font-weight:700;font-size:22px;letter-spacing:-0.02em;">colo<span style="color:#FF5100;">phon</span></div>
          <p style="font-family:'IBM Plex Mono',Menlo,monospace;font-size:11px;letter-spacing:0.18em;color:#888580;text-transform:uppercase;margin:18px 0 6px;">your copy · brief sent</p>
          <p style="font-family:Georgia,serif;font-size:20px;line-height:1.3;margin:0 0 6px;">${escapeHtml(title || brief.split('\n')[0].slice(0, 90))}</p>
          <p style="font-family:'IBM Plex Mono',Menlo,monospace;font-size:12px;color:#3D3C38;margin:0 0 24px;">sent to ${sentTo.length}${failed ? ` · ${failed} failed` : ''}${timing ? ` · ${escapeHtml(timing)}` : ''} · ${escapeHtml(briefId)}</p>
          <div style="font-family:Georgia,serif;font-size:14px;line-height:1.6;white-space:pre-wrap;background:#fbf8f2;padding:14px 16px;margin:0 0 8px;">${escapeHtml(brief)}</div>
          ${failedList ? `<p style="font-family:'IBM Plex Mono',Menlo,monospace;font-size:12px;color:#c0392b;">${failedList}</p>` : ''}
          <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0">${sections}</table>
          <p style="font-family:'IBM Plex Mono',Menlo,monospace;font-size:11px;color:#888580;margin:28px 0 0;">replies show up under "said yes" in admin.</p>
        </div></body></html>`;
      const text = [`Your copy: brief sent to ${sentTo.length}`, title, '', brief, '', ...sentTo.map((x) => { const d = draftByEmail.get(x.email) || {}; return `--- to ${x.name || ''} <${x.email}>\nsubject: ${d.subject}\n\n${d.plain}`; })].join('\n');
      await resend.emails.send({
        from: FROM, to: copyTo, replyTo: REPLY_TO,
        subject: `[copy] ${title || 'brief'} · sent to ${sentTo.length}`,
        text, html,
        tags: [{ name: 'brief_id', value: briefId.slice(0, 80) }, { name: 'channel', value: 'admin-copy' }],
      });
      copied = true;
    } catch { /* the sends went out; a failed copy must not fail the brief */ }
  }
  return res.status(200).json({ ok: failed === 0, sent, failed, matched: ranked.length, matchMode, dryRun, briefId, copied, copiedTo: copied ? copyTo : null, results, ...(aiError ? { aiError } : {}) });
}

function wrapHtml(text, links) {
  // Strip the plain-text response link block from the body — rendered as buttons instead
  const bodyOnly = text.replace(/\n*---\n[\s\S]*$/, '').trimEnd();
  const safe = escapeHtml(bodyOnly);
  const SITE_DISPLAY = 'colophon.contact';

  const buttons = links ? `
      <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="margin:28px 0 0;">
        <tr><td style="padding:0 0 10px;">
          <a href="${links.yes}" style="display:block;background:#3F7F4A;color:#f4ede2;padding:14px 18px;text-decoration:none;font-family:'IBM Plex Mono','Menlo',monospace;font-size:13px;letter-spacing:0.04em;border-radius:2px;text-align:left;">
            <strong style="font-weight:500;">Yes, I'm open</strong> &nbsp;·&nbsp; <span style="opacity:0.85;">Put me in front of the hiring manager</span>
          </a>
        </td></tr>
        <tr><td>
          <a href="${links.no}" style="display:block;background:#0d1014;color:#f4ede2;padding:14px 18px;text-decoration:none;font-family:'IBM Plex Mono','Menlo',monospace;font-size:13px;letter-spacing:0.04em;border-radius:2px;text-align:left;">
            <strong style="font-weight:500;">Not right now</strong> &nbsp;·&nbsp; <span style="opacity:0.85;">Booked or not the right fit</span>
          </a>
        </td></tr>
      </table>` : '';

  return `<!doctype html>
<html>
<head>
  <link rel="preconnect" href="https://fonts.googleapis.com">
  <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
  <link href="https://fonts.googleapis.com/css2?family=Space+Grotesk:wght@700&display=swap" rel="stylesheet">
</head>
<body style="margin:0;padding:0;background:#f4ede2;">
  <div style="background:#f4ede2;padding:48px 24px;font-family:Georgia,'Times New Roman',serif;color:#0d1014;">
    <div style="max-width:560px;margin:0 auto;font-size:16px;line-height:1.7;">
      <div style="margin:0 0 28px;">
        <div style="margin:0 0 12px;line-height:0;">
          <span style="display:inline-block;width:24px;height:24px;background:#f4ede2;border:1.5px solid #0d1014;border-radius:50%;box-sizing:border-box;text-align:center;line-height:20px;"><span style="display:inline-block;width:9px;height:9px;background:#FF5100;border-radius:50%;vertical-align:1px;"></span></span>
        </div>
        <div style="font-family:'Space Grotesk','Helvetica Neue',Helvetica,Arial,sans-serif;font-weight:700;font-size:26px;letter-spacing:-0.02em;color:#0d1014;line-height:1;">colo<span style="color:#FF5100;">phon</span></div>
      </div>
      <p style="font-size:11px;letter-spacing:0.18em;color:#888580;text-transform:uppercase;margin:0 0 28px;font-family:'IBM Plex Mono','Menlo',monospace;">project match</p>
      <div style="white-space:pre-wrap;">${safe}</div>
      ${buttons}
      <p style="font-size:11px;color:#888580;font-family:'IBM Plex Mono','Menlo',monospace;letter-spacing:0.04em;text-transform:uppercase;margin:36px 0 0;">colophon · <a href="https://${SITE_DISPLAY}" style="color:#888580;text-decoration:underline;">${SITE_DISPLAY}</a></p>
    </div>
  </div>
</body>
</html>`;
}

function escapeHtml(s) {
  return String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}
