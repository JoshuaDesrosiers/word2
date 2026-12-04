/* word² · network layer for the reading app.
   The prototype's screens render synchronously from in-memory data (USERS, SEED, S.*). In production those
   structures are caches filled from the API; this file fills them, routes every write through /v1, and
   replaces the prototype's demo-only behaviour (fake partners, fake approvals, local-only saves).
   Loaded as a classic script after the app script, so it shares its globals. */
'use strict';
let W2 = null;            // window.W2 (api.js) once ready
let ME = null;            // signed-in reader's server row, or null
let FLAGS = { maintenance:{ mode:'off' }, features:{} };
const POSTMAP = new Map();          // slug -> post (also pushed into SEED, which the app treats as "all posts")
const DAILY_BY_DAY = {};            // 'dayNo:kind' -> { v, pos, def }
const DAILY_TODAY = {};             // kind -> { item, count, mine, top: [slug] }
const NETSTATE = { liked:new Map() };

/* ───────── normalising server DTOs into the prototype's shapes ───────── */
const isMe = u => !!(ME && u && (u.id === ME.id));
function putUser(u){
  if (!u) return null;
  if (isMe(u)) {
    Object.assign(S.me, { name:u.name, handle:u.handle, avatar:u.avatar || null });
    if (u.bio !== undefined) S.me.bio = u.bio || '';
    return 'me';
  }
  const cur = USERS[u.id] || (USERS[u.id] = { id:u.id, followers:0, following:0, bio:'' });
  Object.assign(cur, { id:u.id, name:u.name, handle:u.handle, avatar:u.avatar || null, patron:!!u.patron, private:!!u.private });
  if (u.bio !== undefined) cur.bio = u.bio || '';
  if (u.followers !== undefined) cur.followers = u.followers;
  if (u.following !== undefined) cur.following = u.following;
  if (u.posts !== undefined) cur.postCount = u.posts;
  if (u.followsYou !== undefined) cur.followsYou = !!u.followsYou;
  if (u.youFollow !== undefined) setFollowState(u.id, u.youFollow);
  return u.id;
}
function setFollowState(id, st){
  S.requested = S.requested || {};
  S.following = S.following.filter(x => x !== id);
  delete S.requested[id];
  if (st === 'active') S.following.push(id);
  else if (st === 'pending') S.requested[id] = Date.now();
}
const isoDay = iso => Math.floor(Date.parse(String(iso).slice(0, 10) + 'T00:00:00Z') / 864e5);
function putPost(d){
  if (!d || !d.slug) return null;
  let p = POSTMAP.get(d.slug);
  const fresh = !p;
  if (fresh) { p = { id:d.slug }; POSTMAP.set(d.slug, p); SEED.push(p); }
  Object.assign(p, {
    id:d.slug, slug:d.slug, title:d.title, authorId:putUser(d.author), coauthors:(d.coauthors || []).map(putUser),
    tags:d.tags || [], pages:d.pages && d.pages.length ? d.pages : [''], color:d.color === 'auto' ? null : d.color ?? null,
    image:d.image || null, caption:d.caption || null, music:d.music || null,
    stitch:!!d.stitchOpen, parentId:d.parent || null, rootId:d.root || null, depth:d.depth || 0,
    game:d.game || null, replay:!!d.replay, hasHand:!!d.hasHand,
    likes:Math.max(0, (d.likes || 0) - (d.liked ? 1 : 0)), createdAt:Date.parse(d.createdAt) || Date.now(),
    stitchCount:d.stitches || 0, boosted:!!d.boosted, status:d.status || 'published',
  });
  if (d.daily) {
    p.daily = { kind:d.daily.kind, day:isoDay(d.daily.day), v:d.daily.value };
    if (d.daily.value != null) DAILY_BY_DAY[p.daily.day + ':' + d.daily.kind] = { v:d.daily.kind === 'number' ? +d.daily.value : d.daily.value };
  } else p.daily = null;
  if (d.liked) S.liked[p.id] = true; else delete S.liked[p.id];
  if (d.work) putWorkRef(d.work, p);
  return p;
}
function putWork(w){
  if (!w) return null;
  let x = SEED_WORKS.find(k => k.id === w.slug);
  if (!x) { x = { id:w.slug, postIds:[] }; SEED_WORKS.push(x); }
  Object.assign(x, { id:w.slug, authorId:w.author ? putUser(w.author) : (w.authorId && isMe({ id:w.authorId }) ? 'me' : w.authorId || x.authorId),
    kind:w.kind, title:w.title, desc:w.descr ?? w.desc ?? x.desc ?? '' });
  if (Array.isArray(w.posts)) x.postIds = w.posts.map(putPost).filter(Boolean).map(p => p.id);
  else if (Array.isArray(w.postSlugs)) x.postIds = w.postSlugs.slice();
  else if (Array.isArray(w.titles) && !x.postIds.length) x.preview = w.titles;
  if (w.count != null) x.count = w.count;
  return x;
}
function putWorkRef(ref, p){
  let x = SEED_WORKS.find(k => k.id === ref.slug);
  if (!x) { x = { id:ref.slug, authorId:p.authorId, kind:ref.kind, title:ref.title, desc:'', postIds:[] }; SEED_WORKS.push(x); }
  if (!x.postIds.includes(p.id)) { const i = Math.max(0, (ref.index ?? x.postIds.length)); x.postIds.splice(Math.min(i, x.postIds.length), 0, p.id); }
}
function putGame(g){
  if (!g) return null;
  const withId = putUser(g.with);
  const lines = (g.lines || []).map(l => ({ by:l.by === 'me' ? 'me' : withId, text:l.text, para:!!l.para, veiled:l.text == null }));
  const x = { id:g.id, title:g.title, with:withId, len:g.length, blind:!!g.blind, status:g.status === 'finished' ? 'active' : g.status,
    finished:g.status === 'finished', at:Date.parse(g.updatedAt || g.createdAt) || Date.now(), lines, postId:g.postSlug || null, turnSrv:g.turn, lineCount:g.lineCount ?? lines.length };
  const i = (S.games || []).findIndex(k => k.id === g.id);
  S.games = S.games || [];
  if (i >= 0) S.games[i] = x; else S.games.unshift(x);
  return x;
}

/* ───────── calls ───────── */
const netErr = e => {
  if (!e) return;
  if (e.code === 'unauthenticated' || e.status === 401) return askSignIn();
  if (e.code === 'maintenance') return;
  if (e.code === 'restricted') return toast(e.body.until ? 'Your account can’t do that until ' + new Date(e.body.until).toLocaleString([], { dateStyle:'medium', timeStyle:'short' }) : 'Your account can’t do that right now.');
  if (e.code === 'rate_limited') return toast('Easy. Try again in a moment.');
  toast(e.message || 'Something went wrong.');
};
const q = o => Object.entries(o).filter(([, v]) => v != null && v !== '').map(([k, v]) => encodeURIComponent(k) + '=' + encodeURIComponent(v)).join('&');
function needAuth(){ if (ME) return true; askSignIn(); return false; }

