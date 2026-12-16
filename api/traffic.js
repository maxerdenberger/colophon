// GET /api/traffic?days=30   (admin)
//
// Rolls up the Traffic tab for the admin panel: views and visitors for
// today / 7 days / the window, a daily series, top pages, top referrers,
// countries, devices, and the funnel events.
import { readTraffic } from './_utils/sheets.js';

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method not allowed' });
  }
  const auth = req.headers.authorization || '';
  const adminKey = process.env.ADMIN_KEY || process.env.ADMIN_SECRET || globalThis.crypto.randomUUID();
  if (auth !== `Bearer ${adminKey}`) return res.status(401).json({ error: 'unauthorized' });

  const days = Math.max(1, Math.min(90, parseInt(req.query.days, 10) || 30));
  const now = Date.now();
  const since = now - days * 86400_000;
  // Pacific day boundaries, since that's where the operator is.
  const dayKey = (ms) => new Date(ms).toLocaleDateString('en-CA', { timeZone: 'America/Los_Angeles' });
  const today = dayKey(now);
  const weekAgo = now - 7 * 86400_000;

  let rows;
  try { rows = await readTraffic(); }
  catch (e) { return res.status(500).json({ error: e.message || 'read failed' }); }

  const views = { today: 0, week: 0, window: 0 };
  const sess = { today: new Set(), week: new Set(), window: new Set() };
  const daily = {};
  const pages = {}, refs = {}, countries = {}, devices = {}, events = {};
  const eventSessions = {};

  for (const r of rows) {
    const [ts, ev, path, ref, source, country, device, sid] = r;
    const t = Date.parse(ts);
    if (!t || t < since) continue;
    const isToday = dayKey(t) === today;
    const inWeek = t >= weekAgo;
    if (ev === 'view') {
      views.window++; if (inWeek) views.week++; if (isToday) views.today++;
      if (sid) { sess.window.add(sid); if (inWeek) sess.week.add(sid); if (isToday) sess.today.add(sid); }
      const d = dayKey(t);
      daily[d] = daily[d] || { views: 0, visitors: new Set() };
      daily[d].views++; if (sid) daily[d].visitors.add(sid);
      pages[path || '/'] = (pages[path || '/'] || 0) + 1;
      const src = ref || source;
      if (src) refs[src] = (refs[src] || 0) + 1;
      if (country) countries[country] = (countries[country] || 0) + 1;
      if (device) devices[device] = (devices[device] || 0) + 1;
    } else {
      events[ev] = (events[ev] || 0) + 1;
      eventSessions[ev] = eventSessions[ev] || new Set();
      if (sid) eventSessions[ev].add(sid);
    }
  }

  const top = (o, n) => Object.entries(o).sort((a, b) => b[1] - a[1]).slice(0, n).map(([k, v]) => ({ key: k, count: v }));
  const series = [];
  for (let i = Math.min(days, 30) - 1; i >= 0; i--) {
    const d = dayKey(now - i * 86400_000);
    series.push({ day: d, views: daily[d] ? daily[d].views : 0, visitors: daily[d] ? daily[d].visitors.size : 0 });
  }
  const visitors = sess.window.size;
  const funnel = Object.fromEntries(Object.entries(eventSessions).map(([k, s]) => [k, s.size]));

  return res.status(200).json({
    days,
    views,
    visitors: { today: sess.today.size, week: sess.week.size, window: visitors },
    series,
    pages: top(pages, 10),
    referrers: top(refs, 10),
    countries: top(countries, 8),
    devices: top(devices, 3),
    events,
    funnel,
    conversion: visitors ? Math.round(((funnel.checkout || 0) / visitors) * 1000) / 10 : 0,
    since: new Date(since).toISOString(),
  });
}
