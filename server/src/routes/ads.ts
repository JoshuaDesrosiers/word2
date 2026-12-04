import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import type { Ctx } from '../ctx.js';
import { needViewer, viewerId } from '../ctx.js';
import { LIMITS, PRICES } from '../domain/limits.js';
import { cleanText, normTag } from '../domain/text.js';
import { E } from '../plugins/errors.js';
import { idParam, iso, parse, uuid } from '../lib/http.js';
import { createCheckout } from '../services/billing.js';
import { assertOwnUpload } from '../services/storage.js';

interface CampaignRow {
  id: string; kind: string; title: string; body: string; cta: string; url: string; video_url: string | null; tags: string[];
  budget_cents: number; spent_cents: number; cpm_cents: number; status: string; review_note: string | null;
  starts_at: Date | null; ends_at: Date | null; impressions: number; clicks: number; created_at: Date;
}
const COLS = `k.id, k.kind::text AS kind, k.title, k.body, k.cta, k.url, k.video_url, k.tags::text[] AS tags, k.budget_cents, k.spent_cents, k.cpm_cents,
  k.status::text AS status, k.review_note, k.starts_at, k.ends_at, k.impressions, k.clicks, k.created_at`;
export const campaignOut = (r: CampaignRow) => ({
  id: r.id, kind: r.kind, title: r.title, body: r.body, cta: r.cta, url: r.url, videoUrl: r.video_url, tags: r.tags,
  budgetCents: r.budget_cents, spentCents: r.spent_cents, cpmCents: r.cpm_cents, status: r.status, reviewNote: r.review_note,
  startsAt: iso(r.starts_at), endsAt: iso(r.ends_at), impressions: r.impressions, clicks: r.clicks,
  ctr: r.impressions > 0 ? Math.round((r.clicks / r.impressions) * 10_000) / 10_000 : 0, createdAt: iso(r.created_at),
});

const httpsUrl = z.string().url().max(500).refine((u) => u.startsWith('https://'), 'Links must start with https://');
const campaignBody = z.object({
  kind: z.enum(['text', 'video']), title: z.string().min(2).max(200), body: z.string().max(2000).default(''), cta: z.string().min(2).max(100),
  url: httpsUrl, videoUrl: z.string().url().max(1500).nullable().optional(), tags: z.array(z.string().max(80)).max(30).default([]),
  budgetCents: z.number().int().min(PRICES.adBudgetMinCents).max(PRICES.adBudgetMaxCents),
  startsAt: z.string().datetime().nullable().optional(), endsAt: z.string().datetime().nullable().optional(),
});

