import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer } from '../ctx.js';
import { PRICES } from '../domain/limits.js';
import { E } from '../plugins/errors.js';
import { parse, slugParam } from '../lib/http.js';
import { createCheckout, ensureCustomer } from '../services/billing.js';

export default function paymentRoutes(app: FastifyInstance, c: Ctx): void {
  const { required } = c.guards;

  app.post('/v1/billing/patron/checkout', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    c.stripe(); // fail early with 503 when unconfigured
    const cur = await c.db.query<{ patron: boolean }>('SELECT COALESCE(patron_until > now(), false) AS patron FROM users WHERE id = $1', [v.id]);
    if (cur.rows[0]?.patron) throw E.conflict('You are already a Patron. Thank you.');
    return createCheckout(c, { userId: v.id, kind: 'patron', targetId: null, amountCents: PRICES.patronMonthlyCents, productName: 'word² Patron', meta: {}, successTag: 'patron' });
  });

  app.post('/v1/billing/portal', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const stripe = c.stripe();
    const u = await c.db.query<{ stripe_customer_id: string | null }>('SELECT stripe_customer_id FROM users WHERE id = $1', [v.id]);
    if (!u.rows[0]?.stripe_customer_id) throw E.conflict('There is no billing to manage yet.');
    const s = await stripe.billingPortal.sessions.create({ customer: await ensureCustomer(c, stripe, v.id), return_url: `${c.config.PUBLIC_ORIGIN}/` });
    return { url: s.url };
  });

  app.post('/v1/posts/:slug/boost/checkout', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const { slug } = parse(slugParam, req.params);
    const { days } = parse(z.object({ days: z.union([z.literal(1), z.literal(3), z.literal(7)]) }), req.body);
    if (!(await c.flags.get()).features.boosts) throw E.forbidden('Boosts are resting for now.');
    c.stripe();
    const p = await c.db.query<{ id: string; author_id: string; status: string }>('SELECT id, author_id, status::text AS status FROM posts WHERE slug = $1 AND deleted_at IS NULL', [slug]);
    if (!p.rows[0]) throw E.notFound('That piece is not here.');
    if (p.rows[0].author_id !== v.id) throw E.forbidden('You can boost your own pieces.');
    if (p.rows[0].status !== 'published') throw E.conflict('Only a published piece can be boosted.');
    return createCheckout(c, {
      userId: v.id, kind: 'boost', targetId: p.rows[0].id, amountCents: PRICES.boost[days], productName: `word² boost · ${days} day${days > 1 ? 's' : ''}`,
      meta: { days }, successTag: 'boost',
    });
  });
}