/* ───────── sign-in ───────── */
function askSignIn(reason){
  const mail = h('input', { type:'email', placeholder:'you@example.com', autocomplete:'email', 'aria-label':'Email' });
  const sent = h('p', { class:'hint', style:'margin:.4rem 0 0' });
  sheet('Sign in to word²', 'signin', '',
    h('p', { class:'hint', style:'margin-top:0' }, reason || 'Reading is open to everyone. Sign in to like, follow, write and play.'),
    h('button', { class:'btn solid', style:'width:100%;justify-content:center;display:flex;margin-top:.4rem', onclick:() => (window.W2_NATIVE && W2.native ? W2.native.signIn() : W2.auth.signInGoogle()).then(() => { if (gD.dataset.kind === 'signin') gD.close(); }).catch(netAuthErr) }, 'Continue with Google'),
    ...(window.W2_NATIVE ? [] : [h('span', { class:'lbl' }, 'Or get a sign-in link by email'),
    h('div', { class:'meta-line', style:'flex-wrap:nowrap' }, mail, h('button', { class:'btn', onclick:async () => {
      if (!/^\S+@\S+\.\S+$/.test(mail.value.trim())) { sent.textContent = 'That doesn’t look like an email.'; return; }
      try { await W2.auth.sendEmailLink(mail.value.trim()); sent.textContent = 'Check your inbox for a link. You can close this.'; } catch (e) { netAuthErr(e); }
    } }, 'Send link')), sent]),
    h('p', { class:'hint', style:'margin-top:1rem;font-size:.85rem' }, 'Likes only, no comments. Human writing only. We never sell your data.'));
}
const netAuthErr = e => toast(e && e.code === 'auth/popup-closed-by-user' ? 'Sign-in closed' : (e && e.message) || 'Could not sign in.');

async function startSession(){
  try {
    const s = await W2.post('/v1/me/session', {});
    ME = s.me;
    S.me = { name:ME.name, handle:ME.handle, bio:ME.bio || '', avatar:ME.avatar || null };
    S.premium = !!ME.patron; S.private = !!ME.private; S.role = ME.role;
    S.following = []; S.requested = {};
    (s.followingIds || []).forEach(id => S.following.push(id));
    (s.pendingIds || []).forEach(id => { S.requested[id] = Date.now(); });
    if (s.settings) {
      if (s.settings.prefs && Object.keys(s.settings.prefs).length) { S.prefs = Object.assign({}, S.prefs, s.settings.prefs); applyPrefs(); }
      if (s.settings.coached) S.coached = true;
      if (s.settings.colorSeed) S.seed = s.settings.colorSeed;
    }
    setUnread(s.unread || {});
    await Promise.all([loadFollowing(), loadCollections(), loadInbox(), loadGames(), loadRequests(), loadDrafts()].map(p => p.catch(() => {})));
  } catch (e) {
    ME = null;
    if (e.code === 'restricted') toast('This account is suspended.');
    else netErr(e);
  }
}
function signedOut(){
  ME = null; S.me = { name:'You', handle:'reader', bio:'', avatar:null }; S.premium = false; S.private = false;
  S.following = []; S.requested = {}; S.liked = {}; S.collections = []; S.inbox = []; S.sent = []; S.games = []; S.requests = []; S.drafts = [];
}

/* ───────── loaders ───────── */
async function loadFollowing(){
  if (!ME) return;
  const r = await W2.get('/v1/users/' + ME.id + '/following');
  (r.items || r).forEach(putUser);
}
async function loadCollections(){
  if (!ME) return;
  const r = await W2.get('/v1/collections');
  S.collections = (r.items || r).map(c => ({ id:c.id, name:c.name, postIds:[], count:c.count, titles:c.titles }));
  await Promise.all(S.collections.map(c => W2.get('/v1/collections/' + c.id + '?limit=50').then(x => { c.postIds = (x.items || []).map(putPost).filter(Boolean).map(p => p.id); }).catch(() => {})));
}
async function loadInbox(){
  if (!ME) return;
  const [rec, sent] = await Promise.all([W2.get('/v1/inbox?box=received'), W2.get('/v1/inbox?box=sent')]);
  S.inbox = (rec.items || rec).map(it => ({ id:it.id, from:putUser(it.from), postId:putPost(it.post)?.id, t:Date.parse(it.createdAt), read:!!(it.read || it.readAt) })).filter(x => x.postId);
  S.sent = (sent.items || sent).map(it => ({ id:it.id, postId:putPost(it.post)?.id, to:(it.to ? [].concat(it.to) : []).map(putUser), t:Date.parse(it.createdAt) })).filter(x => x.postId);
}
async function loadGames(){
  if (!ME) return;
  const r = await W2.get('/v1/games');
  S.games = [];
  (r.items || r).forEach(putGame);
}
async function loadRequests(){
  if (!ME || !S.private) { S.requests = []; return; }
  const r = await W2.get('/v1/me/requests');
  S.requests = (r.items || r).map(u => ({ uid:putUser(u), t:Date.parse(u.requestedAt || u.createdAt) || Date.now() }));
}
async function loadDrafts(){
  if (!ME) return;
  const r = await W2.get('/v1/drafts');
  S.drafts = (r.items || r).map(d => Object.assign({ id:d.id, title:d.title, body:d.body, at:Date.parse(d.updatedAt) || Date.now() }, d.meta || {}));
}
async function loadThread(p){
  if (!p || !p.parentId) return;
  if (postById(p.parentId) && (!postById(p.parentId).parentId || postById(postById(p.parentId).parentId))) return;
  const r = await W2.get('/v1/posts/' + p.id + '/thread');
  (r.items || r).forEach(putPost);
}
async function loadStitches(p){
  if (!p) return [];
  const r = await W2.get('/v1/posts/' + p.id + '/stitches');
  return (r.items || r).map(putPost).filter(Boolean);
}

/* ───────── unread counters (Firestore nudges + session) ───────── */
const UNREAD = { inbox:0, games:0, requests:0, notifications:0 };
function setUnread(u){ Object.assign(UNREAD, u || {}); renderBadge(); }
renderBadge = function(){
  const local = S.inbox.filter(i => !i.read).length + (S.private ? (S.requests || []).length : 0) + myTurns();
  const n = Math.max(local, (UNREAD.inbox || 0) + (UNREAD.games || 0) + (UNREAD.requests || 0));
  $('#inBadge').textContent = n ? n : '';
};
let lastNotify = null;
function onNotify(v){
  const stamp = x => x && x.updatedAt && x.updatedAt.toMillis ? x.updatedAt.toMillis() : JSON.stringify(x);
  const changed = lastNotify && (stamp(v) !== stamp(lastNotify) || v.games !== lastNotify.games || v.inbox !== lastNotify.inbox || v.requests !== lastNotify.requests || v.notifications !== lastNotify.notifications);
  lastNotify = v; setUnread(v);
  if (changed && ME) Promise.all([loadGames(), loadInbox(), loadRequests()]).then(() => {
    if (tab === 'inbox') renderInbox();
    if (gD.open && gD.dataset.kind === 'game') openGame(gD.dataset.arg, true);
    renderBadge();
  }).catch(() => {});
}

