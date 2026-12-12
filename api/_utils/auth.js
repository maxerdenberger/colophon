// Admin auth. The key lives only in Vercel env (ADMIN_KEY, legacy
// ADMIN_SECRET). If neither is set, nothing is admin.
export const adminKey = () => process.env.ADMIN_KEY || process.env.ADMIN_SECRET || '';
export function isAdmin(req) {
  const k = adminKey();
  return !!k && (req.headers.authorization || '') === `Bearer ${k}`;
}
