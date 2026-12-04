---
inclusion: always
---

# Security, privacy and abuse

- **Never commit secrets.** Stripe keys, DB passwords and service-account JSON live in Secret Manager and reach
  Cloud Run as env vars. The Firebase *web* config (apiKey etc.) is public by design and may be committed.
- Verify every Firebase ID token with `firebase-admin` (`checkRevoked: true` for admin routes). Never trust a uid,
  role or patron flag sent by the client.
- **Roles**: `user` < `moderator` < `admin`. Moderators: reports, hide/restore posts, restrict users up to 30 days,
  review ads. Admins: everything, including maintenance, flags, roles, bans, refunds. The role lives in
  `users.role` (source of truth) and is mirrored to a Firebase custom claim for the console UI only.
- **Audit**: every admin/moderator write inserts into `audit_log` in the same transaction (actor, action, target,
  reason, meta, ip). No admin action without a `reason` string.
- **Privacy** is enforced in SQL with `can_see_post(viewer, post)`; no read path may skip it. Share-link SSR
  for a private post renders title-less "This piece is private" meta.
- **Blind games**: the API itself withholds earlier line texts; the client never receives them until finished.
- Notifications and Firestore docs never contain piece text or game lines.
- **Uploads** go to Firebase Storage under `users/{uid}/...` or `ads/{uid}/...`; storage rules enforce owner,
  content type (image/*, video/mp4|webm) and size (images 5 MB, video 40 MB). The API only accepts URLs from our
  bucket under the caller's own prefix.
- **Stripe webhook**: verify signature on the raw body, dedupe by event id in `stripe_events`, process in a
  transaction, respond 2xx quickly. Prices are computed server-side; never trust an amount from the client.
- Input limits: titles 80, bodies 60k chars, tags ≤ 10 × 30 chars, game line 320 chars / ≤ 45 words, bio 300.
  Strip control characters. Store text raw; the client renders with `textContent`, never `innerHTML`.
- CORS: allow `https://word2-social.web.app`, `https://word2-social.firebaseapp.com` and `http://localhost:*` in dev.
- Restricted / suspended / banned users get `403 restricted` on the relevant writes; banned users cannot sign in
  to the API at all (403 on session).
- Admin endpoints are additionally rate limited and require a fresh token (`auth_time` within 12 hours).
