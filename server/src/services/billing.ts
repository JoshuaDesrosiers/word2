import type Stripe from 'stripe';
import type { Ctx } from '../ctx.js';

/** The Stripe customer for a user; created on first use. */
export async function ensureCustomer(c: Pick<Ctx, 'db'>, stripe: Stripe, userId: string): Promise<string> {
  const u = await c.db.query<{ stripe_customer_id: string | null; email: string | null; name: string }>('SELECT stripe_customer_id, email::text AS email, name FROM users WHERE id = $1', [userId]);
  if (u.rows[0]?.stripe_customer_id) return u.rows[0].stripe_customer_id;
  const cust = await stripe.customers.create({ email: u.rows[0]?.email ?? undefined, name: u.rows[0]?.name, metadata: { userId } });
  const r = await c.db.query<{ stripe_customer_id: string }>('UPDATE users SET stripe_customer_id = COALESCE(stripe_customer_id, $2) WHERE id = $1 RETURNING stripe_customer_id', [userId, cust.id]);
  return r.rows[0].stripe_customer_id;
}

export interface CheckoutRequest {
  userId: string;
  kind: 'patron' | 'boost' | 'ad_budget';
  targetId: string | null;
  amountCents: number;
  productName: string;
  meta: Record<string, unknown>;
  successTag: string;
}

/**
 * One Checkout session. Amounts are always server-computed. A pending `payments` row is written first so the webhook
 * can find it by session id; the metadata also carries the payment id.
 */
export async function createCheckout(c: Ctx, o: CheckoutRequest): Promise<{ url: string }> {
  const stripe = c.stripe(); // 503 payments_unconfigured when there is no key
  const customer = await ensureCustomer(c, stripe, o.userId);
  const pay = await c.db.query<{ id: string }>(
    `INSERT INTO payments (user_id, kind, target_id, amount_cents, meta) VALUES ($1, $2::payment_kind, $3, $4, $5::jsonb) RETURNING id`,
    [o.userId, o.kind, o.targetId, o.amountCents, JSON.stringify(o.meta)]);
  const paymentId = pay.rows[0].id;
  const metadata = { paymentId, userId: o.userId, kind: o.kind, ...Object.fromEntries(Object.entries(o.meta).map(([k, v]) => [k, String(v)])) };
  const origin = c.config.PUBLIC_ORIGIN;
  try {
    const session = await stripe.checkout.sessions.create({
      mode: o.kind === 'patron' ? 'subscription' : 'payment',
      customer,
      client_reference_id: paymentId,
      line_items: [{
        quantity: 1,
        price_data: {
          currency: 'usd', unit_amount: o.amountCents, product_data: { name: o.productName },
          ...(o.kind === 'patron' ? { recurring: { interval: 'month' as const } } : {}),
        },
      }],
      metadata,
      ...(o.kind === 'patron' ? { subscription_data: { metadata } } : { payment_intent_data: { metadata } }),
      success_url: `${origin}/?paid=${o.successTag}`,
      cancel_url: `${origin}/?paid=cancel`,
    });
    await c.db.query('UPDATE payments SET stripe_session_id = $2 WHERE id = $1', [paymentId, session.id]);
    if (!session.url) throw new Error('Stripe returned no checkout url');
    return { url: session.url };
  } catch (err) {
    await c.db.query(`UPDATE payments SET status = 'canceled' WHERE id = $1`, [paymentId]).catch(() => {});
    throw err;
  }
}
