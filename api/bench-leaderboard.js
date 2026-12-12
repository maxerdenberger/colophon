// /api/bench-leaderboard
//
// Bench ranked by how people behave when pinged. Scoring lives in
// _utils/reliability.js (speed 40, rate 25, volume 15, recency 20).
// Never-pinged members are unranked and listed last.
//
// GET /api/bench-leaderboard

import { readBench } from './_utils/sheets-v2.js';
import { readPings, statsFor, WEIGHTS, WINDOW_H } from './_utils/reliability.js';
import { isAdmin } from './_utils/auth.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method not allowed' });
  }
  if (!isAdmin(req)) return res.status(401).json({ error: 'unauthorized' });

  let benchRows;
  try {
    const { rows } = await readBench();
    benchRows = rows.filter((r) => r.status === 'bench' && r.email);
  } catch (err) {
    return res.status(502).json({ error: 'bench read failed: ' + err.message });
  }

  const pings = await readPings();
  const now = Date.now();
  const members = benchRows.map((r) => {
    const discs = String(r.disciplines || '').split(/[,;\/]+/).map((s) => s.trim()).filter(Boolean);
    return {
      name:         r.name || '',
      email:        r.email || '',
      discipline:   discs[0] || '',
      availability: r.availability || '',
      rateTier:     r.hourlyRate >= 400 ? '$$$$' : r.hourlyRate >= 250 ? '$$$' : r.hourlyRate >= 150 ? '$$' : r.hourlyRate > 0 ? '$' : '',
      hourlyRate:   r.hourlyRate || 0,
      lastUpdated:  r.lastUpdated || '',
      ...statsFor(pings.get(r.email.toLowerCase()), now),
    };
  });

  members.sort((a, b) => {
    const ar = a.score != null, br = b.score != null;
    if (ar !== br) return ar ? -1 : 1;
    if (ar) {
      if (a.score !== b.score)             return b.score - a.score;
      if (a._exact !== b._exact)           return a._exact - b._exact;
      if (a.lastReplyAt !== b.lastReplyAt) return a.lastReplyAt < b.lastReplyAt ? 1 : -1;
    }
    return a.name.localeCompare(b.name);
  });
  let rank = 0;
  for (const m of members) { m.rank = m.score != null ? ++rank : null; delete m._exact; }

  return res.status(200).json({ ok: true, weights: WEIGHTS, windowHours: WINDOW_H, ranked: rank, members });
}
