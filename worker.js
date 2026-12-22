// Domo & Nido marketing dashboard — Cloudflare Worker
// Data: ThinkReservations API (read-only) -> D1. Login: email + password. Briefings: Anthropic API.
import PAGE from './dashboard.html';

const PROPS = {
  domo: { name: 'Domo', hotelVar: 'DOMO_HOTEL_ID', keyVar: 'DOMO_THINK_KEY', start: '2024-12', capacity: 13,
          exclude: /^(room 14|retreat buyout|hold)$/i, barRateType: '36602', directRateType: '46171' },
  nido: { name: 'Nido', hotelVar: 'NIDO_HOTEL_ID', keyVar: 'NIDO_THINK_KEY', start: '2026-11', capacity: 13,
          exclude: /hold|buyout/i, barRateType: null },
};

// Targets. 2026: official $1,002,092; Dec 2026 working goal $170k. 2027: balanced occupancy + rate plan (~$1.28M).
const TARGETS = {
  domo: {
    annual: { '2026': 1002092, '2027': 1278000 },
    months: {
      '2026-06': { rev: 55000 }, '2026-07': { rev: 65000 }, '2026-08': { rev: 60000 }, '2026-09': { rev: 25000 },
      '2026-10': { rev: 20000 }, '2026-11': { rev: 70000 }, '2026-12': { rev: 170000 },
      '2027-01': { rev: 163000, occ: 78, adr: 520 }, '2027-02': { rev: 172000, occ: 90, adr: 525 },
      '2027-03': { rev: 202000, occ: 88, adr: 570 }, '2027-04': { rev: 131000, occ: 78, adr: 430 },
      '2027-05': { rev: 62000, occ: 72, adr: 215 }, '2027-06': { rev: 49000, occ: 66, adr: 190 },
      '2027-07': { rev: 64000, occ: 60, adr: 265 }, '2027-08': { rev: 60000, occ: 60, adr: 250 },
      '2027-09': { rev: 43000, occ: 60, adr: 185 }, '2027-10': { rev: 23000, occ: 35, adr: 165 },
      '2027-11': { rev: 81000, occ: 58, adr: 360 }, '2027-12': { rev: 226000, occ: 70, adr: 800 },
    },
  },
  nido: { annual: {}, months: {} },
};
const COMMISSION = { 'Expedia Collect': 0.20, Expedia: 0.20, 'Booking.com': 0.18, Airbnb: 0.155 }; // Booking.com 18%: every 2026 reservation in the extranet export (Dec 7, 2026)
// Channels whose ThinkReservations amounts arrive already net of commission (confirmed in Expedia Partner Central, Nov 28 2026)
const NET_CHANNELS = ['Expedia Collect'];

