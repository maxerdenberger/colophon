// Google Sheets write helper. Authenticates with the service-account creds
// already in the project's Vercel env (GOOGLE_SERVICE_EMAIL, GOOGLE_PRIVATE_KEY,
// SHEETS_SPREADSHEET_ID). Used by /api/invite-confirm to live-update an
// existing bench row when the recipient is matched by email.
//
// Schema (zero-indexed columns, mirrors the existing CSV parser):
//   0 Timestamp  1 Name  2 Email  3 Portfolio  4 LinkedIn  5 Discipline
//   6 Other-disc 7 Availability   8 Rate-section  9 Hourly  10 Min Fee
//   11 Referral  12 Top Clients   13 Exp Level    14 Categories  15 Value Prop

import { google } from 'googleapis';

const TAB_NAME = process.env.SHEETS_TAB_NAME || 'Form Responses 1';
const RANGE_ALL = `${TAB_NAME}!A:Z`;

let _client; // memoize across invocations on the same warm instance
function client() {
  if (_client) return _client;
  if (!process.env.GOOGLE_SERVICE_EMAIL || !process.env.GOOGLE_PRIVATE_KEY) {
    throw new Error('GOOGLE_SERVICE_EMAIL / GOOGLE_PRIVATE_KEY not configured');
  }
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_EMAIL,
    key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets'],
  });
  _client = google.sheets({ version: 'v4', auth });
  return _client;
}

// Find a row by email (col index 2). Returns 1-indexed row number for Sheets
// API, or null if not found.
export async function findBenchRowByEmail(email) {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  const sheets = client();
  const target = String(email || '').trim().toLowerCase();
  if (!target || !target.includes('@')) return null;

  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
  });
  const rows = res.data.values || [];
  // A person can have several rows; write to the one that matters:
  // never a merged 'duplicate', then bench > paused > new > rejected,
  // then most recently updated, then newest row.
  const rank = (st) => {
    const v = String(st || '').trim().toLowerCase();
    if (v === 'duplicate') return 9;
    if (['bench', 'approved', 'active'].includes(v)) return 0;
    if (v === 'paused') return 1;
    if (['', 'new', 'pending'].includes(v)) return 2;
    return 3;
  };
  let best = null;
  for (let i = 1; i < rows.length; i++) {
    const cell = (rows[i][2] || '').trim().toLowerCase();
    if (cell !== target) continue;
    const cand = { rowNumber: i + 1, row: rows[i], r: rank(rows[i][18]), t: Date.parse(rows[i][19] || '') || 0 };
    if (!best || cand.r < best.r || (cand.r === best.r && (cand.t > best.t || (cand.t === best.t && cand.rowNumber > best.rowNumber)))) best = cand;
  }
  return best ? { rowNumber: best.rowNumber, row: best.row } : null;
}

// Map the form's UI strings → values that the existing CSV parser will read
// back as 'available' / 'soon' / 'booked'.
const AVAIL_MAP = {
  'Available now':            'Immediate (ready to start within 1 week)',
  'Available in 1–2 weeks':   '2–4 Weeks Out',
  'Booked / waitlist only':   'Waitlist Only (currently booked)',
};

