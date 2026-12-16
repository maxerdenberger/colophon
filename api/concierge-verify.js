// /api/concierge-verify?session_id=cs_...
//
// Confirms with Stripe that a concierge checkout session was actually
// paid before the brief form opens. Returns only { paid }: no customer
// details leave this endpoint.
import Stripe from 'stripe';

const stripe = new Stripe(process.env.STRIPE_SECRET_KEY);

export default async function handler(req, res) {
  if (req.method !== 'GET') {
    res.setHeader('Allow', 'GET');
    return res.status(405).json({ error: 'method not allowed' });
  }
  const id = String((req.query && req.query.session_id) || '');
  if (!/^cs_(live|test)_[A-Za-z0-9]+$/.test(id)) {
    return res.status(200).json({ paid: false });
  }
  try {
    const s = await stripe.checkout.sessions.retrieve(id);
    const paid = s.payment_status === 'paid' && s.metadata && s.metadata.product === 'concierge';
    return res.status(200).json({ paid: !!paid });
  } catch (err) {
    return res.status(200).json({ paid: false });
  }
}
