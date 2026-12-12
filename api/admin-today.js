// /api/admin-today
//
// Everything the top of admin needs, in one call (admin only):
//   interested  people who tapped "yes, I'm open" on a brief in the last
//               14 days: who, which brief, how fast they replied
//   hot         open-now bench members, most reliable repliers first
//   briefs      the last 5 briefs: sent, yes, no, waiting
//
// GET /api/admin-today

import { google } from 'googleapis';
import { readBench } from './_utils/sheets-v2.js';
import { readBriefSpecs } from './_utils/sheets.js';
import { statsFor, fmtLatency } from './_utils/reliability.js';
import { isAdmin } from './_utils/auth.js';

const DAY = 86400000;

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method not allowed' });
  }
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });

  const sheets = google.sheets({ version: 'v4', auth: new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_EMAIL,
    key: String(process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  }) });

  let bench, pingRows, specs;
  try {
    const [b, p, s] = await Promise.all([
      readBench(),
      sheets.spreadsheets.values.get({ spreadsheetId: process.env.SHEETS_SPREADSHEET_ID, range: 'Availability Pings!A:J' })
        .then((r) => (r.data.values || []).slice(1)).catch(() => []),
      readBriefSpecs().catch(() => new Map()),
    ]);
    bench = b.rows; pingRows = p; specs = s; var dupCount = (b.duplicates || []).length;
  } catch (err) {
    return res.status(502).json({ error: 'sheet read failed: ' + err.message });
  }

  const now = Date.now();
  const byEmail = new Map(bench.filter((r) => r.email).map((r) => [r.email.toLowerCase(), r]));

  // Parse pings once
  const pings = pingRows.map((row) => ({
    sentAt:      Date.parse(String(row[0] || '')),
    name:        String(row[1] || '').trim(),
    email:       String(row[2] || '').trim().toLowerCase(),
    respondedAt: Date.parse(String(row[6] || '')),
    response:    String(row[7] || '').trim(),
    briefId:     String(row[9] || '').trim(),
  })).filter((p) => p.email && Number.isFinite(p.sentAt));

  const briefTitle = (id) => {
    const s = specs.get(id);
    return s ? (s.name || s.brief.split('\n')[0] || id).slice(0, 80) : id;
  };

  // Interested: yes replies to briefs, last 14 days, newest first
  const interested = pings
    .filter((p) => p.briefId && Number.isFinite(p.respondedAt) && now - p.respondedAt < 14 * DAY && /immediate|available|ready/i.test(p.response))
    .sort((a, b) => b.respondedAt - a.respondedAt)
    .map((p) => {
      const r = byEmail.get(p.email) || {};
      const discs = String(r.disciplines || '').split(/[,;\/]+/).map((s) => s.trim()).filter(Boolean);
      return {
        name: r.name || p.name, email: p.email, discipline: discs[0] || '',
        portfolio: r.portfolio || '', rate: r.hourlyRate ? `$${r.hourlyRate}/hr` : '',
        briefId: p.briefId, brief: briefTitle(p.briefId),
        respondedAt: new Date(p.respondedAt).toISOString(),
        replyHours: Math.round((p.respondedAt - p.sentAt) / 36000) / 100,
      };
    });

  // Hot: available now, ranked by reliability
  const pingsByEmail = new Map();
  for (const p of pings) {
    if (!pingsByEmail.has(p.email)) pingsByEmail.set(p.email, []);
    pingsByEmail.get(p.email).push({ sentAt: p.sentAt, respondedAt: Number.isFinite(p.respondedAt) ? p.respondedAt : null });
  }
  const hot = bench
    .filter((r) => r.status === 'bench' && r.email && /immediate|ready/i.test(r.availability || ''))
    .map((r) => {
      const st = statsFor(pingsByEmail.get(r.email.toLowerCase()), now);
      const discs = String(r.disciplines || '').split(/[,;\/]+/).map((s) => s.trim()).filter(Boolean);
      return { name: r.name, email: r.email, discipline: discs[0] || '', rate: r.hourlyRate ? `$${r.hourlyRate}/hr` : '',
               score: st.score, typicalHours: st.typicalHours, replies: fmtLatency(st.typicalHours) };
    })
    .filter((m) => m.score != null)
    .sort((a, b) => b.score - a.score)
    .slice(0, 8);
  const openNow = bench.filter((r) => r.status === 'bench' && /immediate|ready/i.test(r.availability || '')).length;

  // Recent briefs
  const briefMap = new Map();
  for (const p of pings) {
    if (!p.briefId) continue;
    if (!briefMap.has(p.briefId)) briefMap.set(p.briefId, { id: p.briefId, firedAt: p.sentAt, sent: 0, yes: 0, no: 0 });
    const b = briefMap.get(p.briefId);
    b.sent++; b.firedAt = Math.min(b.firedAt, p.sentAt);
    if (Number.isFinite(p.respondedAt)) (/booked|waitlist/i.test(p.response) ? b.no++ : b.yes++);
  }
  const briefs = [...briefMap.values()]
    .sort((a, b) => b.firedAt - a.firedAt).slice(0, 5)
    .map((b) => ({ ...b, title: briefTitle(b.id), firedAt: new Date(b.firedAt).toISOString(), waiting: b.sent - b.yes - b.no }));

  return res.status(200).json({ ok: true, interested, hot, openNow, briefs, duplicates: dupCount });
}