// Append a new row to the bench Sheet. Columns mirror the parser:
//   0 Timestamp · 1 Name · 2 Email · 3 Portfolio · 4 LinkedIn · 5 Disciplines
//   6 Timezone  · 7 Availability · 8 (empty) · 9 Hourly · 10 (empty) · 11 Referral
//   12 Past Clients · 13 Exp Level · 14 (empty) · 15 Value Prop · 16 (empty)
//   17 Partners · 18 Status · 19 Last Updated · 20 Confirmed · 21 Social
// Returns { rowNumber, range } so callers can patch other columns later.
export async function appendBenchRow(fields) {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  const sheets = client();
  const now = new Date().toLocaleString('en-US', { timeZone: 'UTC' });
  const row = new Array(22).fill('');
  row[0]  = fields.timestamp    || now;
  row[1]  = fields.name         || '';
  row[2]  = fields.email        || '';
  row[3]  = fields.portfolio    || '';
  row[4]  = fields.linkedin     || '';
  row[5]  = fields.disciplines  || fields.discipline || '';
  // col G (index 6) — Timezone. Accepts a region word ('americas'|
  // 'europe'|'asia') or a UTC string ('UTC+8', 'UTC−5'). parseSheetCSV
  // resolves region words via REGION_TO_TZ on read.
  row[6]  = fields.timezone     || '';
  row[7]  = fields.availability || '';
  row[9]  = String(fields.hourlyRate || '');
  // col L (index 11) — who referred them. Pulled from the apply form's
  // referralContext field (and any other referrer field bench-update may
  // pass through). Without this, the source of every approval is lost the
  // moment the row lands on the Sheet.
  row[11] = fields.referralContext || fields.referrer || fields.referral || '';
  row[12] = fields.topClients   || fields.clients || '';
  row[13] = fields.expLevel     || '';
  row[15] = fields.summary      || fields.valueProp || '';
  row[17] = fields.partnerEmails || '';
  row[18] = fields.status       || 'active';
  row[19] = now;
  row[20] = fields.confirmed ? 'yes' : '';
  // Col 21 — social-specialist flag from the apply form's heart toggle.
  row[21] = fields.social ? 'yes' : '';

  const res = await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [row] },
  });
  const updatedRange = res.data && res.data.updates && res.data.updates.updatedRange;
  const m = updatedRange && updatedRange.match(/!A(\d+):/);
  const rowNumber = m ? parseInt(m[1], 10) : null;
  return { rowNumber, range: updatedRange };
}

// Patch only the columns we own.
//   availability → col H (index 7)
//   portfolio    → col D (3)
//   partners     → col R (17) — comma-joined emails
//   status       → col S (18)
export async function updateBenchRow(rowNumber, { availability, portfolio, partners, status }) {
  const sheets = client();
  const data = [];
  if (availability) {
    data.push({
      range: `${TAB_NAME}!H${rowNumber}`,
      values: [[AVAIL_MAP[availability] || availability]],
    });
  }
  if (portfolio && portfolio.trim()) {
    data.push({
      range: `${TAB_NAME}!D${rowNumber}`,
      values: [[portfolio.trim()]],
    });
  }
  if (partners != null) {
    const value = Array.isArray(partners) ? partners.filter(Boolean).join(', ') : String(partners);
    data.push({
      range: `${TAB_NAME}!R${rowNumber}`,
      values: [[value]],
    });
  }
  if (status) {
    data.push({
      range: `${TAB_NAME}!S${rowNumber}`,
      values: [[status]],
    });
  }
  // Always stamp col T (Last Updated) when we touch the row so the
  // 'who's stale' freshness signal is real. Without this, an availability
  // click would change the row but not change the timestamp — and the
  // next stale-first batch would re-ping the person you just heard from.
  if (data.length) {
    data.push({
      range: `${TAB_NAME}!T${rowNumber}`,
      values: [[new Date().toISOString()]],
    });
  }
  if (!data.length) return { updated: 0 };
  const res = await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
  return { updated: res.data.totalUpdatedCells || 0 };
}

// ───────────────────────────────────────────────────────────────────────────
// Status-only updates. The single source of truth for whether a row is on
// the public bench. Values used:
//   'approved'   — visible on the public bench (the only state that shows).
//   'pending'    — submitted/imported, not yet reviewed. Hidden from public.
//   'denied'     — explicitly rejected. Hidden.
//   'cold'       — auto-archived after 99 days of no update. Hidden.
//   'duplicate'  — merged into another row. Hidden.
// (Legacy 'active' is treated as 'approved' by the parser for backward compat,
// but new writes always use the explicit values above.)

