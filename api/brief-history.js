// /api/brief-history
//
// Returns a per-brief summary derived from the Availability Pings tab.
// Each brief entry shows: id, firedAt, sent, responded, responseRate, rows.
//
// GET /api/brief-history
//   Returns all briefs (most recent first).
//   Query: ?briefId=<id> — return only rows for one brief.
//
// Availability Pings columns (0-indexed):
//   A 0 Timestamp · B 1 Name · C 2 Email · D 3 Email ID
//   E 4 Status    · F 5 Opened At · G 6 Responded At
//   H 7 Response  · I 8 Prior Availability · J 9 Brief ID

import { google } from 'googleapis';
import { readBench } from './_utils/sheets-v2.js';
import { isAdmin } from './_utils/auth.js';
import { readBriefSpecs } from './_utils/sheets.js';

let _client;
function client() {
  if (_client) return _client;
  if (!process.env.GOOGLE_SERVICE_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
    throw new Error('GOOGLE_SERVICE_EMAIL / GOOGLE_PRIVATE_KEY not configured');
  }
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_EMAIL,
    key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  _client = google.sheets({ version: 'v4', auth });
  return _client;
}

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method not allowed' });
  }

  const auth     = req.headers.authorization || '';
  if (!isAdmin(req)) {
    return res.status(401).json({ error: 'unauthorized' });
  }

  if (!process.env.SHEETS_SPREADSHEET_ID) {
    return res.status(501).json({ error: 'SHEETS_SPREADSHEET_ID not configured' });
  }

  const filterBriefId = String(req.query?.briefId || '').trim();

  let rawRows;
  try {
    const sheets = client();
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      range: 'Availability Pings!A:J',
    });
    rawRows = r.data.values || [];
  } catch (err) {
    return res.status(502).json({ error: 'sheet read failed: ' + err.message });
  }

  // Skip header row (index 0)
  const pings = [];
  for (let i = 1; i < rawRows.length; i++) {
    const r = rawRows[i];
    const briefId = String(r[9] || '').trim();
    if (!briefId) continue;
    if (filterBriefId && briefId !== filterBriefId) continue;
    pings.push({
      timestamp:         String(r[0] || '').trim(),
      name:              String(r[1] || '').trim(),
      email:             String(r[2] || '').trim(),
      emailId:           String(r[3] || '').trim(),
      status:            String(r[4] || '').trim(),
      openedAt:          String(r[5] || '').trim(),
      respondedAt:       String(r[6] || '').trim(),
      response:          String(r[7] || '').trim(),
      priorAvailability: String(r[8] || '').trim(),
      briefId,
    });
  }

  // Group by briefId
  const briefs = new Map();
  for (const p of pings) {
    if (!briefs.has(p.briefId)) {
      briefs.set(p.briefId, {
        briefId:    p.briefId,
        firedAt:    p.timestamp,
        sent:       0,
        opened:     0,
        responded:  0,
        yesCount:   0,
        noCount:    0,
        rows:       [],
      });
    }
    const b = briefs.get(p.briefId);
    // firedAt = earliest timestamp in the brief
    if (p.timestamp && (!b.firedAt || p.timestamp < b.firedAt)) b.firedAt = p.timestamp;
    b.sent++;
    if (p.openedAt) b.opened++;
    if (p.respondedAt) b.responded++;
    // Replies are stored as the availability they picked
    p.answer = !p.respondedAt ? 'waiting'
      : /booked|waitlist|not right now|^no$/i.test(p.response) ? 'no' : 'yes';
    const t0 = Date.parse(p.timestamp), t1 = Date.parse(p.respondedAt);
    p.replyHours = Number.isFinite(t0) && Number.isFinite(t1) ? Math.max(0, Math.round((t1 - t0) / 36000) / 100) : null;
    if (p.answer === 'yes') b.yesCount++;
    if (p.answer === 'no') b.noCount++;
    b.rows.push(p);
  }

  // Enrich yes-respondents with portfolio + discipline from bench
  let benchByEmail = new Map();
  try {
    const { rows } = await readBench();
    for (const r of rows) {
      if (r.email) {
        const discs = String(r.disciplines || '').split(/[,;\/]+/).map(s => s.trim()).filter(Boolean);
        const hr = Number(r.hourlyRate) || 0;
        const rateTier = hr >= 400 ? '$$$$' : hr >= 250 ? '$$$' : hr >= 150 ? '$$' : hr > 0 ? '$' : '';
        benchByEmail.set(r.email.toLowerCase(), {
          portfolio:  r.portfolio  || '',
          discipline: discs[0]     || '',
          hourlyRate: hr,
          rateTier,
        });
      }
    }
  } catch { /* bench unavailable — skip enrichment */ }

  // Sort rows within each brief by timestamp; attach bench data to yes rows
  for (const b of briefs.values()) {
    b.rows.sort((a, z) => (a.timestamp > z.timestamp ? 1 : -1));
    b.responseRate = b.sent > 0 ? Math.round((b.responded / b.sent) * 100) : 0;
    b.yesRate      = b.sent > 0 ? Math.round((b.yesCount  / b.sent) * 100) : 0;
    b.waiting      = b.sent - b.responded;
    const lat = b.rows.map((r) => r.replyHours).filter((h) => h != null).sort((x, y) => x - y);
    b.medianReplyHours = lat.length ? (lat.length % 2 ? lat[(lat.length - 1) / 2] : (lat[lat.length / 2 - 1] + lat[lat.length / 2]) / 2) : null;
    b.openRate     = b.sent > 0 ? Math.round((b.opened   / b.sent) * 100) : 0;
    for (const r of b.rows) {
      {
        const bench = benchByEmail.get((r.email || '').toLowerCase());
        if (bench) { r.portfolio = bench.portfolio; r.discipline = bench.discipline; r.hourlyRate = bench.hourlyRate; r.rateTier = bench.rateTier; }
      }
    }
  }

  // Attach brief spec (text, name, timing, rates) from Briefs sheet
  let briefSpecs = new Map();
  try { briefSpecs = await readBriefSpecs(); } catch {}
  for (const b of briefs.values()) {
    const spec = briefSpecs.get(b.briefId);
    if (spec) {
      b.briefText = spec.brief;
      b.briefName = spec.name;
      // The composer logs "title\n\nsummary"; the first line is the headline
      b.title = spec.name || spec.brief.split('\n')[0].slice(0, 100);
      b.timing    = spec.timing;
      b.rates     = spec.rates;
    }
  }

  // Sort briefs newest first
  const sorted = [...briefs.values()].sort((a, z) => (a.firedAt > z.firedAt ? -1 : 1));

  const tot = sorted.reduce((a, b) => ({ sent: a.sent + b.sent, responded: a.responded + b.responded, yes: a.yes + b.yesCount }), { sent: 0, responded: 0, yes: 0 });
  const allLat = sorted.flatMap((b) => b.rows.map((r) => r.replyHours)).filter((h) => h != null).sort((x, y) => x - y);
  const totals = {
    briefs: sorted.length, ...tot,
    responseRate: tot.sent ? Math.round(tot.responded / tot.sent * 100) : 0,
    yesRate: tot.sent ? Math.round(tot.yes / tot.sent * 100) : 0,
    medianReplyHours: allLat.length ? allLat[Math.floor(allLat.length / 2)] : null,
  };
  return res.status(200).json({ ok: true, totals, briefs: sorted });
}
