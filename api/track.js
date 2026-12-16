// POST /api/track
//
// Records one page view or event for the admin traffic panel. Public and
// fire-and-forget (the browser sends it with sendBeacon). Stores no names,
// emails or IP addresses.
//
// Body: { e: 'view' | 'checkout' | 'apply' | 'concierge' | 'brief',
//         p: '/path', r: document.referrer, s: 'session id', u: 'utm_source' }
import { appendTraffic } from './_utils/sheets.js';

const EVENTS = new Set(['view', 'checkout', 'apply', 'concierge', 'brief']);
const BOT = /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|lighthouse|monitor|curl|wget|python|node-fetch|go-http/i;

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).end();
  }
  const ua = String(req.headers['user-agent'] || '');
  if (!ua || BOT.test(ua)) return res.status(204).end();

  let b = req.body;
  if (typeof b === 'string') { try { b = JSON.parse(b); } catch { b = {}; } }
  b = b || {};
  const ev = EVENTS.has(b.e) ? b.e : 'view';
  const path = String(b.p || '/').split('?')[0].slice(0, 120);
  if (path.startsWith('/admin')) return res.status(204).end();

  let refHost = '';
  try {
    const h = new URL(String(b.r || '')).hostname.replace(/^www\./, '');
    if (h && !/colophon\.contact$/.test(h)) refHost = h;
  } catch {}
  const source = String(b.u || '').slice(0, 60);
  const country = String(req.headers['x-vercel-ip-country'] || '');
  const device = /mobile|iphone|android/i.test(ua) ? 'mobile' : 'desktop';
  const session = String(b.s || '').replace(/[^a-z0-9]/gi, '').slice(0, 16);

  try {
    await appendTraffic([[new Date().toISOString(), ev, path, refHost, source, country, device, session]]);
  } catch (e) {
    // Tracking never breaks the page.
  }
  return res.status(204).end();
}