// Update one row's status by email. Returns { updated, rowNumber } or
// { updated: 0, rowNumber: null } if the email wasn't found.
// Updates EVERY Sheet row whose email matches `email` — not just the first.
// Same email landing on multiple rows is the most common cause of 'I approved
// this person but they keep reappearing in review' — only one of their N
// rows was being flipped. This function now batches a single Sheets API
// write across every matching row.
export async function updateBenchStatusByEmail(email, newStatus) {
  if (!process.env.SHEETS_SPREADSHEET_ID) throw new Error('SHEETS_SPREADSHEET_ID not configured');
  const target = String(email || '').trim().toLowerCase();
  if (!target.includes('@')) throw new Error('email required');
  const VALID = [
    'new','bench','rejected','paused',          // canonical
    'approved','pending','denied','cold','duplicate','active',  // legacy
  ];
  if (!VALID.includes(newStatus)) throw new Error(`invalid status: ${newStatus}`);

  const sheets = client();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
  });
  const rows = res.data.values || [];
  const matched = [];   // 1-indexed row numbers (Sheets API)
  const now = new Date().toISOString();
  for (let i = 1; i < rows.length; i++) {
    const cell = String(rows[i][2] || '').trim().toLowerCase();
    // merged duplicates stay merged
    if (cell === target && String(rows[i][18] || '').trim().toLowerCase() !== 'duplicate') matched.push(i + 1);
  }
  if (!matched.length) return { updated: 0, rowsTouched: 0, rowNumber: null };

  // One batchUpdate across every matching row — Sheet col S = status,
  // col T = Last Updated. Both stamped in the same call.
  const data = [];
  for (const n of matched) {
    data.push({ range: `${TAB_NAME}!S${n}`, values: [[newStatus]] });
    data.push({ range: `${TAB_NAME}!T${n}`, values: [[now]] });
  }
  const w = await sheets.spreadsheets.values.batchUpdate({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    requestBody: { valueInputOption: 'RAW', data },
  });
  return {
    updated: w.data.totalUpdatedCells || 0,
    rowsTouched: matched.length,
    rowNumber: matched[0],   // primary — for backward compat with existing callers
    rowNumbers: matched,
  };
}

// Bulk migration to the four-state vocabulary.
//
// mode='additive' (default, SAFE):
//   - emails in `approvedEmails` (case-insensitive) → 'bench'
//   - everything else                                → UNTOUCHED
//   No demotions, no flipping legacy 'approved' rows to 'new'. Run it
//   any number of times with different lists; rows only move up.
//
// mode='normalize' (the legacy behavior — destructive, use only on
// a known-complete list):
//   - emails in `approvedEmails` (case-insensitive)         → 'bench'
//   - everything else not already rejected/paused/legacy-no → 'new'
//   - existing rejected / denied / cold / duplicate / paused → untouched
//
// One batchUpdate call → fast even on hundreds of rows.
export async function migrateApprovalsBulk(approvedEmails, opts = {}) {
  const mode = (opts && opts.mode) || 'additive';
  if (!process.env.SHEETS_SPREADSHEET_ID) throw new Error('SHEETS_SPREADSHEET_ID not configured');
  const sheets = client();
  const approvedSet = new Set((approvedEmails || []).map((e) => String(e || '').trim().toLowerCase()).filter(Boolean));
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
  });
  const rows = res.data.values || [];
  const data = [];
  let approvedCount = 0, pendingCount = 0, untouchedCount = 0;
  const REJECTED_STATES = new Set(['rejected','denied','cold','duplicate','paused']);
  // i=1 skips header row
  for (let i = 1; i < rows.length; i++) {
    const email = String(rows[i][2] || '').trim().toLowerCase();
    const currentStatus = String(rows[i][18] || '').trim().toLowerCase();
    let nextStatus = null;
    if (approvedSet.has(email)) {
      // Safety: don't auto-resurrect a previously-rejected or paused row
      // just because an old approve stamp listed it. The operator must
      // explicitly approve via /api/bench-update to undo a rejection.
      if (REJECTED_STATES.has(currentStatus)) {
        untouchedCount++;
      } else if (currentStatus !== 'bench') {
        nextStatus = 'bench';
        approvedCount++;
      } else {
        approvedCount++;
      }
    } else if (REJECTED_STATES.has(currentStatus)) {
      untouchedCount++;
    } else if (mode === 'additive') {
      // SAFE default — don't touch rows not in the input list. Whatever
      // status they already have (approved, pending, active, '') stays
      // until the operator explicitly addresses them.
      untouchedCount++;
    } else {
      // 'active', '', 'approved' (orphaned), 'new', or unknown → 'new'
      if (currentStatus !== 'new') nextStatus = 'new';
      pendingCount++;
    }
    if (nextStatus) {
      data.push({
        range: `${TAB_NAME}!S${i + 1}`,
        values: [[nextStatus]],
      });
    }
  }
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      requestBody: { valueInputOption: 'RAW', data },
    });
  }
  return {
    cellsUpdated: data.length,
    approvedRows: approvedCount,
    pendingRows: pendingCount,
    untouchedRows: untouchedCount,
    totalRows: rows.length - 1,
  };
}

