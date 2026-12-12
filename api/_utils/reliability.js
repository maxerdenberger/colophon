// How each bench member behaves when pinged, from the 'Availability Pings' tab.
// Shared by the leaderboard and by brief matching (so the agent prefers
// people who actually reply).
//
// Each ping is one of:
//   answered               -> latency = respondedAt - sentAt (speed capped at WINDOW)
//   unanswered, > WINDOW   -> missed; latency counted as WINDOW (7 days)
//   unanswered, <= WINDOW  -> still open; ignored until it closes
//
// Score (0-100):
//   SPEED     40  typical reply time over the last MAX_PINGS closed pings,
//                 newest weighted most, log scale: 5 min = full, 7 days = zero
//   RATE      25  replies / closed pings, smoothed (answered+1)/(closed+2)
//   VOLUME    15  total replies, full at 5
//   RECENCY   20  days since last reply, zero at 90
// No closed pings -> score null (unranked).

import { google } from 'googleapis';

const HOUR = 3600000, DAY = 24 * HOUR;
export const WINDOW_H  = parseInt(process.env.LEADERBOARD_WINDOW_HOURS || '168', 10);
const MAX_PINGS    = parseInt(process.env.LEADERBOARD_MAX_PINGS || '6', 10);
const DECAY        = 0.7;
const BEST_H       = 5 / 60;
const VOLUME_FULL  = 5;
const RECENCY_DAYS = 90;
export const WEIGHTS = { speed: 40, rate: 25, volume: 15, recency: 20 };

const clamp01 = (x) => Math.max(0, Math.min(1, x));

function typicalLatency(hoursNewestFirst) {
  if (!hoursNewestFirst.length) return null;
  let wsum = 0, lsum = 0, w = 1;
  for (const h of hoursNewestFirst) { lsum += w * Math.log(Math.max(BEST_H, h)); wsum += w; w *= DECAY; }
  return Math.exp(lsum / wsum);
}
const speedScore = (h) => h == null ? 0
  : clamp01(1 - Math.log(Math.max(BEST_H, h) / BEST_H) / Math.log(WINDOW_H / BEST_H));
export const tierFor = (h) => h == null ? 'unranked'
  : h < 4 ? 'fast' : h < 24 ? 'same-day' : h < WINDOW_H ? 'slow' : 'missed';

let _client;
function client() {
  if (_client) return _client;
  _client = google.sheets({ version: 'v4', auth: new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_EMAIL,
    key: String(process.env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  }) });
  return _client;
}

// email (lowercase) -> [{ sentAt, respondedAt }]
export async function readPings() {
  const byEmail = new Map();
  try {
    const r = await client().spreadsheets.values.get({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      range: 'Availability Pings!A:J',
    });
    for (const row of (r.data.values || []).slice(1)) {
      const email  = String(row[2] || '').trim().toLowerCase();
      const sentAt = Date.parse(String(row[0] || '').trim());
      if (!email || !Number.isFinite(sentAt)) continue;
      const resp = Date.parse(String(row[6] || '').trim());
      if (!byEmail.has(email)) byEmail.set(email, []);
      byEmail.get(email).push({ sentAt, respondedAt: Number.isFinite(resp) ? resp : null });
    }
  } catch { /* no Pings tab yet */ }
  return byEmail;
}

export function statsFor(pings, now = Date.now()) {
  const sorted = [...(pings || [])].sort((a, b) => b.sentAt - a.sentAt);
  const closed = [];
  let open = 0;
  for (const p of sorted) {
    if (p.respondedAt) {
      const raw = Math.max(0, (p.respondedAt - p.sentAt) / HOUR);
      closed.push({ sentAt: p.sentAt, hours: Math.min(raw, WINDOW_H), rawHours: raw, answered: true, at: p.respondedAt });
    } else if ((now - p.sentAt) / HOUR > WINDOW_H) {
      closed.push({ sentAt: p.sentAt, hours: WINDOW_H, answered: false });
    } else open++;
  }
  const answered  = closed.filter((c) => c.answered);
  const recent    = closed.slice(0, MAX_PINGS);
  const typical   = typicalLatency(recent.map((c) => c.hours));
  const exact     = recent.length ? recent.reduce((a, c, i) => a + c.hours * Math.pow(DECAY, i), 0) : null;
  const lastReply = answered.length ? Math.max(...answered.map((c) => c.at)) : 0;
  const daysSince = lastReply ? (now - lastReply) / DAY : null;
  const parts = closed.length ? {
    speed:   speedScore(typical),
    rate:    (answered.length + 1) / (closed.length + 2),
    volume:  clamp01(answered.length / VOLUME_FULL),
    recency: daysSince == null ? 0 : clamp01(1 - daysSince / RECENCY_DAYS),
  } : null;
  const W = WEIGHTS;
  return {
    score: parts ? Math.round(parts.speed * W.speed + parts.rate * W.rate + parts.volume * W.volume + parts.recency * W.recency) : null,
    parts: parts && {
      speed: Math.round(parts.speed * W.speed), rate: Math.round(parts.rate * W.rate),
      volume: Math.round(parts.volume * W.volume), recency: Math.round(parts.recency * W.recency),
    },
    typicalHours:   typical == null ? null : Math.round(typical * 100) / 100,
    tier:           tierFor(typical),
    pingsClosed:    closed.length,
    pingsAnswered:  answered.length,
    pingsOpen:      open,
    replyRate:      closed.length ? Math.round(answered.length / closed.length * 100) : null,
    lastReplyAt:    lastReply ? new Date(lastReply).toISOString() : '',
    daysSinceReply: daysSince == null ? null : Math.floor(daysSince),
    history:        recent.map((c) => ({ sentAt: new Date(c.sentAt).toISOString(), hours: c.answered ? Math.round(c.rawHours * 100) / 100 : null })),
    _exact:         exact,
  };
}

export const fmtLatency = (h) => h == null ? 'no replies yet'
  : h >= WINDOW_H ? 'rarely replies'
  : h < 1 ? `replies in ~${Math.max(1, Math.round(h * 60))}m`
  : h < 24 ? `replies in ~${Math.round(h)}h` : `replies in ~${Math.round(h / 24)}d`;
