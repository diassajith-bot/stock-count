// Equics Stock Count: screens and logic. Data and logins are in store.js.
import Store from './store.js';

const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LS = { get(k) { try { return JSON.parse(localStorage.getItem(k)); } catch { return null; } }, set(k, v) { try { localStorage.setItem(k, JSON.stringify(v)); } catch {} } };
const num = v => { const n = parseFloat(String(v ?? '').replace(/,/g, '').trim()); return isFinite(n) ? n : 0; };
const fmt = n => (Math.round(n * 1000) / 1000).toLocaleString();
const when = t => t ? new Date(t).toLocaleString([], { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' }) : '';
const rid = () => Math.random().toString(36).slice(2, 10);
const errText = e => ({ 'auth/invalid-credential': 'Wrong username or password.', 'auth/wrong-password': 'Wrong password.', 'auth/user-not-found': 'Wrong username or password.', 'auth/email-already-in-use': 'That username is already taken (it may belong to a removed login: restore it instead, or pick another username).', 'auth/weak-password': 'Password needs at least 6 characters.', 'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.', 'auth/network-request-failed': 'No internet connection.', 'permission-denied': 'Your login is not allowed to do this.', 'resource-exhausted': 'Today\'s free database limit is used up.' }[e?.code] || e?.message || String(e));
let DEV = LS.get('sc_dev'); if (!DEV) { DEV = rid(); LS.set('sc_dev', DEV); }

const S = { me: null, users: [], metas: {}, settings: { blind: true, outlets: [] }, outlet: null, items: [], byCode: new Map(), byBar: new Map(), sheet: null, sheetV: null, counts: [], local: {}, flags: new Map(), locks: new Map(), view: 'count', cur: null, filter: 'all', q: '', limit: 200, stale: false, creating: false };
const ROLES = { staff: 'Counter', supervisor: 'Supervisor', admin: 'Admin' };
const TABS = [
  { id: 'count', label: 'Count', roles: ['staff', 'supervisor', 'admin'] },
  { id: 'recount', label: 'Recount list', roles: ['staff', 'supervisor', 'admin'] },
  { id: 'mine', label: 'My counts', roles: ['staff', 'supervisor', 'admin'] },
  { id: 'review', label: 'Review', roles:['supervisor','admin']},
  {id:'log', label:'All counts', roles:['supervisor','admin']},
  { id: 'setup', label: 'Setup', roles: ['admin'] }
];
let subs = [], outSubs = [];
const unsubAll = l => { l.forEach(f => { try { f(); } catch {} }); l.length = 0; };
const uname = uid => { const u = S.users.find(x => x.uid === uid || x.id === uid); return u?.name || u?.username || 'Unknown'; };
// A person keeps their earlier counts after a password reset (their old login ids are kept in olds).
const myIds = () => S.me ? [S.me.uid, ...(S.me.olds || [])] : [];
const isMe = uid => !!S.me && (uid === S.me.uid || (S.me.olds || []).includes(uid));
// Removed outlets keep their sheet and counts but are hidden from lists.
const liveOuts = () => (S.settings.outlets || []).filter(o => !o.removed);
const outletName = id => id === 'all' ? 'All outlets' : (S.settings.outlets || []).find(o => o.id === id)?.name || '—';

/* ---------- derived data ---------- */
function myDocs() {
  const m = new Map(S.counts.map(d => [d.id, d]));
  for (const [id, d] of Object.entries(S.local)) { const s = m.get(id); if (!s || (d.rev || 0) >= (s.rev || 0)) m.set(id, d); }
  return [...m.values()].filter(d => d.outlet === S.outlet);
}
function entries() { const out = []; for (const d of myDocs()) for (const e of (d.entries || [])) out.push({ ...e, user: d.uid, doc: d.id }); return out; }
const roundOf = code => S.flags.get(code)?.round || 0;
// A recount request goes only to the people who counted the item (f.who); older requests without that list go to every counter.
// For a counter it leaves their Recount list once anyone has saved a count for the new round (doneBy on the request). Supervisors and admins see every request.
function rcMine(f) {
  if (!f || f.status !== 'recount' || !S.me) return false;
  if (S.me.role !== 'staff') return true;
  const ids = myIds();
  if (f.who?.length && !f.who.some(u => ids.includes(u))) return false;
  if (f.doneBy && f.doneRound === (f.round || 0)) return false; // someone already recounted it in this round
  return !entries().some(e => e.c === f.code && !e.x && (e.r || 0) === (f.round || 0) && ids.includes(e.user));
}
const uomOf = c => { const x = S.byCode.get(c)?.uom; return x ? ' ' + x : ''; };
function aggregate() {
  const m = new Map();
  for (const e of entries()) {
    if (e.x || (e.r || 0) !== roundOf(e.c)) continue;
    let a = m.get(e.c); if (!a) { a = { qty: 0, n: 0, users: new Set(), last: 0, d: e.d }; m.set(e.c, a); }
    a.qty += e.q; a.n++; a.users.add(e.user); a.last = Math.max(a.last, e.t || 0);
  }
  return m;
}
const STATUS = { nc: 'Not counted', ok: 'Matched', var: 'Variance', rc: 'Recount requested', rcd: 'Recounted, check', acc: 'Accepted' };
function rows() {
  const ag = aggregate(), out = [];
  for (const it of S.items) {
    const a = ag.get(it.code), f = S.flags.get(it.code);
    const counted = a ? a.qty : null, v = a ? a.qty - it.qty : null;
    let st = !a ? 'nc' : (Math.abs(v) < 1e-9 ? 'ok' : 'var');
    if (f?.status === 'recount') st = a ? 'rcd' : 'rc';
    if (f?.status === 'ok' && a) st = 'acc';
    out.push({ ...it, counted, v, st, users: a ? [...a.users] : [], last: a?.last || 0, flag: f });
  }
  for (const [c, a] of ag) if (!S.byCode.has(c)) out.push({ code: c, desc: a.d || '(not on sheet)', barcode: c.replace(/^NEW:/, ''), qty: 0, counted: a.qty, v: a.qty, st: 'var', users: [...a.users], last: a.last, extra: true, flag: S.flags.get(c) });
  return out;
}

/* ---------- closed counts ---------- */
const lockMs = l => l?.at?.toMillis ? l.at.toMillis() : (typeof l?.at === 'number' ? l.at : Date.now());
function closed(o = S.outlet) { return S.locks.get(o)?.closed === true; }
function closedMsg() { const l = S.locks.get(S.outlet); return `The count for ${esc(outletName(S.outlet))} is closed${l?.by ? ' (closed by ' + esc(uname(l.by)) + ', ' + when(lockMs(l)) + ')' : ''}. Counts can't be added or changed any more.`; }

/* ---------- outlet + data subscriptions ---------- */
function pickOutlet() {
  const outs = liveOuts();
  let o = S.me.outlet && S.me.outlet !== 'all' ? S.me.outlet : (outs.some(x => x.id === LS.get('sc_outlet')) ? LS.get('sc_outlet') : outs[0]?.id || null);
  if (o !== S.outlet) { S.outlet = o; S.cur = null; S.limit = 200; subscribeOutlet(); loadSheet(); return true; }
  return false;
}
function subscribeOutlet() {
  unsubAll(outSubs); S.flags = new Map(); S.counts = [];
  if (!S.outlet) return;
  outSubs.push(Store.watchFlags(S.outlet, fs => { S.flags = new Map(fs.filter(f => f.code).map(f => [f.code, f])); refresh(); }, e => (quota(e), toast('Recount list stopped updating: ' + errText(e)))));
  const q = S.me.role === 'staff' ? { uids: myIds() } : { outlet: S.outlet };
  outSubs.push(Store.watchCounts(q, (docs, meta) => { S.counts = docs; if (!meta.fromCache) S.stale = false; refresh(); }, e => (quota(e), toast('Counts stopped updating: ' + errText(e)))));
}
async function loadSheet() {
  const sh = S.outlet && S.metas['sheet_' + S.outlet];
  if (!sh) { S.items = []; S.byCode = new Map(); S.byBar = new Map(); S.sheet = null; S.sheetV = null; return; }
  if (sh.v === S.sheetV) return;
  S.sheetV = sh.v; const want = S.outlet;
  try {
    const raw = await Store.loadSheet(sh);
    if (S.sheetV !== sh.v || S.outlet !== want) return;
    S.items = raw.map(a => ({ code: String(a.c), desc: String(a.d || ''), barcode: String(a.b || ''), qty: +a.q || 0, uom: String(a.u || ''), z: !!a.z || !(+a.q) }));
    S.byCode = new Map(S.items.map(i => [i.code, i])); S.byBar = new Map();
    // One barcode can be on several items in the sheet: keep them all so the counter picks the right one.
    const addBar = (b, i) => { const a = S.byBar.get(b) || []; if (!a.includes(i)) a.push(i); S.byBar.set(b, a); };
    for (const i of S.items) for (const raw of i.barcode.split(/[,;\r\n]+/)) { const b = raw.trim(); if (!b || !b.replace(/^0+/, '')) continue; for (const k of new Set([b, b.replace(/^0+/, ''), b.replace(/\s+/g, ''), b.replace(/\s+/g, '').replace(/^0+/, '')])) if (k) addBar(k, i); }
    S.sheet = sh; refresh();
  } catch (e) { S.sheetV = null; toast('Could not load the stock sheet: ' + errText(e)); }
}

/* ---------- start + login ---------- */
async function start() {
  addEventListener('online', net); addEventListener('offline', net); net();
  const st = await Store.init();
  if (st === 'noconfig') {
    $('#app').innerHTML = `<div class="center band"><div class="setupmsg"><div class="login"><div class="lab"><small>Equics Pvt Ltd</small><h1>Stock count</h1></div></div>
      <h2 style="font-size:24px;margin-top:16px">Almost ready</h2><p>This app isn't connected to its database yet. Open <code>config.js</code> and paste the Firebase settings in, as the setup guide shows.</p></div></div>`;
    return;
  }
  Store.onAuth(onAuth);
}
// Banner at the top: daily free limit reached, offline, or counts still waiting to upload.
let pendingSince = 0;
function quota(e) { if (e && e.code === 'resource-exhausted' && !S.quota) { S.quota = true; net(); } }
function net() {
  const b = $('#net'), n = Math.max(S.pending || 0, S.me ? qMine().length : 0);
  if (n && !pendingSince) pendingSince = Date.now(); if (!n) pendingSince = 0;
  let msg = '', bad = false;
  if (S.qFail && n) { bad = true; msg = `Phone storage is full: ${n} count${n === 1 ? ' has' : 's have'} no backup on this phone yet. Stay online until this message goes away, and do not close the app or sign out. Then delete some photos, videos or unused apps before counting more.`; }
  else if (S.qFail) { bad = true; msg = 'Phone storage is full, so this phone cannot keep a backup of counts. Delete some photos, videos or unused apps now, and only count while online.'; }
  else if (S.quota) msg = `Today's free database limit is used up. ${n ? n + ' count' + (n === 1 ? ' is' : 's are') + ' kept on this phone and will' : 'New counts are kept on this phone and'} upload by themselves when the limit resets (once a day, at midnight US Pacific time). Do not sign out or clear the browser. Tell the admin.`;
  else if (navigator.onLine === false) msg = `You're offline. ${n ? n + ' count' + (n === 1 ? ' is' : 's are') + ' kept on this phone' : 'Counts are kept on this phone'} and upload by themselves when the connection is back. Do not sign out.`;
  else if (n && Date.now() - pendingSince > 30000) msg = `${n} count${n === 1 ? ' is' : 's are'} waiting to upload. They are kept on this phone and upload by themselves. If this message stays for more than a few minutes while the internet works, today's free database limit may be used up: tell the admin, and do not sign out.`;
  else if (Store.lowStorage) msg = 'This phone is almost out of storage, so the app keeps less on the phone to stay fast. Counts still save normally. If the app is slow, delete some photos, videos or unused apps.';
  b.textContent = msg; b.hidden = !msg; b.classList.toggle('bad', bad);
}
setInterval(net, 10000);
async function onAuth(au) {
  if (S.creating) return;
  unsubAll(subs); unsubAll(outSubs);
  if (!au) { const m = S.kick; S.me = null; S.outlet = null; S.sheetV = null; S.local = {}; return loginScreen(m); }
  let me = null;
  try { me = await Store.getMe(au.uid); } catch {}
  if (!me || me.active !== true) { S.kick = me?.replacedBy ? 'This password was reset by the admin. Sign in with the new password.' : me?.removed ? 'This login was removed. Ask the admin.' : 'This login is locked. Ask the admin.'; await Store.signOut(); return; }
  S.kick = null; S.me = me; S.view = me.role === 'staff' ? 'count' : 'review';
  setTimeout(() => { const n = resendQueue(); if (n) toast(`Sending counts saved earlier on this phone…`); }, 1500);
  let first = true;
  const timer = setTimeout(() => { S.stale = true; refresh(); }, 10000);
  subs.push(Store.watchUsers((us) => {
    S.users = us; const n = us.find(u => u.id === S.me?.uid);
    if (!n || n.active !== true) { S.kick = n?.replacedBy ? 'Your password was reset by the admin. Sign in with the new password.' : n?.removed ? 'Your login was removed by the admin.' : 'Your login was locked by the admin.'; Store.signOut(); return; }
    const moved = n.outlet !== S.me.outlet || n.role !== S.me.role; S.me = n;
    if (moved) { pickOutlet(); shell(); } else refresh();
  }, () => {}));
  subs.push(Store.watchLocks(ls => {
    const was = closed(); S.locks = new Map(ls.map(l => [l.outlet || l.id, l]));
    if (was !== closed() && S.me && $('#main')) shell(); else refresh();
  }, () => {}));
  subs.push(Store.watchMeta((docs, meta) => {
    clearTimeout(timer); if (!meta.fromCache) S.stale = false;
    S.metas = Object.fromEntries(docs.map(d => [d.id, d]));
    S.settings = { blind: true, outlets: [], ...(S.metas.settings || {}) };
    const ok = JSON.stringify(S.settings.outlets), okChanged = ok !== S.outKey; S.outKey = ok;
    const changed = pickOutlet(); loadSheet();
    if (first || changed || (okChanged && S.view !== 'setup')) { first = false; shell(); } else { refresh(); if (okChanged) headerOutlets(); }
  }, e => (quota(e), toast('Could not load settings: ' + errText(e)))));
}
async function loginScreen(msg) {
  closeOv(); $('#toast').hidden = true;
  const done = await Store.setupDone();
  $('#app').innerHTML = `<div class="center band"><form class="login" id="lf" autocomplete="off">
    <div class="lab"><small>Equics Pvt Ltd</small><h1>Stock count</h1></div>
    ${done ? '' : `<p>Welcome. Create the first admin account. You'll add outlets and staff logins after this.</p><label for="fn">Your name</label><input id="fn" required>`}
    <label for="un">Username</label><input id="un" required autocapitalize="off" spellcheck="false" autocomplete="username">
    <label for="pw">Password</label><input id="pw" type="password" required autocomplete="${done ? 'current-password' : 'new-password'}">
    <button class="btn big">${done ? 'Sign in' : 'Create admin account'}</button>
    <p class="note" id="lerr">${msg ? `<span class="err">${esc(msg)}</span>` : ''}</p></form></div>`;
  $('#lf').onsubmit = async e => {
    e.preventDefault();
    const un = $('#un').value.trim().toLowerCase(), pw = $('#pw').value, btn = e.submitter;
    if (!/^[a-z0-9._-]{2,30}$/.test(un)) return $('#lerr').innerHTML = '<span class="err">Username: 2–30 letters or numbers, no spaces.</span>';
    btn.disabled = true; $('#lerr').textContent = done ? 'Signing in…' : 'Creating…';
    try {
      if (done) await Store.signIn(un, pw);
      else {
        if (pw.length < 6) throw { code: 'auth/weak-password' };
        S.creating = true;
        let uid; try { uid = await Store.createFirstAdmin({ username: un, name: $('#fn').value.trim() || un, password: pw }); } finally { S.creating = false; }
        await onAuth({ uid });
      }
    } catch (err) { btn.disabled = false; $('#lerr').innerHTML = '<span class="err">' + esc(errText(err)) + '</span>'; }
  };
}

/* ---------- shell ---------- */
function shell() {
  if (!S.me) return;
  const me = S.me, tabs = TABS.filter(t => t.roles.includes(me.role));
  if (!S.outlet && me.role === 'admin') S.view = 'setup';
  if (!tabs.some(t => t.id === S.view)) S.view = tabs[0].id;
  const outs = liveOuts();
  const pick = `<span id="hpick">${pickHtml()}</span>`;
  $('#app').innerHTML = `<header><div class="brand"><b>Equics</b> Stock count</div>${pick}<span class="who">${esc(me.name)} · ${ROLES[me.role]}</span><button class="btn sm ghost" style="color:inherit;border-color:currentColor" id="cpw">Password</button><button class="btn sm ghost" style="color:inherit;border-color:currentColor" id="out">Sign out</button></header>
  <nav>${tabs.map(t => `<button data-v="${t.id}" aria-current="${t.id === S.view}">${t.label}</button>`).join('')}</nav>
  <p id="stale" class="note band" style="padding-block:0;margin-top:6px" hidden>Can't reach the database yet. What you see may be out of date.</p>
  <main id="main"></main>`;
  $('#out').onclick = async () => {
    const waiting = () => S.pending || qMine().length;
    if (waiting()) {
      resendQueue(); toast('Sending your counts…');
      for (let k = 0; k < 30 && waiting(); k++) await new Promise(r => setTimeout(r, 500));
      if (waiting()) { await ask(`Some of your counts have not reached the database yet, so you can't sign out now. They are safe on this phone. Connect to Wi-Fi or mobile data, wait for the yellow bar to go away, then sign out. If you must leave, just close the app: your counts upload by themselves the next time you open the link on this phone.`, 'OK'); return; }
    }
    Store.signOut(); };
  $('#cpw').onclick = changePw;
  bindPick();
  for (const b of document.querySelectorAll('nav button')) b.onclick = () => { S.view = b.dataset.v; shell(); };
  badge(); $('#stale').hidden = !S.stale;
  if (!S.outlet && S.view !== 'setup') { $('#main').innerHTML = `<section class="band narrow"><p class="err">No outlet is set up yet.</p><p>${me.role === 'admin' ? 'Add your outlets in Setup.' : 'Ask the admin to add outlets and assign you to one.'}</p></section>`; return; }
  V[S.view].mount();
}
function pickHtml() {
  const outs = liveOuts();
  return S.me.outlet === 'all' && outs.length > 1 ? `<select class="hsel" id="osel" aria-label="Outlet">${outs.map(o => `<option value="${esc(o.id)}" ${o.id === S.outlet ? 'selected' : ''}>${esc(o.name)}</option>`).join('')}</select>` : `<b>${esc(outletName(S.outlet))}</b>`;
}
function bindPick() { if ($('#osel')) $('#osel').onchange = e => { LS.set('sc_outlet', e.target.value); pickOutlet(); shell(); }; }
function headerOutlets() { if ($('#hpick')) { $('#hpick').innerHTML = pickHtml(); bindPick(); } }
function badge() {
  const rc = [...S.flags.values()].filter(rcMine).length, b = document.querySelector('nav button[data-v=recount]');
  if (b) b.innerHTML = 'Recount list' + (rc ? `<span class="n">${rc}</span>` : '');
}
// A supervisor's or admin's phone sees every count, so it also marks recount requests as done when someone
// has recounted (covers recounts saved before this update or on a phone with an older version of the app).
const healed = new Set();
function healFlags() {
  if (!S.me || S.me.role === 'staff' || !S.outlet || closed()) return;
  let ag = null;
  for (const f of S.flags.values()) {
    const r = f.round || 0;
    if (f.status !== 'recount' || (f.doneBy && f.doneRound === r)) continue;
    const k = S.outlet + '|' + f.code + '|' + r; if (healed.has(k)) continue;
    ag = ag || aggregate();
    const a = ag.get(f.code); if (!a || !a.users.size) continue;
    healed.add(k);
    Store.markRecounted(S.outlet, f.code, { doneBy: [...a.users][0], doneAt: Date.now(), doneRound: r }).catch(() => healed.delete(k));
  }
}
function refresh() {
  if (!S.me || !$('#main')) return;
  healFlags();
  badge(); if ($('#stale')) $('#stale').hidden = !S.stale;
  if (!S.outlet && S.view !== 'setup') return;
  V[S.view]?.update?.();
}