// Returns a map of {emailLowercased -> status} for every row on the bench
// Sheet. Used by /api/submissions to filter out Formspree submissions that
// have already been promoted into the Sheet (any status — approved, pending,
// denied, cold, duplicate). Empty rows skipped.
export async function getBenchEmailMap() {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  const sheets = client();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
  });
  const rows = res.data.values || [];
  const map = new Map();
  for (let i = 1; i < rows.length; i++) {
    const email = String(rows[i][2] || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    const status = String(rows[i][18] || '').trim().toLowerCase() || 'pending';
    // First-write wins so we don't get confused by duplicates; the bench
    // browser's de-dupe step handles those separately.
    if (!map.has(email)) map.set(email, status);
  }
  return map;
}


// ───────────────────────────────────────────────────────────────────────────
// Referral audit log. Captures the two-referral block on /invite (one
// creative + one hirer) so we have a queryable record of who's been
// recommended and by whom — instead of the data sitting in the operator's
// admin email forever.
//
// Auto-creates the 'Referrals' tab on first call so no manual sheet setup.

let _referralsTabReady = false;

async function ensureTab(sheets, tabName, headers) {
  const meta = await sheets.spreadsheets.get({ spreadsheetId: process.env.SHEETS_SPREADSHEET_ID });
  const exists = (meta.data.sheets || []).some((sh) => sh.properties && sh.properties.title === tabName);
  if (exists) return;
  await sheets.spreadsheets.batchUpdate({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    requestBody: { requests: [{ addSheet: { properties: { title: tabName } } }] },
  });
  if (headers && headers.length) {
    await sheets.spreadsheets.values.update({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      range: `${tabName}!A1`,
      valueInputOption: 'RAW',
      requestBody: { values: [headers] },
    });
  }
}

// entries: [{ timestamp, referrer, referrerEmail, type, name, contact, org, status }]
//   type    = 'creative' | 'hirer'
//   status  = 'new' (default) — caller can set 'reached-out' / 'converted' etc.
// Returns { appended }.
export async function appendReferralLog(entries) {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  if (!Array.isArray(entries) || !entries.length) return { appended: 0 };
  const sheets = client();
  const TAB = 'Referrals';
  if (!_referralsTabReady) {
    await ensureTab(sheets, TAB, [
      'Timestamp','Referrer','Referrer Email','Type','Referred Name',
      'Referred Contact','Referred Org','Status','Notes',
    ]);
    _referralsTabReady = true;
  }
  const now = new Date().toISOString();
  const rows = entries.map((e) => [
    e.timestamp || now,
    e.referrer || '',
    e.referrerEmail || '',
    e.type || '',
    e.name || '',
    e.contact || '',
    e.org || '',
    e.status || 'new',
    e.notes || '',
  ]);
  await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: `${TAB}!A:I`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
  return { appended: rows.length };
}


// Bulk-archive every parking-lot row. Flips status to 'rejected' for any
// row whose current value is '', 'pending', or 'new' (all three are
// unactioned states in the new four-state vocabulary + legacy schema).
// Approved/bench/cold/duplicate/denied/rejected/paused rows are left
// alone. Used by the admin's 'archive all pending' button so the
// in-review tab drains to zero — every applicant ends up either on the
// bench or in the rejects bin. No middle.
export async function bulkArchivePending() {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  const sheets = client();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
  });
  const rows = res.data.values || [];
  const data = [];
  let count = 0;
  const ARCHIVE_STATES = new Set(['', 'pending', 'new']);
  // Don't skip emailless rows — those are junk submissions / broken
  // applications that were leaving the in-review tab non-zero forever.
  // Anything in a parking-lot state gets flipped to rejected regardless
  // of whether there's an email on the row.
  for (let i = 1; i < rows.length; i++) {
    const cur = String(rows[i][18] || '').trim().toLowerCase();
    if (ARCHIVE_STATES.has(cur)) {
      data.push({
        range: `${TAB_NAME}!S${i + 1}`,
        values: [['rejected']],
      });
      count++;
    }
  }
  if (data.length) {
    await sheets.spreadsheets.values.batchUpdate({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      requestBody: { valueInputOption: 'RAW', data },
    });
  }
  return { archived: count, totalScanned: rows.length - 1 };
}


// ───────────────────────────────────────────────────────────────────────────
// Availability ping engagement tracking. Every send appends a row to a
// 'Availability Pings' tab with the Resend email ID. Every click stamps
// the matching row with response_at + response_value. The admin freshness
// panel reads this tab + cross-references Resend's open-tracking via
// /api/email-events.

