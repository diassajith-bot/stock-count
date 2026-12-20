// Storage + login layer (Firebase: free "Spark" plan).
// Everything that talks to the database or to logins lives in this file.
import { initializeApp, deleteApp } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js';
import { getAuth, initializeAuth, inMemoryPersistence, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut, onAuthStateChanged, updatePassword, EmailAuthProvider, reauthenticateWithCredential } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-auth.js';
import { initializeFirestore, persistentLocalCache, persistentMultipleTabManager, memoryLocalCache, doc, collection, query, where, onSnapshot, setDoc, getDoc, getDocs, deleteDoc, writeBatch, serverTimestamp, limit } from 'https://www.gstatic.com/firebasejs/10.12.2/firebase-firestore.js';

// Usernames are turned into this kind of address for Firebase. No email is ever sent.
const DOMAIN = 'stockcount.app';
// After a password reset the username gets a fresh Firebase login: nimal, then nimal+r2, nimal+r3...
const email = (u, v) => String(u).trim().toLowerCase() + (v > 1 ? '+r' + v : '') + '@' + DOMAIN;
const fkey = code => String(code).replace(/[^A-Za-z0-9_\-]/g, ch => '+' + ch.charCodeAt(0).toString(16));
let app, auth, db;
const list = (q, cb, err) => onSnapshot(q, s => cb(s.docs.map(d => ({ id: d.id, ...d.data() })), { fromCache: s.metadata.fromCache }), e => err && err({ code: e.code, message: e.message }));

