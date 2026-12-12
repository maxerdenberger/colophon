// /api/bench-leaderboard
//
// Ranks the bench by how people actually behave when pinged
// (availability check-ins and brief pings, from the 'Availability Pings' tab).
//
// Each ping is one of:
//   answered               -> latency = respondedAt - sentAt
//   unanswered, > WINDOW   -> missed; latency counted as WINDOW (7 days)
//   unanswered, <= WINDOW  -> still open; ignored until it closes
//
// Score (0-100), four parts, each shown in admin:
//
//   SPEED     40  How quickly. Typical reply time across their last
//                 MAX_PINGS closed pings, newest weighted most (each older
//                 ping counts DECAY as much as the next newer one). Log
//                 scale: 5 min or faster = full marks, 7 days = zero, so
//                 10m vs 1h matters as much as 10h vs 60h.
//   RATE      25  How often. Replies / closed pings, smoothed as
//                 (answered + 1) / (closed + 2) so 1 for 1 doesn't beat
//                 9 for 10.
//   VOLUME    15  How many times. Total replies ever, full marks at 5.
//   RECENCY   20  Time since last reply. Today = full, 90 days = zero.
//
// Per-ping history ("how quick each time") comes back as `history`,
// newest first, so the panel can show the trend.
//
// Never pinged (or only open pings) -> unranked, listed at the bottom.
//
// GET /api/bench-leaderboard

import { google } from 'googleapis';
import { readBench } from './_utils/sheets-v2.js';

const HOUR      = 3600000;
const DAY       = 24 * HOUR;
const WINDOW_H  = parseInt(process.env.LEADERBOARD_WINDOW_HOURS || '168', 10); // 7 days
const MAX_PINGS = parseInt(process.env.LEADERBOARD_MAX_PINGS || '6', 10);
const DECAY     = 0.7;          // weight of each older ping vs the next newer one
const BEST_H    = 5 / 60;       // 5 minutes = full speed marks
const VOLUME_FULL  = 5;         // replies for full volume marks
const RECENCY_DAYS = 90;        // days until recency hits zero

const W = { speed: 40, rate: 25, volume: 15, recency: 20 };

let _client;
function client() {
  if (_client) return _client;
  const auth = new google.auth.JWT({
    email: process.env.GOOGLE_SERVICE_EMAIL,
    key: process.env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, '\n'),
    scopes: ['https://www.googleapis.com/auth/spreadsheets.readonly'],
  });
  _client = google.sheets({ version: 'v4', auth });
  return _client;
}

const clamp01 = (x) => Math.max(0, Math.min(1, x));

// Weighted geometric mean of latencies, newest first.
function typicalLatency(hoursNewestFirst) {
  if (!hoursNewestFirst.length) return null;
  let wsum = 0, lsum = 0, w = 1;
  for (const h of hoursNewestFirst) {
    lsum += w * Math.log(Math.max(BEST_H, h));
    wsum += w;
    w *= DECAY;
  }
  return Math.exp(lsum / wsum);
}

const speedScore = (h) => h == null ? 0
  : clamp01(1 - Math.log(Math.max(BEST_H, h) / BEST_H) / Math.log(WINDOW_H / BEST_H));