let _pingsTabReady = false;

export async function appendPingLog(entries) {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  if (!Array.isArray(entries) || !entries.length) return { appended: 0 };
  const sheets = client();
  const TAB = 'Availability Pings';
  if (!_pingsTabReady) {
    await ensureTab(sheets, TAB, [
      'Timestamp','Name','Email','Email ID','Status','Opened At',
      'Responded At','Response','Prior Availability','Brief ID',
    ]);
    _pingsTabReady = true;
  }
  const now = new Date().toISOString();
  const rows = entries.map((e) => [
    e.timestamp || now,
    e.name || '',
    e.email || '',
    e.emailId || '',
    e.status || 'sent',
    '',                                         // openedAt — fetched live from Resend
    '',                                         // respondedAt — stamped on click
    '',                                         // response — stamped on click
    e.priorAvailability || '',
    e.briefId || '',
  ]);
  await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: `${TAB}!A:I`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
  return { appended: rows.length };
}

// ── Brief log ─────────────────────────────────────────────────────────────────
// "Briefs" tab columns: Brief ID · Timestamp · Brief · Timing · Rates · Name
let _briefsTabReady = false;

export async function logBrief({ briefId, brief, timing, rates }) {
  if (!process.env.SHEETS_SPREADSHEET_ID) return;
  const sheets = client();
  const TAB = 'Briefs';
  if (!_briefsTabReady) {
    await ensureTab(sheets, TAB, ['Brief ID','Timestamp','Brief','Timing','Rates','Name']);
    _briefsTabReady = true;
  }
  // Short name: first non-empty line, capped at 80 chars
  const firstLine = String(brief || '').split('\n').map(s => s.trim()).find(Boolean) || '';
  const name = firstLine.length > 80 ? firstLine.slice(0, 77) + '…' : firstLine;
  await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: `${TAB}!A:F`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: [[briefId, new Date().toISOString(), brief || '', timing || '', (rates || []).join(','), name]] },
  });
}

export async function readBriefSpecs() {
  if (!process.env.SHEETS_SPREADSHEET_ID) return new Map();
  const sheets = client();
  let rows;
  try {
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      range: 'Briefs!A:F',
    });
    rows = r.data.values || [];
  } catch { return new Map(); }
  const map = new Map();
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const id = String(r[0] || '').trim();
    if (!id) continue;
    map.set(id, {
      firedAt: String(r[1] || '').trim(),
      brief:   String(r[2] || '').trim(),
      timing:  String(r[3] || '').trim(),
      rates:   String(r[4] || '').trim(),
      name:    String(r[5] || '').trim(),
    });
  }
  return map;
}

// Stamp response (value + timestamp) on the correct ping row.
// If briefId is provided, targets the row matching both email + briefId (col J).
// Falls back to the latest unanswered row for that email when no briefId match found.
// Returns { matched, rowNumber }.
export async function recordPingResponse({ email, value, briefId }) {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  const cleanEmail = String(email || '').trim().toLowerCase();
  const cleanBriefId = String(briefId || '').trim();
  if (!cleanEmail.includes('@')) return { matched: false };
  const sheets = client();
  const TAB = 'Availability Pings';
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: `${TAB}!A:J`,
  }).catch(() => null);
  if (!res || !res.data || !res.data.values) return { matched: false };
  const rows = res.data.values;
  const now = new Date().toISOString();

  // Pass 1: if we have a briefId, find the exact row for this email + brief
  if (cleanBriefId) {
    for (let i = rows.length - 1; i >= 1; i--) {
      const rowEmail   = String(rows[i][2] || '').trim().toLowerCase();
      const rowBriefId = String(rows[i][9] || '').trim();
      if (rowEmail === cleanEmail && rowBriefId === cleanBriefId) {
        await sheets.spreadsheets.values.batchUpdate({
          spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
          requestBody: {
            valueInputOption: 'RAW',
            data: [
              { range: `${TAB}!G${i + 1}`, values: [[now]] },
              { range: `${TAB}!H${i + 1}`, values: [[value || '']] },
            ],
          },
        });
        return { matched: true, rowNumber: i + 1 };
      }
    }
  }

  // Pass 2: fallback — latest unanswered row for this email
  for (let i = rows.length - 1; i >= 1; i--) {
    const rowEmail = String(rows[i][2] || '').trim().toLowerCase();
    const alreadyResponded = String(rows[i][6] || '').trim();
    if (rowEmail === cleanEmail && !alreadyResponded) {
      await sheets.spreadsheets.values.batchUpdate({
        spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
        requestBody: {
          valueInputOption: 'RAW',
          data: [
            { range: `${TAB}!G${i + 1}`, values: [[now]] },
            { range: `${TAB}!H${i + 1}`, values: [[value || '']] },
          ],
        },
      });
      return { matched: true, rowNumber: i + 1 };
    }
  }
  return { matched: false };
}