/* ───────── feed ───────── */
let feedBusy = false;
const newSession = () => (crypto.randomUUID ? crypto.randomUUID() : String(Date.now()) + Math.random().toString(36).slice(2));
resetFeed = function(mode, target, pinned = []){
  if (current && current.t0) leave(current);
  session = { id:newSession(), mode, target:target || [], top:'', shown:new Set(pinned.map(x => x.p.id)), lastQ:[], count:pinned.length, ended:false, sinceAd:0, adGap:5, adsUsed:new Set() };
  if (RA.st && RA.st !== readerSt) RA.stop();
  if (MU.st && MU.st !== readerSt) MU.stop();
  io.disconnect(); vio.disconnect(); feed.querySelectorAll('video').forEach(v => v.pause()); cards = new Map(); current = null;
  feed.replaceChildren(); feed.scrollTop = 0;
  feed.classList.toggle('jolted', mode === 'jolt');
  $('#btnJolt').classList.toggle('on', mode === 'jolt');
  $('#banner').classList.remove('show');
  append(6, pinned);
};
function addCard(it){ const c = buildCard(it); feed.append(c); io.observe(c); }
append = async function(n, pinned = []){
  pinned.forEach(addCard);
  if (feedBusy) return;
  feedBusy = true;
  const s0 = session;
  try {
    const r = await W2.get('/v1/feed?' + q({ mode:s0.mode, n, session:s0.id, tz:W2.tz(), seen:[...s0.shown].slice(-60).join(',') }));
    if (session !== s0) return;
    if (r.jolt && r.jolt.targets && s0.mode === 'jolt') {
      s0.target = r.jolt.targets;
      const bn = $('#banner'); bn.firstElementChild.replaceChildren('ϟ Against your taste: ', h('b', {}, s0.target.slice(0, 3).map(t => '#' + t).join(' '))); if (tab === 'feed') bn.classList.add('show');
    }
    const posts = (r.items || []).filter(it => it.type === 'post').map(it => putPost(it.post));
    await Promise.all(posts.filter(p => p && p.parentId).map(p => loadThread(p).catch(() => {})));
    for (const it of r.items || []) {
      if (it.type === 'post') {
        const p = POSTMAP.get(it.post.slug); if (!p || s0.shown.has(p.id)) continue;
        s0.shown.add(p.id); s0.count++;
        addCard({ p, q:quadOf(p), why:it.why });
      } else if (it.type === 'ad' && adsOn()) feed.append(it.ad.kind === 'video' ? buildVideoAd(adShape(it.ad)) : buildAd(adShape(it.ad)));
    }
    if ((r.end || !(r.items || []).length) && !s0.ended) { s0.ended = true; feed.append(endCard()); }
  } catch (e) { netErr(e); }
  finally { feedBusy = false; }
};
function adShape(a){
  return { id:a.id, sponsor:a.sponsor, title:a.title, tags:a.tags || [], cta:a.cta, url:a.url, line:a.body, pages:[a.body || ''], src:a.videoUrl, why:a.why };
}
const adEvent = (id, kind) => { if (W2) W2.post('/v1/ads/events', [{ campaignId:id, kind }]).catch(() => {}); };
const _buildAd = buildAd, _buildVideoAd = buildVideoAd;
function wireAd(card, ad){
  card.querySelectorAll('.ad-cta button, .vbot .btn.solid, button.who').forEach(b => {
    b.onclick = e => { e.stopPropagation(); adEvent(ad.id, 'click'); if (ad.url) window.open(ad.url, '_blank', 'noopener'); };
  });
  const hide = card.querySelector('.acts .act'); if (hide) hide.addEventListener('click', () => adEvent(ad.id, 'hide'));
  const why = card.querySelector('.kicker .why'); if (why && ad.why) why.textContent = ad.why;
  return card;
}
buildAd = ad => wireAd(_buildAd(ad), ad);
buildVideoAd = ad => wireAd(_buildVideoAd(ad), ad);

/* ranking signals (likes are recorded by the like call itself) */
const SIG = { 'Finished reading':'finish', 'Turned the page':'turn', Lingered:'linger', 'Read through':'linger', 'Skipped quickly':'skip', 'Followed a stitch':'stitch_follow' };
let sigQ = [], sigT = 0;
const _learn = learn;
learn = function(p, amt, pull, label){
  _learn(p, amt, pull, label);
  const k = SIG[label]; if (!k || !ME || !p || !p.slug) return;
  sigQ.push({ slug:p.slug, kind:k }); clearTimeout(sigT);
  sigT = setTimeout(() => { const b = sigQ.splice(0, 20); if (b.length) W2.post('/v1/signals', b).catch(() => {}); }, 1500);
};