const tierFor = (h) => h == null ? 'unranked'
  : h < 4        ? 'fast'
  : h < 24       ? 'same-day'
  : h < WINDOW_H ? 'slow'
  : 'missed';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method not allowed' });
  }
  const auth     = req.headers.authorization || '';
  const adminKey = process.env.ADMIN_KEY || process.env.ADMIN_SECRET || globalThis.crypto.randomUUID();
  if (auth !== `Bearer ${adminKey}`) return res.status(401).json({ error: 'unauthorized' });

  let benchRows;
  try {
    const { rows } = await readBench();
    benchRows = rows.filter(r => r.status === 'bench' && r.email);
  } catch (err) {
    return res.status(502).json({ error: 'bench read failed: ' + err.message });
  }

  const now = Date.now();
  const pingsByEmail = new Map();
  try {
    const r = await client().spreadsheets.values.get({
      spreadsheetId: process.env.SHEETS_SPREADSHEET_ID,
      range: 'Availability Pings!A:J',
    });
    for (const row of (r.data.values || []).slice(1)) {
      const email  = String(row[2] || '').trim().toLowerCase();
      const sentAt = Date.parse(String(row[0] || '').trim());
      if (!email || !Number.isFinite(sentAt)) continue;
      const respRaw     = Date.parse(String(row[6] || '').trim());
      const respondedAt = Number.isFinite(respRaw) ? respRaw : null;
      if (!pingsByEmail.has(email)) pingsByEmail.set(email, []);
      pingsByEmail.get(email).push({ sentAt, respondedAt });
    }
  } catch { /* no pings tab yet: everyone lands unranked */ }

  const members = benchRows.map((r) => {
    const email = r.email.toLowerCase();
    const pings = (pingsByEmail.get(email) || []).sort((a, b) => b.sentAt - a.sentAt);

    const closed = [];
    let open = 0;
    for (const p of pings) {
      if (p.respondedAt) {
        const raw = Math.max(0, (p.respondedAt - p.sentAt) / HOUR);
        // late replies still count as replies, but speed caps at WINDOW
        closed.push({ sentAt: p.sentAt, hours: Math.min(raw, WINDOW_H), rawHours: raw, answered: true, at: p.respondedAt });
      } else if ((now - p.sentAt) / HOUR > WINDOW_H) {
        closed.push({ sentAt: p.sentAt, hours: WINDOW_H, answered: false });
      } else {
        open++;
      }
    }

    const answeredAll = closed.filter(c => c.answered);
    const recent      = closed.slice(0, MAX_PINGS);
    const typical     = typicalLatency(recent.map(c => c.hours));
    // exact (un-floored) latency, only used to break ties
    const exact       = recent.length ? recent.reduce((a, c, i) => a + c.hours * Math.pow(DECAY, i), 0) : null;
    const lastReply   = answeredAll.length ? Math.max(...answeredAll.map(c => c.at)) : 0;
    const daysSince   = lastReply ? (now - lastReply) / DAY : null;

    const parts = closed.length ? {
      speed:   speedScore(typical),
      rate:    (answeredAll.length + 1) / (closed.length + 2),
      volume:  clamp01(answeredAll.length / VOLUME_FULL),
      recency: daysSince == null ? 0 : clamp01(1 - daysSince / RECENCY_DAYS),
    } : null;
    const score = parts
      ? Math.round(parts.speed * W.speed + parts.rate * W.rate + parts.volume * W.volume + parts.recency * W.recency)
      : null;

    const discs = String(r.disciplines || '').split(/[,;\/]+/).map(s => s.trim()).filter(Boolean);
    return {
      name:           r.name || '',
      email:          r.email || '',
      discipline:     discs[0] || '',
      availability:   r.availability || '',
      rateTier:       r.hourlyRate >= 400 ? '$$$$' : r.hourlyRate >= 250 ? '$$$' : r.hourlyRate >= 150 ? '$$' : r.hourlyRate > 0 ? '$' : '',
      hourlyRate:     r.hourlyRate || 0,
      score,
      parts:          parts && {
        speed:   Math.round(parts.speed * W.speed),
        rate:    Math.round(parts.rate * W.rate),
        volume:  Math.round(parts.volume * W.volume),
        recency: Math.round(parts.recency * W.recency),
      },
      typicalHours:   typical == null ? null : Math.round(typical * 100) / 100,
      tier:           tierFor(typical),
      pingsClosed:    closed.length,
      pingsAnswered:  answeredAll.length,
      pingsOpen:      open,
      replyRate:      closed.length ? Math.round(answeredAll.length / closed.length * 100) : null,
      lastReplyAt:    lastReply ? new Date(lastReply).toISOString() : '',
      daysSinceReply: daysSince == null ? null : Math.floor(daysSince),
      history:        recent.map(c => ({
        sentAt: new Date(c.sentAt).toISOString(),
        hours:  c.answered ? Math.round(c.rawHours * 100) / 100 : null,
      })),
      lastUpdated:    r.lastUpdated || '',
      _exact:         exact,
    };
  });

  members.sort((a, b) => {
    const ar = a.score != null, br = b.score != null;
    if (ar !== br) return ar ? -1 : 1;
    if (ar) {
      if (a.score !== b.score)               return b.score - a.score;
      if (a._exact !== b._exact)             return a._exact - b._exact;
      if (a.lastReplyAt !== b.lastReplyAt)   return a.lastReplyAt < b.lastReplyAt ? 1 : -1;
    }
    return a.name.localeCompare(b.name);
  });

  let rank = 0;
  for (const m of members) { m.rank = m.score != null ? ++rank : null; delete m._exact; }

  return res.status(200).json({
    ok: true,
    weights: W,
    windowHours: WINDOW_H,
    method: 'speed 40 (typical reply time, recent pings weighted) + rate 25 (how often) + volume 15 (how many replies) + recency 20 (time since last reply)',
    ranked: rank,
    members,
  });
}
