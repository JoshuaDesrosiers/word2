import type { FastifyInstance } from 'fastify';
import type Stripe from 'stripe';
import type { Ctx } from '../ctx.js';
import type { Queryable } from '../db/types.js';
import { withTx } from '../db/tx.js';
import { PRICES } from '../domain/limits.js';
import { E } from '../plugins/errors.js';
import { addNotification } from '../services/notify.js';
import { pushCounts } from '../services/firestore.js';

// Stripe event objects are loosely typed on purpose: field names moved between API versions.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type O = Record<string, any>;
const idOf = (x: unknown): string | null => (typeof x === 'string' ? x : x && typeof x === 'object' && typeof (x as O).id === 'string' ? (x as O).id : null);

async function userByCustomer(q: Queryable, customer: string | null): Promise<string | null> {
  if (!customer) return null;
  return (await q.query<{ id: string }>('SELECT id FROM users WHERE stripe_customer_id = $1', [customer])).rows[0]?.id ?? null;
}

/** Apply one verified event. Runs inside the transaction that also records the event id. Returns users to nudge. */
export async function applyStripeEvent(q: Queryable, event: Stripe.Event, now: Date): Promise<string[]> {
  const o = event.data.object as unknown as O;
  const nudge: string[] = [];
  switch (event.type) {
    case 'checkout.session.completed': {
      const paymentId: string | null = o.metadata?.paymentId ?? o.client_reference_id ?? null;
      if (!paymentId || !(o.payment_status === 'paid' || o.payment_status === 'no_payment_required')) return nudge;
      const pay = await q.query<{ user_id: string; kind: string; target_id: string | null; meta: O }>(
        `UPDATE payments SET status = 'succeeded', stripe_payment_intent = COALESCE(stripe_payment_intent, $2), stripe_session_id = COALESCE(stripe_session_id, $3)
          WHERE id = $1 AND status <> 'succeeded' RETURNING user_id, kind::text AS kind, target_id, meta`, [paymentId, idOf(o.payment_intent), o.id ?? null]);
      const p = pay.rows[0];
      if (!p) return nudge; // already handled
      if (p.user_id && idOf(o.customer)) await q.query('UPDATE users SET stripe_customer_id = COALESCE(stripe_customer_id, $2) WHERE id = $1', [p.user_id, idOf(o.customer)]);
      if (p.kind === 'boost' && p.target_id) {
        const days = Number(p.meta?.days) || 1;
        const has = await q.query('SELECT 1 FROM post_boosts WHERE payment_id = $1', [paymentId]);
        if (!has.rowCount) {
          await q.query(
            `INSERT INTO post_boosts (post_id, source, weight, starts_at, ends_at, created_by, payment_id) VALUES ($1, 'paid', $2, $3, $3::timestamptz + make_interval(days => $4), $5, $6)`,
            [p.target_id, PRICES.boostWeight, now.toISOString(), days, p.user_id, paymentId]);
        }
        await addNotification(q, { userId: p.user_id, kind: 'system', postId: p.target_id, data: { kind: 'boost_started', days } });
        nudge.push(p.user_id);
      } else if (p.kind === 'ad_budget' && p.target_id) {
        const topup = p.meta?.topup === true || p.meta?.topup === 'true';
        const cents = Number((await q.query<{ amount_cents: number }>('SELECT amount_cents FROM payments WHERE id = $1', [paymentId])).rows[0]?.amount_cents ?? 0);
        await q.query(
          `UPDATE ad_campaigns SET budget_cents = CASE WHEN $2::boolean THEN budget_cents + $3 ELSE budget_cents END,
                  status = CASE WHEN status = 'pending_payment' THEN 'pending_review'::ad_status WHEN status = 'exhausted' AND $2::boolean THEN 'active'::ad_status ELSE status END
            WHERE id = $1`, [p.target_id, topup, cents]);
        await addNotification(q, { userId: p.user_id, kind: 'ad_review', data: { campaignId: p.target_id, stage: 'paid' } });
        nudge.push(p.user_id);
      }
      return nudge;
    }
    case 'customer.subscription.created':
    case 'customer.subscription.updated':
    case 'customer.subscription.deleted': {
      const userId: string | null = o.metadata?.userId ?? (await userByCustomer(q, idOf(o.customer)));
      if (!userId) return nudge;
      const end: number | null = o.current_period_end ?? o.items?.data?.[0]?.current_period_end ?? null;
      const status: string = event.type === 'customer.subscription.deleted' ? 'canceled' : o.status;
      const row = await q.query<{ stripe_subscription_id: string }>('SELECT stripe_subscription_id FROM subscriptions WHERE user_id = $1', [userId]);
      const stale = row.rows[0] && row.rows[0].stripe_subscription_id !== o.id && ['canceled', 'unpaid', 'incomplete_expired'].includes(status);
      if (stale) return nudge; // the end of an older subscription must not cancel a newer one
      await q.query(
        `INSERT INTO subscriptions (user_id, stripe_subscription_id, status, current_period_end, cancel_at_period_end)
         VALUES ($1, $2, $3, CASE WHEN $4::bigint IS NULL THEN NULL ELSE to_timestamp($4::bigint) END, $5)
         ON CONFLICT (user_id) DO UPDATE SET stripe_subscription_id = EXCLUDED.stripe_subscription_id, status = EXCLUDED.status,
                current_period_end = EXCLUDED.current_period_end, cancel_at_period_end = EXCLUDED.cancel_at_period_end, updated_at = now()`,
        [userId, o.id, status, end, !!o.cancel_at_period_end]);
      if (['active', 'trialing', 'past_due'].includes(status) && end) await q.query('UPDATE users SET patron_until = to_timestamp($2::bigint) WHERE id = $1', [userId, end]);
      else if (['canceled', 'unpaid', 'incomplete_expired'].includes(status)) await q.query('UPDATE users SET patron_until = LEAST(COALESCE(patron_until, now()), now()) WHERE id = $1', [userId]);
      return nudge;
    }
    case 'invoice.paid': {
      const userId = await userByCustomer(q, idOf(o.customer));
      if (userId && o.billing_reason === 'subscription_cycle') {
        await q.query(`INSERT INTO payments (user_id, kind, amount_cents, currency, status, stripe_payment_intent, meta) VALUES ($1, 'patron', $2, $3, 'succeeded', $4, $5::jsonb)`,
          [userId, o.amount_paid ?? 0, String(o.currency ?? 'usd').slice(0, 3), idOf(o.payment_intent), JSON.stringify({ invoice: o.id })]);
      }
      return nudge;
    }
    case 'invoice.payment_failed': {
      const userId = await userByCustomer(q, idOf(o.customer));
      if (userId) { await addNotification(q, { userId, kind: 'system', data: { kind: 'payment_failed' } }); nudge.push(userId); }
      return nudge;
    }
    case 'charge.refunded': {
      const pi = idOf(o.payment_intent);
      if (!pi || !o.refunded) return nudge; // partial refunds are handled by hand
      const r = await q.query<{ id: string; kind: string; target_id: string | null }>(
        `UPDATE payments SET status = 'refunded' WHERE stripe_payment_intent = $1 AND status = 'succeeded' RETURNING id, kind::text AS kind, target_id`, [pi]);
      for (const p of r.rows) {
        if (p.kind === 'boost') await q.query('UPDATE post_boosts SET canceled_at = now() WHERE payment_id = $1 AND canceled_at IS NULL', [p.id]);
        if (p.kind === 'ad_budget' && p.target_id) await q.query(`UPDATE ad_campaigns SET status = 'paused' WHERE id = $1 AND status IN ('active','approved')`, [p.target_id]);
      }
      return nudge;
    }
    default:
      return nudge;
  }
}