/* ---------- views ---------- */
const V = {};
function findItem(v) {
  v = String(v).trim(); if (!v) return null;
  const bars = barHits(v);
  return bars.length === 1 ? bars[0] : (S.byCode.get(v) || S.byCode.get(v.toUpperCase()) || null);
}
function barHits(v) { v = String(v).trim(); const n = v.replace(/\s+/g, ''); return S.byBar.get(v) || S.byBar.get(v.replace(/^0+/, '')) || S.byBar.get(n) || S.byBar.get(n.replace(/^0+/, '')) || []; }
V.count = {
  mount() {
    if (closed()) { $('#main').innerHTML = `<section class="band narrow"><p class="setupmsg">${closedMsg()}</p><p class="mute">Thank you for counting. If something still needs counting, ask the admin to reopen it.</p></section>`; this.closed = true; return; }
    if (S.me.role === 'staff' && S.me.outlet === 'all') { $('#main').innerHTML = `<section class="band narrow"><p class="setupmsg">Your login is not set to an outlet yet.</p><p class="mute">Ask the admin to set the outlet you are counting at (Setup, Staff logins). Then sign in again.</p></section>`; this.closed = true; return; }
    this.closed = false;
    $('#main').innerHTML = `<section class="band narrow">
      <div class="outbig" style="background:#0b3d2e;color:#fff;border-radius:12px;padding:10px 14px;margin-bottom:12px"><div style="font-size:13px;opacity:.85;letter-spacing:.04em;text-transform:uppercase">You are counting at</div><div style="font-size:30px;font-weight:800;line-height:1.15">${esc(outletName(S.outlet))}</div></div>
      <form id="ff" autocomplete="off"><label for="code">Scan or type a barcode, item code or name</label>
      <div class="row"><input id="code" autocapitalize="off" spellcheck="false" enterkeyhint="search" placeholder="Barcode or item code"><button class="btn">Find</button></div></form>
      <div class="row" style="margin-top:8px"><button type="button" class="btn yel" id="live">Scan with camera</button><label class="btn ghost" for="photo" style="margin:0;font-size:16px">Scan from photo</label><input type="file" id="photo" accept="image/*" capture="environment" hidden></div>
      <p id="msg" class="note" aria-live="polite"></p><div id="picks"></div><div id="card"></div></section>`;
    $('#ff').onsubmit = e => { e.preventDefault(); lookup($('#code').value); };
    $('#photo').onchange = async e => { const f = e.target.files[0]; e.target.value = ''; if (!f) return; $('#msg').textContent = 'Reading barcode from photo…'; try { const t = await decodePhoto(f); $('#code').value = t; lookup(t); } catch { $('#msg').innerHTML = '<span class="err">No barcode found in the photo.</span> Hold the phone closer, keep the barcode flat and well lit, or type the number.'; } };
    $('#live').onclick = liveScan;
    this.update(); this.card();
    if (!S.cur) $('#code').focus();
  },
  update() { if (this.closed) return; if (!$('#msg').textContent || $('#msg').dataset.sheet) { $('#msg').dataset.sheet = S.items.length ? '' : '1'; $('#msg').innerHTML = S.items.length ? '' : `<span class="err">No stock sheet for ${esc(outletName(S.outlet))} yet.</span> The admin uploads it in Setup.`; } },
  card() {
    const c = $('#card'); if (!c) return;
    const cur = S.cur; if (!cur) { c.innerHTML = ''; return; }
    const it = cur.extra ? null : S.byCode.get(cur.code), f = S.flags.get(cur.code), r = roundOf(cur.code);
    // Counters only load their own counts (keeps the free database plan enough), so ask the database who else counted this item.
    if (S.me.role === 'staff' && !cur.seen && !cur.ok) {
      if (!cur.loading) {
        cur.loading = true;
        const done = list => { if (cur.seen) return; cur.seen = list || []; if (S.cur === cur) this.card(); };
        Store.getSeen(S.outlet, cur.code).then(done, () => done([])); setTimeout(() => done([]), 4000);
      }
      c.innerHTML = `<article class="tag"><div class="lab"><small>${it ? 'ITEM ' + esc(it.code) : 'NOT ON THE STOCK SHEET'}</small><h2>${it ? esc(it.desc) : 'Barcode ' + esc(cur.barcode)}</h2></div><p class="note" style="padding:0 18px">Checking if someone already counted this…</p></article>`;
      return;
    }
    const mine = entries().filter(e => e.c === cur.code && isMe(e.user) && !e.x && (e.r || 0) === r).reduce((s, e) => s + e.q, 0);
    const own = entries(), prev = [...own, ...(cur.seen || []).filter(x => !own.some(e => e.id === x.id))].filter(e => e.c === cur.code && !e.x && (e.r||0) === r).sort((a, b) => b.t - a.t), warn = prev.length && !cur.ok;
    c.innerHTML = `<article class="tag"><div class="lab">
      <small>${it ? 'ITEM ' + esc(it.code) : 'NOT ON THE STOCK SHEET'}</small>
      <h2>${it ? esc(it.desc) : 'Barcode ' + esc(cur.barcode)}</h2>
      <div class="facts">${it ? `<span>Barcode<b>${esc(it.barcode || '—')}</b></span>${it.uom ? `<span>Unit<b>${esc(it.uom)}</b></span>` : ''}${S.settings.blind !== false ? '' : `<span>System qty<b>${fmt(it.qty)}</b></span>`}` : '<span>Add a short description so the supervisor knows what it is.</span>'}${mine ? `<span>You counted<b>${fmt(mine)}</b></span>` : ''}</div></div>
      ${rcMine(f) ? `<div class="banner">Recount requested${f.note ? ': ' + esc(f.note) : ''}. Count the full quantity again.</div>` : ''}
      ${warn ? `<div style="padding:4px 18px 18px"><p style="font-weight:800;font-size:19px;margin:14px 0 4px;color:var(--red)">This item was already counted</p><ul class="list" style="margin:0">${prev.map(e => `<li><div><b>${isMe(e.user) ? 'You' : esc(uname(e.user))}</b><br><span class="mute">${when(e.t)}${e.loc ? ' · ' + esc(e.loc) : ''}</span></div>${isMe(e.user) || S.settings.blind === false || S.me.role !== 'staff' ? `<span class="q">${fmt(e.q)}${esc(uomOf(e.c))}</span>` : ''}</li>`).join('')}</ul><p class="mute">Only add your count if you found more of this item in a different place. It will be added to the total.</p><button type="button" class="btn big yel" id="wy">Yes, add my count</button><button type="button" class="btn ghost" id="wn" style="width:100%;margin-top:8px">No, cancel</button></div>` : `<form id="qf" autocomplete="off">${it ? '' : '<label for="ds">Description</label><input id="ds" required placeholder="e.g. Anchor milk powder 400g">'}
      <label for="qty">Counted quantity${it?.uom ? ' (' + esc(it.uom) + ')' : ''}${mine ? ' (adds to what you already counted)' : ''}</label><input id="qty" inputmode="decimal" required placeholder="0">
      <label for="loc">Location <span class="mute">(optional)</span></label><input id="loc" placeholder="e.g. Aisle 4, Store room" value="${esc(LS.get('sc_loc') || '')}">
      <button class="btn big yel">Save count</button><button type="button" class="btn ghost" id="cx" style="width:100%;margin-top:8px">Cancel</button></form>`}</article>`;
    if (warn) { $('#wy').onclick = () => { cur.ok = true; this.card(); }; $('#wn').onclick = () => { S.cur = null; this.card(); $('#code').value = ''; $('#code').focus(); }; return; }
    $('#cx').onclick = () => { S.cur = null; this.card(); $('#code').value = ''; $('#code').focus(); };
    $('#qf').onsubmit = async e => {
      e.preventDefault();
      const raw = $('#qty').value.trim(), q = num(raw);
      if (!/^-?[\d,]*\.?\d+$/.test(raw)) return $('#msg').innerHTML = '<span class="err">Enter a number for the quantity.</span>';
      // Catch typing slips such as 963 for 9 or 2000 for 20 (the system quantity is not shown).
      if (q >= 500 && !await ask(`You entered ${fmt(q)}${it?.uom ? ' ' + it.uom : ''}. Is that right?`, 'Yes, save ' + fmt(q))) return $('#qty').focus();
      const loc = $('#loc').value.trim(); LS.set('sc_loc', loc);
      const en = { id: rid(), c: cur.code, q, loc, r, t: Date.now() }; if (!it) en.d = $('#ds').value.trim();
      addEntry(en);
      toast(`Saved ${fmt(q)} × ${it ? it.desc : en.d}`, () => voidEntry(en.id, true));
      S.cur = null; this.card(); $('#code').value = ''; $('#msg').textContent = ''; $('#code').focus();
    };
    $('#qty').focus();
  }
};
function lookup(v) {
  v = String(v).trim(); $('#picks').innerHTML = ''; if (!v) return;
  const same = barHits(v), it = findItem(v);
  if (it) { S.cur = { code: it.code }; $('#msg').textContent = ''; return V.count.card(); }
  const lv = v.toLowerCase(), hits = same.length > 1 ? same.slice(0, 20) : v.length >= 3 ? S.items.filter(x => x.desc.toLowerCase().includes(lv) || x.code.toLowerCase().includes(lv) || x.barcode.includes(v)).slice(0, 8) : [];
  S.cur = null; V.count.card();
  $('#msg').innerHTML = same.length > 1 ? `<b>This barcode is on ${same.length} items in the stock sheet.</b> Tap the one in your hand:` : hits.length ? 'No exact match. Tap the right item:' : `<span class="err">“${esc(v)}” is not on the stock sheet.</span>`;
  $('#picks').innerHTML = hits.map(h => `<button class="pick" data-c="${esc(h.code)}"><b>${esc(h.desc)}</b><br><span class="mute">${esc(h.code)} · ${esc(h.barcode)}</span></button>`).join('')
    + (/^\d{6,14}$/.test(v) ? `<button class="pick" data-new="${esc(v)}">Count it as an item not on the sheet</button>` : '');
  for (const b of document.querySelectorAll('#picks .pick')) b.onclick = () => { $('#picks').innerHTML = ''; $('#msg').textContent = ''; S.cur = b.dataset.new ? { code: 'NEW:' + b.dataset.new, barcode: b.dataset.new, extra: true } : { code: b.dataset.c }; V.count.card(); };
}
// Saves are not awaited: Firebase keeps them on the phone and uploads when online.
// Extra safety: every save is also copied to this phone's storage (localStorage) until the server confirms it,
// so counts survive Chrome or the phone being closed and are sent again the next time the app opens.
var QK = 'sc-q:', inflight = new Set();
function qSave(id, body) { try { localStorage.setItem(QK + id, JSON.stringify(body)); S.qFail = false; } catch { S.qFail = true; } }
function qDone(id, rev) { const q = LS.get(QK + id); if (q && (q.rev || 0) <= (rev || 0)) localStorage.removeItem(QK + id); }
function qMine() { const ids = myIds(); return ids.flatMap(qList); }
function qList(uid) { const out = []; for (let i = 0; i < localStorage.length; i++) { const k = localStorage.key(i); if (k && k.startsWith(QK)) { const b = LS.get(k); if (b && b.uid === uid) out.push([k.slice(QK.length), b]); } } return out; }
function send(id, body, quiet) {
  inflight.add(id + '#' + body.rev);
  S.pending = (S.pending || 0) + 1; net();
  Store.saveCountDoc(id, body).then(() => { inflight.delete(id + '#' + body.rev); qDone(id, body.rev); S.pending--; if (S.quota) S.quota = false; net(); }, err => {
    inflight.delete(id + '#' + body.rev); S.pending--;
    if (err?.code === 'permission-denied' && closed(body.outlet)) { const q = LS.get(QK + id); if (q && q.rev === body.rev) localStorage.removeItem(QK + id); net(); toast('A change was refused: the count for ' + outletName(body.outlet) + ' is closed.'); return; }
    net(); quota(err);
    if (!quiet && err?.code !== 'resource-exhausted') toast('Not uploaded yet: ' + errText(err) + '. It is kept on this phone and will be sent again.');
  });
}
function writeDoc(id, body) {
  body = { ...body, last: Date.now() };
  S.local[id] = { id, ...body }; qSave(id, body); refresh();
  send(id, body);
}
// Sends again anything this login saved on this phone that the server has not confirmed.
function resendQueue() {
  if (!S.me) return 0;
  let n = 0;
  for (const [id, b] of qMine()) {
    if (inflight.has(id + '#' + b.rev)) continue;
    const cur = S.local[id]; if (!cur || (cur.rev || 0) < (b.rev || 0)) S.local[id] = { id, ...b };
    send(id, b, true); n++;
  }
  return n;
}
setInterval(() => { if (S.me) resendQueue(); }, 120000);
addEventListener('beforeunload', e => { if (S.pending || (S.me && qMine().length)) { e.preventDefault(); e.returnValue = ''; } });
// Self-update: when a newer version is published (version.json changes), the app reloads itself,
// but only at a quiet moment: nothing waiting to upload, no item open, nothing being typed, no pop-up open.
const APP_V = '2026-12-20b';
async function checkVersion() {
  let v; try { v = (await (await fetch('version.json?t=' + Date.now(), { cache: 'no-store' })).json()).v; } catch { return; }
  if (!v || v === APP_V) return;
  const busy = S.pending || (S.me && qMine().length) || S.cur || !$('#ov').hidden
    || [...document.querySelectorAll('input,textarea')].some(i => i === document.activeElement && i.value);
  if (busy) return;
  const tried = LS.get('sc_upd'); if (tried && tried.v === v && Date.now() - tried.t < 600000) return; // already tried in the last 10 min
  LS.set('sc_upd', { v, t: Date.now() });
  try { await Promise.all(['./', 'app.js', 'store.js', 'style.css', 'config.js'].map(f => fetch(f, { cache: 'reload' }))); } catch { return; }
  location.reload();
}
setTimeout(checkVersion, 5000); setInterval(checkVersion, 60000);
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') checkVersion(); });
function addEntry(en) {
  if (closed()) return toast('The count for ' + outletName(S.outlet) + ' is closed.');
  const mine = myDocs().filter(d => d.uid === S.me.uid && d.dev === DEV).sort((a, b) => b.n - a.n)[0];
  const base = (!mine || (mine.entries || []).length >= 1500) ? { n: mine ? mine.n + 1 : 0, entries: [], rev: 0 } : mine;
  const id = `${S.me.uid}~${DEV}~${S.outlet}~${base.n}`;
  writeDoc(id, { uid: S.me.uid, outlet: S.outlet, dev: DEV, n: base.n, rev: (base.rev || 0) + 1, entries: [...(base.entries || []), en] });
  seenSave(S.outlet, en);
  const f = S.flags.get(en.c);
  if (f && f.status === 'recount' && !en.x && (en.r || 0) === (f.round || 0) && !(f.doneBy && f.doneRound === (f.round || 0)))
    Store.markRecounted(S.outlet, en.c, { doneBy: S.me.uid, doneAt: Date.now(), doneRound: f.round || 0 }).catch(() => {});
}
function seenSave(outlet, e) { Store.saveSeen(outlet, e.c, e.id, { u: S.me.uid, t: e.t, loc: e.loc || '', r: e.r || 0, q: e.q, x: !!e.x }).catch(() => {}); }
function voidEntry(eid, undo) {
  if (closed()) return toast('The count for ' + outletName(S.outlet) + ' is closed.');
  const d = myDocs().find(x => (x.entries || []).some(e => e.id === eid)); if (!d) return;
  if (!isMe(d.uid)) return toast('Only the person who counted can remove it.');
  writeDoc(d.id, { uid: d.uid, outlet: d.outlet, dev: d.dev, n: d.n, rev: (d.rev || 0) + 1, entries: d.entries.map(e => e.id === eid ? { ...e, x: undo ? true : !e.x } : e) });
  const e = d.entries.find(x => x.id === eid); seenSave(d.outlet, { ...e, x: undo ? true : !e.x });
}
function editEntry(eid, q) {
  if (closed()) return toast('The count for ' + outletName(S.outlet) + ' is closed.');
  const d = myDocs().find(x => (x.entries || []).some(e => e.id === eid)); if (!d) return;
  if (!isMe(d.uid)) return toast('Only the person who counted can change it.');
  writeDoc(d.id, { uid: d.uid, outlet: d.outlet, dev: d.dev, n: d.n, rev: (d.rev || 0) + 1, entries: d.entries.map(e => e.id === eid ? { ...e, q, pq: e.pq ?? e.q, ed: Date.now() } : e) });
  seenSave(d.outlet, { ...d.entries.find(x => x.id === eid), q });
  toast('Quantity changed to ' + fmt(q) + '.');
}
V.recount = {
  mount() { $('#main').innerHTML = `<section class="band narrow"><h2 style="font-size:28px">Recount list</h2><p class="mute">${S.me.role === 'staff' ? 'Items you counted that the supervisor asked you to count again' : 'Items the supervisor asked to count again'} at ${esc(outletName(S.outlet))}. Count the full quantity from scratch; earlier counts for these items are set aside.</p><ul class="list" id="rl"></ul></section>`; this.update(); },
  update() {
    const ag = aggregate(), fl = [...S.flags.values()].filter(rcMine);
    $('#rl').innerHTML = fl.length ? fl.map(f => { const it = S.byCode.get(f.code), a = ag.get(f.code); return `<li><div><b>${esc(it?.desc || f.code)}</b><br><span class="mute">${esc(f.code)}${f.note ? ' · ' + esc(f.note) : ''}</span><br><span class="st ${a ? 'rcd' : 'rc'}">${a ? 'Recounted: ' + fmt(a.qty) : 'Waiting for recount'}</span></div><button class="btn sm" data-c="${esc(f.code)}">Count now</button></li>`; }).join('') : '<li class="mute">Nothing to recount right now.</li>';
    for (const b of document.querySelectorAll('#rl button')) b.onclick = () => { const c = b.dataset.c; S.cur = c.startsWith('NEW:') ? { code: c, barcode: c.slice(4), extra: true } : { code: c }; S.view = 'count'; shell(); };
  }
};
V.mine = {
  mount() { $('#main').innerHTML = `<section class="band narrow"><h2 style="font-size:28px">My counts</h2><p class="mute">Everything you saved at ${esc(outletName(S.outlet))}, newest first. Tap Change to fix a quantity, or Remove if it was the wrong item.</p><input id="mq" placeholder="Search my counts: name, item code or barcode" value="${esc(S.mq || '')}" style="margin-top:8px"><ul class="list" id="ml"></ul></section>`; $('#mq').oninput = e => { S.mq = e.target.value; this.update(); }; this.update(); },
  update() {
    const mine = entries().filter(e => isMe(e.user)).sort((a, b) => b.t - a.t).filter(e => { const q = (S.mq || '').trim().toLowerCase(); if(!q) return true; const it = S.byCode.get(e.c); return [e.c, e.d, it?.desc, it?.barcode].some(x => String(x || '').toLowerCase().includes(q)); }).slice(0, 300);
    $('#ml').innerHTML = mine.length ? mine.map(e => { const it = S.byCode.get(e.c); return `<li style="${e.x ? 'opacity:.5' : ''}"><div><b>${esc(it?.desc || e.d || e.c)}</b><br><span class="mute">${esc(e.c)} · ${when(e.t)}${e.loc ? ' · ' + esc(e.loc) : ''}${e.x ? ' · removed' : ''}${(e.r || 0) !== roundOf(e.c) ? ' · replaced by recount' : ''}${e.ed ? ' · changed from ' + fmt(e.pq) : ''}</span></div><span class="q">${fmt(e.q)}${esc(uomOf(e.c))}</span><div class="row">${e.x ? '' : `<button class="btn sm ghost" data-ed="${esc(e.id)}">Change</button>`}<button class="btn sm ${e.x ? 'ghost' : 'red'}" data-id="${esc(e.id)}">${e.x ? 'Restore' : 'Remove'}</button></div></li>`; }).join('') : `<li class="mute">${S.mq ? 'No counts match your search.' : 'You haven\'t saved any counts here yet.'}</li>`;
    if (closed()) { for (const b of document.querySelectorAll('#ml [data-id], #ml [data-ed]')) b.remove(); if (!$('#mlc')) $('#ml').insertAdjacentHTML('beforebegin', `<p class="setupmsg" id="mlc">${closedMsg()}</p>`); }
    for (const b of document.querySelectorAll('#ml [data-id]')) b.onclick = () => voidEntry(b.dataset.id);
    for (const b of document.querySelectorAll('#ml [data-ed]')) b.onclick = async () => {
      const e = mine.find(x => x.id === b.dataset.ed), it = S.byCode.get(e.c);
      const v = await ask(`New quantity for ${it?.desc || e.d || e.c} (now ${fmt(e.q)}):`, 'Save', { mode: 'decimal', value: String(e.q) });
      if (v === false) return; const raw = String(v).trim();
      if (!/^-?[\d,]*\.?\d+$/.test(raw)) return toast('Enter a number for the quantity.');
      if (num(raw) !== e.q) editEntry(e.id, num(raw));
    };
  }
};
V.log = {
  mount(){
    $('#main').innerHTML = `<section class="band"><h2 style="font-size:28px">All counts</h2><p class="mute">Every count saved at ${esc(outletName(S.outlet))}, newest first. It updates live as counters save. Tap a row to see the item and ask for a recount.</p>
    <div class="row"><input id="lq" placeholder="Search item name, code or barcode" value="${esc(S.lq || '')}"><select id="lu" aria-label="Counter" style="flex:0 1 220px"></select></div>
    <p class="mute" id="ls"></p><div class="scroll"><table class="stack"><thead><tr><th>Time</th><th>Item code</th><th>Description</th><th class="n">Qty</th><th>UOM</th><th>Counted by</th><th>Location</th><th>Note</th></tr></thead><tbody id="lb"></tbody></table></div><p id="lm"></p></section>`;
    $('#lq').oninput = e => { S.lq = e.target.value; S.llim = 300; this.update(); };
    $('#lu').onchange = e => { S.lu = e.target.value; S.llim = 300; this.update(); };
    this.lkey = null; this.update();
  },
  update(){
    const all = entries().sort((a, b) => b.t - a.t), us = [...new Set(all.map(e => e.user))], sel = S.lu || '';
    const key = us.join('|') + '#' + sel;
    if(key !== this.lkey){ this.lkey = key; $('#lu').innerHTML = '<option value="">All counters</option>' + us.map(u => `<option value="${esc(u)}" ${u === sel ? 'selected' : ''}>${esc(uname(u))}</option>`).join(''); }
    const q = (S.lq || '').trim().toLowerCase();
    const list = all.filter(e => (!sel || e.user === sel) && (!q || [e.c, e.d, S.byCode.get(e.c)?.desc, S.byCode.get(e.c)?.barcode].some(x => String(x || '').toLowerCase().includes(q))));
    const live = list.filter(e => !e.x && (e.r || 0) === roundOf(e.c));
    $('#ls').textContent = `${list.length.toLocaleString()} ${list.length === 1 ? "count" : "counts"} saved · ${new Set(live.map(e => e.c)).size.toLocaleString()} ${new Set(live.map(e => e.c)).size === 1 ? "item" : "different items"}`;
    const lim = S.llim || 300, shown = list.slice(0, lim);
    $('#lb').innerHTML = shown.map(e => { const it = S.byCode.get(e.c), off = e.x || (e.r || 0) !== roundOf(e.c); return `<tr data-c="${esc(e.c)}" style="${off ? 'opacity:.5' : ''}"><td>${when(e.t)}</td><td>${esc(e.c)}</td><td>${esc(it?.desc || e.d || '')}</td><td class="n">${fmt(e.q)}</td><td>${esc(it?.uom || '')}</td><td>${esc(uname(e.user))}</td><td>${esc(e.loc || '')}</td><td>${[e.ed ? 'changed from ' + fmt(e.pq) : '', e.x ? 'removed' : '', !e.x && (e.r || 0) !== roundOf(e.c) ? 'set aside by recount' : '', (e.r || 0) ? 'recount ' + e.r : ''].filter(Boolean).join(', ')}</td></tr>`; }).join('') || '<tr><td colspan="8" class="mute">No counts yet.</td></tr>';
    for(const tr of document.querySelectorAll('#lb tr[data-c]')) tr.onclick = () => detail(tr.dataset.c);
    $('#lm').innerHTML = list.length > shown.length ? `<button class="btn ghost" id="lmb">Show more (${(list.length - shown.length).toLocaleString()} left)</button>` : '';
    if($('#lmb')) $('#lmb').onclick = () => { S.llim = lim + 500; this.update(); };
    if(!$('#ov').hidden && openCode) detail(openCode, true);
  }
};
V.review = {
  mount() {
    $('#main').innerHTML = `<section class="band"><h2 id="rh" style="font-size:clamp(26px,4vw,40px)"></h2><div class="bar"><i id="rb"></i></div><p class="mute" id="rs"></p><div id="lk" class="row" style="align-items:center;margin:8px 0"></div>
      <div class="tiles" id="tl"></div>
      <div class="row"><input id="rq" placeholder="Search code, barcode or description" value="${esc(S.q)}"><button class="btn ghost" id="ex">Download for Excel</button><button class="btn ghost" id="cp">Copy table</button></div>
      <div class="chips" id="ch"></div><p class="mute" style="margin:6px 0">Newest count at the bottom.</p><p id="more"></p><div class="scroll"><table class="stack"><thead><tr><th>Item code</th><th>Description</th><th>UOM</th><th class="n">System</th><th class="n">Counted</th><th class="n">Variance</th><th>Counted by</th><th>Status</th></tr></thead><tbody id="tb"></tbody></table></div>
      </section>`;
    $('#rq').oninput = e => { S.q = e.target.value; S.limit = 200; this.update(); };
    $('#ex').onclick = () => exportCsv(false); $('#cp').onclick = () => exportCsv(true);
    this.update();
  },
  update() {
    const all = rows(), cnt = k => all.filter(r => r.st === k).length;
    const counted = all.filter(r => !r.extra && !r.z && r.st !== 'nc' && r.st !== 'rc').length, total = S.items.filter(i => !i.z).length, zero = all.filter(r => r.z), zeroFound = zero.filter(r => r.counted).length;
    $('#rh').textContent = S.items.length ? `${outletName(S.outlet)}: ${counted.toLocaleString()} of ${total.toLocaleString()} items counted` : `No stock sheet for ${outletName(S.outlet)} yet`;
    $('#rb').style.width = (total ? counted / total * 100 : 0) + '%';
    const isC = closed(), lk = $('#lk'), lkKey = isC + '|' + S.outlet + '|' + (S.locks.get(S.outlet)?.by || '');
    if (lk.dataset.k !== lkKey) {
      lk.dataset.k = lkKey;
      lk.innerHTML = isC ? `<span class="st acc">Closed</span><span class="mute">${closedMsg()}</span>${S.me.role === 'admin' ? '<button class="btn sm ghost" id="lkOpen">Reopen count</button>' : ''}`
        : (S.me.role === 'admin' ? `<span class="st rcd">Counting open</span><button class="btn sm red" id="lkClose">Close this count</button><span class="mute">When the outlet is finished, close it so nobody can add or change counts.</span>` : `<span class="st rcd">Counting open</span><span class="mute">Only the admin can close this count.</span>`);
      if ($('#lkClose') && S.me.role === 'admin') $('#lkClose').onclick = async () => {
        if (!await ask(`Close the count for ${outletName(S.outlet)}? After this, counters can't add or change any counts here. Counts already saved on phones before now will still upload. Check that no counter has a yellow bar first.`, 'Close count')) return;
        Store.saveLock(S.outlet, true, S.me.uid).then(() => toast('Count closed for ' + outletName(S.outlet) + '.'), err => toast('Not closed: ' + errText(err)));
      };
      if ($('#lkOpen')) $('#lkOpen').onclick = async () => {
        if (!await ask(`Reopen the count for ${outletName(S.outlet)}? Counters assigned here can add and change counts again.`, 'Reopen')) return;
        Store.saveLock(S.outlet, false, S.me.uid).then(() => toast('Count reopened.'), err => toast('Not reopened: ' + errText(err)));
      };
    }
    $('#rs').textContent = S.sheet ? `Sheet: ${S.sheet.file || 'uploaded'} · ${when(S.sheet.at)}. Updates live as counters save.` : 'The admin uploads it in Setup.';
    const tiles = [['var', all.filter(r => !r.extra && (r.st === 'var' || r.st === 'rcd')).length, 'with a variance', true], ['rc', cnt('rc'), 'waiting for recount'], ['nc', all.filter(r => r.st === 'nc' && !r.z).length, 'not counted yet'], ['zero', zeroFound, `of ${zero.length.toLocaleString()} zero-qty items found`, true], ['ok', cnt('ok') + cnt('acc'), 'matched or accepted'], ['extra', all.filter(r => r.extra).length, 'not on the sheet']];
    $('#tl').innerHTML = tiles.map(t => `<div class="tile${t[3] && t[1] ? ' hi' : ''}"><b>${t[1].toLocaleString()}</b><span>${t[2]}</span></div>`).join('');
    const F = [['all', 'All'], ['var', 'Variance'], ['cnt','Counted'],['nc','Not counted'], ['zero', 'Zero quantity'], ['rc', 'Recount requested'], ['rcd', 'Recounted, check'], ['ok', 'Matched'], ['acc', 'Accepted'], ['extra', 'Not on sheet']];
    $('#ch').innerHTML = F.map(([k, l]) => `<button data-f="${k}" aria-pressed="${S.filter === k}">${l}</button>`).join('');
    for (const b of document.querySelectorAll('#ch button')) b.onclick = () => { S.filter = b.dataset.f; S.limit = 200; this.update(); };
    const q = S.q.trim().toLowerCase();
    const list = all.filter(r => (S.filter === 'all' || (S.filter === 'extra' ? r.extra : S.filter === 'cnt' ? r.counted !== null : S.filter === 'zero' ? r.z : S.filter === 'nc' ? (!r.extra && r.st === 'nc' && !r.z) : S.filter === 'var' ? (!r.extra && (r.st === 'var' || r.st === 'rcd')) : (!r.extra && r.st === S.filter))) && (!q || r.code.toLowerCase().includes(q) || r.desc.toLowerCase().includes(q) || String(r.barcode).includes(q)));
    // Ordered by count time: items not counted first (sheet order), then counted items oldest to newest, so the last one counted is at the bottom.
    list.sort((a, b) => (a.last || 0) - (b.last || 0));
    const shown = list.slice(Math.max(0, list.length - S.limit));
    $('#tb').innerHTML = shown.map(r => `<tr data-c="${esc(r.code)}"><td>${esc(r.code)}</td><td>${esc(r.desc)}</td><td>${esc(r.uom || '')}</td><td class="n">${r.extra ? '—' : fmt(r.qty)}</td><td class="n">${r.counted === null ? '' : fmt(r.counted)}</td><td class="n ${r.v === null ? '' : r.v < 0 ? 'neg' : r.v > 0 ? 'pos' : 'zero'}">${r.v === null ? '' : (r.v > 0 ? '+' : '') + fmt(r.v)}</td><td>${esc(r.users.map(uname).join(', '))}</td><td><span class="st ${r.st}">${r.extra ? 'Not on sheet' : STATUS[r.st]}</span>${r.z ? ' <span class="st rc">Zero qty</span>' : ''}</td></tr>`).join('') || `<tr><td colspan="8" class="mute">No items here.</td></tr>`;
    for (const tr of document.querySelectorAll('#tb tr[data-c]')) tr.onclick = () => detail(tr.dataset.c);
    $('#more').innerHTML = list.length > shown.length ? `<button class="btn ghost" id="mb">Show earlier items (${(list.length - shown.length).toLocaleString()} more)</button>` : '';
    if ($('#mb')) $('#mb').onclick = () => { S.limit += 300; this.update(); };
    if (!$('#ov').hidden && openCode) detail(openCode, true);
  }
};
let openCode = null;
function detail(code, keep) {
  openCode = code;
  const r = rows().find(x => x.code === code); if (!r) return closeOv();
  const f = r.flag, es = entries().filter(e => e.c === code).sort((a, b) => b.t - a.t), cr = roundOf(code);
  const note = keep ? ($('#nt')?.value || '') : '';
  $('#sheet').innerHTML = `<div class="row" style="justify-content:space-between;align-items:flex-start"><div><span class="mute">${esc(r.code)} · ${esc(r.barcode)}</span><h2 style="font-size:24px;margin-top:4px">${esc(r.desc)}</h2></div><button class="btn sm ghost" id="xc">Close</button></div>
    <div class="tiles"><div class="tile"><b>${r.extra ? '—' : fmt(r.qty)}</b><span>system qty${r.uom ? ' (' + esc(r.uom) + ')' : ''}</span></div><div class="tile"><b>${r.counted === null ? '—' : fmt(r.counted)}</b><span>counted${cr ? ' (recount ' + cr + ')' : ''}</span></div><div class="tile${r.v ? ' hi' : ''}"><b>${r.v === null ? '—' : (r.v > 0 ? '+' : '') + fmt(r.v)}</b><span>variance</span></div></div>
    <p><span class="st ${r.st}">${r.extra ? 'Not on sheet' : STATUS[r.st]}</span>${f?.note ? ' <span class="mute">Note: ' + esc(f.note) + '</span>' : ''}${f?.by && f.status ? ` <span class="mute">· ${f.status === 'ok' ? 'accepted' : 'flagged'} by ${esc(uname(f.by))}, ${when(f.t)}</span>` : ''}</p>
    <h3 style="margin-top:14px">Who counted</h3><ul class="list">${es.map(e => `<li style="${e.x || (e.r || 0) !== cr ? 'opacity:.5' : ''}"><div><b>${esc(uname(e.user))}</b><br><span class="mute">${when(e.t)}${e.loc ? ' · ' + esc(e.loc) : ''}${(e.r || 0) ? ' · recount ' + e.r : ''}${e.ed ? ' · changed from ' + fmt(e.pq) + ' at ' + when(e.ed) : ''}${e.x ? ' · removed by counter' : (e.r || 0) !== cr ? ' · set aside by recount' : ''}</span></div><span class="q">${fmt(e.q)}${esc(uomOf(e.c))}</span></li>`).join('') || '<li class="mute">Nobody has counted this item yet.</li>'}</ul>
    <label for="nt">Note for the counters <span class="mute">(optional)</span></label><input id="nt" placeholder="e.g. Check the store room too" value="${esc(note)}">
    <div class="row" style="margin-top:12px"><button class="btn yel" id="rcB">Ask for a recount</button>${r.counted !== null && f?.status !== 'ok' ? '<button class="btn" id="okB">Accept this count</button>' : ''}${f?.status ? '<button class="btn ghost" id="clB">Clear status</button>' : ''}</div>
    <p class="mute" style="margin-top:10px">A recount sets the current counts aside and puts the item on the Recount list of the people who counted it (everyone, if nobody has counted it yet). It leaves everyone's list as soon as one of them recounts. The old counts stay visible here.</p>`;
  $('#ov').hidden = false;
  $('#xc').onclick = closeOv;
  const save = body => Store.saveFlag(S.outlet, code, { code, round: f?.round || 0, by: S.me.uid, t: Date.now(), note: '', ...body }).catch(err => toast('Not saved: ' + errText(err)));
  $('#rcB').onclick = () => save({ status: 'recount', round: (f?.round || 0) + 1, note: $('#nt').value.trim(), who: [...(aggregate().get(code)?.users || [])] });
  if ($('#okB')) $('#okB').onclick = () => save({ status: 'ok', note: $('#nt').value.trim() || f?.note || '' });
  if ($('#clB')) $('#clB').onclick = () => save({ status: '', note: '' });
}
function closeOv() { $('#ov').hidden = true; openCode = null; }
$('#ov').onclick = e => { if (e.target.id === 'ov') closeOv(); };
document.addEventListener('keydown', e => { if (e.key === 'Escape' && !$('#ov').hidden) closeOv(); });