/* ───────── likes, saves, sends, follows ───────── */
const _setLike = setLike;
setLike = function(st, on){
  if (!needAuth()) return;
  const lp = st.cur || st.p, was = !!S.liked[lp.id];
  if (was === on) return;
  _setLike(st, on);
  (on ? W2.put('/v1/posts/' + lp.id + '/like') : W2.del('/v1/posts/' + lp.id + '/like')).catch(e => { _setLike(st, was); netErr(e); });
};
const _openSave = openSave;
openSave = function(p, st){
  if (!needAuth()) return;
  _openSave(p, st);
  // re-bind: every checkbox and "Create" now talk to the API
  const body = $('#gBody');
  body.querySelectorAll('label.prow').forEach((lab, i) => {
    const c = S.collections[i], cb = lab.querySelector('input'); if (!c || !cb) return;
    cb.onchange = async () => {
      const on = cb.checked;
      c.postIds = on ? [p.id, ...c.postIds.filter(x => x !== p.id)] : c.postIds.filter(x => x !== p.id);
      if (st) st.saveB.classList.toggle('on', isSaved(p.id));
      try { await (on ? W2.put(`/v1/collections/${c.id}/items/${p.id}`) : W2.del(`/v1/collections/${c.id}/items/${p.id}`)); }
      catch (e) { netErr(e); }
    };
  });
  const input = body.querySelector('.meta-line input'), btn = body.querySelector('.meta-line button');
  const add = async () => {
    const n = input.value.trim(); if (!n) return;
    try { const c = await W2.post('/v1/collections', { name:n }); await W2.put(`/v1/collections/${c.id}/items/${p.id}`); S.collections.push({ id:c.id, name:c.name, postIds:[p.id] }); openSave(p, st); }
    catch (e) { netErr(e); }
  };
  if (btn) btn.onclick = add;
  if (input) input.onkeydown = e => { if (e.key === 'Enter') { e.preventDefault(); e.stopImmediatePropagation(); add(); } };
};
const _openSend = openSend;
openSend = function(p){
  const link = location.origin + '/p/' + p.id;
  const shareRow = h('div', { class:'meta-line', style:'margin:0 0 .8rem;gap:.5rem;flex-wrap:wrap' },
    h('button', { class:'btn sm', onclick:async () => { try { if (navigator.share) await navigator.share({ title:p.title, url:link }); else { await navigator.clipboard.writeText(link); toast('Link copied'); } } catch {} } }, navigator.share ? 'Share link' : 'Copy link'),
    p.authorId === 'me' && FLAGS.features.boosts !== false ? h('button', { class:'btn sm', onclick:() => openBoost(p) }, '✦ Boost this piece') : null,
    p.authorId !== 'me' && ME ? h('button', { class:'btn sm', onclick:() => openReport(p) }, 'Report') : null);
  if (!ME) { sheet('Share', 'send', p.id, shareRow, h('p', { class:'hint' }, 'Sign in to send pieces to friends’ inboxes.'), h('button', { class:'btn solid', onclick:() => askSignIn() }, 'Sign in')); return; }
  _openSend(p);
  $('#gBody').prepend(shareRow);
  const send = $('#gBody .actions .btn.solid');
  if (send) send.onclick = async () => {
    const to = [...$('#gBody').querySelectorAll('label.prow input:checked')].map(cb => friends()[[...$('#gBody').querySelectorAll('label.prow input')].indexOf(cb)]);
    try { await W2.post('/v1/posts/' + p.id + '/send', { to }); S.sent.unshift({ id:'x' + Date.now(), postId:p.id, to, t:Date.now() }); gD.close(); toast(`Sent to ${joinNames(to)}'s inbox`); }
    catch (e) { netErr(e); }
  };
};
function openReport(p){
  const ta = h('textarea', { maxlength:'500', placeholder:'What’s wrong with it? A moderator reads every report.', style:'min-height:90px' });
  sheet('Report “' + p.title + '”', 'report', p.id, ta, h('div', { class:'actions' }, h('button', { class:'btn solid', onclick:async () => {
    if (ta.value.trim().length < 3) return toast('Say a little about why');
    try { await W2.post('/v1/posts/' + p.id + '/report', { reason:ta.value.trim() }); gD.close(); toast('Reported. Thank you.'); } catch (e) { netErr(e); }
  } }, 'Send report')));
}
function openBoost(p){
  let days = 3;
  const opts = h('div', { class:'seg3', role:'radiogroup' });
  const draw = () => opts.replaceChildren(...[[1, '$3'], [3, '$7'], [7, '$14']].map(([d, pr]) => h('button', { type:'button', role:'radio', 'aria-checked':String(d === days), class:d === days ? 'on' : null, onclick:() => { days = d; draw(); } }, d + (d === 1 ? ' day · ' : ' days · ') + pr)));
  draw();
  sheet('Boost “' + p.title + '”', 'boost', p.id,
    h('p', { class:'hint', style:'margin-top:0' }, 'A boosted piece is shown to more readers who like its tags, marked “Promoted by the writer”. It still has to be good to be read.'),
    opts, h('div', { class:'actions' }, h('button', { class:'btn solid', onclick:async () => {
      try { const r = await W2.post('/v1/posts/' + p.id + '/boost/checkout', { days }); location.href = r.url; }
      catch (e) { if (e.code === 'payments_unconfigured') toast('Payments aren’t switched on yet.'); else netErr(e); }
    } }, 'Continue to payment')));
}
toggleFollow = async function(uid){
  if (!needAuth()) return;
  const u = USERS[uid]; if (!u) return;
  const following = isFollowing(uid), pending = S.requested && S.requested[uid];
  try {
    if (following || pending) { await W2.del('/v1/users/' + uid + '/follow'); setFollowState(uid, 'none'); if (pending) toast('Request withdrawn'); }
    else {
      const r = await W2.put('/v1/users/' + uid + '/follow');
      setFollowState(uid, r.status);
      if (r.status === 'pending') toast('Request sent. ' + u.name.split(' ')[0] + ' approves who reads their writing');
      else if (u.followsYou) toast(`You and ${u.name.split(' ')[0]} are now friends`);
    }
  } catch (e) { netErr(e); }
  if (view.uid === uid && tab === 'profile') { PROFILE_CACHE.delete(uid); }
  followRefresh();
};
seedRequests = function(){ loadRequests().then(() => { renderBadge(); if (tab === 'inbox') renderInbox(); }).catch(() => {}); };
answerReq = async function(uid, ok){
  try { await W2.post('/v1/me/requests/' + uid, { approve:ok }); } catch (e) { return netErr(e); }
  S.requests = (S.requests || []).filter(r => r.uid !== uid);
  if (ok && USERS[uid]) USERS[uid].followsYou = true;
  renderBadge(); toast(ok ? USERS[uid].name.split(' ')[0] + ' can read your writing now' : 'Request declined');
  if (tab === 'inbox') renderInbox();
  if (gD.open && gD.dataset.kind === 'requests') openRequests();
};
receive = () => {}; maybeSendBack = () => {}; if (typeof maybeSendBackNow === 'function') maybeSendBackNow = () => {};

