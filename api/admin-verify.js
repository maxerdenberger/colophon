// /api/admin-verify
//
// The admin sign-in check. The key lives only in Vercel env (ADMIN_KEY,
// or legacy ADMIN_SECRET), never in the page. POST with
// Authorization: Bearer <key>; 200 if it matches, 401 if not.
// If no key is configured on Vercel, every admin endpoint is locked and
// this says so, so the login screen can show what to fix.

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    return res.status(405).json({ error: 'method not allowed' });
  }
  const key = process.env.ADMIN_KEY || process.env.ADMIN_SECRET || '';
  if (!key) {
    return res.status(503).json({ error: 'ADMIN_KEY is not set on Vercel, so admin is locked. Add it under Project Settings, Environment Variables, then redeploy.' });
  }
  const auth = req.headers.authorization || '';
  if (auth !== `Bearer ${key}`) {
    // small fixed delay to slow down guessing
    await new Promise((r) => setTimeout(r, 400));
    return res.status(401).json({ error: 'wrong key' });
  }
  return res.status(200).json({ ok: true });
}
