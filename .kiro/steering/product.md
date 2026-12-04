---
inclusion: always
---

# word² — product

word² is a reading-first social app for **human writing**. Readers swipe a vertical feed of paged pieces
(turn pages sideways), like them, save them, and send them to friends. There are **no comments, no replies,
no DMs and no AI-written text**.

## Non-negotiable house rules (enforce them in the backend, not only the UI)
1. **Likes only.** No comment, reply or message endpoints. A "send" puts a piece in a friend's inbox, nothing else.
2. **Human writing only.** The API rejects a piece whose `typedRatio` (typed ÷ typed+pasted) is below 0.85,
   and rejects single pastes over 140 characters (the client reports them). Never add AI generation features.
3. **Illustrations and ad-free reading are for Patrons** (`users.patron_until > now()`).
4. **Private accounts**: only followers the writer approved can read their pieces. This must hold for every
   read path: feed, profile, search, dailies, stitches, share links, inbox, story-game posts.
5. **Ads are human-written, labelled `promoted`, never shown to Patrons**, never twice in a row, every 5–8 pieces.

## Features (all exist in the prototype `index.html` and must keep working, with the same look)
- **Feed** (grain / jolt): ranked by tag affinity, likes, freshness, follows, boosts. *Jolt* inverts taste for a session.
- **Pieces**: title, body with light marks (`**bold**`, `*italic*`, `* * *` divider, `---` page break), 1–10 free tags,
  colour (auto per reader / rolled / preset), optional illustration (Patron), optional soundtrack (Apple preview),
  optional keystroke replay ("watch it written").
- **Stitches**: a writer can leave a piece open; others sew the next piece onto it, and onto those, forming a tree.
  Readers read a thread in one card and switch branches. The author of a stitch can tie it off.
- **Dailies**: four daily constraints shared by everyone — prompt, word (must appear), letter (every sentence starts
  with it), number (exactly N words). Today page shows them; daily pieces also flow into the feed.
- **Story games**: two friends write one story a sentence each, async, inbox-style, fixed length, then post it as a
  co-authored piece. Designed to *not* become chat: one sentence per turn, chat-like lines refused, prose display,
  notifications never quote lines, optional blind mode.
- **Profiles** with pieces, works (series/collections), saved collections, liked; stories (24h) and highlights.
- **Inbox**: pieces friends sent you, games, follow requests.
- **Drafts** and a notes-style editor.
- **Settings**: reading prefs (theme, size, typeface, spacing, drop caps, justify, living colour, grain, motion),
  sound, read-aloud, Patron, private account, follow requests.
- **Share links**: every post `/p/{slug}`, profile `/u/{handle}`, work `/w/{slug}` is a public URL with
  Open Graph previews. Private content shows a "private" page, never the text.

## Business surfaces (new)
- **Ads portal** `/ads`: advertisers create text or video campaigns, target tags, set budget, pay with Stripe,
  wait for review, see impressions/clicks/spend.
- **Paid boosts**: a writer pays to boost their own piece for N days.
- **Patron** subscription via Stripe.
- **Devops / admin console** `/devops`: health, metrics, maintenance mode, read-only mode, feature flags, users
  (restrict for X time, suspend, ban, roles), posts (hide, remove, restore, boost), reports, ad review, dailies
  schedule, audit log.

## Tone of copy
Calm, literary, short. Small caps labels. No exclamation marks in system copy. No emoji in system copy except the
established glyphs: ✂ (stitch), ☀ (daily), ⚄ (game), ✒ (watch it written), ❧ ⁂ (ornaments), ✦ (patron), 🔒 (private).