// ---------- date helpers (Costa Rica time, UTC-6, no DST) ----------
const crNow = () => new Date(Date.now() - 6 * 3600e3);
const today = () => crNow().toISOString().slice(0, 10);
const ymOf = d => d.slice(0, 7);
function addMonths(ym, n) { let [y, m] = ym.split('-').map(Number); m += n; while (m > 12) { m -= 12; y++; } while (m < 1) { m += 12; y--; } return `${y}-${String(m).padStart(2, '0')}`; }
function addDays(d, n) { const t = new Date(d + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }
function lastDay(ym) { const [y, m] = ym.split('-').map(Number); return `${ym}-${String(new Date(Date.UTC(y, m, 0)).getUTCDate()).padStart(2, '0')}`; }
function monthsBetween(a, b) { const out = []; for (let m = a; m <= b; m = addMonths(m, 1)) out.push(m); return out; }
function season(d) { const md = d.slice(5); if (md >= '12-20' || md <= '01-05') return 'Holidays'; if (md >= '12-15' || md <= '04-30') return 'High'; if ((md >= '07-01' && md <= '08-31') || (md >= '12-01' && md <= '12-14')) return 'Shoulder'; return 'Green'; }
function chan(c) { c = c || ''; if (/expedia/i.test(c)) return /expediacollect/i.test(c) ? 'Expedia Collect' : 'Expedia'; if (/booking\.com/i.test(c)) return 'Booking.com'; if (/airbnb/i.test(c)) return 'Airbnb'; if (/^online/i.test(c)) return 'Website'; if (/phone/i.test(c)) return 'Phone'; return c || 'Other'; }

// ---------- schema ----------
const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS items(prop TEXT, id TEXT, rid TEXT, ym TEXT, d TEXT, amt REAL, type TEXT, q REAL, occ INTEGER, ch TEXT, li_created TEXT, res_created TEXT, arr TEXT, dep TEXT, PRIMARY KEY(prop,id))`,
  `CREATE INDEX IF NOT EXISTS items_ym ON items(prop,ym)`,
  `CREATE INDEX IF NOT EXISTS items_d ON items(prop,d)`,
  `CREATE TABLE IF NOT EXISTS otb_daily(prop TEXT, asof TEXT, ym TEXT, rev REAL, rn REAL, room_rev REAL, PRIMARY KEY(prop,asof,ym))`,
  `CREATE TABLE IF NOT EXISTS rates(prop TEXT, asof TEXT, d TEXT, rt TEXT, price REAL, PRIMARY KEY(prop,asof,d,rt))`,
  `CREATE TABLE IF NOT EXISTS kv(k TEXT PRIMARY KEY, v TEXT, updated TEXT)`,
  `CREATE TABLE IF NOT EXISTS users(email TEXT PRIMARY KEY, hash TEXT, role TEXT, invite TEXT, invite_exp INTEGER, last_login TEXT, created TEXT)`,
  `CREATE TABLE IF NOT EXISTS sync_log(prop TEXT, ym TEXT, at TEXT, n INTEGER, err TEXT, PRIMARY KEY(prop,ym))`,
];
SCHEMA.push(`CREATE TABLE IF NOT EXISTS compset(prop TEXT, asof TEXT, d TEXT, hotel TEXT, price REAL, soldout INTEGER, PRIMARY KEY(prop,asof,d,hotel))`,
  `CREATE TABLE IF NOT EXISTS demand(prop TEXT, asof TEXT, region TEXT, d TEXT, demand REAL, prev REAL, PRIMARY KEY(prop,asof,region,d))`,
  `CREATE TABLE IF NOT EXISTS compset_meta(prop TEXT, asof TEXT, source TEXT, file TEXT, by TEXT, at TEXT, stats TEXT, PRIMARY KEY(prop,asof))`);
let schemaOk = false;
async function ensureSchema(db) {
  if (schemaOk) return;
  await db.batch(SCHEMA.map(s => db.prepare(s)));
  const cols = (await db.prepare('PRAGMA table_info(items)').all()).results.map(c => c.name);
  if (!cols.includes('cat')) await db.prepare('ALTER TABLE items ADD COLUMN cat TEXT').run();
  const rc = (await db.prepare('PRAGMA table_info(res)').all()).results.map(c => c.name);
  if (!rc.includes('cust')) await db.prepare('ALTER TABLE res ADD COLUMN cust TEXT').run();
  if (!rc.includes('paid')) await db.prepare('ALTER TABLE res ADD COLUMN paid REAL').run();
  schemaOk = true;
}
function catOf(name) { name = name || ''; if (/loft/i.test(name)) return 'Loft'; if (/corner/i.test(name)) return 'Corner'; if (/queen/i.test(name)) return 'Queen'; if (/king/i.test(name)) return 'King'; return name || 'Other'; }
const CH_GROUP = c => (c === 'Website' || c === 'Phone') ? 'Direct' : /^Expedia/.test(c) ? 'Expedia' : c;
async function kvGet(db, k) { const r = await db.prepare('SELECT v, updated FROM kv WHERE k=?').bind(k).first(); return r ? { v: r.v, updated: r.updated } : null; }
async function kvSet(db, k, v) { await db.prepare('INSERT OR REPLACE INTO kv(k,v,updated) VALUES(?,?,?)').bind(k, typeof v === 'string' ? v : JSON.stringify(v), new Date().toISOString()).run(); }

// ---------- ThinkReservations ----------
async function think(env, p, path) {
  const cfg = PROPS[p]; const hotel = env[cfg.hotelVar]; const key = env[cfg.keyVar];
  const r = await fetch(`https://api.thinkreservations.com/v1/hotels/${hotel}${path}`, { headers: { Authorization: 'Bearer ' + key, Accept: 'application/json' } });
  if (!r.ok) { const t = await r.text(); throw new Error(`Think ${r.status} ${path.split('?')[0]}: ${t.slice(0, 160)}`); }
  return r.json();
}
async function loadRooms(env, db, p) {
  const k = 'rooms:' + p; const have = await kvGet(db, k);
  if (have && have.updated.slice(0, 10) === today()) { const v = JSON.parse(have.v); if (v.typeNames) return v; }
  const j = await think(env, p, '/rooms'); const list = j.content || j;
  let typeNames = {}; try { const tj = await think(env, p, '/room_types'); (tj.content || tj).forEach(t => { typeNames[t.id] = t.name; }); } catch (e) { typeNames = { _err: e.message.slice(0, 120) }; }
  const roomType = Object.fromEntries(list.map(r => [r.id, r.roomTypeId]));
  const excluded = list.filter(r => PROPS[p].exclude.test(r.name || '')).map(r => r.id);
  const sellable = list.filter(r => !PROPS[p].exclude.test(r.name || ''));
  const info = { excluded, capacity: sellable.length || PROPS[p].capacity, roomTypes: [...new Set(sellable.map(r => r.roomTypeId))], typeNames, roomType, roomNames: Object.fromEntries(list.map(r => [r.id, r.name])) };
  await kvSet(db, k, info); return info;
}
async function syncMonth(env, db, p, ym, rooms) {
  const ex = new Set(rooms.excluded); const items = new Map();
  let page = 0, pages = 1;
  while (page < pages) {
    const j = await think(env, p, `/reservations?stay_on_start_date=${ym}-01&stay_on_end_date=${lastDay(ym)}&page=${page}&size=1000`);
    for (const r of j.content || []) {
      const bks = r.bookings || []; const arr0 = bks.map(b => b.startDate).sort()[0] || null; const dep0 = bks.map(b => b.endDate).sort().slice(-1)[0] || null;
      const add = (li, b) => {
        if (li.canceled || !li.billingDate || li.billingDate.slice(0, 7) !== ym) return;
        const roomId = li.roomId || (b && b.roomId);
        const occ = (li.billingType === 'room' && !ex.has(roomId)) ? 1 : 0;
        items.set(li.id, [p, String(li.id), String(r.id), ym, li.billingDate, +li.amount || 0, li.billingType || '', +li.quantity || 1, occ, chan(r.channel),
          (li.createdAt || r.createdAt || '').slice(0, 10), (r.createdAt || '').slice(0, 10), (b && b.startDate) || arr0, (b && b.endDate) || dep0,
          catOf((rooms.typeNames || {})[(b && b.roomTypeId) || (rooms.roomType || {})[roomId]])]);
      };
      bks.forEach(b => (b.lineItems || []).forEach(li => add(li, b)));
      (r.lineItems || []).forEach(li => add(li, null));
    }
    pages = j.totalPages ?? 1; page++;
  }
  // only write what changed (D1 free plan: 100k row writes/day)
  const rows = [...items.values()];
  const have = new Map((await db.prepare('SELECT id, rid, d, amt, type, q, occ, ch, li_created, res_created, arr, dep, cat FROM items WHERE prop=? AND ym=? AND id NOT LIKE \'c:%\'').bind(p, ym).all()).results
    .map(r => [r.id, [r.rid, r.d, +r.amt, r.type, +r.q, +r.occ, r.ch, r.li_created, r.res_created, r.arr, r.dep, r.cat].join('|')]));
  const changed = rows.filter(r => have.get(r[1]) !== [r[2], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12], r[13], r[14]].join('|'));
  const keep = new Set(rows.map(r => r[1])); const gone = [...have.keys()].filter(id => !keep.has(id));
  const stmts = [];
  for (let i = 0; i < gone.length; i += 50) { const c = gone.slice(i, i + 50); stmts.push(db.prepare(`DELETE FROM items WHERE prop=? AND id IN (${c.map(() => '?').join(',')})`).bind(p, ...c)); }
  for (let i = 0; i < changed.length; i += 6) { // D1: max 100 bound parameters per statement
    const chunk = changed.slice(i, i + 6);
    stmts.push(db.prepare('INSERT OR REPLACE INTO items(prop,id,rid,ym,d,amt,type,q,occ,ch,li_created,res_created,arr,dep,cat) VALUES ' + chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')).bind(...chunk.flat()));
  }
  for (let i = 0; i < rows.length; i += 50) { const c = rows.slice(i, i + 50).map(r => 'c:' + r[1]); stmts.push(db.prepare(`DELETE FROM items WHERE prop=? AND id IN (${c.map(() => '?').join(',')})`).bind(p, ...c)); }
  const logged = await db.prepare('SELECT 1 FROM sync_log WHERE prop=? AND ym=?').bind(p, ym).first();
  if (!logged || stmts.length) stmts.push(db.prepare('INSERT OR REPLACE INTO sync_log VALUES(?,?,?,?,NULL)').bind(p, ym, new Date().toISOString(), rows.length));
  if (stmts.length) await db.batch(stmts);
  return `${rows.length} (${changed.length} changed, ${gone.length} removed)`;
}
// Cancelled reservations: Think's stay-date filter leaves them out, but they still carry live charges
// (cancellation fees, dated the day of cancellation) that Think's Revenue by Date report counts. Stored with id prefix "c:".
// Think limits created-date queries to a short range, so they are pulled in 60-day windows by reservation creation date.
function cancWindows(t) { const w = []; for (let a = '2024-01-01'; a <= t; a = addDays(a, 60)) { const b = addDays(a, 59); w.push([a, b < t ? b : t]); } return w; }
async function syncCanceled(env, db, p, rooms, a, b) {
  // Any live charge the stay-month sync didn't store (cancelled or no-show bookings, fees dated outside the stay) is kept here.
  const known = new Set((await db.prepare("SELECT id FROM items WHERE prop=? AND id NOT LIKE 'c:%'").bind(p).all()).results.map(r => r.id));
  const maxYm = addMonths(ymOf(today()), 15);
  const items = new Map(); const resRows = []; let page = 0, pages = 1, nres = 0;
  while (page < pages) {
    const j = await think(env, p, `/reservations?created_at_start_date_time=${a}T00:00:00Z&created_at_end_date_time=${b}T23:59:59Z&page=${page}&size=1000`);
    for (const r of j.content || []) {
      nres++; resRows.push(resRow(p, r));
      const bks = r.bookings || []; const arr0 = bks.map(x => x.startDate).sort()[0] || null; const dep0 = bks.map(x => x.endDate).sort().slice(-1)[0] || null;
      const add = (li, bk) => {
        if (li.canceled || !li.billingDate || !(+li.amount) || known.has(String(li.id)) || li.billingDate.slice(0, 7) < PROPS[p].start || li.billingDate.slice(0, 7) > maxYm) return;
        const roomId = li.roomId || (bk && bk.roomId); const id = 'c:' + li.id;
        items.set(id, [p, id, String(r.id), li.billingDate.slice(0, 7), li.billingDate, +li.amount, li.billingType || '', +li.quantity || 1, 0, chan(r.channel),
          (li.createdAt || r.canceledAt || r.createdAt || '').slice(0, 10), (r.createdAt ? new Date(r.createdAt).toISOString().slice(0, 10) : ''), (bk && bk.startDate) || arr0, (bk && bk.endDate) || dep0,
          catOf((rooms.typeNames || {})[(bk && bk.roomTypeId) || (rooms.roomType || {})[roomId]])]);
      };
      bks.forEach(bk => (bk.lineItems || []).forEach(li => add(li, bk)));
      (r.lineItems || []).forEach(li => add(li, null));
    }
    pages = j.totalPages ?? 1; page++;
  }
  const rows = [...items.values()];
  const have = new Map((await db.prepare("SELECT id, rid, d, amt, type, q, occ, ch, li_created, res_created, arr, dep, cat FROM items WHERE prop=? AND id LIKE 'c:%' AND res_created BETWEEN ? AND ?").bind(p, a, b).all()).results
    .map(r => [r.id, [r.rid, r.d, +r.amt, r.type, +r.q, +r.occ, r.ch, r.li_created, r.res_created, r.arr, r.dep, r.cat].join('|')]));
  const changed = rows.filter(r => have.get(r[1]) !== [r[2], r[4], r[5], r[6], r[7], r[8], r[9], r[10], r[11], r[12], r[13], r[14]].join('|'));
  const keep = new Set(rows.map(r => r[1])); const gone = [...have.keys()].filter(id => !keep.has(id));
  const stmts = [];
  for (let i = 0; i < gone.length; i += 50) { const c = gone.slice(i, i + 50); stmts.push(db.prepare(`DELETE FROM items WHERE prop=? AND id IN (${c.map(() => '?').join(',')})`).bind(p, ...c)); }
  for (let i = 0; i < changed.length; i += 6) { const chunk = changed.slice(i, i + 6);
    stmts.push(db.prepare('INSERT OR REPLACE INTO items(prop,id,rid,ym,d,amt,type,q,occ,ch,li_created,res_created,arr,dep,cat) VALUES ' + chunk.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')).bind(...chunk.flat())); }
  if (stmts.length) await db.batch(stmts);
  let nresCh = 0; try { nresCh = await storeRes(db, p, resRows, a, b); } catch (e) { nresCh = 'ERR ' + e.message; }
  return `${a}..${b}: ${nres} reservations (${nresCh} reservation rows changed), ${rows.length} extra charges (${changed.length} changed, ${gone.length} removed)`;
}
async function syncRates(env, db, p, rooms) {
  const bar = PROPS[p].barRateType; if (!bar) return 0;
  const t = today(); const end = addDays(t, 89); const stmts = [db.prepare('DELETE FROM rates WHERE prop=? AND asof=?').bind(p, t)]; let n = 0;
  for (const rt of rooms.roomTypes) {
    let j; try { j = await think(env, p, `/rate_types/${bar}/daily?start_date=${t}&end_date=${end}&room_type_id=${rt}`); } catch (e) { continue; }
    const rows = (Array.isArray(j) ? j : j.content || []).filter(x => x.price != null).map(x => [p, t, x.date, rt, +x.price]);
    for (let i = 0; i < rows.length; i += 20) { const c = rows.slice(i, i + 20); stmts.push(db.prepare('INSERT OR REPLACE INTO rates VALUES ' + c.map(() => '(?,?,?,?,?)').join(',')).bind(...c.flat())); }
    n += rows.length;
  }
  await db.batch(stmts); return n;
}
async function runSync(env) {
  const db = env.DB; await ensureSchema(db); const t = today(); const cur = ymOf(t); const log = [];
  const g = await kvGet(db, 'gsync');
  if (env.GOOGLE_SA_KEY && (!g || g.v !== t)) {
    await kvSet(db, 'gsync', t);
    try { log.push(await syncGoogle(env)); } catch (e) { await kvSet(db, 'google:error', e.message); log.push('google ERROR ' + e.message); }
    return log;
  }
  for (const p of Object.keys(PROPS)) {
    if (!env[PROPS[p].keyVar] || !env[PROPS[p].hotelVar]) { log.push(p + ': no key'); continue; }
    try {
      const rooms = await loadRooms(env, db, p);
      const all = monthsBetween(PROPS[p].start, addMonths(cur, 15));
      const order = all.filter(m => m >= cur).concat(all.filter(m => m < cur).reverse()); // future first
      const cy = await kvGet(db, 'cycle:' + p); let cycle = cy ? JSON.parse(cy.v) : { date: '', idx: 0 };
      const hour = +crNow().toISOString().slice(11, 13);
      if (cycle.date !== t && hour >= 5) cycle = { date: t, idx: 0 };
      const hk = t + 'T' + String(hour).padStart(2, '0'); const rq = await kvGet(db, 'resq:' + p);
      if (!rq || rq.v !== hk) {
        await kvSet(db, 'resq:' + p, hk);
        try { const a0 = addDays(t, -364); log.push(`${p} reservations (hourly): ${await storeRes(db, p, await thinkResLive(env, p, a0, t), a0, t)} changed`); } catch (e) { log.push(`${p} reservations (hourly) ERROR ${e.message}`); }
        continue;
      }
      const cs0 = await kvGet(db, 'canc:' + p); let cs = {}; try { cs = cs0 ? JSON.parse(cs0.v) : {}; } catch (e) {}
      if (cycle.date === t && cycle.idx >= order.length && !(cs.date === t && cs.done)) {
        const wins = cancWindows(t); const i0 = cs.date === t ? (cs.idx || 0) : 0; const batch = wins.slice(i0, i0 + 6);
        await kvSet(db, 'canc:' + p, { date: t, idx: i0 + batch.length, done: i0 + batch.length >= wins.length });
        for (const [a, b] of batch) { try { log.push(`${p} cancelled ` + await syncCanceled(env, db, p, rooms, a, b)); } catch (e) { log.push(`${p} cancelled ERROR ${e.message}`); } }
        continue;
      }
      if (cycle.date !== t || cycle.idx >= order.length) { log.push(p + ': nothing due'); continue; }
      const batch = order.slice(cycle.idx, cycle.idx + 6);
      for (const m of batch) { const n = await syncMonth(env, db, p, m, rooms); log.push(`${p} ${m}: ${n}`); }
      cycle.idx += batch.length; await kvSet(db, 'cycle:' + p, cycle);
      const backfilled = cycle.idx >= order.length;
      if (backfilled) await kvSet(db, 'lastsync:' + p, { at: new Date().toISOString(), ok: true, backfilled: true, kind: 'daily' });
      // once a day: on-the-books snapshot (after backfill) and rate snapshot
      const snap = await kvGet(db, 'snap:' + p);
      if (backfilled && (!snap || snap.v !== t)) {
        await db.prepare(`INSERT OR REPLACE INTO otb_daily SELECT prop, ?, ym, SUM(amt), SUM(occ*q), SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) FROM items WHERE prop=? AND ym>=? GROUP BY ym`).bind(t, p, cur).run();
        const nr = await syncRates(env, db, p, rooms);
        await kvSet(db, 'snap:' + p, t); log.push(`${p} snapshot + ${nr} rates`);
      }
    } catch (e) {
      log.push(`${p} ERROR ${e.message}`);
      await kvSet(db, 'lastsync:' + p, { at: new Date().toISOString(), ok: false, error: e.message });
    }
  }
  return log;
}


// ---------- Google Analytics + Search Console (service account) ----------
const GOOGLE = { domo: { ga: '463522387', gsc: 'sc-domain:domonosara.com', brand: 'domo' }, nido: { ga: '566007748', gsc: 'sc-domain:nidonosara.com', brand: 'nido' } };
const b64u = buf => btoa(String.fromCharCode(...new Uint8Array(buf))).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
const b64uStr = s => b64u(enc.encode(s));
async function googleToken(env) {
  const sa = JSON.parse(env.GOOGLE_SA_KEY); const now = Math.floor(Date.now() / 1000);
  const head = b64uStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64uStr(JSON.stringify({ iss: sa.client_email, scope: 'https://www.googleapis.com/auth/analytics.readonly https://www.googleapis.com/auth/webmasters.readonly', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const pem = sa.private_key.replace(/-----[^-]+-----/g, '').replace(/\s+/g, '');
  const der = Uint8Array.from(atob(pem), c => c.charCodeAt(0));
  const key = await crypto.subtle.importKey('pkcs8', der, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = b64u(await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + claim)));
  const r = await fetch('https://oauth2.googleapis.com/token', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: `grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer&assertion=${head}.${claim}.${sig}` });
  const j = await r.json(); if (!j.access_token) throw new Error('Google auth: ' + JSON.stringify(j).slice(0, 200)); return j.access_token;
}
async function gaReport(tok, body, p = 'domo') {
  const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${GOOGLE[p].ga}:runReport`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error('GA ' + r.status + ': ' + (j.error?.message || '').slice(0, 200));
  return (j.rows || []).map(row => [...(row.dimensionValues || []).map(v => v.value), ...(row.metricValues || []).map(v => +v.value)]);
}
async function gscQuery(tok, body, p = 'domo') {
  const r = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GOOGLE[p].gsc)}/searchAnalytics/query`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json(); if (!r.ok) throw new Error('Search Console ' + r.status + ': ' + (j.error?.message || '').slice(0, 200));
  return (j.rows || []).map(x => ({ k: x.keys, clicks: x.clicks, imp: x.impressions, pos: Math.round(x.position * 10) / 10 }));
}

async function gaPurchases(env, days, p = 'domo', from = null, to = null) {
  const tok = await googleToken(env); const dr = [from && to ? { startDate: from, endDate: to } : { startDate: days + 'daysAgo', endDate: 'today' }]; const out = {}; const errors = {};
  const run = async (k, dims) => { try { const rows = await gaReport(tok, { dateRanges: dr, dimensions: dims.map(name => ({ name })), metrics: [{ name: 'purchaseRevenue' }], limit: 1000,
      dimensionFilter: { filter: { fieldName: 'transactionId', stringFilter: { matchType: 'FULL_REGEXP', value: '.+' } } } }, p);
    rows.forEach(r => { const id = r[0]; const o = out[id] || (out[id] = { id }); dims.slice(1).forEach((d, i) => { o[d] = r[i + 1]; }); o.revenue = r[r.length - 1]; }); } catch (e) { errors[k] = e.message; } };
  await run('session', ['transactionId', 'date', 'sessionSource', 'sessionMedium', 'sessionCampaignName', 'deviceCategory', 'landingPage']);
  await run('ads', ['transactionId', 'sessionGoogleAdsKeyword', 'sessionGoogleAdsQuery', 'sessionManualTerm']);
  await run('first', ['transactionId', 'firstUserSource', 'firstUserMedium', 'firstUserCampaignName', 'country', 'city']);
  return { purchases: Object.values(out).sort((a, b) => (b.date || '').localeCompare(a.date || '')), errors };
}
async function syncGoogle(env) {
  if (!env.GOOGLE_SA_KEY) return 'no google key';
  const tok = await googleToken(env); const res = [];
  for (const p of Object.keys(GOOGLE)) { try { res.push(p + ': ' + await syncGoogleProp(env, tok, p)); } catch (e) { res.push(p + ' ERROR ' + e.message); } }
  return res.join(' | ');
}
// Website, ads & search reports for any date range (GA from..to vs the equal period before; Search Console clamped to its ~3-day lag)
async function googleRange(tok, p, from, to, t) {
  const out = { at: new Date().toISOString(), errors: {} };
  const ga = body => gaReport(tok, body, p), gsc = body => gscQuery(tok, body, p);
  const len = dayDiff(to, from) + 1, pTo = addDays(from, -1), pFrom = addDays(pTo, -(len - 1));
  out.range = { from, to, prevFrom: pFrom, prevTo: pTo, days: len };
  const two = [{ startDate: from, endDate: to }, { startDate: pFrom, endDate: pTo }];
  const sFrom = dayDiff(to, from) >= 89 ? from : addDays(to, -89); // trend charts show at least 90 days
  const tryit = async (k, f) => { try { out[k] = await f(); } catch (e) { out.errors[k] = e.message; } };
  await tryit('channels', () => ga({ dateRanges: two, dimensions: [{ name: 'sessionDefaultChannelGroup' }], metrics: [{ name: 'sessions' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }] }));
  await tryit('devices', () => ga({ dateRanges: [two[0]], dimensions: [{ name: 'deviceCategory' }], metrics: [{ name: 'sessions' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }] }));
  await tryit('funnel', () => ga({ dateRanges: [two[0]], dimensions: [{ name: 'eventName' }, { name: 'deviceCategory' }], metrics: [{ name: 'totalUsers' }],
    dimensionFilter: { filter: { fieldName: 'eventName', inListFilter: { values: ['session_start', 'view_live_rates', 'booking_handoff', 'view_item_list', 'begin_checkout', 'purchase'] } } } }));
  await tryit('weekly', () => ga({ dateRanges: [{ startDate: sFrom, endDate: to }], dimensions: [{ name: 'date' }], metrics: [{ name: 'sessions' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }], limit: 1000 }));
  await tryit('ads', () => ga({ dateRanges: [two[0]], dimensions: [{ name: 'sessionGoogleAdsCampaignName' }], metrics: [{ name: 'advertiserAdCost' }, { name: 'advertiserAdClicks' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }] }));
  await tryit('landing', () => ga({ dateRanges: [two[0]], dimensions: [{ name: 'landingPage' }], metrics: [{ name: 'sessions' }, { name: 'ecommercePurchases' }, { name: 'purchaseRevenue' }], orderBys: [{ metric: { metricName: 'sessions' }, desc: true }], limit: 12 }));
  const gEnd = to < addDays(t, -3) ? to : addDays(t, -3), gStart = from < gEnd ? from : gEnd;
  const gLen = dayDiff(gEnd, gStart) + 1, gpEnd = addDays(gStart, -1), gpStart = addDays(gpEnd, -(gLen - 1));
  out.gscRange = [gStart, gEnd];
  await tryit('queries', () => gsc({ startDate: gStart, endDate: gEnd, dimensions: ['query'], rowLimit: 500 }));
  await tryit('queriesPrev', () => gsc({ startDate: gpStart, endDate: gpEnd, dimensions: ['query'], rowLimit: 500 }));
  const f = op => ({ dimensionFilterGroups: [{ filters: [{ dimension: 'query', operator: op, expression: GOOGLE[p].brand }] }] });
  const qFrom = dayDiff(gEnd, gStart) >= 89 ? gStart : addDays(gEnd, -89);
  await tryit('nonBrandDaily', () => gsc({ startDate: qFrom, endDate: gEnd, dimensions: ['date'], rowLimit: 1000, ...f('notContains') }));
  await tryit('brandDaily', () => gsc({ startDate: qFrom, endDate: gEnd, dimensions: ['date'], rowLimit: 1000, ...f('contains') }));
  return out;
}
async function syncGoogleProp(env, tok, p) {
  const t = today(); const out = await googleRange(tok, p, addDays(t, -28), addDays(t, -1), t);
  await kvSet(env.DB, 'google:' + p, out);
  return 'ok' + (Object.keys(out.errors).length ? ' with errors: ' + Object.keys(out.errors).join(',') : '');
}


// ---------- Coral-style views: weekly pickup, night pace vs LY, holiday windows, channel by month, comp set ----------
const FAVICON = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64">  <rect width="64" height="64" rx="12" fill="#1f1e1b"/>  <g transform="translate(5 8) scale(0.0272)"><path fill="#f9efe1" stroke="#f9efe1" stroke-width="80" stroke-linejoin="round" d="M1570.44,539.35h-15.19c-16.94,0-31.87-11.29-36.27-27.64C1439.79,217.32,1170.48,0,851.39,0h-92.98C436.67,0,165.48,220.29,87.75,517.96c-3.28,12.58-14.56,21.39-27.56,21.39h-24.96C15.73,539.35,0,555.14,0,574.58v7.75C0,601.77,15.73,617.55,35.23,617.55h11.85c11.89,0,21.18,10.14,20.26,22-1.36,17.69-2.06,35.56-2.06,53.56v475.36c0,61.59,49.93,111.52,111.52,111.52h33.77c53.43,0,100.17-37.31,111.24-88.82,22.92-106.8,82.42-204,167.48-273.61,86.3-70.57,195.35-109.39,307.04-109.39,231.25,0,430.86,156.8,485.36,381.31,12.92,53.32,60.68,90.51,116.13,90.51h35.51c60.13,0,109.33-49.2,109.33-109.33v-479.46c0-17.43-.66-34.69-1.94-51.79-.89-11.79,8.35-21.87,20.17-21.87h14.04c18.23,0,33.02-14.78,33.02-33.02v-7.69c0-20.71-16.79-37.49-37.49-37.49ZM758.4,75.56h92.98c271.49,0,502.57,176.72,584.13,421.15,7,20.96-8.62,42.64-30.72,42.64H204.41c-22.54,0-38.47-22.14-31.26-43.49C255.62,251.78,486.85,75.56,758.4,75.56ZM1467.03,691.21v468.45c0,24.66-20.06,44.78-44.78,44.78h-24.44c-20.45,0-37.98-13.48-42.7-32.75-62.76-258.55-292.54-439.12-558.79-439.12-129.11,0-255.12,44.95-354.85,126.52-98.32,80.4-167.09,192.76-193.6,316.25-3.6,16.85-19.27,29.1-37.3,29.1h-22.7c-25.96,0-47.02-21.07-47.02-46.97v-464.35c0-10.13.25-20.21.73-30.22,1.24-25.42,22.31-45.34,47.76-45.34h1232.14c23.88,0,43.59,18.72,44.78,42.57.51,10.29.77,20.66.77,31.09Z"/></g>  <circle cx="47" cy="47" r="15" fill="#2f6fde" stroke="#1f1e1b" stroke-width="3"/>  <rect x="39.5" y="47" width="4" height="7" rx="1" fill="#fff"/>  <rect x="45" y="42" width="4" height="12" rx="1" fill="#fff"/>  <rect x="50.5" y="38" width="4" height="16" rx="1" fill="#fff"/></svg>`;
const shiftY = (d, n) => { const y = +d.slice(0, 4) + n; let md = d.slice(4); if (md === '-02-29') md = '-02-28'; return y + md; };
const dayDiff = (a, b) => Math.round((new Date(a + 'T12:00:00Z') - new Date(b + 'T12:00:00Z')) / 864e5);
const LEADW = [[0, 30, '0–30 days'], [31, 60, '31–60 days'], [61, 90, '61–90 days'], [91, 120, '91–120 days'], [121, 1e9, '121+ days']];
function aggPickup(rows) {
  const res = new Map(); const tot = { rev: 0, nights: 0 }; const by = { month: {}, channel: {}, cat: {}, lead: {} };
  for (const r of rows) { const o = res.get(r.rid) || { arr: r.arr || r.d, created: r.created, nights: 0, rev: 0, ch: CH_GROUP(r.ch) }; if (r.arr && r.arr < o.arr) o.arr = r.arr; o.nights += r.occ * r.q; o.rev += r.amt; res.set(r.rid, o); }
  for (const r of rows) {
    const b = res.get(r.rid); const L = Math.max(0, dayDiff(b.arr, b.created)); const lw = (LEADW.find(w => L >= w[0] && L <= w[1]) || LEADW[4])[2];
    const add = (k, key) => { const o = by[k][key] || (by[k][key] = { rev: 0, nights: 0 }); o.rev += r.amt; o.nights += r.occ * r.q; };
    add('month', r.ym); add('channel', CH_GROUP(r.ch)); add('cat', r.cat || '—'); add('lead', lw);
    tot.rev += r.amt; tot.nights += r.occ * r.q;
  }
  const bs = [...res.values()]; const n = bs.length;
  const direct = bs.filter(b => b.ch === 'Direct').reduce((a, b) => a + b.rev, 0);
  return { rev: Math.round(tot.rev), nights: tot.nights, bookings: n, adr: tot.nights ? tot.rev / tot.nights : null, los: n ? tot.nights / n : null,
    lead: n ? bs.reduce((a, b) => a + Math.max(0, dayDiff(b.arr, b.created)), 0) / n : null, directPct: tot.rev ? direct / tot.rev * 100 : null, by };
}
async function coralViews(env, p, t, ly) {
  const db = env.DB; const q = (sql, ...b) => db.prepare(sql).bind(...b).all().then(r => r.results);
  // weeks: this week so far + last 4 complete Mon–Sun weeks
  const dow = (new Date(t + 'T12:00:00Z').getUTCDay() + 6) % 7; const mon = addDays(t, -dow);
  const weeks = [{ label: 'This week so far', from: mon, to: t }];
  for (let i = 1; i <= 4; i++) weeks.push({ label: '', from: addDays(mon, -7 * i), to: addDays(mon, -7 * i + 6) });
  const lo = weeks[4].from;
  const cols = 'rid, ym, d, amt, occ, q, ch, cat, res_created created, arr';
  const now = await q(`SELECT ${cols} FROM items WHERE prop=? AND res_created BETWEEN ? AND ? AND id NOT LIKE 'c:%'`, p, lo, t);
  const last = await q(`SELECT ${cols} FROM items WHERE prop=? AND res_created BETWEEN ? AND ? AND id NOT LIKE 'c:%'`, p, shiftY(lo, -1), shiftY(t, -1));
  const pickup = weeks.map(w => ({ ...w, ly: [shiftY(w.from, -1), shiftY(w.to, -1)],
    now: aggPickup(now.filter(r => r.created >= w.from && r.created <= w.to)),
    last: aggPickup(last.filter(r => r.created >= shiftY(w.from, -1) && r.created <= shiftY(w.to, -1))) }));
  // night-by-night: same night last year, as it stood on this date and how it finished
  const nl = await q(`SELECT d, SUM(occ*q) fin, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) finRR, SUM(CASE WHEN COALESCE(NULLIF(li_created,''),res_created)<=? THEN occ*q ELSE 0 END) stly, SUM(CASE WHEN occ=1 AND COALESCE(NULLIF(li_created,''),res_created)<=? THEN amt ELSE 0 END) stlyRR FROM items WHERE prop=? AND d BETWEEN ? AND ? GROUP BY d`, ly, ly, p, shiftY(t, -1), shiftY(addDays(t, 119), -1));
  const nightsLy = Object.fromEntries(nl.map(r => [shiftY(r.d, 1), { stly: r.stly, fin: r.fin, stlyRR: Math.round(r.stlyRR), finRR: Math.round(r.finRR) }]));
  // holiday windows (match Coral's rate periods)
  const sy = t.slice(5) <= '01-05' ? +t.slice(0, 4) - 1 : +t.slice(0, 4);
  const W = [['Dec 20–23', `${sy}-12-20`, `${sy}-12-23`], ['Dec 24–Jan 2', `${sy}-12-24`, `${sy + 1}-01-02`], ['Holidays Dec 20–Jan 5', `${sy}-12-20`, `${sy + 1}-01-05`]];
  const windows = [];
  for (const [label, a, b] of W) {
    const n = await db.prepare(`SELECT SUM(amt) rev, SUM(occ*q) rn, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr FROM items WHERE prop=? AND d BETWEEN ? AND ?`).bind(p, a, b).first();
    const l = await db.prepare(`SELECT SUM(CASE WHEN c<=? THEN amt ELSE 0 END) srev, SUM(CASE WHEN c<=? THEN occ*q ELSE 0 END) srn, SUM(CASE WHEN c<=? AND occ=1 THEN amt ELSE 0 END) srr, SUM(amt) frev, SUM(occ*q) frn FROM (SELECT amt, occ, q, COALESCE(NULLIF(li_created,''),res_created) c FROM items WHERE prop=? AND d BETWEEN ? AND ?)`).bind(ly, ly, ly, p, shiftY(a, -1), shiftY(b, -1)).first();
    windows.push({ label, from: a, to: b, nights: dayDiff(b, a) + 1, now: { rev: n.rev || 0, rn: n.rn || 0, rr: n.rr || 0 }, stly: { rev: l.srev || 0, rn: l.srn || 0, rr: l.srr || 0 }, lyFinal: { rev: l.frev || 0, rn: l.frn || 0 } });
  }
  // channel revenue by stay month, now vs same time last year
  const cur = ymOf(t);
  const cn = await q(`SELECT ym, ch, SUM(amt) rev FROM items WHERE prop=? AND ym BETWEEN ? AND ? GROUP BY ym, ch`, p, cur, addMonths(cur, 5));
  const cl = await q(`SELECT ym, ch, SUM(amt) rev FROM items WHERE prop=? AND ym BETWEEN ? AND ? AND COALESCE(NULLIF(li_created,''),res_created)<=? GROUP BY ym, ch`, p, addMonths(cur, -12), addMonths(cur, -7), ly);
  const chanMonth = {}; const put = (ym, ch, rev, k) => { const o = chanMonth[ym] || (chanMonth[ym] = { now: {}, stly: {} }); const g = CH_GROUP(ch); o[k][g] = (o[k][g] || 0) + rev; };
  cn.forEach(r => put(r.ym, r.ch, r.rev, 'now')); cl.forEach(r => put(addMonths(r.ym, 12), r.ch, r.rev, 'stly'));
  return { pickup, nightsLy, windows, chanMonth, compset: await compsetData(db, p, env) };
}
const median = a => { const s = a.filter(x => x != null).sort((x, y) => x - y); if (!s.length) return null; const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
function compStats(rs, me = 'Domo') {
  const byD = {}; rs.forEach(r => { (byD[r.d] = byD[r.d] || []).push(r); });
  let diffs = [], below = 0, n = 0, sold = 0, cells = 0;
  for (const d in byD) { const own = byD[d].find(r => r.hotel === me); const comp = byD[d].filter(r => r.hotel !== me);
    sold += comp.filter(r => r.soldout).length; cells += comp.length;
    const med = median(comp.filter(r => !r.soldout).map(r => r.price)); if (own && own.price && med) { diffs.push(own.price / med - 1); n++; if (own.price < med) below++; } }
  return { nights: n, below, avgVsMedian: diffs.length ? Math.round(diffs.reduce((a, b) => a + b, 0) / diffs.length * 100) : null, soldOutShare: cells ? Math.round(sold / cells * 100) : null };
}
// Domo Direct: lowest Think BAR room type per arrival date, nightly average over the comp set's length of stay (latest rate snapshot, ~90 days).
async function directRates(env, db, p, los) {
  const a = await db.prepare('SELECT MAX(asof) a FROM rates WHERE prop=?').bind(p).first(); if (!a || !a.a) return null;
  // lowest public direct rate: a rate type derived from BAR by a percent (e.g. The Nosara Escape, BAR -10%), read from Think once a day
  let mod = null; const dk = 'directrate:' + p; const dc = await kvGet(db, dk);
  if (dc && dc.updated.slice(0, 10) === today()) { try { mod = JSON.parse(dc.v); } catch (e) {} }
  else if (PROPS[p].directRateType) {
    try { const j = await think(env, p, '/rate_types'); const x = (j.content || j).find(t => String(t.id) === PROPS[p].directRateType);
      mod = x && !x.inactive && x.type === 'DERIVED' && String(x.parentRateTypeId) === PROPS[p].barRateType && x.rateModifierType === 'PERCENT' ? { name: x.name, pct: +x.rateModifierAmount, rooms: x.roomTypeIds || [] } : { none: true };
    } catch (e) { mod = { none: true, error: e.message.slice(0, 100) }; }
    await kvSet(db, dk, JSON.stringify(mod));
  }
  const use = mod && !mod.none && mod.pct < 0 ? mod : null;
  const rows = (await db.prepare('SELECT d, rt, price FROM rates WHERE prop=? AND asof=?').bind(p, a.a).all()).results;
  let names = {}; try { const k = await kvGet(db, 'rooms:' + p); names = JSON.parse(k.v).typeNames || {}; } catch (e) {}
  const P = {}; rows.forEach(r => { (P[r.rt] || (P[r.rt] = {}))[r.d] = r.price; });
  const out = [];
  for (const d of [...new Set(rows.map(r => r.d))].sort()) {
    let best = null;
    for (const rt in P) {
      const n = []; for (let i = 0; i < los; i++) n.push(P[rt][addDays(d, i)]);
      if (n.some(v => v == null || !(v > 0))) continue;
      const f = use && (!use.rooms.length || use.rooms.includes(rt)) ? 1 + use.pct / 100 : 1;
      const avg = n.reduce((s, v) => s + v, 0) / los * f;
      if (!best || avg < best.price) best = { d, price: Math.round(avg * 100) / 100, room: names[rt] || String(rt), rate: f < 1 ? use.name : 'Best Available Rate' };
    }
    if (best) out.push(best);
  }
  return { asof: a.a, los, rows: out, rate: use ? `${use.name} (BAR ${use.pct}%)` : 'Best Available Rate' };
}
async function compsetData(db, p, env) {
  const metas = (await db.prepare('SELECT asof, source, file, by, at, stats FROM compset_meta WHERE prop=? ORDER BY asof DESC LIMIT 26').bind(p).all()).results;
  if (!metas.length) return null;
  const latest = metas[0];
  const rows = (await db.prepare('SELECT d, hotel, price, soldout FROM compset WHERE prop=? AND asof=? ORDER BY d').bind(p, latest.asof).all()).results;
  const demand = (await db.prepare('SELECT region, d, demand, prev FROM demand WHERE prop=? AND asof=? ORDER BY region, d').bind(p, latest.asof).all()).results;
  const history = metas.map(m => ({ asof: m.asof, source: m.source, ...JSON.parse(m.stats || '{}') }));
  delete latest.stats;
  const lm = String(latest.source || '').match(/(\d+)\s*nights?/i); const los = lm ? Math.max(1, Math.min(14, +lm[1])) : 1;
  let direct = null; try { direct = await directRates(env, db, p, los); } catch (e) { direct = { error: e.message }; }
  return { latest, rows, demand, history, direct };
}

// ---------- metrics for the dashboard ----------
async function buildData(env, p) {
  const db = env.DB; await ensureSchema(db);
  const t = today(), cur = ymOf(t), ly = addDays(t, -365);
  const q = (sql, ...b) => db.prepare(sql).bind(...b).all().then(r => r.results);
  const [monthly, stly, pick, pickLy, daily, resv, chans, chansFut, snaps, rateDates, sync, rooms, chans7, chans7Ly] = await Promise.all([
    q(`SELECT ym, SUM(amt) rev, SUM(occ*q) rn, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr FROM items WHERE prop=? GROUP BY ym ORDER BY ym`, p),
    q(`SELECT ym, SUM(amt) rev, SUM(occ*q) rn, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr FROM items WHERE prop=? AND COALESCE(NULLIF(li_created,''),res_created)<=? GROUP BY ym`, p, ly),
    q(`SELECT ym, SUM(CASE WHEN res_created>? THEN amt ELSE 0 END) p7, SUM(CASE WHEN res_created>? THEN amt ELSE 0 END) p30, SUM(CASE WHEN res_created>? THEN occ*q ELSE 0 END) n7, SUM(CASE WHEN res_created>? THEN occ*q ELSE 0 END) n30 FROM items WHERE prop=? AND ym>=? GROUP BY ym`, addDays(t, -7), addDays(t, -30), addDays(t, -7), addDays(t, -30), p, cur),
    q(`SELECT ym, SUM(CASE WHEN res_created>? AND res_created<=? THEN amt ELSE 0 END) p7, SUM(CASE WHEN res_created>? AND res_created<=? THEN amt ELSE 0 END) p30 FROM items WHERE prop=? AND ym>=? GROUP BY ym`, addDays(ly, -7), ly, addDays(ly, -30), ly, p, addMonths(cur, -12)),
    q(`SELECT d, SUM(occ*q) rooms, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr FROM items WHERE prop=? AND d BETWEEN ? AND ? GROUP BY d`, p, t, addDays(t, 119)),
    q(`SELECT rid, MIN(arr) arr, MIN(res_created) cr, SUM(occ*q) rn, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr, MAX(ch) ch FROM items WHERE prop=? AND occ=1 GROUP BY rid`, p),
    q(`SELECT ch, SUM(occ*q) rn, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr, SUM(amt) rev, COUNT(DISTINCT rid) res FROM items WHERE prop=? AND d BETWEEN ? AND ? GROUP BY ch`, p, addDays(t, -365), addDays(t, -1)),
    q(`SELECT ch, SUM(occ*q) rn, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr, SUM(amt) rev, COUNT(DISTINCT rid) res FROM items WHERE prop=? AND d>=? GROUP BY ch`, p, t),
    q(`SELECT asof, ym, rev, rn FROM otb_daily WHERE prop=? AND asof>=? ORDER BY asof`, p, addDays(t, -120)),
    q(`SELECT DISTINCT asof FROM rates WHERE prop=? ORDER BY asof DESC LIMIT 60`, p),
    q(`SELECT ym, at, n FROM sync_log WHERE prop=? ORDER BY ym`, p),
    kvGet(db, 'rooms:' + p),
    q(`SELECT ch, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr, COUNT(DISTINCT rid) res FROM items WHERE prop=? AND res_created>? GROUP BY ch`, p, addDays(t, -7)),
    q(`SELECT ch, SUM(CASE WHEN occ=1 THEN amt ELSE 0 END) rr, COUNT(DISTINCT rid) res FROM items WHERE prop=? AND res_created>? AND res_created<=? GROUP BY ch`, p, addDays(ly, -7), ly),
  ]);
  const capacity = rooms ? JSON.parse(rooms.v).capacity : PROPS[p].capacity;

  // lead time: per reservation, by arrival season & year, and by channel
  const days = (a, b) => Math.round((new Date(a) - new Date(b)) / 864e5);
  const lead = {}, leadCh = {};
  for (const r of resv) {
    if (!r.arr || !r.cr || !r.rn) continue;
    const L = Math.max(0, days(r.arr, r.cr)); const y = r.arr.slice(0, 4); const s = season(r.arr);
    const k = y + '|' + s; const o = lead[k] || (lead[k] = { year: y, season: s, rn: 0, w: 0, b60: 0, b7: 0, res: 0, future: y > t.slice(0, 4) });
    o.rn += r.rn; o.w += L * r.rn; o.res++; if (L >= 60) o.b60 += r.rn; if (L <= 7) o.b7 += r.rn;
    if (r.arr >= addDays(t, -365) && r.arr < t) { const c = leadCh[r.ch] || (leadCh[r.ch] = { rn: 0, w: 0 }); c.rn += r.rn; c.w += L * r.rn; }
  }
  // rate snapshots: latest vs ~7 days earlier
  let rates = null;
  if (rateDates.length) {
    const latest = rateDates[0].asof; const prior = (rateDates.find(r => r.asof <= addDays(latest, -7)) || rateDates[rateDates.length - 1]).asof;
    const rows = await q(`SELECT asof, d, rt, price FROM rates WHERE prop=? AND asof IN (?,?)`, p, latest, prior);
    const A = {}, B = {}; rows.forEach(r => { (r.asof === latest ? A : B)[r.d + '|' + r.rt] = r.price; });
    let up = 0, down = 0, same = 0; const byMonth = {};
    for (const k in A) {
      const [d] = k.split('|'); const m = ymOf(d); const o = byMonth[m] || (byMonth[m] = { sum: 0, n: 0 }); o.sum += A[k]; o.n++;
      if (k in B && latest !== prior) { if (A[k] > B[k] + 0.5) up++; else if (A[k] < B[k] - 0.5) down++; else same++; }
    }
    rates = { latest, prior, up, down, same, snapshots: rateDates.length, avgByMonth: Object.fromEntries(Object.entries(byMonth).map(([m, o]) => [m, Math.round(o.sum / o.n)])) };
  }
  return {
    prop: p, name: PROPS[p].name, today: t, ly, capacity, targets: TARGETS[p], commission: COMMISSION, netChannels: NET_CHANNELS,
    monthly, stly, pick, pickLy, daily, chans, chansFut, chans7, chans7Ly, snaps, rates,
    lead: Object.values(lead).map(o => ({ year: o.year, season: o.season, res: o.res, rn: o.rn, avgLead: Math.round(o.w / o.rn), pct60: Math.round(o.b60 / o.rn * 100), pct7: Math.round(o.b7 / o.rn * 100), future: o.future })),
    leadCh: Object.fromEntries(Object.entries(leadCh).map(([c, o]) => [c, Math.round(o.w / o.rn)])),
    google: GOOGLE[p] ? JSON.parse((await kvGet(db, 'google:' + p))?.v || 'null') : null,
    googleError: GOOGLE[p] ? (await kvGet(db, 'google:error'))?.v || null : null,
    thinkWeb30: (await db.prepare(`SELECT COUNT(DISTINCT rid) n, SUM(amt) rev FROM items WHERE prop=? AND ch='Website' AND res_created>? AND id NOT LIKE 'c:%'`).bind(p, addDays(t, -29)).first()),
    sync: { months: sync.length, last: (await kvGet(db, 'lastsync:' + p))?.v ? JSON.parse((await kvGet(db, 'lastsync:' + p)).v) : null, log: sync },
    coral: await coralViews(env, p, t, ly).catch(e => ({ error: e.message })),
  };
}

// ---------- AI briefings ----------
function summarize(D) {
  const t = D.today, cur = ymOf(t); const M = Object.fromEntries(D.monthly.map(r => [r.ym, r]));
  const S = Object.fromEntries(D.stly.map(r => [r.ym, r])); const P = Object.fromEntries(D.pick.map(r => [r.ym, r])); const PL = Object.fromEntries(D.pickLy.map(r => [r.ym, r]));
  const r0 = x => Math.round(x || 0);
  const pace = monthsBetween(cur, addMonths(cur, 7)).map(m => {
    const l = addMonths(m, -12), a = M[m] || {}, s = S[l] || {}, f = M[l] || {}, tg = (D.targets.months || {})[m] || {};
    return { month: m, booked_rev: r0(a.rev), booked_nights: r0(a.rn), booked_adr: a.rn ? r0(a.rr / a.rn) : null, stly_rev: r0(s.rev), stly_nights: r0(s.rn), stly_adr: s.rn ? r0(s.rr / s.rn) : null,
      ly_final_rev: r0(f.rev), target_rev: tg.rev || null, target_adr: tg.adr || null, target_occ: tg.occ || null, pickup_7d: r0((P[m] || {}).p7), pickup_7d_ly: r0((PL[l] || {}).p7), pickup_30d: r0((P[m] || {}).p30), pickup_30d_ly: r0((PL[l] || {}).p30),
      current_list_rate_avg: D.rates?.avgByMonth?.[m] || null };
  });
  const soft = D.daily.filter(d => d.d <= addDays(t, 60)).map(d => ({ date: d.d, season: season(d.d), rooms_sold: d.rooms, of: D.capacity }))
    .filter(d => d.rooms_sold / d.of < (d.season === 'Holidays' || d.season === 'High' ? 0.6 : 0.35));
  const byYear = y => D.monthly.filter(r => r.ym.startsWith(y)).reduce((a, r) => a + r.rev, 0);
  return { property: D.name, today: t, rooms: D.capacity, year_totals: { '2025': r0(byYear('2025')), '2026_actual_plus_booked': r0(byYear('2026')), '2027_booked': r0(byYear('2027')) },
    annual_targets: D.targets.annual, pace_next_8_months: pace, soft_dates_next_60_days: soft.slice(0, 40), next_14_nights: D.daily.filter(d => d.d <= addDays(t, 13)).map(d => ({ date: d.d, rooms_sold: d.rooms, of: D.capacity, room_revenue: Math.round(d.rr) })), lead_time_by_season: D.lead, lead_time_by_channel_last_12m: D.leadCh,
    channels_last_12_months: D.chans, channels_booked_future: D.chansFut, commission_rates: D.commission, channels_already_net_of_commission: D.netChannels, rate_changes_last_week: D.rates ? { up: D.rates.up, down: D.rates.down, unchanged: D.rates.same, compared: [D.rates.prior, D.rates.latest] } : 'no rate snapshots yet',
    website_and_search: summarizeGoogle(D),
    pickup_last_full_week: D.coral && D.coral.pickup ? (w => ({ week: w.from + ' to ' + w.to, vs_same_dates_last_year: w.ly.join(' to '),
      this_year: { revenue: w.now.rev, nights: w.now.nights, bookings: w.now.bookings, adr: Math.round(w.now.adr || 0), direct_share_pct: Math.round(w.now.directPct || 0), by_channel: w.now.by.channel, by_stay_month: w.now.by.month, by_room_category: w.now.by.cat },
      last_year: { revenue: w.last.rev, nights: w.last.nights, bookings: w.last.bookings, adr: Math.round(w.last.adr || 0), direct_share_pct: Math.round(w.last.directPct || 0), by_channel: w.last.by.channel } }))(D.coral.pickup[1]) : null,
    holiday_windows_pace: D.coral && D.coral.windows,
    competitive_set: D.coral && D.coral.compset ? { from_report: D.coral.compset.latest.asof, source: D.coral.compset.latest.source, history: D.coral.compset.history.slice(0, 6), note: 'Rates as shown on Expedia for the comp set (from Coral\'s weekly upload). avgVsMedian = Domo vs median of available competitors, in %.' } : 'no comp-set upload yet',
    target_context: '2026 is not finished: November and December are still booking. Brian expects December to reach ~$170k, putting 2026 at roughly $915k. The 2027 target (~$1.28M) is about +40% on that projected 2026 finish, built from occupancy +10 points (58%→68%) and average rate +17%. Compare 2027 to the projected 2026 finish, not to 2026 booked-so-far.',
    notes: ['Revenue = ThinkReservations subtotal (room + extras, pre-tax) by night of stay.', 'Expedia Collect amounts in ThinkReservations are what Domo receives after Expedia keeps its 20% (confirmed); the guest paid about amount / 0.8. Booking.com (incl. VCC), Expedia hotel-collect and Airbnb amounts are gross, before commission. Compare channel rates on the same basis.', 'Deliberate pricing policy: domonosara.com is always the cheapest place to book. OTA rate plans are set above the public rate so that even after OTA promotions the guest pays more on Expedia/Booking.com than direct. Do not flag OTA prices above the direct rate as a problem; do flag any case where an OTA guest price ends up below the direct rate.', 'Same-time-last-year is reconstructed from booking creation dates; reservations cancelled since then are not in the API, so last year is slightly understated.', 'Website/search figures are last 28 days vs the 28 days before (Search Console runs ~3 days behind).'] };
}

function summarizeGoogle(D) {
  const G = D.google; if (!G) return 'not connected';
  const ch = {}; (G.channels || []).forEach(r => { const [name, range, ses, pur, rev] = r; (ch[name] ||= {})[range === 'date_range_0' ? 'now' : 'prev'] = { sessions: ses, bookings: pur, revenue: Math.round(rev) }; });
  const sum = (rows, i) => (rows || []).reduce((a, r) => a + r[i], 0);
  const nb = (G.queries || []).filter(q => !/domo/i.test(q.k[0])), nbp = (G.queriesPrev || []).filter(q => !/domo/i.test(q.k[0]));
  return { ga_channels_28d_vs_prior: ch, devices_28d: G.devices, ad_campaigns_28d: (G.ads || []).map(r => ({ campaign: r[0], cost: Math.round(r[1]), clicks: r[2], bookings: r[3], revenue: Math.round(r[4]) })),
    funnel_users_28d: G.funnel, search_nonbrand_clicks_28d: sum(nb.map(q => [q.clicks]), 0), search_nonbrand_clicks_prior: sum(nbp.map(q => [q.clicks]), 0),
    search_nonbrand_impressions_28d: sum(nb.map(q => [q.imp]), 0), top_nonbrand_queries: nb.sort((a, b) => b.imp - a.imp).slice(0, 12).map(q => ({ query: q.k[0], impressions: q.imp, clicks: q.clicks, position: q.pos })),
    think_website_bookings_last_30d: D.thinkWeb30, errors: G.errors };
}

const BRIEF_PROMPTS = {
  coral: `You write the weekly briefing Brian (owner of Domo Hotel Boutique, a 13-room ultra-luxury boutique hotel in Nosara, Costa Rica, with 100% five-star Google reviews) brings to his Tuesday meeting with Coral, his revenue-management/OTA agency. Coral's mandate: raise occupancy AND average rate by getting guests to book further ahead (Domo's lead time is short) and making regular price adjustments; Brian's 2027 goal is revenue 30%+ above 2026, mostly from higher rates, especially in high season. Domo's website should always have the lowest price. Seasons: Holidays Dec 20–Jan 5, High Dec 15–Apr 30, Shoulder Jul–Aug and Dec 1–14, Green May–Jun and Sep–Nov.
Write in plain, direct English for a busy owner. Use markdown with only: "## " headings, "- " bullets, "1. " numbered items, and **bold**. No tables. Structure:
## Headline — 3 bullets, the most important facts this week, with numbers.
## Booking pace — one bullet per month that matters (behind last year, far from target, or unusually strong), comparing booked vs same time last year and vs target, and recent pickup.
## Rates — booked average rate vs 2027 target rate per month, current list rates if available, and the rate needed on unsold nights to hit target. Note price changes made last week.
## Lead time & channels — what changed; flag Expedia/Booking dependency and net rate after commission.
## Website, ads & search — direct-booking traffic and conversion by channel/device, ad spend vs bookings it produced (return on ad spend), and whether people find Domo without searching its name. Flag tracking gaps (e.g., Analytics purchases far below ThinkReservations website bookings).
## Questions for Coral — 4 to 6 pointed, specific questions that hold Coral to its mandate.
Be specific with numbers, challenge rather than reassure, and say plainly when data is missing. Under 450 words.`,
  gm: `You write the weekly GM-meeting briefing for Domo Hotel Boutique (13 rooms, Nosara, Costa Rica). The owner, Brian, reads it in his Tuesday operations meeting with the general manager. Focus on the operating week: arrivals/occupancy in the next 14 days, soft dates to fill, pace headline, anything that needs staff action (e.g., busy stretches, gaps to sell, min-stay rules). Seasons: Holidays Dec 20–Jan 5, High Dec 15–Apr 30, Shoulder Jul–Aug and Dec 1–14, Green May–Jun and Sep–Nov.
Use markdown with only "## " headings, "- " bullets and **bold**. No tables. Sections: ## This week, ## Next 30 days, ## Pace headline, ## Actions (3 bullets). Under 250 words, specific numbers, plain English.`,
};
async function makeBriefings(env, p, which = ['coral', 'gm']) {
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set');
  const D = await buildData(env, p); if (D.sync.last && D.sync.last.backfilled === false) throw new Error('Booking history is still loading — try again in an hour.');
  const facts = summarize(D); const out = {};
  for (const kind of which) {
    const r = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: env.BRIEF_MODEL || 'claude-sonnet-5-5', max_tokens: 8000, system: BRIEF_PROMPTS[kind], messages: [{ role: 'user', content: 'Data (JSON):\n' + JSON.stringify(facts) }] }) });
    const j = await r.json(); if (!r.ok) throw new Error('Anthropic ' + r.status + ': ' + JSON.stringify(j).slice(0, 200));
    const text = (j.content || []).filter(c => c.type === 'text').map(c => c.text).join('\n').trim();
    if (!text) throw new Error(`Empty ${kind} briefing (stop_reason ${j.stop_reason}, blocks ${(j.content || []).map(c => c.type).join(',')})`);
    await kvSet(env.DB, `brief:${kind}:${p}`, { text, at: new Date().toISOString(), asof: D.today }); out[kind] = text;
  }
  return out;
}

async function translateBrief(env, kind, p) {
  const r = await kvGet(env.DB, `brief:${kind}:${p}`); if (!r) return { text: null };
  const en = JSON.parse(r.v); const c = await kvGet(env.DB, `brief:${kind}:${p}:es`);
  if (c) { const es = JSON.parse(c.v); if (es.at === en.at) return es; }
  if (!env.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY not set');
  const res = await fetch('https://api.anthropic.com/v1/messages', { method: 'POST', headers: { 'x-api-key': env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: env.BRIEF_MODEL || 'claude-sonnet-5-5', max_tokens: 8000, system: 'Translate this hotel revenue briefing from English into natural Costa Rican business Spanish (use "usted" sparingly; neutral professional tone). Keep the exact markdown structure ("## " headings, "- " bullets, **bold**), every number, date, currency amount and percentage unchanged. Keep brand and channel names (Domo, Nido, Coral, Expedia, Booking.com, Airbnb, ThinkReservations, Google) and common revenue-management terms such as "pickup" as they are. Output only the translation.', messages: [{ role: 'user', content: en.text }] }) });
  const j = await res.json(); if (!res.ok) throw new Error('Anthropic ' + res.status + ': ' + JSON.stringify(j).slice(0, 200));
  const text = (j.content || []).filter(x => x.type === 'text').map(x => x.text).join('\n').trim();
  if (!text) throw new Error('Empty translation');
  const out = { text, at: en.at, asof: en.asof }; await kvSet(env.DB, `brief:${kind}:${p}:es`, out); return out;
}

// ---------- auth ----------
const enc = new TextEncoder();
const hex = b => [...new Uint8Array(b)].map(x => x.toString(16).padStart(2, '0')).join('');
async function sha256(s) { return hex(await crypto.subtle.digest('SHA-256', enc.encode(s))); }
async function sessionKey(db) {
  let k = await kvGet(db, 'session_secret');
  if (!k) { const s = hex(crypto.getRandomValues(new Uint8Array(32))); await kvSet(db, 'session_secret', s); k = { v: s }; }
  return crypto.subtle.importKey('raw', enc.encode(k.v), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
}
async function sign(db, payload) { return hex(await crypto.subtle.sign('HMAC', await sessionKey(db), enc.encode(payload))); }
async function currentUser(req, env) {
  const c = (req.headers.get('cookie') || '').match(/(?:^|;\s*)ds=([^;]+)/); if (!c) return null;
  const [email, exp, sig] = decodeURIComponent(c[1]).split('|'); if (!email || +exp < Date.now()) return null;
  if (sig !== await sign(env.DB, email + '|' + exp)) return null;
  const u = await getUser(env, email); return u ? { email: u.email, role: u.role } : null;
}
// users live in D1; first run seeds them from the USERS var (brian@ = admin)
const ADMINS = ['brian@domonosara.com'];
// the Coral briefing is Brian's private meeting prep: only he gets it, whatever anyone else's role
const CORAL_BRIEF_READERS = ['brian@domonosara.com'];
const canReadCoral = user => CORAL_BRIEF_READERS.includes(user.email);
async function seedUsers(env) {
  const db = env.DB; const n = await db.prepare('SELECT COUNT(*) c FROM users').first();
  if (n && n.c > 0) return;
  const users = JSON.parse(env.USERS || '{}'); const now = new Date().toISOString();
  const st = Object.entries(users).map(([e, h]) => db.prepare('INSERT OR IGNORE INTO users(email,hash,role,created) VALUES(?,?,?,?)').bind(e, h, ADMINS.includes(e) ? 'admin' : 'user', now));
  if (st.length) await db.batch(st);
}
async function pbkdf2(pw, salt, iter) {
  const k = await crypto.subtle.importKey('raw', enc.encode(pw), 'PBKDF2', false, ['deriveBits']);
  return hex(await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt: enc.encode(salt), iterations: iter }, k, 256));
}
async function makeHash(pw) { const salt = hex(crypto.getRandomValues(new Uint8Array(16))); const it = 10000; return `pbkdf2$${it}$${salt}$${await pbkdf2(pw, salt, it)}`; }
async function verifyHash(stored, pw) {
  if (!stored) return false;
  if (stored.startsWith('pbkdf2$')) { const [, it, salt, h] = stored.split('$'); return (await pbkdf2(pw, salt, +it)) === h; }
  const [salt, h] = stored.split(':'); return (await sha256(salt + pw)) === h; // generated starter passwords
}
async function getUser(env, email) { try { await ensureSchema(env.DB); await seedUsers(env); } catch (e) {} return env.DB.prepare('SELECT * FROM users WHERE email=?').bind((email || '').trim().toLowerCase()).first(); }
async function checkPassword(env, email, pw) {
  const u = await getUser(env, email); if (!u || !(await verifyHash(u.hash, pw))) return false;
  try { await env.DB.prepare('UPDATE users SET last_login=? WHERE email=?').bind(new Date().toISOString(), u.email).run(); } catch (e) {} return true;
}
const token = () => hex(crypto.getRandomValues(new Uint8Array(24)));
async function newInvite(env, email) { const t = token(); await env.DB.prepare('UPDATE users SET invite=?, invite_exp=? WHERE email=?').bind(t, Date.now() + 7 * 864e5, email).run(); return t; }
const PAGE_CSS = `<link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:#f6f5f2;color:#0b0b0b;margin:0}main{max-width:760px;margin:40px auto;padding:0 20px}.card{background:#fff;border:1px solid #e6e4df;border-radius:12px;padding:20px 22px;margin-bottom:16px}h1{font-size:20px}h2{font-size:16px;margin:0 0 10px}table{width:100%;border-collapse:collapse}td,th{text-align:left;padding:7px 6px;border-bottom:1px solid #ecebe7;font-size:14px}th{font-size:11px;text-transform:uppercase;color:#52514e}input,select{padding:8px;border:1px solid #ccc;border-radius:6px;font:inherit}button,.b{padding:7px 12px;border:1px solid #ccc;background:#fff;border-radius:6px;font:inherit;cursor:pointer;text-decoration:none;color:inherit}button.p{background:#1c1c1a;color:#fff;border-color:#1c1c1a}.n{font-size:13px;color:#52514e}.ok{background:#e5f4e4;padding:10px;border-radius:8px;word-break:break-all}.e{color:#b3261e}form.i{display:inline}</style>`;
const esc = s => String(s ?? '').replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
function setPwPage(email, t, msg) {
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Set password</title>${PAGE_CSS}</head><body><main><div class="card"><h1>Set your password</h1><p class="n">${esc(email)}</p>
  <form method="post"><input type="hidden" name="t" value="${esc(t)}"><p><input name="pw" type="password" placeholder="New password (10+ characters)" autocomplete="new-password" required minlength="10" style="width:100%"></p><p><input name="pw2" type="password" placeholder="Repeat password" autocomplete="new-password" required style="width:100%"></p><button class="p">Save password</button>${msg ? `<p class="e">${esc(msg)}</p>` : ''}</form></div></main></body></html>`;
}
async function usersPage(env, origin, me, note) {
  const rows = (await env.DB.prepare('SELECT email, role, hash IS NOT NULL AS has_pw, invite_exp, last_login FROM users ORDER BY role, email').all()).results;
  return `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Users</title>${PAGE_CSS}</head><body><main><p><a class="b" href="/">← Dashboard</a></p><h1>Users</h1>${note || ''}
  <div class="card"><h2>Add someone</h2><form method="post" action="/users"><input type="hidden" name="a" value="add"><input name="email" type="email" placeholder="email@domonosara.com" required style="width:55%"> <select name="role"><option value="user">Viewer</option><option value="admin">Admin</option></select> <button class="p">Add & get invite link</button></form>
  <p class="n">You'll get a link to send them (WhatsApp or email). They open it and choose their own password. Links expire after 7 days.</p></div>
  <div class="card"><h2>People with access</h2><table><tr><th>Email</th><th>Role</th><th>Status</th><th>Last sign-in</th><th></th></tr>
  ${rows.map(u => `<tr><td>${esc(u.email)}</td><td>${u.role === 'admin' ? 'Admin' : 'Viewer'}</td><td>${u.has_pw ? 'Active' : (u.invite_exp > Date.now() ? 'Invited' : 'Invite expired')}</td><td>${u.last_login ? esc(u.last_login.slice(0, 10)) : '—'}</td>
  <td style="white-space:nowrap"><form class="i" method="post" action="/users"><input type="hidden" name="a" value="reset"><input type="hidden" name="email" value="${esc(u.email)}"><button>Reset link</button></form>
  ${u.email !== me ? ` <form class="i" method="post" action="/users"><input type="hidden" name="a" value="role"><input type="hidden" name="email" value="${esc(u.email)}"><button>${u.role === 'admin' ? 'Make viewer' : 'Make admin'}</button></form> <form class="i" method="post" action="/users" onsubmit="return confirm('Remove ${esc(u.email)}?')"><input type="hidden" name="a" value="remove"><input type="hidden" name="email" value="${esc(u.email)}"><button>Remove</button></form>` : ''}</td></tr>`).join('')}
  </table><p class="n">"Reset link" makes a new set-password link; their current password keeps working until they use it.</p></div></main></body></html>`;
}
const LOGIN = msg => `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Domo dashboard — sign in</title><link rel="icon" href="/favicon.svg" type="image/svg+xml">
<style>body{font:15px/1.5 system-ui,-apple-system,sans-serif;background:#f6f5f2;color:#0b0b0b;display:grid;place-items:center;min-height:100vh;margin:0}form{background:#fff;padding:32px;border-radius:12px;box-shadow:0 1px 3px #0002;width:300px}h1{font-size:20px;margin:0 0 16px}label{display:block;font-size:13px;color:#52514e;margin-top:12px}input{width:100%;box-sizing:border-box;padding:9px;border:1px solid #ccc;border-radius:6px;font-size:15px}button{margin-top:18px;width:100%;padding:10px;border:0;border-radius:6px;background:#1c1c1a;color:#fff;font-size:15px;cursor:pointer}.e{color:#b3261e;font-size:13px;margin-top:10px}</style></head>
<body><form method="post" action="/login"><h1>Domo · Nido dashboard</h1><label>Email<input name="email" type="email" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label><button>Sign in</button>${msg ? `<div class="e">${msg}</div>` : ''}</form></body></html>`;
const html = (b, s = 200, h = {}) => new Response(b, { status: s, headers: { 'content-type': 'text/html;charset=utf-8', ...h } });
const json = (b, s = 200) => new Response(JSON.stringify(b), { status: s, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

// ---------- Ad manager (Expedia Travel Ads, Booking.com ads) ----------
// Ad platforms report bookings at booking time and never take cancellations out. We keep a reservation-level copy of
// Think (table res, every channel, cancelled included, no guest details) and match each day's ad-attributed bookings
// to that channel's Think reservations made the same day (±1), so results can be shown net of cancellations and commission.
SCHEMA.push(
  `CREATE TABLE IF NOT EXISTS res(prop TEXT, rid TEXT, ch TEXT, created TEXT, arr TEXT, dep TEXT, nights INTEGER, status TEXT, canceled TEXT, sub REAL, osub REAL, total REAL, ototal REAL, conf TEXT, PRIMARY KEY(prop,rid))`,
  `CREATE INDEX IF NOT EXISTS res_created ON res(prop,created)`,
  `CREATE TABLE IF NOT EXISTS ads_daily(prop TEXT, plat TEXT, d TEXT, clicks REAL, impr REAL, spend REAL, gb REAL, bk REAL, rn REAL, gb_t REAL, bk_t REAL, rn_t REAL, at TEXT, PRIMARY KEY(prop,plat,d))`,
  `CREATE TABLE IF NOT EXISTS ads_mods(prop TEXT, plat TEXT, asof TEXT, a TEXT, b TEXT, name TEXT, clicks REAL, impr REAL, spend REAL, gb REAL, bk REAL, rn REAL, gb_t REAL, bk_t REAL, PRIMARY KEY(prop,plat,asof,name))`,
  `CREATE TABLE IF NOT EXISTS ads_state(prop TEXT, plat TEXT, asof TEXT, v TEXT, by TEXT, PRIMARY KEY(prop,plat,asof))`,
  `CREATE TABLE IF NOT EXISTS ads_log(prop TEXT, plat TEXT, at TEXT, who TEXT, kind TEXT, text TEXT, src TEXT, PRIMARY KEY(prop,plat,at,text))`,
  `CREATE TABLE IF NOT EXISTS ads_prop(id INTEGER PRIMARY KEY AUTOINCREMENT, prop TEXT, plat TEXT, created TEXT, title TEXT, detail TEXT, reason TEXT, status TEXT, by TEXT, decided TEXT, decided_by TEXT, applied TEXT, note TEXT)`);

// val(r, cancelled): a Think reservation's value on the ad portal's basis.
// Expedia: portal gross ≈ Think total / (1 − commission); cancelled ≈ original total × 0.75 (rough).
// Booking.com (Koddi): revenue = Think pre-tax subtotal exactly (checked Dec 7, 2026 on 9 bookings); cancelled ≈ original total × 0.62 (total ≈ 0.7 × original, ÷ 1.13 tax).
const PLATS = { expedia: { name: 'Expedia Travel Ads', re: /^Expedia/, comm: 0.20, val: (r, c) => c ? (+r.ototal || 0) * 0.75 : (+r.total || 0) / 0.8 },
  bcom: { name: 'Booking.com ads', re: /^Booking\.com/, comm: 0.18, val: (r, c) => c ? (+r.ototal || 0) * 0.62 : (+r.sub || (+r.total || 0) / 1.13) } };
const BRIDGE_ORIGINS = ['https://adsportal.expediagroup.com', 'https://admin.booking.com'];

// Reservation-level row (no guest fields): used by syncCanceled for every reservation it sees, and by the live lookup.
function resRow(p, r) {
  const bks = r.bookings || [];
  const arr = bks.map(b => b.startDate).filter(Boolean).sort()[0] || null; const dep = bks.map(b => b.endDate).filter(Boolean).sort().slice(-1)[0] || null;
  const nights = bks.reduce((s, b) => s + (b.startDate && b.endDate ? Math.max(0, dayDiff(b.endDate, b.startDate)) : 0), 0);
  const ct = r.createdAt ? crDate(r.createdAt) : '';
  return [p, String(r.id), chan(r.channel), ct, arr, dep, nights, String(r.status || ''), r.canceledAt ? crDate(r.canceledAt) : null,
    +r.subTotal || 0, r.originalSubtotal == null ? null : +r.originalSubtotal, +r.total || 0, r.originalTotal == null ? null : +r.originalTotal, r.confirmationId ? String(r.confirmationId) : null,
    r.customerId ? String(r.customerId) : '', +r.paid || 0];
}
// Costa Rica calendar date of a timestamp (UTC-6)
const crDate = s => new Date(Date.parse(s) - 6 * 3600e3).toISOString().slice(0, 10);
async function storeRes(db, p, rows, a, b) {
  if (!rows.length) return 0; await ensureSchema(db);
  const key = r => r.slice(2).join('|');
  const have = new Map((await db.prepare('SELECT * FROM res WHERE prop=? AND created BETWEEN ? AND ?').bind(p, addDays(a, -1), addDays(b, 1)).all()).results
    .map(r => [r.rid, [r.ch, r.created, r.arr, r.dep, r.nights, r.status, r.canceled, r.sub, r.osub, r.total, r.ototal, r.conf, r.cust, r.paid].join('|')]));
  const changed = rows.filter(r => have.get(r[1]) !== key(r)); const st = [];
  for (let i = 0; i < changed.length; i += 6) { const c = changed.slice(i, i + 6); st.push(db.prepare('INSERT OR REPLACE INTO res(prop,rid,ch,created,arr,dep,nights,status,canceled,sub,osub,total,ototal,conf,cust,paid) VALUES ' + c.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')).bind(...c.flat())); }
  if (st.length) await db.batch(st);
  return changed.length;
}
// Live lookup straight from Think by reservation creation date (cancelled included), ≤60-day windows.
async function thinkResLive(env, p, from, to) {
  const out = [];
  for (let a = from; a <= to; a = addDays(a, 60)) {
    const b = addDays(a, 59) < to ? addDays(a, 59) : to; let page = 0, pages = 1;
    while (page < pages) {
      // CR day a starts at 06:00 UTC
      const j = await think(env, p, `/reservations?created_at_start_date_time=${a}T06:00:00Z&created_at_end_date_time=${addDays(b, 1)}T05:59:59Z&page=${page}&size=1000`);
      for (const r of j.content || []) out.push(resRow(p, r));
      pages = j.totalPages ?? 1; page++;
    }
  }
  return out;
}
const RES_COLS = ['prop', 'rid', 'ch', 'created', 'arr', 'dep', 'nights', 'status', 'canceled', 'sub', 'osub', 'total', 'ototal', 'conf', 'cust', 'paid'];
const resObj = r => Object.fromEntries(RES_COLS.map((k, i) => [k, r[i]]));

// Match each ad-reported booking day to that channel's Think reservations created the same day (±1 day).
// Tested Dec 6, 2026 on Domo/Expedia May–Dec 2026: room nights are the reliable key. The portal's "gross bookings" ≈ Think total / (1 − commission)
// for live reservations; a cancelled reservation's total is 0, so its pre-cancel value is estimated as originalTotal × 0.75 (rough).
// For a day with n ad bookings and RN room nights, pick the n unused reservations whose nights add to RN exactly, closest in value, nearest in date.
function reconcile(daily, resList, plat) {
  const re = PLATS[plat].re; const comm = PLATS[plat].comm; const pool = resList.filter(r => re.test(r.ch));
  const isC = r => r.status === 'canceled' || r.status === 'cancelled' || !!r.canceled;
  const est = r => PLATS[plat].val(r, isC(r));
  const used = new Set(); const days = [];
  for (const d of daily.filter(x => (x.bk_t || 0) > 0).sort((x, y) => x.d < y.d ? -1 : 1)) {
    const n = Math.round(d.bk_t), G = d.gb_t, RN = Math.round(d.rn_t);
    const cands = pool.filter(r => !used.has(r.rid) && Math.abs(dayDiff(r.created, d.d)) <= 1).slice(0, 14);
    let best = null;
    const pick = (start, chosen, nts, amt, off) => {
      if (chosen.length === n) { const sc = Math.abs(nts - RN) * 10 + Math.abs(amt - G) / (G || 1) * 5 + off * 0.3; if (!best || sc < best.sc) best = { sc, set: [...chosen], nts, amt }; return; }
      for (let i = start; i < cands.length; i++) { chosen.push(cands[i]); pick(i + 1, chosen, nts + (+cands[i].nights || 0), amt + est(cands[i]), off + Math.abs(dayDiff(cands[i].created, d.d))); chosen.pop(); }
    };
    if (n > 0 && n <= 4 && cands.length >= n) pick(0, [], 0, 0, 0);
    const ok = !!best && ((best.nts === RN && Math.abs(best.amt - G) / (G || 1) <= 0.25) || (plat === 'bcom' && Math.abs(best.amt - G) / (G || 1) <= 0.01));
    if (ok) best.set.forEach(r => used.add(r.rid));
    const set = ok ? best.set : []; const canc = set.filter(isC);
    // cancelled value: what the portal reported for the day minus the live bookings (exact; Think zeroes cancelled totals)
    const liveAmt = set.filter(r => !isC(r)).reduce((s, r) => s + est(r), 0); const cancG = canc.length ? Math.max(0, G - liveAmt) : 0;
    days.push({ d: d.d, bookings: n, nights: RN, gross: G, matched: ok, err: best ? Math.round(Math.abs(best.amt - G)) : null, candidates: cands.length,
      res: set.map(r => ({ rid: r.rid, created: r.created, arr: r.arr, nights: r.nights, status: r.status, canceled: r.canceled, amt: Math.round(est(r) * 100) / 100, net: r.sub })),
      cancelled: canc.length, cancelledGross: cancG });
  }
  return days;
}

async function adsData(env, p, plat, from, to) {
  const db = env.DB; await ensureSchema(db);
  const q = (sql, ...b) => db.prepare(sql).bind(...b).all().then(r => r.results);
  const [daily, res, states, log, props, modsAsof] = await Promise.all([
    q('SELECT * FROM ads_daily WHERE prop=? AND plat=? AND d BETWEEN ? AND ? ORDER BY d', p, plat, from, to),
    q('SELECT * FROM res WHERE prop=? AND created BETWEEN ? AND ? ORDER BY created', p, addDays(from, -1), addDays(to, 1)),
    q('SELECT asof, v, by FROM ads_state WHERE prop=? AND plat=? ORDER BY asof DESC LIMIT 2', p, plat),
    q('SELECT at, who, kind, text, src FROM ads_log WHERE prop=? AND plat=? ORDER BY at DESC LIMIT 200', p, plat),
    q('SELECT * FROM ads_prop WHERE prop=? AND plat=? ORDER BY id DESC LIMIT 100', p, plat),
    q('SELECT asof, a, b, COUNT(*) n FROM ads_mods WHERE prop=? AND plat=? GROUP BY asof ORDER BY asof DESC LIMIT 1', p, plat),
  ]);
  const mods = modsAsof.length ? await q('SELECT name, clicks, impr, spend, gb, bk, rn, gb_t, bk_t FROM ads_mods WHERE prop=? AND plat=? AND asof=? ORDER BY spend DESC', p, plat, modsAsof[0].asof) : [];
  const match = reconcile(daily, res, plat);
  // channel totals from Think for the same booking window (all bookings on that channel, ad or not)
  const re = PLATS[plat].re; const chRes = res.filter(r => re.test(r.ch) && r.created >= from && r.created <= to);
  const isC = r => r.status === 'canceled' || r.status === 'cancelled' || !!r.canceled;
  const lastSync = await kvGet(db, 'adsync:' + p + ':' + plat);
  return {
    prop: p, plat, platName: PLATS[plat].name, commission: PLATS[plat].comm, from, to, daily, match, mods, modsAsof: modsAsof[0] || null,
    state: states[0] ? { asof: states[0].asof, by: states[0].by, ...JSON.parse(states[0].v) } : null, prevState: states[1] ? { asof: states[1].asof, ...JSON.parse(states[1].v) } : null,
    log, proposals: props.map(x => ({ ...x, detail: (() => { try { return JSON.parse(x.detail); } catch (e) { return x.detail; } })() })),
    channel: { res: chRes.length, cancelled: chRes.filter(isC).length, gross: chRes.reduce((s, r) => s + (r.ototal ?? r.total), 0), cancelledGross: chRes.filter(isC).reduce((s, r) => s + (r.ototal ?? r.total), 0) },
    resCoverage: res.length ? { from: res[0].created, to: res[res.length - 1].created, n: res.length } : null,
    lastSync: lastSync ? JSON.parse(lastSync.v) : null,
  };
}

const num = v => { const n = +String(v ?? '').replace(/[$,%\s]/g, ''); return isFinite(n) ? n : 0; };
async function adsIngest(env, user, b) {
  const db = env.DB; await ensureSchema(db);
  const p = PROPS[b.prop] ? b.prop : null, plat = PLATS[b.plat] ? b.plat : null;
  if (!p || !plat) throw new Error('bad prop/plat');
  const isD = x => /^\d{4}-\d{2}-\d{2}$/.test(x || ''); const now = new Date().toISOString(); const st = []; const out = {};
  if (Array.isArray(b.daily)) {
    const R = b.daily.filter(r => isD(r.d)).slice(0, 3000).map(r => [p, plat, r.d, num(r.clicks), num(r.impr), num(r.spend), num(r.gb), num(r.bk), num(r.rn), num(r.gb_t ?? r.gb), num(r.bk_t ?? r.bk), num(r.rn_t ?? r.rn), now]);
    for (let i = 0; i < R.length; i += 7) { const c = R.slice(i, i + 7); st.push(db.prepare('INSERT OR REPLACE INTO ads_daily VALUES ' + c.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')).bind(...c.flat())); }
    out.daily = R.length;
  }
  if (b.mods && isD(b.mods.asof) && Array.isArray(b.mods.rows)) {
    st.push(db.prepare('DELETE FROM ads_mods WHERE prop=? AND plat=? AND asof=?').bind(p, plat, b.mods.asof));
    const R = b.mods.rows.slice(0, 2000).map(r => [p, plat, b.mods.asof, String(b.mods.from || ''), String(b.mods.to || ''), String(r.name || '').slice(0, 400), num(r.clicks), num(r.impr), num(r.spend), num(r.gb), num(r.bk), num(r.rn), num(r.gb_t), num(r.bk_t)]);
    for (let i = 0; i < R.length; i += 7) { const c = R.slice(i, i + 7); st.push(db.prepare('INSERT OR REPLACE INTO ads_mods VALUES ' + c.map(() => '(?,?,?,?,?,?,?,?,?,?,?,?,?,?)').join(',')).bind(...c.flat())); }
    out.mods = R.length;
  }
  if (b.state && typeof b.state === 'object') { st.push(db.prepare('INSERT OR REPLACE INTO ads_state VALUES(?,?,?,?,?)').bind(p, plat, b.state.asof && isD(b.state.asof.slice(0, 10)) ? b.state.asof : now, JSON.stringify(b.state).slice(0, 60000), user.email)); out.state = 1; }
  if (Array.isArray(b.log)) {
    const R = b.log.slice(0, 1000).filter(r => r.at && r.text).map(r => [p, plat, String(r.at), String(r.who || '').slice(0, 120), String(r.kind || '').slice(0, 40), String(r.text).slice(0, 1000), String(r.src || 'portal').slice(0, 40)]);
    for (let i = 0; i < R.length; i += 10) { const c = R.slice(i, i + 10); st.push(db.prepare('INSERT OR REPLACE INTO ads_log VALUES ' + c.map(() => '(?,?,?,?,?,?,?)').join(',')).bind(...c.flat())); }
    out.log = R.length;
  }
  if (Array.isArray(b.removeLog)) { // remove wrong change-log entries (admin, exact match)
    b.removeLog.slice(0, 50).filter(r => r.at && r.text).forEach(r => st.push(db.prepare('DELETE FROM ads_log WHERE prop=? AND plat=? AND at=? AND text=?').bind(p, plat, String(r.at), String(r.text))));
    out.removedLog = b.removeLog.length;
  }
  if (st.length) await db.batch(st);
  await kvSet(db, 'adsync:' + p + ':' + plat, { at: now, by: user.email, ...out });
  return out;
}
async function adsProposal(env, user, b) {
  const db = env.DB; await ensureSchema(db); const now = new Date().toISOString();
  if (b.id) { // decide or mark applied
    const x = await db.prepare('SELECT * FROM ads_prop WHERE id=?').bind(+b.id).first(); if (!x) throw new Error('no such proposal');
    if (b.status === 'applied') { if (user.role !== 'admin') throw new Error('admins only'); await db.prepare("UPDATE ads_prop SET status='applied', applied=?, note=? WHERE id=?").bind(now, String(b.note || x.note || '').slice(0, 1000), x.id).run(); }
    else if (['approved', 'rejected'].includes(b.status)) { if (user.role !== 'admin') throw new Error('admins only'); await db.prepare('UPDATE ads_prop SET status=?, decided=?, decided_by=?, note=? WHERE id=?').bind(b.status, now, user.email, String(b.note || '').slice(0, 1000), x.id).run(); }
    else throw new Error('bad status');
    await db.prepare('INSERT OR REPLACE INTO ads_log VALUES(?,?,?,?,?,?,?)').bind(x.prop, x.plat, now, user.email, 'proposal', `${b.status}: ${x.title}`, 'dashboard').run();
    return { ok: true };
  }
  if (user.role !== 'admin') throw new Error('admins only');
  const p = PROPS[b.prop] ? b.prop : null, plat = PLATS[b.plat] ? b.plat : null; if (!p || !plat || !b.title) throw new Error('bad proposal');
  const r = await db.prepare("INSERT INTO ads_prop(prop,plat,created,title,detail,reason,status,by) VALUES(?,?,?,?,?,?,'proposed',?)").bind(p, plat, now, String(b.title).slice(0, 300), JSON.stringify(b.detail || null).slice(0, 20000), String(b.reason || '').slice(0, 4000), user.email).run();
  return { ok: true, id: r.meta && r.meta.last_row_id };
}
// Admin-only bridge page: the ad portal tab opens it and sends report data by postMessage; it saves it with the user's own session.
const BRIDGE = `<!doctype html><html><head><meta charset="utf-8"><title>Ads data bridge</title><link rel="icon" href="/favicon.svg" type="image/svg+xml"><style>body{font:15px system-ui,sans-serif;margin:40px;color:#222}</style></head><body><h1>Ads data bridge</h1><p id="s">Waiting for data from the ad portal tab…</p><script>
const OK=${JSON.stringify(BRIDGE_ORIGINS)};const s=document.getElementById('s');
addEventListener('message',async e=>{if(!OK.includes(e.origin)||!e.data||e.data.type!=='ads-ingest')return;s.textContent='Saving…';
 try{const r=await fetch('/api/ads/ingest',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(e.data.payload)});const j=await r.json();
 s.textContent=r.ok?'Saved: '+JSON.stringify(j):'Error: '+(j.error||r.status);e.source.postMessage({type:'ads-ingest-result',ok:r.ok,result:j},e.origin)}catch(err){s.textContent='Error: '+err.message;e.source.postMessage({type:'ads-ingest-result',ok:false,error:err.message},e.origin)}});
if(window.opener)for(const o of OK)try{window.opener.postMessage({type:'ads-bridge-ready'},o)}catch(e){}
</script></body></html>`;

// ---------- Cancellations (from res: reservation-level Think copy, no guest fields) ----------
const isCanc = r => r.status === 'canceled' || r.status === 'cancelled' || !!r.canceled;
// Phone reservation cancelled within 2 days with nothing charged = a price quote, not a real booking (Brian, Dec 14, 2026)
// Updated Dec 16, 2026 after checking 25 in Think: a Phone reservation cancelled with no customer on it is a hold/quote.
const isQuote = r => r.ch === 'Phone' && isCanc(r) && (r.cust === '' || (r.cust == null && !!r.canceled && !!r.created && dayDiff(r.canceled, r.created) <= 2 && !(+r.sub)));
async function cancData(env, p, from, to) {
  const db = env.DB; await ensureSchema(db);
  const q = (sql, ...b) => db.prepare(sql).bind(...b).all().then(r => r.results);
  const C = await q('SELECT * FROM res WHERE prop=? AND canceled BETWEEN ? AND ? ORDER BY canceled DESC, created DESC', p, from, to);
  // value as booked, pre-tax: Think zeroes a cancelled reservation's subtotal, so use the original
  const val = r => isCanc(r) ? (r.osub != null ? +r.osub : (+r.ototal || 0) / 1.13) : (+r.sub || 0);
  const madeIn = await q('SELECT * FROM res WHERE prop=? AND created BETWEEN ? AND ?', p, from, to);
  // moved: the same customer has a live reservation made between this one's booking and 3 days after it was cancelled, arriving within 14 days of it
  const custs = [...new Set(C.concat(madeIn).filter(r => isCanc(r) && r.cust).map(r => r.cust))]; const live = {};
  for (let i = 0; i < custs.length; i += 90) { const c = custs.slice(i, i + 90);
    for (const x of await q(`SELECT rid, cust, created, arr, status, canceled FROM res WHERE prop=? AND cust IN (${c.map(() => '?').join(',')})`, p, ...c)) if (!isCanc(x)) (live[x.cust] = live[x.cust] || []).push(x); }
  const movedTo = r => { if (!isCanc(r) || !r.cust || !live[r.cust]) return null; const x = live[r.cust].find(x => x.rid !== r.rid && x.created && r.created && x.created >= r.created && dayDiff(x.created, r.canceled || r.created) <= 3 && x.arr && r.arr && Math.abs(dayDiff(x.arr, r.arr)) <= 14); return x ? x.rid : null; };
  const booked = {}; // reservations made in the range, per channel, and how many of them have been cancelled since
  for (const r of madeIn) {
    const ch = isQuote(r) ? 'Phone quote' : movedTo(r) ? 'Moved' : r.ch; const o = booked[ch] || (booked[ch] = { n: 0, v: 0, nc: 0, vc: 0 }); const v = val(r);
    o.n++; o.v += v; if (isCanc(r)) { o.nc++; o.vc += v; }
  }
  // which cancelled reservations were ad bookings (same matching the Ads tab uses)
  const ad = {}; const adThrough = {};
  if (C.length) {
    const a0 = C.reduce((m, r) => r.created && r.created < m ? r.created : m, from);
    for (const plat of Object.keys(PLATS)) {
      const daily = await q('SELECT * FROM ads_daily WHERE prop=? AND plat=? AND d BETWEEN ? AND ? ORDER BY d', p, plat, addDays(a0, -1), to);
      const last = await db.prepare('SELECT MAX(d) d FROM ads_daily WHERE prop=? AND plat=?').bind(p, plat).first(); adThrough[plat] = last && last.d;
      if (!daily.length) continue;
      const pool = await q('SELECT * FROM res WHERE prop=? AND created BETWEEN ? AND ?', p, addDays(a0, -2), addDays(to, 1));
      for (const m of reconcile(daily, pool, plat)) if (m.matched) m.res.forEach(x => { ad[x.rid] = plat; });
    }
  }
  const rq = await kvGet(db, 'resq:' + p); const man = await kvGet(db, 'cancref:' + p);
  return {
    prop: p, from, to, today: today(), adThrough, plats: Object.fromEntries(Object.entries(PLATS).map(([k, v]) => [k, v.name])),
    updated: [rq && rq.updated, man && man.updated].filter(Boolean).sort().slice(-1)[0] || null,
    rows: C.map(r => ({ rid: r.rid, conf: r.conf, ch: r.ch, created: r.created, canceled: r.canceled, arr: r.arr, dep: r.dep, nights: r.nights,
      value: Math.round(val(r) * 100) / 100, kept: Math.round((+r.sub || 0) * 100) / 100,
      lead: r.arr ? dayDiff(r.arr, r.canceled) : null, held: r.created ? dayDiff(r.canceled, r.created) : null, ad: ad[r.rid] || null, quote: isQuote(r), moved: isQuote(r) ? null : movedTo(r), paid: r.paid ?? null })),
    booked,
  };
}
async function cancRoute(url, req, env, user) {
  const sp = url.searchParams; const isD = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '');
  const p = PROPS[sp.get('prop')] ? sp.get('prop') : 'domo';
  if (req.method === 'POST') { // "Check Think now": re-pull reservations made in the last 12 months (read-only from Think)
    await ensureSchema(env.DB); const last = await kvGet(env.DB, 'cancref:' + p);
    if (last && Date.now() - Date.parse(last.updated) < 2 * 60e3) return { ok: true, note: 'Checked less than 2 minutes ago.' };
    await kvSet(env.DB, 'cancref:' + p, user.email);
    const t = today(), a0 = addDays(t, -364); return { ok: true, changed: await storeRes(env.DB, p, await thinkResLive(env, p, a0, t), a0, t) };
  }
  const to = isD(sp.get('to')) ? sp.get('to') : today(); const from = isD(sp.get('from')) ? sp.get('from') : addDays(to, -83);
  if (from > to || dayDiff(to, from) > 800) throw new Error('Pick a range up to about two years.');
  return cancData(env, p, from, to);
}

async function adsRoutes(url, req, env, user) {
  const sp = url.searchParams; const isD = x => /^\d{4}-\d{2}-\d{2}$/.test(x || '');
  const p = PROPS[sp.get('prop')] ? sp.get('prop') : 'domo'; const plat = PLATS[sp.get('plat')] ? sp.get('plat') : 'expedia';
  if (url.pathname === '/ads-bridge') return user.role === 'admin' ? html(BRIDGE, 200, { 'cache-control': 'no-store' }) : html('Admins only', 403);
  if (url.pathname === '/api/ads') {
    const to = isD(sp.get('to')) ? sp.get('to') : today(); const from = isD(sp.get('from')) ? sp.get('from') : addDays(to, -89);
    if (from > to || dayDiff(to, from) > 800) return json({ error: 'Pick a range up to about two years.' }, 400);
    return json(await adsData(env, p, plat, from, to));
  }
  if (url.pathname === '/api/ads/ingest' && req.method === 'POST') { if (user.role !== 'admin') return json({ error: 'admins only' }, 403); return json(await adsIngest(env, user, await req.json())); }
  if (url.pathname === '/api/ads/proposal' && req.method === 'POST') return json(await adsProposal(env, user, await req.json()));
  // Think lookup (admin, read-only): reservations by booking date for one channel, cancelled included, no guest details.
  if (url.pathname === '/api/ads/think' && user.role === 'admin') {
    const from = sp.get('from'), to = sp.get('to'); if (!isD(from) || !isD(to) || from > to || dayDiff(to, from) > 400) return json({ error: 'from/to needed, up to 400 days' }, 400);
    const re = new RegExp(sp.get('ch') || 'expedia|booking', 'i');
    let rows;
    if (sp.get('live') === '1') { rows = await thinkResLive(env, p, from, to); await storeRes(env.DB, p, rows, from, to); rows = rows.map(resObj); }
    else { await ensureSchema(env.DB); rows = (await env.DB.prepare('SELECT * FROM res WHERE prop=? AND created BETWEEN ? AND ? ORDER BY created').bind(p, from, to).all()).results; }
    rows = rows.filter(r => re.test(r.ch));
    const out = { prop: p, from, to, n: rows.length, rows };
    if (sp.get('match') === '1') { const daily = (await env.DB.prepare('SELECT * FROM ads_daily WHERE prop=? AND plat=? AND d BETWEEN ? AND ?').bind(p, plat, from, to).all()).results; out.match = reconcile(daily, rows, plat); }
    return json(out);
  }
  return null;
}

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (url.pathname === '/favicon.svg' || url.pathname === '/favicon.ico') return new Response(FAVICON, { headers: { 'content-type': 'image/svg+xml', 'cache-control': 'public, max-age=604800' } });
    if (url.pathname === '/login' && req.method === 'POST') {
      const f = await req.formData(); const email = (f.get('email') || '').toString().trim().toLowerCase();
      if (!(await checkPassword(env, email, (f.get('password') || '').toString()))) return html(LOGIN('Wrong email or password.'), 401);
      const exp = Date.now() + 30 * 864e5; const v = encodeURIComponent(`${email}|${exp}|${await sign(env.DB, email + '|' + exp)}`);
      return new Response(null, { status: 302, headers: { Location: '/', 'Set-Cookie': `ds=${v}; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=${30 * 86400}` } });
    }
    if (url.pathname === '/set-password') {
      const t = (req.method === 'POST' ? (await req.clone().formData()).get('t') : url.searchParams.get('t')) || '';
      await getUser(env, '');
      const u = t && await env.DB.prepare('SELECT * FROM users WHERE invite=? AND invite_exp>?').bind(String(t), Date.now()).first();
      if (!u) return html(`<!doctype html><html><head><meta charset="utf-8">${PAGE_CSS}</head><body><main><div class="card"><h1>Link expired</h1><p>Ask Brian for a new link.</p></div></main></body></html>`, 410);
      if (req.method === 'POST') {
        const f = await req.formData(); const pw = String(f.get('pw') || ''), pw2 = String(f.get('pw2') || '');
        if (pw.length < 10) return html(setPwPage(u.email, t, 'Use at least 10 characters.'), 400);
        if (pw !== pw2) return html(setPwPage(u.email, t, "The two passwords don't match."), 400);
        await env.DB.prepare('UPDATE users SET hash=?, invite=NULL, invite_exp=NULL WHERE email=?').bind(await makeHash(pw), u.email).run();
        return html(`<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="refresh" content="2;url=/login">${PAGE_CSS}</head><body><main><div class="card"><h1>Password saved</h1><p>Taking you to sign in…</p></div></main></body></html>`);
      }
      return html(setPwPage(u.email, t, ''));
    }
    if (url.pathname === '/logout') return new Response(null, { status: 302, headers: { Location: '/login', 'Set-Cookie': 'ds=; Path=/; Max-Age=0' } });
    const user = await currentUser(req, env);
    if (!user) return url.pathname.startsWith('/api/') ? json({ error: 'not signed in' }, 401) : (url.pathname === '/login' ? html(LOGIN('')) : Response.redirect(url.origin + '/login', 302));
    if (url.pathname === '/account') { const t = await newInvite(env, user.email); return Response.redirect(url.origin + '/set-password?t=' + t, 302); }
    if (url.pathname === '/users') {
      if (user.role !== 'admin') return html('Admins only', 403);
      let note = '';
      if (req.method === 'POST') {
        const f = await req.formData(); const a = f.get('a'); const email = String(f.get('email') || '').trim().toLowerCase();
        if (a === 'add' && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) {
          await env.DB.prepare('INSERT OR IGNORE INTO users(email,role,created) VALUES(?,?,?)').bind(email, f.get('role') === 'admin' ? 'admin' : 'user', new Date().toISOString()).run();
          note = `<div class="card ok">Send this link to ${esc(email)} so they can set their password (valid 7 days):<br><b>${url.origin}/set-password?t=${await newInvite(env, email)}</b></div>`;
        } else if (a === 'reset') note = `<div class="card ok">New set-password link for ${esc(email)} (valid 7 days):<br><b>${url.origin}/set-password?t=${await newInvite(env, email)}</b></div>`;
        else if (a === 'remove' && email !== user.email) { await env.DB.prepare('DELETE FROM users WHERE email=?').bind(email).run(); note = `<div class="card ok">Removed ${esc(email)}.</div>`; }
        else if (a === 'role' && email !== user.email) { await env.DB.prepare("UPDATE users SET role=CASE role WHEN 'admin' THEN 'user' ELSE 'admin' END WHERE email=?").bind(email).run(); }
      }
      return html(await usersPage(env, url.origin, user.email, note));
    }
    if (url.pathname === '/api/cancellations') { try { return json(await cancRoute(url, req, env, user)); } catch (e) { return json({ error: e.message }, 500); } }
    if (url.pathname === '/ads-bridge' || url.pathname.startsWith('/api/ads')) { try { const r = await adsRoutes(url, req, env, user); if (r) return r; } catch (e) { return json({ error: e.message }, 500); } }
    const p = PROPS[url.searchParams.get('prop')] ? url.searchParams.get('prop') : 'domo';
    try {
      if (url.pathname === '/api/data') {
        let d = null; const c = await kvGet(env.DB, 'cache:' + p).catch(() => null);
        if (c && c.v && Date.now() - Date.parse(c.updated) < 10 * 60e3) d = JSON.parse(c.v);
        if (!d) { d = await buildData(env, p); await kvSet(env.DB, 'cache:' + p, d).catch(() => {}); }
        return json({ user: user.email, role: user.role, coralBrief: canReadCoral(user), ...d });
      }
      if (url.pathname === '/api/briefings') {
        const g = async k => { const r = await kvGet(env.DB, `brief:${k}:${p}`); return r ? JSON.parse(r.v) : null; };
        return json({ ...(canReadCoral(user) ? { coral: await g('coral') } : {}), gm: await g('gm') });
      }
      if (url.pathname === '/api/briefings/es') { const k = url.searchParams.get('kind'); if (!['coral', 'gm'].includes(k)) return json({ error: 'bad kind' }, 400); if (k === 'coral' && !canReadCoral(user)) return json({ error: 'not allowed' }, 403); try { return json(await translateBrief(env, k, p)); } catch (e) { return json({ error: String(e.message || e) }, 500); } }
      if (url.pathname === '/api/briefings/regenerate' && req.method === 'POST') return json(await makeBriefings(env, p, canReadCoral(user) ? ['coral', 'gm'] : ['gm']));
      if (url.pathname === '/api/refresh' && req.method === 'POST') {
        const last = await kvGet(env.DB, 'manual:' + p);
        if (last && Date.now() - Date.parse(last.updated) < 5 * 60e3) return json({ error: 'Refreshed less than 5 minutes ago — try again shortly.' }, 429);
        await kvSet(env.DB, 'manual:' + p, '1');
        const rooms = await loadRooms(env, env.DB, p); const cur = ymOf(today()); const log = [];
        for (let i = 0; i < 7; i++) { const m = addMonths(cur, i); log.push(m + ': ' + await syncMonth(env, env.DB, p, m, rooms)); }
        for (const [a, b] of [[addDays(today(), -119), addDays(today(), -60)], [addDays(today(), -59), today()]]) { try { log.push('cancelled ' + await syncCanceled(env, env.DB, p, rooms, a, b)); } catch (e) { log.push('cancelled ERROR ' + e.message); } }
        await kvSet(env.DB, 'lastsync:' + p, { at: new Date().toISOString(), ok: true, backfilled: true, kind: 'manual' });
        await env.DB.prepare('DELETE FROM kv WHERE k=?').bind('cache:' + p).run();
        return json({ log });
      }
      if (url.pathname === '/api/ga/today') { const tok = await googleToken(env); const gp = GOOGLE[url.searchParams.get('p')] ? url.searchParams.get('p') : 'domo'; return json({
        byHostEvent: await gaReport(tok, { dateRanges: [{ startDate: url.searchParams.get('from') || 'today', endDate: 'today' }], dimensions: [{ name: 'hostName' }, { name: 'eventName' }], metrics: [{ name: 'eventCount' }], limit: 200 }, gp),
        bySourceHost: await gaReport(tok, { dateRanges: [{ startDate: url.searchParams.get('from') || 'today', endDate: 'today' }], dimensions: [{ name: 'hostName' }, { name: 'sessionSource' }, { name: 'sessionMedium' }], metrics: [{ name: 'sessions' }], limit: 100 }, gp) }); }
      if (url.pathname === '/api/ga/purchases') {
        const sp = url.searchParams, isD = x => /^\d{4}-\d{2}-\d{2}$/.test(x || ''); const gp = GOOGLE[sp.get('p')] ? sp.get('p') : 'domo';
        if (isD(sp.get('from')) && isD(sp.get('to')) && sp.get('from') <= sp.get('to') && dayDiff(sp.get('to'), sp.get('from')) <= 800) return json(await gaPurchases(env, 30, gp, sp.get('from'), sp.get('to')));
        return json(await gaPurchases(env, Math.min(800, +sp.get('days') || 30), gp));
      }
      if (url.pathname === '/api/pickup') {
        const sp = url.searchParams, isD = x => /^\d{4}-\d{2}-\d{2}$/.test(x || ''); const from = sp.get('from'), to = sp.get('to'), t = today();
        if (!isD(from) || !isD(to) || from > to || to > t || dayDiff(to, from) > 400) return json({ error: 'Pick booking dates up to about a year long, ending today or earlier.' }, 400);
        const cols = 'rid, ym, d, amt, occ, q, ch, cat, res_created created, arr';
        const q = (a, b) => env.DB.prepare(`SELECT ${cols} FROM items WHERE prop=? AND res_created BETWEEN ? AND ? AND id NOT LIKE 'c:%'`).bind(p, a, b).all().then(r => r.results);
        const ly = [shiftY(from, -1), shiftY(to, -1)];
        return json({ label: '', from, to, ly, now: aggPickup(await q(from, to)), last: aggPickup(await q(ly[0], ly[1])) });
      }
      if (url.pathname === '/api/google/range') {
        const sp = url.searchParams, isD = x => /^\d{4}-\d{2}-\d{2}$/.test(x || ''); const gp = GOOGLE[sp.get('p')] ? sp.get('p') : 'domo';
        const from = sp.get('from'), to = sp.get('to'), t = today();
        if (!isD(from) || !isD(to) || from > to || to > t || dayDiff(to, from) > 800) return json({ error: 'Pick a valid date range (up to about 2 years, ending today or earlier).' }, 400);
        const key = `grange:${gp}:${from}:${to}`; const hit = await kvGet(env.DB, key);
        if (hit && Date.now() - new Date(hit.updated).getTime() < 6 * 3600e3) return new Response(hit.v, { headers: { 'content-type': 'application/json' } });
        const out = await googleRange(await googleToken(env), gp, from, to, t);
        if (!Object.keys(out.errors).length) await kvSet(env.DB, key, out);
        return json(out);
      }
      if (url.pathname === '/api/google/refresh' && req.method === 'POST') return json({ result: await syncGoogle(env) });
      if (url.pathname === '/api/think/sample' && user.role === 'admin') {
        const sp = url.searchParams; const p = PROPS[sp.get('prop')] ? sp.get('prop') : 'domo'; const ym = sp.get('ym') || ymOf(today());
        const re = new RegExp(sp.get('ch') || 'expedia|booking', 'i');
        const red = o => Array.isArray(o) ? o.map(red) : (o && typeof o === 'object') ? Object.fromEntries(Object.entries(o).filter(([k]) => !/name|email|phone|address|guest|card|note|comment|message|contact|street|city|zip|postal|special|dietary|accommodation|request/i.test(k)).map(([k, v]) => [k, red(v)])) : o;
        const j = await think(env, p, `/reservations?stay_on_start_date=${ym}-01&stay_on_end_date=${lastDay(ym)}&page=0&size=200`);
        const rs = (j.content || []).filter(r => re.test(JSON.stringify(r.channel || '') + ' ' + JSON.stringify(r.source || '')));
        return json({ total: (j.content || []).length, matched: rs.length, channels: [...new Set((j.content || []).map(r => JSON.stringify(r.channel)))], sample: red(rs.slice(0, +(sp.get('n') || 4))) });
      }
      if (url.pathname === '/api/think/otacheck' && user.role === 'admin') {
        const p = 'domo'; const t = today(); const end = addDays(t, 88); const months = monthsBetween(ymOf(t), ymOf(end));
        const res = [];
        for (const ym of months) { const j = await think(env, p, `/reservations?stay_on_start_date=${ym}-01&stay_on_end_date=${lastDay(ym)}&page=0&size=500`); res.push(...(j.content || [])); }
        const seen = new Set(); const nights = []; const rts = new Set();
        for (const r of res) { if (seen.has(r.id)) continue; seen.add(r.id);
          for (const b of r.bookings || []) for (const li of b.lineItems || []) if (li.billingType === 'room' && !li.canceled && li.billingDate >= t && li.billingDate <= end) { nights.push({ rid: r.id, ch: r.channel, rateType: b.rateTypeId, rt: b.roomTypeId, d: li.billingDate, amt: +li.amount, desc: li.description, sub: r.subTotal, tot: r.total, paid: r.paid, created: (r.createdAt || '').slice(0, 10) }); rts.add(b.roomTypeId); } }
        const bar = {}; for (const rt of rts) { try { const j = await think(env, p, `/rate_types/36602/daily?start_date=${t}&end_date=${end}&room_type_id=${rt}`); (Array.isArray(j) ? j : j.content || []).forEach(x => { if (x.price != null) bar[rt + '|' + x.date] = +x.price; }); } catch (e) {} }
        let rtNames = null; try { rtNames = await think(env, p, '/rate_types'); } catch (e) { rtNames = 'err ' + e.message; }
        return json({ nights: nights.map(n => ({ ...n, bar: bar[n.rt + '|' + n.d] ?? null })), rateTypes: rtNames });
      }
      if (url.pathname === '/api/compset' && req.method === 'POST') {
        const b = await req.json(); const p = PROPS[b.prop] ? b.prop : 'domo';
        if (!/^\d{4}-\d{2}-\d{2}$/.test(b.asof || '') || !Array.isArray(b.rows) || !b.rows.length || b.rows.length > 6000) return json({ error: 'Could not read a comp-set table from that file.' }, 400);
        const db = env.DB; await ensureSchema(db);
        const st = [db.prepare('DELETE FROM compset WHERE prop=? AND asof=?').bind(p, b.asof), db.prepare('DELETE FROM demand WHERE prop=? AND asof=?').bind(p, b.asof)];
        const R = b.rows.filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.d) && r.hotel).map(r => [p, b.asof, r.d, String(r.hotel).slice(0, 80), r.soldout ? null : (+r.price || null), r.soldout ? 1 : 0]);
        for (let i = 0; i < R.length; i += 15) { const c = R.slice(i, i + 15); st.push(db.prepare('INSERT OR REPLACE INTO compset VALUES ' + c.map(() => '(?,?,?,?,?,?)').join(',')).bind(...c.flat())); }
        const Dm = (b.demand || []).filter(r => /^\d{4}-\d{2}-\d{2}$/.test(r.d)).map(r => [p, b.asof, String(r.region).slice(0, 80), r.d, +r.demand || null, +r.prev || null]);
        for (let i = 0; i < Dm.length; i += 15) { const c = Dm.slice(i, i + 15); st.push(db.prepare('INSERT OR REPLACE INTO demand VALUES ' + c.map(() => '(?,?,?,?,?,?)').join(',')).bind(...c.flat())); }
        const stats = compStats(R.map(r => ({ d: r[2], hotel: r[3], price: r[4], soldout: r[5] })), PROPS[p].name);
        st.push(db.prepare('INSERT OR REPLACE INTO compset_meta VALUES(?,?,?,?,?,?,?)').bind(p, b.asof, String(b.source || '').slice(0, 160), String(b.file || '').slice(0, 160), user.email, new Date().toISOString(), JSON.stringify(stats)));
        await db.batch(st); await db.prepare("DELETE FROM kv WHERE k=?").bind('cache:' + p).run();
        return json({ ok: true, rows: R.length, demand: Dm.length });
      }
      if (url.pathname === '/api/ga/report' && req.method === 'POST' && user.role === 'admin') {
        const b = await req.json(); const gp = GOOGLE[b.prop] ? b.prop : 'domo'; const tok = await googleToken(env);
        const r = await fetch(`https://analyticsdata.googleapis.com/v1beta/properties/${GOOGLE[gp].ga}:runReport`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(b.body) });
        const j = await r.json(); if (!r.ok) return json({ error: j.error?.message || r.status }, 400);
        return json({ headers: [...(j.dimensionHeaders || []).map(h => h.name), ...(j.metricHeaders || []).map(h => h.name)], rows: (j.rows || []).map(row => [...(row.dimensionValues || []).map(v => v.value), ...(row.metricValues || []).map(v => +v.value)]), rowCount: j.rowCount, metadata: j.metadata });
      }
      if (url.pathname === '/api/gsc/report' && req.method === 'POST' && user.role === 'admin') {
        const b = await req.json(); const gp = GOOGLE[b.prop] ? b.prop : 'domo'; const tok = await googleToken(env);
        try { return json({ rows: await gscQuery(tok, b.body, gp) }); } catch (e) { return json({ error: e.message }, 400); }
      }
      if (url.pathname === '/api/gsc/query' && req.method === 'POST' && user.role === 'admin') {
        const b = await req.json(); const gp = GOOGLE[b.prop] ? b.prop : 'domo'; const tok = await googleToken(env);
        const r = await fetch(`https://www.googleapis.com/webmasters/v3/sites/${encodeURIComponent(GOOGLE[gp].gsc)}/searchAnalytics/query`, { method: 'POST', headers: { Authorization: 'Bearer ' + tok, 'content-type': 'application/json' }, body: JSON.stringify(b.body) });
        const j = await r.json(); if (!r.ok) return json({ error: j.error?.message || r.status }, 400);
        return json({ rows: (j.rows || []).map(x => [...x.keys, x.clicks, x.impressions, Math.round(x.position * 10) / 10]) });
      }
      if (url.pathname === '/api/think/raw' && user.role === 'admin') {
        const p = PROPS[url.searchParams.get('prop')] ? url.searchParams.get('prop') : 'domo'; const path = url.searchParams.get('path') || '';
        if (!path.startsWith('/') || /^\/reservations|customers|guests/i.test(path)) return json({ error: 'path not allowed' }, 400);
        const cfg = PROPS[p]; const r = await fetch(`https://api.thinkreservations.com/v1/hotels/${env[cfg.hotelVar]}${path}`, { headers: { Authorization: 'Bearer ' + env[cfg.keyVar], Accept: 'application/json' } });
        const hdrs = Object.fromEntries([...r.headers].filter(([k]) => /rate|limit|retry|content-type/i.test(k)));
        let body = await r.text(); let parsed = null; try { parsed = JSON.parse(body); } catch (e) {}
        const red = o => Array.isArray(o) ? o.map(red) : (o && typeof o === 'object') ? Object.fromEntries(Object.entries(o).filter(([k]) => !/name|email|phone|address|guest|card|note|comment|message|contact|street|city|zip|postal|special|dietary|accommodation|request/i.test(k) || /roomTypeName|rateTypeName|^name$/.test(k)).map(([k, v]) => [k, red(v)])) : o;
        return json({ status: r.status, headers: hdrs, body: parsed ? red(parsed) : body.slice(0, 3000) });
      }
      if (url.pathname === '/api/sync' && req.method === 'POST') return json({ log: await runSync(env) });
    } catch (e) { return json({ error: e.message }, 500); }
    return html(PAGE, 200, { 'cache-control': 'no-store' });
  },
  async scheduled(event, env, ctx) {
    if (event.cron === '0 4 * * 2') {
      ctx.waitUntil((async () => { for (const p of Object.keys(PROPS)) { if (!env[PROPS[p].keyVar]) continue; if (p === 'nido' && !(await env.DB.prepare("SELECT 1 FROM items WHERE prop='nido' LIMIT 1").first())) continue;
        try { await makeBriefings(env, p, p === 'domo' ? ['coral', 'gm'] : ['gm']); } catch (e) { await kvSet(env.DB, 'brieferr:' + p, e.message).catch(() => {}); } } })());
      return;
    }
    ctx.waitUntil(runSync(env));
  },
};