function csvText() {
  const q = v => /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : String(v);
  const lines = [['Outlet', 'Item code', 'Description', 'Barcode','UOM','System qty','Counted qty', 'Variance', 'Status', 'Zero qty item', 'Counted by', 'Last counted']];
  for (const r of rows()) lines.push([outletName(S.outlet), r.code, r.desc, r.barcode, r.uom || '', r.extra ? '' : r.qty, r.counted ?? '', r.v ?? '', r.extra ? 'Not on sheet' : STATUS[r.st], r.z ? 'Yes' : '', r.users.map(uname).join('; '), when(r.last)]);
  return lines.map(l => l.map(q).join(',')).join('\r\n');
}
async function exportCsv(copy) {
  const t = csvText();
  if (copy) { try { await navigator.clipboard.writeText(t); toast('Table copied. Paste it into Excel.'); } catch { toast('Copy was blocked by the browser.'); } return; }
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob(['﻿' + t], { type: 'text/csv' }));
  a.download = `stock-count-${outletName(S.outlet).replace(/[^\w-]+/g, '-')}-${new Date().toLocaleDateString('en-CA')}.csv`;
  document.body.appendChild(a); a.click(); a.remove(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}

/* ---------- setup (admin) ---------- */
let parsed = null;
const outletOpts = (sel, withAll) => (withAll ? `<option value="all" ${sel === 'all' ? 'selected' : ''}>All outlets</option>` : '') + liveOuts().map(o => `<option value="${esc(o.id)}" ${o.id === sel ? 'selected' : ''}>${esc(o.name)}</option>`).join('');
V.setup = {
  mount() {
    $('#main').innerHTML = `<section class="band narrow" style="max-width:860px">
      <div class="box"><h3>1. Outlets</h3><p class="mute">Add each of your outlets. Every outlet has its own stock sheet, counters and review.</p>
        <form id="of" class="row" autocomplete="off"><input id="on" placeholder="Outlet name, e.g. Kandy" required><button class="btn">Add outlet</button></form><ul class="list" id="ol"></ul></div>
      <div class="box"><h3>2. Stock sheet</h3><p class="mute">Upload one Excel (.xlsx) or CSV file per outlet, with columns for item code, description, barcode and system quantity. The first row should be the column names. For items with more than one barcode, add more columns named Barcode 2, Barcode 3 and so on, or put the barcodes in one cell separated by commas. Items with zero quantity in the system can go on a second sheet of the same Excel file.</p>
        <label for="so">Outlet</label><select id="so"></select><p id="cur"></p><input type="file" id="sf" accept=".xlsx,.xls,.csv,text/csv"><div id="map"></div><p class="note" id="sm"></p></div>
      <div class="box"><h3>3. Staff logins</h3><p class="mute">Counters can count at their outlet. Supervisors can also review variances and ask for recounts. Admins can also do this setup. Passwords need at least 6 characters.</p>
        <form id="uf" autocomplete="off"><div class="row"><input id="nu" placeholder="Username e.g. nimal" autocapitalize="off" spellcheck="false" required><input id="nn" placeholder="Full name" required></div>
        <div class="row" style="margin-top:8px"><input id="np" placeholder="Password" required autocomplete="new-password"><select id="nr"><option value="staff">Counter</option><option value="supervisor">Supervisor</option><option value="admin">Admin</option></select><select id="nuo" aria-label="Outlet"></select><button class="btn">Add login</button></div></form>
        <p class="note" id="um"></p><ul class="list" id="ul"></ul><ul class="list" id="ulr"></ul>
        <p class="mute"><b>Lock</b> stops a login at once, even on a phone that is already signed in. <b>Reset password</b> gives someone a new password when they forget theirs; they keep their name, outlet and counts. <b>Remove</b> takes a login away for good (you can restore it below); everything they counted stays, with their name. Everyone can also change their own password with the Password button at the top.</p></div>
      <div class="box"><h3>4. Counting rules</h3><label style="display:flex;gap:10px;align-items:center;font-weight:600"><input type="checkbox" id="bl" style="width:22px;min-height:22px"> Hide system quantity from counters (blind count, recommended)</label></div>
      <div class="box"><h3>Start over</h3><p class="mute">After testing, clear the counts and recount flags of the outlet chosen at the top before the real count. Logins and stock sheets stay.</p><button class="btn red" id="clr">Clear counts for this outlet</button></div></section>`;
    $('#of').onsubmit = async e => {
      e.preventDefault(); const name = $('#on').value.trim(); if (!name) return;
      const outlets = [...(S.settings.outlets || []), { id: 'o' + rid(), name }];
      try { await Store.saveSettings({ ...S.settings, outlets }); $('#on').value = ''; } catch (err) { toast('Not saved: ' + errText(err)); }
    };
    $('#sf').onchange = e => readSheet(e.target.files[0]);
    $('#uf').onsubmit = async e => {
      e.preventDefault();
      const un = $('#nu').value.trim().toLowerCase(), pw = $('#np').value, role = $('#nr').value, outlet = $('#nuo').value;
      if (!/^[a-z0-9._-]{2,30}$/.test(un)) return $('#um').innerHTML = '<span class="err">Username: 2–30 letters or numbers, no spaces.</span>';
      if (pw.length < 6) return $('#um').innerHTML = '<span class="err">Password needs at least 6 characters.</span>';
      if (role === 'staff' && outlet === 'all') return $('#um').innerHTML = '<span class="err">Choose the outlet this counter works at.</span>';
      if (!outlet) return $('#um').innerHTML = '<span class="err">Add an outlet first.</span>';
      const btn = e.submitter; btn.disabled = true; $('#um').textContent = 'Creating login…';
      try { await Store.createUser({ username: un, name: $('#nn').value.trim(), role, outlet, password: pw }); $('#uf').reset(); this.fillSelects(); $('#um').textContent = `Added ${un}. Give them the username and password.`; }
      catch (err) { $('#um').innerHTML = '<span class="err">' + esc(errText(err)) + '</span>'; }
      btn.disabled = false;
    };
    $('#so').onchange = () => { $('#map').innerHTML = ''; parsed = null; $('#sf').value = ''; this.update(); };
    $('#bl').onchange = e => Store.saveSettings({ ...S.settings, blind: e.target.checked }).catch(err => toast('Not saved: ' + errText(err)));
    $('#clr').onclick = async () => { if (!S.outlet) return; if (!await ask(`Clear every count and recount flag for ${outletName(S.outlet)}? This cannot be undone.`, 'Clear counts')) return; try { await Store.clearCounts(S.outlet); S.local = {}; toast('Counts cleared for ' + outletName(S.outlet) + '.'); } catch (err) { toast('Could not clear: ' + errText(err)); } };
    this.fillSelects(); this.update();
  },
  fillSelects() {
    const so = $('#so').value || S.outlet; $('#so').innerHTML = outletOpts(so, false) || '<option value="">Add an outlet first</option>';
    const nuo = $('#nuo').value || S.outlet; $('#nuo').innerHTML = outletOpts(nuo, true);
  },
  update() {
    const outs = S.settings.outlets || [];
    const live = outs.filter(o => !o.removed), gone = outs.filter(o => o.removed);
    if ($('#so').options.length !== (live.length || 1) || $('#nuo').options.length !== live.length + 1) this.fillSelects();
    const staffAt = id => S.users.filter(u => u.outlet === id && !u.removed && !u.replacedBy);
    $('#ol').innerHTML = (live.map(o => `<li><div><b>${esc(o.name)}</b> <span class="mute">${(S.metas['sheet_' + o.id]?.total || 0).toLocaleString()} items · ${S.users.filter(u => u.outlet === o.id && u.active).length} logins</span></div><div class="row"><button class="btn sm ghost" data-ren="${esc(o.id)}">Rename</button><button class="btn sm red" data-orm="${esc(o.id)}">Remove</button></div></li>`).join('') || '<li class="mute">No outlets yet.</li>')
      + (gone.length ? `<li class="mute" style="font-weight:700">Removed outlets (sheet and counts kept)</li>` + gone.map(o => `<li style="opacity:.6"><div><b>${esc(o.name)}</b> <span class="mute">removed</span></div><button class="btn sm ghost" data-ors="${esc(o.id)}">Restore</button></li>`).join('') : '');
    const setRemoved = (id, removed) => Store.saveSettings({ ...S.settings, outlets: outs.map(o => o.id === id ? { ...o, removed, removedAt: removed ? Date.now() : null } : o) });
    for (const b of document.querySelectorAll('[data-orm]')) b.onclick = async () => {
      const id = b.dataset.orm, nm = outletName(id), who = staffAt(id);
      if (who.length) return toast(`${nm} still has ${who.length} login${who.length > 1 ? 's' : ''} (${who.slice(0, 5).map(u => u.name || u.username).join(', ')}${who.length > 5 ? '…' : ''}). Move them to another outlet or remove them first.`);
      let has = false; try { has = await Store.hasCounts(id); } catch {}
      if (has && !closed(id)) return toast(`${nm} has a count that is still open. Close it in Review first (choose ${nm} at the top).`);
      if (!await ask(`Remove ${nm}? It disappears from the lists. Its stock sheet and counts are kept, and you can restore it later.`, 'Remove outlet')) return;
      setRemoved(id, true).then(() => toast(nm + ' removed.'), err => toast('Not saved: ' + errText(err)));
    };
    for (const b of document.querySelectorAll('[data-ors]')) b.onclick = () => setRemoved(b.dataset.ors, false).then(() => toast(outletName(b.dataset.ors) + ' restored.'), err => toast('Not saved: ' + errText(err)));
    for (const b of document.querySelectorAll('[data-ren]')) b.onclick = async () => { const name = await ask('New name for ' + outletName(b.dataset.ren) + ':', 'Save', true); if (!name) return; Store.saveSettings({ ...S.settings, outlets: outs.map(o => o.id === b.dataset.ren ? { ...o, name: name.trim() } : o) }).catch(err => toast('Not saved: ' + errText(err))); };
    const so = $('#so').value, sh = S.metas['sheet_' + so];
    $('#cur').innerHTML = !so ? '' : sh ? `Current sheet: <b>${(sh.total || 0).toLocaleString()} items</b> from ${esc(sh.file || 'upload')}, ${when(sh.at)}.` : '<b>No sheet uploaded for this outlet yet.</b>';
    $('#bl').checked = S.settings.blind !== false;
    $('#ul').innerHTML = S.users.filter(u => !u.replacedBy && !u.removed).sort((a, b) => (a.username || '').localeCompare(b.username || '')).map(u => `<li style="${u.active ? '' : 'opacity:.5'}"><div><b>${esc(u.name)}</b> <span class="mute">${esc(u.username)}${u.active ? '' : ' · locked'}</span></div>
      <div class="row">${u.id !== S.me.uid ? `<select data-role="${esc(u.id)}" aria-label="Role" style="width:auto">${Object.entries(ROLES).map(([k, l]) => `<option value="${k}" ${u.role === k ? 'selected' : ''}>${l}</option>`).join('')}</select><select data-out="${esc(u.id)}" aria-label="Outlet" style="width:auto">${outletOpts(u.outlet, u.role !== 'staff')}</select><button class="btn sm ghost" data-rp="${esc(u.id)}">Reset password</button><button class="btn sm ${u.active ? 'red' : 'ghost'}" data-off="${esc(u.id)}">${u.active ? 'Lock' : 'Unlock'}</button><button class="btn sm red" data-urm="${esc(u.id)}">Remove</button>` : `<span class="mute">${ROLES[u.role]} · ${esc(outletName(u.outlet))} (you)</span>`}</div></li>`).join('');
    const sv = (id, patch) => Store.saveUser(id, patch).catch(err => toast('Not saved: ' + errText(err)));
    for (const s of document.querySelectorAll('[data-role]')) s.onchange = () => {
      const o = document.querySelector(`[data-out="${CSS.escape(s.dataset.role)}"]`);
      if (s.value === 'staff' && o && o.value === 'all') { toast('A counter must work at one outlet. Choose the outlet first, then make them a counter.'); s.value = s.dataset.was || s.querySelector('[selected]')?.value || 'supervisor'; return; }
      sv(s.dataset.role, { role: s.value });
    };
    for (const s of document.querySelectorAll('[data-out]')) s.onchange = () => {
      const r = document.querySelector(`[data-role="${CSS.escape(s.dataset.out)}"]`);
      if (s.value === 'all' && r && r.value === 'staff') { toast('A counter can only be set to one outlet.'); s.value = s.querySelector('[selected]')?.value || ''; return; }
      sv(s.dataset.out, { outlet: s.value });
    };
    for (const b of document.querySelectorAll('[data-off]')) b.onclick = async () => {
      const u = S.users.find(x => x.id === b.dataset.off); if (!u) return;
      if (u.active && !await ask(`Lock ${u.name || u.username}? They are signed out at once and can't see or save anything until you unlock them.`, 'Lock')) return;
      Store.saveUser(u.id, { active: !u.active }).then(() => toast((u.active ? 'Locked ' : 'Unlocked ') + (u.name || u.username) + '.'), err => toast('Not saved: ' + errText(err)));
    };
    const goneU = S.users.filter(u => u.removed && !u.replacedBy);
    $('#ulr').innerHTML = goneU.length ? `<li class="mute" style="font-weight:700">Removed logins (their counts are kept)</li>` + goneU.map(u => `<li style="opacity:.6"><div><b>${esc(u.name)}</b> <span class="mute">${esc(u.username)} · removed</span></div><button class="btn sm ghost" data-urs="${esc(u.id)}">Restore</button></li>`).join('') : '';
    for (const b of document.querySelectorAll('[data-urm]')) b.onclick = async () => {
      const u = S.users.find(x => x.id === b.dataset.urm); if (!u) return;
      if (!await ask(`Remove ${u.name || u.username}? They are signed out at once and can't sign in again. Everything they counted stays, with their name on it.`, 'Remove login')) return;
      Store.saveUser(u.id, { active: false, removed: true, removedAt: Date.now() }).then(() => toast('Removed ' + (u.name || u.username) + '.'), err => toast('Not saved: ' + errText(err)));
    };
    for (const b of document.querySelectorAll('[data-urs]')) b.onclick = () => { const u = S.users.find(x => x.id === b.dataset.urs); if (!u) return; Store.saveUser(u.id, { active: true, removed: false }).then(() => toast('Restored ' + (u.name || u.username) + '. They can sign in again with their old password.'), err => toast('Not saved: ' + errText(err))); };
    for (const b of document.querySelectorAll('[data-rp]')) b.onclick = async () => {
      const u = S.users.find(x => x.id === b.dataset.rp); if (!u) return;
      const pw = await ask(`New password for ${u.name || u.username} (at least 6 characters). Their phone will be signed out, so check it has no yellow "waiting to send" bar first.`, 'Reset password', true);
      if (pw === false || pw == null) return;
      if (String(pw).length < 6) return toast('Password needs at least 6 characters. Nothing was changed.');
      toast('Resetting password…');
      try { await Store.resetPassword(u, String(pw)); toast(`Password reset. Give ${u.username} the new password.`); }
      catch (err) { toast('Not reset: ' + errText(err)); }
    };
  }
};
function loadScript(srcs) { return new Promise((res, rej) => { let i = 0; const next = () => { if (i >= srcs.length) return rej(new Error('Could not load a helper library. Check the internet connection.')); const s = document.createElement('script'); s.src = srcs[i++]; s.onload = res; s.onerror = () => { s.remove(); next(); }; document.head.appendChild(s); }; next(); }); }
function parseCsv(t) { const out = []; let row = [], f = '', q = false; for (let i = 0; i < t.length; i++) { const c = t[i]; if (q) { if (c === '"') { if (t[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; } else if (c === '"') q = true; else if (c === ',') { row.push(f); f = ''; } else if (c === '\n' || c === '\r') { if (c === '\r' && t[i + 1] === '\n') i++; row.push(f); out.push(row); row = []; f = ''; } else f += c; } if (f !== '' || row.length) { row.push(f); out.push(row); } return out; }
async function readSheet(file) {
  if (!file) return; $('#sm').textContent = 'Reading file…'; $('#map').innerHTML = '';
  try {
    if (!$('#so').value) throw new Error('Add an outlet first.');
    let grid, wb = null;
    if (/\.csv$/i.test(file.name)) grid = parseCsv((await file.text()).replace(/^﻿/, ''));
    else { if (!window.XLSX) await loadScript(['https://cdn.jsdelivr.net/npm/xlsx@0.18.5/dist/xlsx.full.min.js', 'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js']); wb = XLSX.read(await file.arrayBuffer()); grid = toGrid(wb, wb.SheetNames[0]); }
    grid = grid.filter(r => r.some(c => String(c).trim() !== ''));
    if (grid.length < 2) throw new Error('The file has no rows under the header.');
    const head = grid[0].map(h => String(h).trim()), guess = re => head.findIndex(h => re.test(h));
    const g = { code: guess(/item.?code|^code$|sku|item.?no|product.?code/i), desc: guess(/desc|name/i), barcode: guess(/bar|ean|upc/i), qty:guess(/qty|quant|stock|balance|on.?hand|system/i),uom:guess(/uom|unit|measure/i) };
    if (g.code < 0) g.code = head.findIndex((h, i) => /code/i.test(h) && i !== g.barcode);
    parsed = { file: file.name, head, body: grid.slice(1), outlet: $('#so').value, wb };
    const others = wb ? wb.SheetNames.slice(1) : [], zdef = others.find(n => /zero|nil/i.test(n)) || others[0] || '';
    const F = [['code', 'Item code'], ['desc', 'Description'], ['barcode', 'Barcode'], ['qty','System quantity'],['uom','UOM (unit)']];
    $('#map').innerHTML = `<p style="margin-top:12px"><b>${parsed.body.length.toLocaleString()} rows found for ${esc(outletName(parsed.outlet))}.</b> Check which column is which:</p><div class="tiles" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr))">${F.map(([k, l]) => `<div><label for="m_${k}">${l}</label><select id="m_${k}"><option value="-1">(none)</option>${head.map((h, i) => `<option value="${i}" ${g[k] === i ? 'selected' : ''}>${esc(h || 'Column ' + (i + 1))}</option>`).join('')}</select></div>`).join('')}</div>
      <div class="scroll"><table><thead><tr><th>Item code</th><th>Description</th><th>Barcode</th><th class="n">System qty</th><th>UOM</th></tr></thead><tbody id="pv"></tbody></table></div><div class="tiles" style="grid-template-columns:repeat(auto-fit,minmax(170px,1fr));margin-top:10px"><div><label for="m_zero">Zero quantity sheet (items with 0 in the system)</label><select id="m_zero"><option value="">(none)</option>${others.map(n => `<option ${n === zdef ? 'selected' : ''}>${esc(n)}</option>`).join('')}</select></div></div>
      <p class="mute" id="xb"></p><button class="btn yel big" id="imp">Use this sheet for ${esc(outletName(parsed.outlet))}</button>`;
    const pv = () => { const m = F.map(([k]) => +$('#m_' + k).value); $('#pv').innerHTML = parsed.body.slice(0, 5).map(r => `<tr>${m.map((c, j) => `<td class="${j === 3 ? 'n' : ''}">${esc(c >= 0 ? r[c] : '')}</td>`).join('')}</tr>`).join(''); };
    const xb = () => { const x = extraBars(head, +$('#m_barcode').value); $('#xb').textContent = x.length ? 'More barcodes will also be read from: ' + x.map(i => head[i]).join(', ') + '.' : ''; };
    for (const [k] of F) $('#m_' + k).onchange = () => { pv(); xb(); }; pv(); xb();
    $('#sm').textContent = '';
    $('#imp').onclick = importSheet;
  } catch (err) { $('#sm').innerHTML = '<span class="err">' + esc(err.message || err) + '</span>'; }
}
function toGrid(wb, name) { return XLSX.utils.sheet_to_json(wb.Sheets[name], { header: 1, raw: false, defval: '' }).filter(r => r.some(c => String(c).trim() !== '')); }
// Every other column whose name says barcode (Barcode 2, Barcode 3, EAN…) is read too.
function extraBars(head, main) { return head.map((h, i) => i).filter(i => i !== main && /bar.?code|^bar|ean|upc/i.test(head[i])); }
function barsOf(row, cols) { const out = []; for (const c of cols) if (c >= 0) for (const b of String(row[c] ?? '').split(/[,;\r\n]+/)) { const t = b.trim(); if (t && !out.includes(t)) out.push(t); } return out; }
const joinBars = (a, b) => { const s = new Set(String(a || '').split(', ').filter(Boolean)); for (const x of b) s.add(x); return [...s].join(', '); };
async function importSheet() {
  const m = {}; for(const k of ['code','desc','barcode','qty','uom']) m[k] = +$('#m_' + k).value;
  if (m.code < 0 || m.qty < 0) return $('#sm').innerHTML = '<span class="err">Choose the item code and system quantity columns.</span>';
  const by = new Map(); let dup = 0, skip = 0, zn = 0, zboth = 0;
  const bcols = [m.barcode, ...extraBars(parsed.head, m.barcode)];
  for (const r of parsed.body) {
    const code = String(r[m.code] ?? '').trim(); if (!code) { skip++; continue; }
    const bars = barsOf(r, bcols);
    const it = [code, m.desc >= 0 ? String(r[m.desc] ?? '').trim() : '', bars.join(', '), num(r[m.qty]), m.uom >= 0 ? String(r[m.uom] ?? '').trim() : ''];
    if (by.has(code)) { dup++; const o = by.get(code); o[3] += it[3]; o[2] = joinBars(o[2], bars); } else by.set(code, it);
  }
  const zs = $('#m_zero')?.value;
  if (zs && parsed.wb) {
    const zg = toGrid(parsed.wb, zs), zh = (zg[0] || []).map(h => String(h).trim());
    const pick = (k, re) => { const i = zh.findIndex(h => re.test(h)); return i >= 0 ? i : (zh[m[k]] !== undefined && zh[m[k]] === parsed.head[m[k]] ? m[k] : -1); };
    let zc = pick('code', /item.?code|^code$|sku|item.?no|product.?code/i); if (zc < 0) zc = zh.findIndex(h => /code/i.test(h) && !/bar/i.test(h)); if (zc < 0) zc = m.code;
    const zd = pick('desc', /desc|name/i), zb = pick('barcode', /bar|ean|upc/i), zu = pick('uom', /uom|unit|measure/i), zbc = [zb, ...extraBars(zh, zb)];
    for (const r of zg.slice(1)) {
      const code = String(r[zc] ?? '').trim(); if (!code) continue;
      const bars = barsOf(r, zbc);
      if (by.has(code)) { zboth++; const o = by.get(code); o[2] = joinBars(o[2], bars); continue; }
      by.set(code, [code, zd >= 0 ? String(r[zd] ?? '').trim() : '', bars.join(', '), 0, zu >= 0 ? String(r[zu] ?? '').trim() : '', 1]); zn++;
    }
  }
  const items = [...by.values()], o = parsed.outlet, old = S.metas['sheet_' + o];
  if (old && !await ask(`Replace the current ${outletName(o)} sheet (${(old.total || 0).toLocaleString()} items) with this one (${items.length.toLocaleString()} items)? Counts already saved are kept and matched by item code.`, 'Replace sheet')) return;
  $('#imp').disabled = true;
  try {
    await Store.saveSheet(o, items, { file: parsed.file, at: Date.now(), by: S.me.uid }, old, (i, n) => $('#sm').textContent = `Saving… part ${i} of ${n}`);
    $('#sm').innerHTML = `<b>Saved ${items.length.toLocaleString()} items for ${esc(outletName(o))}.</b>${zn ? ` ${zn.toLocaleString()} of them are zero quantity items from the “${esc(zs)}” sheet.` : ''}${zboth ? ` ${zboth} items on the zero sheet were already on the main sheet, so the main sheet quantity was kept.` : ''}${dup ? ` ${dup} repeated item codes were combined (quantities added, barcodes joined).` : ''}${skip ? ` ${skip} rows without an item code were skipped.` : ''}`;
    $('#map').innerHTML = ''; $('#sf').value = '';
  } catch (err) { $('#imp').disabled = false; $('#sm').innerHTML = '<span class="err">Not saved: ' + esc(errText(err)) + '</span>'; }
}

/* ---------- barcode scanning ---------- */
const ZX = ['https://cdn.jsdelivr.net/npm/@zxing/library@0.21.3/umd/index.min.js', 'https://unpkg.com/@zxing/library@0.21.3/umd/index.min.js'];
async function decodePhoto(file) {
  const url = URL.createObjectURL(file), img = new Image();
  await new Promise((r, j) => { img.onload = r; img.onerror = j; img.src = url; });
  const k = Math.min(1, 1600 / Math.max(img.naturalWidth, img.naturalHeight)), cv = document.createElement('canvas');
  cv.width = Math.round(img.naturalWidth * k); cv.height = Math.round(img.naturalHeight * k);
  cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); URL.revokeObjectURL(url);
  if ('BarcodeDetector' in window) { try { const r = await new BarcodeDetector().detect(cv); if (r.length) return r[0].rawValue; } catch {} }
  if (!window.ZXing) await loadScript(ZX);
  const reader = new ZXing.BrowserMultiFormatReader(new Map([[ZXing.DecodeHintType.TRY_HARDER, true]]));
  const im = new Image(); im.src = cv.toDataURL('image/jpeg', .92); await im.decode();
  return (await reader.decodeFromImageElement(im)).getText();
}
async function liveScan() {
  $('#sheet').innerHTML = `<div class="row" style="justify-content:space-between"><h3>Point the camera at the barcode</h3><button class="btn sm ghost" id="xs">Close</button></div><video id="vid" playsinline muted style="margin-top:10px"></video><p class="note" id="vm">Starting camera…</p>`;
  $('#ov').hidden = false; openCode = null; let reader = null, stopped = false;
  const stop = () => { stopped = true; try { reader && reader.reset(); } catch {} closeOv(); };
  $('#xs').onclick = stop;
  try {
    if (!window.ZXing) await loadScript(ZX);
    if (stopped) return;
    reader = new ZXing.BrowserMultiFormatReader();
    const devs = await reader.listVideoInputDevices().catch(() => []);
    const back = devs.find(d => /back|rear|environment/i.test(d.label)) || devs[devs.length - 1];
    await reader.decodeFromVideoDevice(back ? back.deviceId : null, $('#vid'), res => { if (res && !stopped) { const t = res.getText(); stop(); if (navigator.vibrate) navigator.vibrate(80); $('#code').value = t; lookup(t); } });
    if ($('#vm')) $('#vm').textContent = 'Hold steady. It reads by itself.';
  } catch { if ($('#vm')) $('#vm').innerHTML = '<span class="err">The camera could not start.</span> Allow camera access for this site in the phone\'s browser settings, or use “Scan from photo”, or type the number.'; }
}

/* ---------- small UI helpers ---------- */
let tt = null;
function toast(msg, undo) { $('#toastT').textContent = msg; $('#toastB').hidden = !undo; $('#toastB').onclick = () => { undo && undo(); $('#toast').hidden = true; }; $('#toast').hidden = false; clearTimeout(tt); tt = setTimeout(() => $('#toast').hidden = true, undo ? 7000 : 4500); }
function ask(msg, ok, input) {
  return new Promise(res => {
    $('#sheet').innerHTML = `<p style="font-weight:700;font-size:18px">${esc(msg)}</p>${input ? `<input id="ai" ${input.mode ? `inputmode="${input.mode}"` : ''} value="${esc(input.value || '')}">` : ''}<div class="row" style="margin-top:14px"><button class="btn ${input ? '' : 'red'}" id="ay">${esc(ok)}</button><button class="btn ghost" id="an">Cancel</button></div>`;
    $('#ov').hidden = false; openCode = null;
    $('#ay').onclick = () => { const v = input ? $('#ai').value : true; closeOv(); res(v); };
    $('#an').onclick = () => { closeOv(); res(false); };
    if (input) { $('#ai').focus(); $('#ai').select(); }
  });
}
function changePw() {
  $('#sheet').innerHTML = `<form id="pf" autocomplete="off"><h3>Change my password</h3><label for="p0">Current password</label><input id="p0" type="password" required autocomplete="current-password"><label for="p1">New password (6 or more characters)</label><input id="p1" type="password" required minlength="6" autocomplete="new-password"><div class="row" style="margin-top:14px"><button class="btn">Save password</button><button type="button" class="btn ghost" id="pc">Cancel</button></div><p class="note" id="pm"></p></form>`;
  $('#ov').hidden = false; openCode = null;
  $('#pc').onclick = closeOv;
  $('#pf').onsubmit = async e => { e.preventDefault(); $('#pm').textContent = 'Saving…'; try { await Store.changePassword($('#p0').value, $('#p1').value); closeOv(); toast('Password changed.'); } catch (err) { $('#pm').innerHTML = '<span class="err">' + esc(errText(err)) + '</span>'; } };
  $('#p0').focus();
}

start();