export default function adRoutes(app: FastifyInstance, c: Ctx): void {
  const { required, optional } = c.guards;

  async function gate() {
    if (!(await c.flags.get()).features.ads) throw E.forbidden('Advertising is resting for now.');
  }
  async function advertiserOf(userId: string): Promise<string> {
    const a = await c.db.query<{ id: string }>('SELECT id FROM advertisers WHERE owner_id = $1 ORDER BY created_at LIMIT 1', [userId]);
    if (!a.rows[0]) throw E.conflict('Create your advertiser profile first.');
    return a.rows[0].id;
  }
  async function ownCampaign(userId: string, id: string): Promise<CampaignRow> {
    const r = await c.db.query<CampaignRow>(`SELECT ${COLS} FROM ad_campaigns k JOIN advertisers a ON a.id = k.advertiser_id WHERE k.id = $1 AND a.owner_id = $2`, [id, userId]);
    if (!r.rows[0]) throw E.notFound('That campaign is not here.');
    return r.rows[0];
  }

  app.get('/v1/ads/me', { preHandler: [required] }, async (req) => {
    const r = await c.db.query('SELECT id, name, website, contact_email::text AS "contactEmail", verified FROM advertisers WHERE owner_id = $1 ORDER BY created_at LIMIT 1', [needViewer(req).id]);
    return { advertiser: r.rows[0] ?? null };
  });

  app.put('/v1/ads/me', { preHandler: [required] }, async (req) => {
    await gate();
    const v = needViewer(req);
    const b = parse(z.object({ name: z.string().min(2).max(200), website: httpsUrl.nullable().optional(), contactEmail: z.string().email().max(200).nullable().optional() }), req.body);
    const name = cleanText(b.name).trim();
    if (name.length < 2 || name.length > 60) throw E.invalid('A name runs 2 to 60 characters.');
    const ex = await c.db.query<{ id: string }>('SELECT id FROM advertisers WHERE owner_id = $1 ORDER BY created_at LIMIT 1', [v.id]);
    const r = ex.rows[0]
      ? await c.db.query('UPDATE advertisers SET name = $2, website = $3, contact_email = $4 WHERE id = $1 RETURNING id, name, website, contact_email::text AS "contactEmail", verified', [ex.rows[0].id, name, b.website ?? null, b.contactEmail ?? null])
      : await c.db.query('INSERT INTO advertisers (owner_id, name, website, contact_email) VALUES ($1, $2, $3, $4) RETURNING id, name, website, contact_email::text AS "contactEmail", verified', [v.id, name, b.website ?? null, b.contactEmail ?? null]);
    return { advertiser: r.rows[0] };
  });

  app.get('/v1/ads/campaigns', { preHandler: [required] }, async (req) => {
    const r = await c.db.query<CampaignRow>(`SELECT ${COLS} FROM ad_campaigns k JOIN advertisers a ON a.id = k.advertiser_id WHERE a.owner_id = $1 ORDER BY k.created_at DESC LIMIT 200`, [needViewer(req).id]);
    return { items: r.rows.map(campaignOut) };
  });

  function checkWindow(s?: string | null, e?: string | null) {
    if (s && e && new Date(e) <= new Date(s)) throw E.invalid('The end date must be after the start.');
  }
  function prepare(v: { firebaseUid: string }, b: z.infer<typeof campaignBody>) {
    const tags = [...new Set(b.tags.map(normTag).filter(Boolean))].slice(0, LIMITS.tagsMax);
    let video: string | null = null;
    if (b.kind === 'video') {
      if (!b.videoUrl) throw E.invalid('A video campaign needs a video.');
      video = assertOwnUpload(c.config, b.videoUrl, v.firebaseUid, 'ads');
    }
    const title = cleanText(b.title).trim(), body = cleanText(b.body).trim(), cta = cleanText(b.cta).trim();
    if (title.length < 2 || title.length > 80) throw E.invalid('A title runs 2 to 80 characters.');
    if (body.length > 600) throw E.invalid('Copy runs up to 600 characters.');
    if (cta.length < 2 || cta.length > 30) throw E.invalid('The button text runs 2 to 30 characters.');
    checkWindow(b.startsAt, b.endsAt);
    return { tags, video, title, body, cta };
  }

  app.post('/v1/ads/campaigns', { preHandler: [required] }, async (req, reply) => {
    await gate();
    const v = needViewer(req);
    const b = parse(campaignBody, req.body);
    const advertiser = await advertiserOf(v.id);
    const p = prepare(v, b);
    const r = await c.db.query<{ id: string }>(
      `INSERT INTO ad_campaigns (advertiser_id, kind, title, body, cta, url, video_url, tags, budget_cents, cpm_cents, starts_at, ends_at)
       VALUES ($1, $2::ad_kind, $3, $4, $5, $6, $7, $8::citext[], $9, $10, $11, $12) RETURNING id`,
      [advertiser, b.kind, p.title, p.body, p.cta, b.url, p.video, p.tags, b.budgetCents, PRICES.cpmCents[b.kind], b.startsAt ?? null, b.endsAt ?? null]);
    void reply.code(201);
    return campaignOut(await ownCampaign(v.id, r.rows[0].id));
  });

  app.patch('/v1/ads/campaigns/:id', { preHandler: [required] }, async (req) => {
    await gate();
    const v = needViewer(req);
    const id = parse(idParam, req.params).id;
    const cur = await ownCampaign(v.id, id);
    if (!['draft', 'rejected'].includes(cur.status)) throw E.conflict('Only a draft or a rejected campaign can be edited.');
    const b = parse(campaignBody.partial(), req.body);
    const merged = parse(campaignBody, {
      kind: b.kind ?? cur.kind, title: b.title ?? cur.title, body: b.body ?? cur.body, cta: b.cta ?? cur.cta, url: b.url ?? cur.url,
      videoUrl: b.videoUrl === undefined ? cur.video_url : b.videoUrl, tags: b.tags ?? cur.tags, budgetCents: b.budgetCents ?? cur.budget_cents,
      startsAt: b.startsAt === undefined ? iso(cur.starts_at) : b.startsAt, endsAt: b.endsAt === undefined ? iso(cur.ends_at) : b.endsAt,
    });
    const p = prepare(v, merged);
    const video = p.video;
    await c.db.query(
      `UPDATE ad_campaigns SET kind = $2::ad_kind, title = $3, body = $4, cta = $5, url = $6, video_url = $7, tags = $8::citext[], budget_cents = $9,
              cpm_cents = $10, starts_at = $11, ends_at = $12, status = 'draft', review_note = NULL WHERE id = $1`,
      [id, merged.kind, p.title, p.body, p.cta, merged.url, video, p.tags, merged.budgetCents, PRICES.cpmCents[merged.kind], merged.startsAt ?? null, merged.endsAt ?? null]);
    return campaignOut(await ownCampaign(v.id, id));
  });

  app.post('/v1/ads/campaigns/:id/checkout', { preHandler: [required] }, async (req) => {
    await gate();
    const v = needViewer(req);
    const id = parse(idParam, req.params).id;
    const b = parse(z.object({ amountCents: z.number().int().min(PRICES.adBudgetMinCents).max(PRICES.adBudgetMaxCents).optional() }), req.body);
    c.stripe();
    const k = await ownCampaign(v.id, id);
    let amount: number, topup: boolean;
    if (['draft', 'rejected', 'pending_payment'].includes(k.status)) { amount = k.budget_cents; topup = false; }
    else if (['approved', 'active', 'paused', 'exhausted'].includes(k.status)) {
      if (!b.amountCents) throw E.invalid('Say how much to add.');
      amount = b.amountCents; topup = true;
    } else throw E.conflict('This campaign cannot take payment right now.');
    const out = await createCheckout(c, { userId: v.id, kind: 'ad_budget', targetId: id, amountCents: amount, productName: `word² ad · ${k.title}`.slice(0, 120), meta: { topup }, successTag: 'ad' });
    if (!topup) await c.db.query(`UPDATE ad_campaigns SET status = 'pending_payment' WHERE id = $1 AND status IN ('draft','rejected','pending_payment')`, [id]);
    return out;
  });

  for (const [path, from, to] of [['pause', 'active', 'paused'], ['resume', 'paused', 'active']] as const) {
    app.post(`/v1/ads/campaigns/:id/${path}`, { preHandler: [required] }, async (req) => {
      const v = needViewer(req);
      const id = parse(idParam, req.params).id;
      await ownCampaign(v.id, id);
      const r = await c.db.query(`UPDATE ad_campaigns SET status = $2::ad_status WHERE id = $1 AND status = $3::ad_status`, [id, to, from]);
      if (!r.rowCount) throw E.conflict(`Only a ${from} campaign can be ${to === 'paused' ? 'paused' : 'resumed'}.`);
      return campaignOut(await ownCampaign(v.id, id));
    });
  }

  app.get('/v1/ads/campaigns/:id/stats', { preHandler: [required] }, async (req) => {
    const v = needViewer(req);
    const k = await ownCampaign(v.id, parse(idParam, req.params).id);
    const r = await c.db.query<{ day: string; impressions: number; clicks: number }>(
      `SELECT d::date::text AS day,
              (SELECT count(*)::int FROM ad_events e WHERE e.campaign_id = $1 AND e.kind = 'impression' AND e.created_at >= d AND e.created_at < d + interval '1 day') AS impressions,
              (SELECT count(*)::int FROM ad_events e WHERE e.campaign_id = $1 AND e.kind = 'click' AND e.created_at >= d AND e.created_at < d + interval '1 day') AS clicks
         FROM generate_series(date_trunc('day', now()) - interval '29 days', date_trunc('day', now()), interval '1 day') d ORDER BY d`, [k.id]);
    return {
      campaign: campaignOut(k),
      days: r.rows.map((d) => ({ day: d.day, impressions: d.impressions, clicks: d.clicks, spendCents: Math.round((d.impressions * k.cpm_cents) / 1000) })),
    };
  });

  /** Impressions are logged when an ad is served. This takes clicks and hides from the client. */
  app.post('/v1/ads/events', { preHandler: [optional] }, async (req) => {
    const vid = viewerId(req);
    const items = parse(z.array(z.object({ campaignId: uuid, kind: z.enum(['click', 'hide']) })).min(1).max(20), req.body);
    let n = 0;
    for (const e of items) {
      const ok = await c.db.query(`SELECT 1 FROM ad_campaigns WHERE id = $1 AND status IN ('active','exhausted','paused')`, [e.campaignId]);
      if (!ok.rowCount) continue;
      await c.db.query('INSERT INTO ad_events (campaign_id, user_id, kind) VALUES ($1, $2, $3::ad_event_kind)', [e.campaignId, vid, e.kind]);
      if (e.kind === 'click') await c.db.query('UPDATE ad_campaigns SET clicks = clicks + 1 WHERE id = $1', [e.campaignId]);
      n++;
    }
    return { recorded: n };
  });
}