export default {
  lowStorage: false,
  async init() {
    const c = window.FIREBASE_CONFIG;
    if (!c || !c.apiKey || /PASTE/.test(c.apiKey)) return 'noconfig';
    app = initializeApp(c);
    auth = getAuth(app);
    // Phones low on storage hang when the database copy on the phone cannot grow. Under ~300 MB free,
    // keep the database copy in memory only; unsent counts are still kept in the small backup queue.
    try { const e = await navigator.storage?.estimate?.(); if (e && e.quota && e.quota - (e.usage || 0) < 300e6) this.lowStorage = true; } catch {}
    try { db = initializeFirestore(app, { localCache: this.lowStorage ? memoryLocalCache() : persistentLocalCache({ tabManager: persistentMultipleTabManager(), cacheSizeBytes: 20e6 }) }); }
    catch { db = initializeFirestore(app, {}); }
    return 'ok';
  },
  onAuth: cb => onAuthStateChanged(auth, u => cb(u ? { uid: u.uid } : null)),
  async setupDone() { try { return (await getDoc(doc(db, 'meta/setup'))).exists(); } catch { return true; } },
  async signIn(un, pw) {
    let v = 1;
    try { const s = await getDoc(doc(db, 'logins', String(un).trim().toLowerCase())); if (s.exists()) v = s.data().v || 1; } catch {}
    return signInWithEmailAndPassword(auth, email(un, v), pw);
  },
  signOut: () => signOut(auth),
  async changePassword(oldPw, newPw) {
    const u = auth.currentUser;
    await reauthenticateWithCredential(u, EmailAuthProvider.credential(u.email, oldPw));
    await updatePassword(u, newPw);
  },
  async createFirstAdmin({ username, name, password }) {
    const cr = await createUserWithEmailAndPassword(auth, email(username), password);
    const uid = cr.user.uid, b = writeBatch(db);
    b.set(doc(db, 'users', uid), { uid, username, name, role: 'admin', outlet: 'all', active: true, at: Date.now() });
    b.set(doc(db, 'meta/setup'), { by: uid, at: Date.now() });
    await b.commit();
    return uid;
  },
  // Makes a login without signing the admin out (uses a second, temporary connection).
  async createUser({ username, name, role, outlet, password }) {
    const a2 = initializeApp(window.FIREBASE_CONFIG, 'creator-' + Date.now());
    try {
      const au2 = initializeAuth(a2, { persistence: inMemoryPersistence });
      const cr = await createUserWithEmailAndPassword(au2, email(username), password);
      const uid = cr.user.uid;
      await signOut(au2);
      await setDoc(doc(db, 'users', uid), { uid, username, name, role, outlet, active: true, at: Date.now() });
      return uid;
    } finally { deleteApp(a2).catch(() => {}); }
  },
  // Reset password: a new Firebase login is made for the same username with the new password;
  // the old login is locked, and the person keeps their name, role, outlet and earlier counts.
  async resetPassword(user, password) {
    const un = user.username;
    let v = 1;
    try { const s = await getDoc(doc(db, 'logins', un)); if (s.exists()) v = s.data().v || 1; } catch {}
    const a2 = initializeApp(window.FIREBASE_CONFIG, 'reset-' + Date.now());
    try {
      const au2 = initializeAuth(a2, { persistence: inMemoryPersistence });
      let cr, tries = 0;
      for (;;) {
        v++;
        try { cr = await createUserWithEmailAndPassword(au2, email(un, v), password); break; }
        catch (e) { if (e?.code !== 'auth/email-already-in-use' || ++tries > 5) throw e; }
      }
      const uid = cr.user.uid;
      await signOut(au2);
      const { id, ...old } = user;
      const olds = [...(old.olds || []), user.uid || id];
      const b = writeBatch(db);
      b.set(doc(db, 'users', uid), { ...old, uid, olds, active: old.active !== false, at: Date.now(), replacedBy: null });
      b.set(doc(db, 'users', id), { active: false, replacedBy: uid }, { merge: true });
      b.set(doc(db, 'logins', un), { v });
      await b.commit();
      return uid;
    } finally { deleteApp(a2).catch(() => {}); }
  },
  async getMe(uid) { const s = await getDoc(doc(db, 'users', uid)); return s.exists() ? { id: s.id, ...s.data() } : null; },
  saveUser: (uid, data) => setDoc(doc(db, 'users', uid), data, { merge: true }),
  watchUsers: (cb, err) => list(collection(db, 'users'), cb, err),
  watchMeta: (cb, err) => list(collection(db, 'meta'), cb, err),
  watchFlags: (outlet, cb, err) => list(query(collection(db, 'flags'), where('outlet', '==', outlet)), cb, err),
  watchCounts: ({ uids, outlet }, cb, err) => list(query(collection(db, 'counts'), uids ? (uids.length > 1 ? where('uid', 'in', uids.slice(0, 30)) : where('uid', '==', uids[0])) : where('outlet', '==', outlet)), cb, err),
  saveSettings: s => setDoc(doc(db, 'meta/settings'), s),
  async hasCounts(outlet) { const s = await getDocs(query(collection(db, 'counts'), where('outlet', '==', outlet), limit(1))); return !s.empty; },
  // Closing a count locks that outlet: no new or changed counts after this moment (checked by the database rules too).
  watchLocks: (cb, err) => list(collection(db, 'locks'), cb, err),
  saveLock: (outlet, closed, uid) => setDoc(doc(db, 'locks', outlet), { outlet, closed, by: uid, at: serverTimestamp() }),
  saveCountDoc: (id, body) => setDoc(doc(db, 'counts', id), body),
  // "Who already counted this item" index: one small document per item, read only when a counter opens that item.
  async getSeen(outlet, code) {
    const s = await getDoc(doc(db, 'seen', outlet + '__' + fkey(code)));
    if (!s.exists()) return [];
    return Object.entries(s.data().e || {}).map(([id, v]) => ({ id, c: code, user: v.u, t: v.t, loc: v.loc, r: v.r, q: v.q, x: v.x }));
  },
  saveSeen: (outlet, code, eid, v) => setDoc(doc(db, 'seen', outlet + '__' + fkey(code)), { outlet, code, e: { [eid]: v } }, { merge: true }),
  saveFlag: (outlet, code, body) => setDoc(doc(db, 'flags', outlet + '__' + fkey(code)), { ...body, outlet }),
  // A counter marks a recount request as done for everyone (only these three fields; see the rules).
  markRecounted: (outlet, code, d) => setDoc(doc(db, 'flags', outlet + '__' + fkey(code)), d, { merge: true }),
  async loadSheet(m) {
    const parts = await Promise.all(Array.from({ length: m.chunks }, (_, i) => getDoc(doc(db, 'sheetchunks', m.outlet + '_' + m.v + '_' + i))));
    return parts.flatMap(p => p.exists() ? p.data().items : []);
  },
  async saveSheet(outlet, items, info, old, progress) {
    const v = Date.now().toString(36), CH = 1200, n = Math.ceil(items.length / CH) || 1;
    for (let i = 0; i < n; i++) { await setDoc(doc(db, 'sheetchunks', outlet + '_' + v + '_' + i), { items: items.slice(i * CH, (i + 1) * CH).map(a => ({ c: a[0], d: a[1], b: a[2], q: a[3], u: a[4] || '', ...(a[5] ? { z: 1 } : {}) })) }); progress && progress(i + 1, n); }
    await setDoc(doc(db, 'meta', 'sheet_' + outlet), { ...info, outlet, v, chunks: n, total: items.length });
    if (old) for (let i = 0; i < old.chunks; i++) await deleteDoc(doc(db, 'sheetchunks', outlet + '_' + old.v + '_' + i)).catch(() => {});
  },
  async clearCounts(outlet) {
    for (const c of ['counts', 'flags', 'seen']) {
      const s = await getDocs(query(collection(db, c), where('outlet', '==', outlet)));
      for (let i = 0; i < s.docs.length; i += 400) { const b = writeBatch(db); s.docs.slice(i, i + 400).forEach(d => b.delete(d.ref)); await b.commit(); }
    }
  }
};
