// /api/merge-duplicates
//
// Admin only. Cleans up people who have more than one row on the bench Sheet.
//
// POST { dryRun: true }  -> lists what would change, touches nothing
// POST { dryRun: false, alsoRows?: [rowNumber] } -> merges
//
// Same email, several rows: the primary row stays (bench > paused > new >
// rejected, then most recently updated). The others get status 'duplicate',
// which hides them everywhere and stops future writes from reaching them.
// Reversible: set a row's status back to 'bench' on the Sheet.
//
// Same name, different emails (often a typo'd email): listed as `sameName`
// for a human to decide. Pass the row numbers to hide in `alsoRows`.

import { google } from 'googleapis';
import { readBench, invalidateBenchCache } from './_utils/sheets-v2.js';
import { isAdmin } from './_utils/auth.js';

const TAB = process.env.SHEETS_TAB_NAME || 'Form Responses 1';
const colLetter = (n) => { let s = ''; n += 1; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const brief = (r) => ({ row: r.rowNumber, name: r.name, email: r.email, status: r.statusRaw || r.status,
  lastUpdated: r.lastUpdatedTs ? new Date(r.lastUpdatedTs).toISOString().slice(0, 10) : '' });
const normName = (n) => String(n || '').toLowerCase().replace(/\(.*?\)/g, '').replace(/[^a-z ]/g, ' ').replace(/\s+/g, ' ').trim();

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method not allowed' });
  }
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });
  const body = req.body || {};
  const dryRun = body.dryRun !== false;

  let bench;
  try { bench = await readBench({ force: true }); }
  catch (err) { return res.status(502).json({ error: 'sheet read failed: ' + err.message }); }
  const { rows, duplicates, headerMap } = bench;

  const groups = duplicates.map((g) => ({ email: g.email, keep: brief(g.keep), stale: g.stale.map(brief) }));

  // Same name, different email, among people who are visible or waiting
  const byName = new Map();
  for (const r of rows) {
    if (!r.email || r.status === 'rejected') continue;
    const k = normName(r.name);
    if (k.split(' ').length < 2) continue; // first names alone are too common
    if (!byName.has(k)) byName.set(k, []);
    byName.get(k).push(r);
  }
  const sameName = [...byName.values()].filter((g) => g.length > 1).map((g) => ({ name: g[0].name, rows: g.map(brief) }));

  const staleRows = groups.flatMap((g) => g.stale.map((s) => s.row));
  const allowedExtra = new Set(sameName.flatMap((g) => g.rows.map((r) => r.row)));
  const extra = (Array.isArray(body.alsoRows) ? body.alsoRows : []).map(Number).filter((n) => allowedExtra.has(n));
  const toMark = [...new Set([...staleRows, ...extra])];

  if (dryRun) {
    return res.status(200).json({ ok: true, dryRun: true, people: groups.length, rowsToHide: staleRows.length, groups, sameName });
  }

  const statusCol = headerMap.map.status;
  if (statusCol == null) return res.status(500).json({ error: 'no Status column on the Sheet' });
  if (toMark.length) {
    const sheets = google.sheets({ version: 'v4', auth: new google.auth.JWT({
      email: process.env.GOOGLE_SERVICE_EMAIL,
      key: String(process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
      scopes: ['https://www.googleapis.com/auth/spreadsheets'],
    }) });
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      requestBody: { valueInputOption: 'RAW', data: toMark.map((n) => ({ range: `${TAB}!${colLetter(statusCol)}${n}`, values: [['duplicate']] })) },
    });
    invalidateBenchCache();
  }
  return res.status(200).json({ ok: true, dryRun: false, hidden: toMark.length, rows: toMark });
}