/* ───────── reader, links, routing ───────── */
const _openReader = openReader;
openReader = async function(p, why, opts = {}){
  if (typeof p === 'string') p = POSTMAP.get(p) || await fetchPost(p);
  if (!p) return;
  try { await loadThread(p); } catch {}
  _openReader(p, why);
  if (!opts.noPush) history.pushState({ r:'p', id:p.id }, '', '/p/' + p.id);
  document.title = p.title + ' · word²';
};
async function fetchPost(slug){
  try { return putPost(await W2.get('/v1/posts/' + slug)); }
  catch (e) { if (e.code === 'private') toast('That piece is private. Follow the writer to read it.'); else if (e.status === 404) toast('That piece is gone.'); else netErr(e); return null; }
}
const _closeReader = closeReader;
closeReader = function(){ _closeReader(); if (location.pathname.startsWith('/p/')) history.pushState({}, '', '/'); document.title = 'word²'; };
const PROFILE_CACHE = new Map();   // uid -> { at, posts:[slug], works:[slug] }
const _renderProfile = renderProfile;
function signInCard(title, line){
  return h('div', { class:'locked', style:'padding-top:16vh' }, h('span', { class:'wm', style:'font-family:var(--display);font-style:italic;font-weight:600;font-size:2rem;color:var(--hi)' }, 'word', h('sup', { style:'font-size:.55em;color:var(--accent-ink);font-style:normal' }, '2')),
    h('b', {}, title), h('p', {}, line), h('button', { class:'btn solid', onclick:() => askSignIn() }, 'Sign in'));
}
const _renderInbox = renderInbox;
renderInbox = function(){
  if (!ME) { $('#vInbox').replaceChildren(signInCard('Your inbox', 'Pieces friends send you, story games and follow requests land here.')); return; }
  _renderInbox();
};
renderProfile = function(){
  const uid = view.uid;
  if (uid === 'me' && !ME) { $('#vProfile').replaceChildren(signInCard('Your shelf', 'Sign in to write, keep collections and follow writers.')); renderBar(); return; }
  if (uid !== 'me' && !USERS[uid]) { $('#vProfile').replaceChildren(h('p', { class:'empty' }, 'Loading…')); return; }
  _renderProfile();
  const c = PROFILE_CACHE.get(uid);
  if (!c || Date.now() - c.at > 60e3) loadProfile(uid).then(changed => { if (changed && tab === 'profile' && view.uid === uid) _renderProfile(); }).catch(netErr);
  if (uid !== 'me' && USERS[uid] && !location.pathname.startsWith('/u/' + USERS[uid].handle)) history.replaceState({ r:'u', id:uid }, '', '/u/' + USERS[uid].handle);
  if (uid === 'me' && ME && !location.pathname.startsWith('/u/')) {}
};
async function loadProfile(uid){
  const id = uid === 'me' ? (ME && ME.id) : uid; if (!id) return false;
  const handle = uid === 'me' ? ME.handle : USERS[uid].handle;
  const u = await W2.get('/v1/users/by-handle/' + encodeURIComponent(handle));
  putUser(u);
  const entry = { at:Date.now(), posts:[], works:[] };
  PROFILE_CACHE.set(uid, entry);
  if (u.locked) return true;
  const [posts, works] = await Promise.all([
    W2.get('/v1/users/' + id + '/posts?limit=50').catch(() => ({ items:[] })),
    W2.get('/v1/users/' + id + '/works').catch(() => ({ items:[] })),
  ]);
  entry.posts = (posts.items || posts).map(putPost).filter(Boolean).map(p => p.id);
  entry.works = (works.items || works).map(putWork).filter(Boolean).map(w => w.id);
  if (uid === 'me') await loadCollections().catch(() => {});
  return true;
}
async function openProfileByHandle(handle, push = true){
  try {
    const u = await W2.get('/v1/users/by-handle/' + encodeURIComponent(handle));
    const id = putUser(u);
    openProfile(id);
    if (push && id !== 'me') history.pushState({ r:'u', id }, '', '/u/' + u.handle);
  } catch (e) { if (e.status === 404) toast('No writer called @' + handle); else netErr(e); }
}
async function openWorkBySlug(slug){
  try { const w = putWork(await W2.get('/v1/works/' + slug)); if (w) openWork(w.id); } catch (e) { netErr(e); }
}
async function route(push){
  const m = location.pathname.match(/^\/(p|u|w|t)\/([^/?#]+)/);
  if (!m) return false;
  const id = decodeURIComponent(m[2]);
  if (m[1] === 'p') { go('feed'); await openReader(id, null, { noPush:true }); }
  else if (m[1] === 'u') await openProfileByHandle(id, false);
  else if (m[1] === 't') { go('search'); SQ.tag = lc(id); SQ.q = ''; renderSearch(); }
  else await openWorkBySlug(id);
  return true;
}
window.addEventListener('popstate', () => {
  if (!location.pathname.match(/^\/(p|u|w|t)\//)) { if (!$('#reader').hidden) _closeReader(); return; }
  route(false);
});

/* ───────── pull up past the end of Today to enter the feed ───────── */
(function pullToFeed(){
  const el = $('#today'); if (!el) return;
  const NEED = 110;                       // px of pull (scaled) to enter
  let pull = 0, idle = 0, startY = null, bottomSince = 0;
  const ui = () => el.querySelector('.dy-pull');
  const atBottom = () => el.scrollTop + el.clientHeight >= el.scrollHeight - 4;
  const show = () => {
    const u = ui(); if (!u) return;
    const p = Math.min(1, pull / NEED);
    u.style.setProperty('--p', p.toFixed(3)); u.classList.toggle('ready', p >= 1);
    u.querySelector('.pl').textContent = p >= 1 ? 'Let go for your feed' : p > 0 ? 'Keep pulling…' : 'Pull up for your feed';
  };
  const reset = () => { pull = 0; show(); };
  const enter = () => {
    clearTimeout(idle); reset(); startY = null; go('feed');
    if (!P().reduce) { feed.classList.remove('rise'); void feed.offsetWidth; feed.classList.add('rise'); }
  };
  el.addEventListener('scroll', () => { if (atBottom()) { if (!bottomSince) bottomSince = Date.now(); } else { bottomSince = 0; if (pull) reset(); } }, { passive:true });
  // mouse / trackpad: keep scrolling down after the end; ignore inertia that merely arrived at the bottom
  el.addEventListener('wheel', e => {
    if (tab !== 'home') return;
    if (e.deltaY <= 0) { if (pull) reset(); return; }
    if (!atBottom()) return;
    if (!bottomSince) bottomSince = Date.now();
    if (Date.now() - bottomSince < 300) return;
    pull += Math.min(60, e.deltaY) * 0.45; show();
    clearTimeout(idle);
    if (pull >= NEED) { enter(); return; }
    idle = setTimeout(reset, 500);
  }, { passive:true });
  // touch: drag up past the end, let go when the bar fills
  el.addEventListener('touchstart', e => { pull = 0; startY = atBottom() ? e.touches[0].clientY : null; }, { passive:true });
  el.addEventListener('touchmove', e => {
    const y = e.touches[0].clientY;
    if (startY == null) { if (atBottom()) startY = y; return; }
    pull = Math.max(0, (startY - y) * 0.6); show();
  }, { passive:true });
  el.addEventListener('touchend', () => { if (startY != null && pull >= NEED) enter(); else if (pull) reset(); startY = null; }, { passive:true });
})();

/* ───────── Today (dailies) ───────── */
const _renderToday = renderToday;
let todayAt = 0;
renderToday = function(){
  if (Date.now() - todayAt > 60e3) {
    todayAt = Date.now();
    W2.get('/v1/dailies/today?tz=' + W2.tz()).then(r => {
      (r.items || []).forEach(it => {
        const item = { v:it.kind === 'number' ? +it.value : it.value, pos:it.meta && it.meta.pos, def:it.meta && it.meta.def };
        DAILY_BY_DAY[TODAY + ':' + it.kind] = item;
        DAILY_TODAY[it.kind] = { item, count:it.count, mine:it.mine, top:(it.top || []).map(putPost).filter(Boolean).map(p => p.id) };
      });
      if (tab === 'home') _renderToday();
    }).catch(netErr);
  }
  _renderToday();
};
readDaily = async function(k, first){
  try {
    const r = await W2.get('/v1/dailies/' + new Date(TODAY * 864e5).toISOString().slice(0, 10) + '/' + k);
    const list = (r.items || r).map(putPost).filter(Boolean);
    const ord = first ? [first, ...list.filter(p => p !== first)] : list;
    go('feed');
    resetFeed('grain', null, ord.map(p => ({ p, q:quadOf(p) })));
  } catch (e) { netErr(e); }
};

/* ───────── search ───────── */
const SR = { q:'', data:null, explore:null, tag:null, tagData:null, busy:false };
const TAGCOUNT = new Map();
const _renderSearch = renderSearch;
renderSearch = function(){
  const qv = lc(SQ.q.trim()).replace(/^[#@]/, '');
  if (SQ.tag && SR.tag !== SQ.tag) {
    SR.tag = SQ.tag; SR.tagData = null;
    W2.get('/v1/tags/' + encodeURIComponent(SQ.tag)).then(r => {
      TAGCOUNT.set(r.tag, r.count); (r.posts || []).forEach(putPost); (r.writers || []).forEach(putUser);
      SR.tagData = r; if (tab === 'search' && SQ.tag === r.tag) _renderSearch();
    }).catch(netErr);
  }
  if (!SQ.tag && !qv && !SR.explore) {
    SR.explore = { loading:true };
    W2.get('/v1/explore').then(r => {
      (r.tags || []).forEach(t => TAGCOUNT.set(t.tag, t.count));
      (r.series || []).forEach(putWork); (r.writers || []).forEach(putUser); (r.posts || []).forEach(putPost);
      SR.explore = r; if (tab === 'search') _renderSearch();
    }).catch(e => { SR.explore = null; netErr(e); });
  }
  if (qv && qv !== SR.q) {
    SR.q = qv; clearTimeout(SR.t);
    SR.t = setTimeout(() => W2.get('/v1/search?q=' + encodeURIComponent(qv)).then(r => {
      (r.tags || []).forEach(t => TAGCOUNT.set(t.tag, t.count));
      SR.data = { users:(r.users || []).map(putUser).map(user), tags:(r.tags || []).map(t => t.tag), posts:(r.posts || []).map(putPost).filter(Boolean), works:(r.works || []).map(putWork).filter(Boolean) };
      if (tab === 'search' && lc(SQ.q.trim()).replace(/^[#@]/, '') === qv) _renderSearch();
    }).catch(netErr), 220);
  }
  _renderSearch();
};
searchAll = function(qv){ return SR.data && SR.q === qv ? SR.data : { users:[], tags:[], posts:[], works:[] }; };

/* ───────── writing: publish, drafts, works ───────── */
async function publishNow(){
  if (!needAuth()) return;
  recDiff();
  const body = cB.value;
  const payload = {
    clientId: newSession(), title:cT.value.trim(), body, tags:[...draftTags],
    color: draftColor === 'auto' ? 'auto' : draftColor,
    caption: S.premium && draftImg ? 'Plate · by the author' : null,
    music: draftMusic ? { title:draftMusic.title, artist:draftMusic.artist, art:draftMusic.art, preview:draftMusic.preview, url:draftMusic.url } : null,
    stitchOpen: $('#cOpen').checked, parentSlug: draftParent ? draftParent.id : undefined,
    daily: draftDaily ? { kind:draftDaily } : undefined,
    work: draftWork === 'none' ? undefined : draftWork.startsWith('new') ? { new:draftWork === 'new-series' ? 'series' : 'collection', title:($('#cWorkName') || {}).value || '' } : { id:draftWork },
    replay: $('#cReplay').checked && REC.ops.length > 0,
    hand: $('#cReplay').checked && REC.ops.length ? { ops:REC.ops, typed:W.typed, pasted:W.pasted } : undefined,
    typed: W.typed, pasted: W.pasted, draftId: draftId && !String(draftId).startsWith('d') ? draftId : undefined,
  };
  cP.disabled = true; const label = cP.textContent; cP.textContent = 'Publishing…';
  try {
    if (S.premium && draftImg) payload.image = draftImg.startsWith('data:') ? await W2.uploadDataUrl('plates', draftImg) : draftImg;
    const r = await W2.post('/v1/posts?tz=' + W2.tz(), payload);
    const post = putPost(r);
    recReset(); edDone = true;
    if (draftId) S.drafts = (S.drafts || []).filter(x => x.id !== draftId); draftId = null;
    stopPreview(); $('#dlgWrite').close();
    PROFILE_CACHE.delete('me'); todayAt = 0;
    if (post.daily) {
      const k = post.daily.kind; const dp = draftParent; draftParent = null; draftDaily = null;
      go('home'); toast('Posted to today’s ' + k);
      requestAnimationFrame(() => $('#dy-' + k)?.scrollIntoView({ block:'start' }));
      return;
    }
    const was = draftParent; draftParent = null;
    go('feed');
    resetFeed('grain', null, [{ p:post, q:quadOf(post), why: was ? 'Your stitch · sewn onto ' + was.title : 'Your piece · fresh from the press' }]);
    feed.scrollTop = 0;
  } catch (e) {
    if (e.code === 'rule') cW.textContent = e.body.reason || e.message; else netErr(e);
  } finally { cP.textContent = label; validateWrite(); }
}
cP.onclick = publishNow;
const _saveDraft = saveDraft;
saveDraft = function(quiet){
  if (!ME) return _saveDraft(true);
  const ok = _saveDraft(quiet);
  if (!ok) return ok;
  const d = S.drafts.find(x => x.id === draftId); if (!d) return ok;
  const { id, title, body, at, ...meta } = d;
  const local = String(id).startsWith('d');
  (local ? W2.post('/v1/drafts', { title, body, meta }) : W2.put('/v1/drafts/' + id, { title, body, meta })).then(r => {
    if (local && r && r.id) { d.id = r.id; if (draftId === id) draftId = r.id; }
  }).catch(() => {});
  return ok;
};
const _openDrafts = openDrafts;
openDrafts = function(){
  _openDrafts();
  $('#gBody').querySelectorAll('.draft-del').forEach((b, i) => {
    const d = (S.drafts || [])[i]; if (!d) return;
    b.addEventListener('click', () => { if (!b.classList.contains('sure') && !String(d.id).startsWith('d')) W2.del('/v1/drafts/' + d.id).catch(() => {}); }, true);
  });
};
newWork = function(kind, name, postIds = []){
  const w = { id:'tmp' + Date.now(), authorId:'me', kind, title:name.trim().slice(0, 60), desc:'', postIds:[] };
  SEED_WORKS.unshift(w);
  W2.post('/v1/works', { kind, title:w.title, postSlugs:postIds }).then(r => { const x = putWork(r); SEED_WORKS.splice(SEED_WORKS.indexOf(w), 1); if (view.work === w.id) view.work = x.id; PROFILE_CACHE.delete('me'); if (tab === 'profile') renderProfile(); }).catch(netErr);
  postIds.forEach(id => { if (!w.postIds.includes(id)) w.postIds.push(id); });
  return w;
};
attachToWork = function(postId, workId){
  allWorks().forEach(w => { w.postIds = w.postIds.filter(x => x !== postId); });
  if (workId) { const w = workById(workId); if (w) w.postIds.push(postId); W2.put(`/v1/works/${workId}/items/${postId}`, { position:w ? w.postIds.length - 1 : 0 }).catch(netErr); }
};

/* ───────── story games (real partners now) ───────── */
gPartnerMove = () => {};

/* ───────── settings: patron, private account ───────── */
const _openSettings = openSettings;
openSettings = function(){
  _openSettings();
  const body = $('#gBody');
  // Patron switch → Stripe checkout or the billing portal
  const sw = body.querySelector('label.switch input');
  if (sw) sw.onchange = async () => {
    sw.checked = S.premium;
    try { const r = await W2.post(S.premium ? '/v1/billing/portal' : '/v1/billing/patron/checkout', {}); location.href = r.url; }
    catch (e) { if (e.code === 'payments_unconfigured') toast('Payments aren’t switched on yet.'); else netErr(e); }
  };
  if (ME && window.W2_NATIVE) {
    const sw2 = (key, label, hint) => { const c = h('input', { type:'checkbox', role:'switch' }); c.checked = S.prefs[key] !== false; c.onchange = () => { S.prefs[key] = c.checked; save(); };
      return h('label', { class:'switch' }, h('span', {}, h('b', { style:'font-weight:500;color:var(--hi)' }, label), h('br'), h('span', { class:'hint' }, hint)), c); };
    body.append(h('div', { class:'setsec' }, 'Notifications'), sw2('pushGames', 'Story games', 'Invitations, your turn and finished stories.'), sw2('pushSocial', 'Follows', 'New followers and follow requests.'));
  }
  if (ME) body.append(h('div', { class:'actions', style:'justify-content:flex-start' }, h('button', { class:'btn', onclick:async () => { gD.close(); if (window.W2_NATIVE && W2.native) await W2.native.signOut().catch(() => {}); W2.auth.signOut(); } }, 'Sign out')));
  body.append(h('p', { class:'hint' }, h('a', { href:'/ads' }, 'Advertise on word² →')));
  if (ME && ['admin', 'moderator'].includes(ME.role)) body.append(h('p', { class:'hint' }, h('a', { href:'/devops' }, 'Open devops →')));
};
async function setPrivate(on){
  try { const r = await W2.patch('/v1/me', { isPrivate:on }); const u = r.me || r; S.private = !!u.private; ME.private = S.private; await loadRequests(); renderBadge(); }
  catch (e) { netErr(e); }
}
const _save = save;
let prefsT = 0;
save = function(){
  _save();
  if (!ME) return;
  clearTimeout(prefsT);
  prefsT = setTimeout(() => W2.put('/v1/me/settings', { prefs:S.prefs, coached:!!S.coached }).catch(() => {}), 1200);
  if (S.private !== !!ME.private) setPrivate(S.private);
};

/* taste map shows the server's view of your taste */
const _openMap = openMap;
openMap = async function(){
  if (ME) try { const t = await W2.get('/v1/me/taste'); S.tw = t.weights || {}; const LBL = { like:'Liked', unlike:'Unliked', finish:'Finished reading', turn:'Turned the page', linger:'Lingered', skip:'Skipped quickly', stitch_follow:'Followed a stitch', jolt:'Jolt' };
    S.log = (t.log || []).map(l => ({ label:l.label || LBL[l.kind] || l.kind, tags:l.tags || [], amt:l.amount || 0, t:Date.parse(l.at || l.createdAt) })); } catch {}
  _openMap();
};

/* edit profile → PATCH /v1/me (+ avatar upload) */
const _openEditProfile = openEditProfile;
openEditProfile = function(){
  if (!needAuth()) return;
  _openEditProfile();
  const b = $('#gBody .actions .btn.solid'); if (!b) return;
  const [name, handle] = $('#gBody').querySelectorAll('input[type=text]'), bio = $('#gBody textarea');
  const check = handleField(handle);
  if (ME && ME.handleChangeAt) {
    handle.disabled = true;
    check.hint.textContent = 'You can change your handle again on ' + new Date(ME.handleChangeAt).toDateString().slice(4) + '.';
  }
  b.onclick = async () => {
    try {
      if (!handle.disabled && !(await check.ok())) return;
      let avatarUrl = S.me.avatar;
      const img = $('#gBody .editav img'); const src = img ? img.getAttribute('src') : null;
      if (src && src.startsWith('data:')) avatarUrl = await W2.uploadDataUrl('avatars', src);
      else if (!src) avatarUrl = null;
      const body = { name:name.value.trim(), bio:bio.value.trim(), avatar:avatarUrl };
      if (!handle.disabled) body.handle = check.value();
      const r = await W2.patch('/v1/me', body);
      applyMe(r.me || r); gD.close(); renderProfile(); renderTabAvatar();
    } catch (e) { netErr(e); }
  };
};

/* ───────── handles: live availability, first-run picker ───────── */
function applyMe(u){
  ME = Object.assign(ME || {}, u); putUser(u); PROFILE_CACHE.delete('me');
  S.me = Object.assign(S.me || {}, { name:u.name, handle:u.handle, bio:u.bio || '', avatar:u.avatar || null });
  save();
  if (location.pathname.startsWith('/u/') && tab === 'profile') history.replaceState(history.state, '', '/u/' + u.handle);
}
/** Wires live availability onto a handle input. Returns { hint, value(), ok() }. */
function handleField(input){
  input.maxLength = 30; input.autocapitalize = 'none'; input.spellcheck = false; input.autocomplete = 'off';
  const hint = h('div', { class:'hint', 'aria-live':'polite', style:'margin-top:.35rem;min-height:1.2em' });
  input.after(hint);
  const start = lc(input.value.trim());
  const value = () => lc(input.value.trim().replace(/^@/, ''));
  let seq = 0, last = { v:start, ok:true };
  const run = async () => {
    const v = value(), my = ++seq;
    if (v === start) { hint.textContent = ''; return (last = { v, ok:true }); }
    if (!/^[a-z0-9._]{2,30}$/.test(v)) { hint.textContent = 'Use a–z, 0–9, dot and underscore, 2–30 characters.'; hint.style.color = 'var(--muted)'; return (last = { v, ok:false }); }
    hint.textContent = 'Checking…'; hint.style.color = 'var(--muted)';
    try {
      const r = await W2.get('/v1/handles/check?h=' + encodeURIComponent(v));
      if (my !== seq) return last;
      hint.textContent = r.available ? '@' + r.handle + ' is yours to take.' : r.reason;
      hint.style.color = r.available ? 'var(--accent-ink)' : 'var(--muted)';
      return (last = { v, ok:r.available });
    } catch { hint.textContent = ''; return (last = { v, ok:true }); } // let the server decide on save
  };
  let t = 0;
  input.addEventListener('input', () => {
    const clean = input.value.toLowerCase().replace(/^@/, '').replace(/[^a-z0-9._]/g, '');
    if (clean !== input.value) input.value = clean;
    clearTimeout(t); t = setTimeout(run, 300);
  });
  return { hint, value, ok: async () => { clearTimeout(t); const r = last.v === value() ? last : await run(); if (!r.ok) input.focus(); return r.ok; } };
}
function maybePickHandle(){
  if (!ME || ME.handleChosen !== false) return;
  if ($('#coach').classList.contains('show')) { const b = $('#coachGo'), prev = b.onclick; b.onclick = (e) => { prev && prev(e); setTimeout(openHandlePicker, 250); }; }
  else openHandlePicker();
}
function openHandlePicker(){
  if (!ME) return;
  const input = h('input', { type:'text', 'aria-label':'Handle' }); input.value = ME.handle;
  const go = h('button', { class:'btn solid' }, 'Use this');
  const keep = h('button', { class:'btn' }, 'Keep @' + ME.handle);
  sheet('Choose your handle', 'handle', '',
    h('p', { class:'hint', style:'margin-top:0' }, 'Your handle is your link: word2-social.web.app/u/', h('b', {}, 'yourname'), '. You can change it later, once a month.'),
    h('div', { style:'display:flex;align-items:center;gap:.4rem' }, h('span', { style:'font-size:1.2rem;color:var(--muted)' }, '@'), input),
    h('div', { class:'actions' }, keep, go));
  const check = handleField(input);
  const submit = async (v) => {
    go.disabled = keep.disabled = true;
    try { const r = await W2.patch('/v1/me', { handle:v }); applyMe(r.me || r); gD.close(); toast('You’re @' + ME.handle); if (tab === 'profile') renderProfile(); renderTabAvatar(); }
    catch (e) { netErr(e); }
    finally { go.disabled = keep.disabled = false; }
  };
  go.onclick = async () => { if (await check.ok()) submit(check.value()); };
  keep.onclick = () => submit(ME.handle);
  setTimeout(() => { input.focus(); input.select(); }, 50);
}

/* stitches: prefetch the children of the pieces in a card so "sew / pick a stitch" can show them */
const _buildCard = buildCard;
buildCard = function(it){
  const card = _buildCard(it);
  const st = cards.get(card);
  if (st && st.segs) st.segs.forEach((sg, k) => {
    if (sg.p.stitchCount > 0 && !stitchesOf(sg.p).length) loadStitches(sg.p).then(kids => { if (kids.length && st.segs[k] && st.segs[k].p === sg.p) renderSegEnd(st, k); }).catch(() => {});
  });
  return card;
};
const _openTree = openTree;
openTree = async function(p){
  try { const t = await W2.get('/v1/posts/' + rootOf(p).id + '/tree'); (t.nodes || []).forEach(n => { if (!POSTMAP.get(n.slug)) putPost({ slug:n.slug, title:n.title, author:n.author, tags:n.tags || [], pages:[''], likes:n.likes, parent:n.parent, root:t.root, createdAt:n.createdAt, stitchOpen:n.stitchOpen }); }); } catch {}
  _openTree(p);
};
const _openHand = openHand;
openHand = async function(p){
  if (p.hasHand && !p.hand) { try { const r = await W2.get('/v1/posts/' + p.id + '/hand'); p.hand = { v:1, ops:r.ops }; } catch (e) { return netErr(e); } }
  _openHand(p);
};

/* write actions need an account */
const _openWrite = openWrite;
openWrite = function(...a){ if (!needAuth()) return; _openWrite(...a); };
const _openNewGame = openNewGame;
openNewGame = function(){ if (!needAuth()) return; _openNewGame(); };

/* ───────── maintenance ───────── */
function applyStatus(s){
  FLAGS.maintenance = s || { mode:'off' };
  if (s && s.features) FLAGS.features = s.features;
  const mode = (s && (s.mode || (s.on ? (s.readOnly ? 'read_only' : 'full') : 'off'))) || 'off';
  const admin = ME && ME.role === 'admin';
  let ov = $('#maint');
  if (mode === 'full' && !admin) {
    if (!ov) { ov = h('div', { id:'maint', role:'alert' }); document.body.append(ov); }
    ov.replaceChildren(h('div', { class:'mt-in' }, h('span', { class:'wm' }, 'word', h('sup', {}, '2')), h('h2', {}, 'A short pause'),
      h('p', {}, s.message || 'We’re mending a few seams. Back shortly.'),
      s.until ? h('p', { class:'hint' }, 'Expected back by ' + new Date(s.until).toLocaleTimeString([], { hour:'numeric', minute:'2-digit' })) : null));
  } else if (ov) ov.remove();
  let rb = $('#roBanner');
  if (mode === 'read_only') {
    if (!rb) { rb = h('div', { id:'roBanner' }); document.body.append(rb); }
    rb.textContent = s.message || 'Read-only for a little while: reading works, posting and likes are paused.';
  } else if (rb) rb.remove();
}

/* ───────── boot ───────── */
(async function boot(){
  W2 = await window.W2Ready;
  W2.onStatus(applyStatus);
  W2.onNotify(onNotify);
  try { const st = await W2.get('/v1/status'); applyStatus(Object.assign({}, st.maintenance, { features:st.features })); } catch {}
  await W2.auth.ready;
  let sessionUid = W2.auth.user ? W2.auth.user.uid : null;
  if (W2.auth.user) await startSession(); else signedOut();
  renderTabAvatar(); renderBadge();
  resetFeed('grain');
  const routed = await route(false).catch(() => false);
  if (!routed) go('home');
  if (!S.coached && !routed) $('#coach').classList.add('show');
  $('#coachGo').onclick = () => { $('#coach').classList.remove('show'); S.coached = true; save(); };
  maybePickHandle();
  const params = new URLSearchParams(location.search);
  const paid = params.get('paid');
  if (paid === 'ad') { location.replace('/ads?paid=ok'); return; }
  if (paid) { toast({ patron:'Welcome, Patron. Thank you.', boost:'Boost paid. Your piece will reach more readers.', ok:'Payment received. Thank you.' }[paid] || 'Payment canceled.'); history.replaceState(null, '', location.pathname); if (paid === 'patron' && ME) startSession().then(() => renderTabAvatar()); }
  // listeners only hear changes after boot; react when the signed-in account actually differs from the one boot used
  W2.auth.onChange(async u => {
    const uid = u ? u.uid : null;
    if (uid === sessionUid) return;
    sessionUid = uid;
    if ((W2.auth.user ? W2.auth.user.uid : null) !== uid) return; // superseded by a newer change
    if (u) await startSession(); else signedOut();
    renderTabAvatar(); renderBadge(); PROFILE_CACHE.clear(); todayAt = 0;
    if (u) maybePickHandle();
    resetFeed('grain');
    if (tab === 'home') renderToday(); else if (tab === 'profile') renderProfile(); else if (tab === 'inbox') renderInbox();
  });
})();