/** Raw-body webhook: signature verified, each event id processed once, all changes in one transaction. */
export default async function stripeWebhook(app: FastifyInstance, c: Ctx): Promise<void> {
  app.addContentTypeParser('application/json', { parseAs: 'buffer' }, (_req, body, done) => done(null, body));

  app.post('/stripe/webhook', async (req, reply) => {
    const secret = c.config.STRIPE_WEBHOOK_SECRET;
    if (!c.config.STRIPE_SECRET_KEY || !secret) throw E.unconfigured();
    const sig = req.headers['stripe-signature'];
    if (typeof sig !== 'string' || !Buffer.isBuffer(req.body)) throw E.invalid('Missing signature.');
    let event: Stripe.Event;
    try {
      event = c.stripe().webhooks.constructEvent(req.body, sig, secret);
    } catch {
      throw E.invalid('Signature not accepted.');
    }
    let nudge: string[] = [];
    let first = true;
    try {
      await withTx(c.db, async (q) => {
        const ins = await q.query(
          `INSERT INTO stripe_events (id, type) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET type = EXCLUDED.type WHERE stripe_events.processed_at IS NULL RETURNING id`, [event.id, event.type]);
        if (!ins.rowCount) { first = false; return; }
        nudge = await applyStripeEvent(q, event, c.now());
        await q.query('UPDATE stripe_events SET processed_at = now(), error = NULL WHERE id = $1', [event.id]);
      });
    } catch (err) {
      await c.db.query(
        `INSERT INTO stripe_events (id, type, error) VALUES ($1, $2, $3) ON CONFLICT (id) DO UPDATE SET error = EXCLUDED.error`, [event.id, event.type, String((err as Error).message).slice(0, 500)]).catch(() => {});
      throw err; // 500 so Stripe retries
    }
    if (first) await pushCounts(c, nudge);
    return reply.code(200).send({ received: true, duplicate: !first });
  });
}