// Bench freshness — reads every approved row, parses col T 'Last Updated'
// into a timestamp, classifies into buckets:
//   fresh:  updated in last 7 days
//   aging:  7–30 days
//   stale:  30+ days (or no timestamp)
// Returns rows sorted by lastUpdate ASC (stalest first) so the caller
// can pick the next batch off the top.
export async function getBenchFreshness() {
  if (!process.env.SHEETS_SPREADSHEET_ID) {
    throw new Error('SHEETS_SPREADSHEET_ID not configured');
  }
  const sheets = client();
  const res = await sheets.spreadsheets.values.get({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: RANGE_ALL,
  });
  const rows = res.data.values || [];
  const now = Date.now();
  const DAY = 24 * 60 * 60 * 1000;
  const fresh = [], aging = [], stale = [];
  for (let i = 1; i < rows.length; i++) {
    const r = rows[i];
    const email = String(r[2] || '').trim().toLowerCase();
    const status = String(r[18] || '').trim().toLowerCase();
    if (!email || !email.includes('@')) continue;
    if (status !== 'approved' && status !== 'active') continue;
    const ts = Date.parse(String(r[19] || '').trim()) || 0;
    const ageDays = ts ? (now - ts) / DAY : Infinity;
    const entry = {
      rowNumber:    i + 1,
      name:         String(r[1] || '').trim(),
      email,
      availability: String(r[7]  || '').trim(),
      lastUpdate:   ts ? new Date(ts).toISOString() : null,
      ageDays:      Number.isFinite(ageDays) ? Math.round(ageDays * 10) / 10 : null,
    };
    if (ageDays < 7) fresh.push(entry);
    else if (ageDays < 30) aging.push(entry);
    else stale.push(entry);
  }
  const byAge = (a, b) => (Date.parse(a.lastUpdate || 0) || 0) - (Date.parse(b.lastUpdate || 0) || 0);
  // Stale first (oldest), then aging, then fresh. Caller can slice top N
  // off the combined list for the next stalest-first batch.
  const sorted = [...stale.sort(byAge), ...aging.sort(byAge), ...fresh.sort(byAge)];
  return {
    counts: { total: sorted.length, fresh: fresh.length, aging: aging.length, stale: stale.length },
    sorted,
    fresh: fresh.sort(byAge),
    aging: aging.sort(byAge),
    stale: stale.sort(byAge),
  };
}

// ── Traffic ──────────────────────────────────────────────────────────────
// One row per page view or event, written by /api/track and read by
// /api/traffic. No names, emails or IPs: a random per-tab session id, the
// path, the referrer host, the country Vercel reports, and device class.
const TRAFFIC_TAB = 'Traffic';
const TRAFFIC_HEADERS = ['Timestamp', 'Event', 'Path', 'Referrer', 'Source', 'Country', 'Device', 'Session'];
let _trafficTabReady = false;
export async function appendTraffic(rows) {
  if (!process.env.SHEETS_SPREADSHEET_ID) throw new Error('SHEETS_SPREADSHEET_ID not configured');
  if (!rows.length) return { appended: 0 };
  const sheets = client();
  if (!_trafficTabReady) {
    await ensureTab(sheets, TRAFFIC_TAB, TRAFFIC_HEADERS);
    _trafficTabReady = true;
  }
  await sheets.spreadsheets.values.append({
    spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
    range: `${TRAFFIC_TAB}!A:H`,
    valueInputOption: 'RAW',
    insertDataOption: 'INSERT_ROWS',
    requestBody: { values: rows },
  });
  return { appended: rows.length };
}

export async function readTraffic() {
  const sheets = client();
  try {
    const r = await sheets.spreadsheets.values.get({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      range: `${TRAFFIC_TAB}!A2:H`,
    });
    return r.data.values || [];
  } catch (e) {
    if (/Unable to parse range/i.test(e.message || '')) return [];
    throw e;
  }
}
