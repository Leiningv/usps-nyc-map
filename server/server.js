// Live sync for the USPS map: shared pins and "often targeted" marks.
// Newest change to an item wins. Deleted items stay as markers (del: true), so an
// old copy on somebody's phone cannot bring them back.
import http from 'node:http';
import { WebSocketServer } from 'ws';

const PORT = process.env.PORT || 10000;
const ORIGINS = (process.env.ALLOWED_ORIGINS || '').split(',').filter(Boolean);
const MAX_ITEMS = 10000;
const items = new Map();
let pool = null;

if (process.env.DATABASE_URL) {
  const { default: pg } = await import('pg');
  pool = new pg.Pool({ connectionString: process.env.DATABASE_URL, max: 3, connectionTimeoutMillis: 8000 });
  pool.on('error', e => console.error('db', e.message));
  for (let attempt = 1; attempt <= 5; attempt++) {
    try {
      await pool.query('CREATE TABLE IF NOT EXISTS map_items (id text PRIMARY KEY, data jsonb NOT NULL)');
      for (const r of (await pool.query('SELECT data FROM map_items')).rows) items.set(r.data.id, r.data);
      console.log('loaded', items.size, 'items');
      break;
    } catch (e) {
      console.error('db load attempt', attempt, e.message);
      await new Promise(r => setTimeout(r, 2000 * attempt));
    }
  }
}

function save(item) {
  if (!pool) return;
  pool.query(`INSERT INTO map_items (id, data) VALUES ($1, $2)
    ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data
    WHERE (map_items.data->>'ts')::bigint <= (EXCLUDED.data->>'ts')::bigint`, [item.id, JSON.stringify(item)])
    .catch(e => console.error('db save', e.message));
}

function clean(x) {
  if (!x || typeof x !== 'object' || typeof x.id !== 'string') return null;
  if (/^b:\d{6,14}$/.test(x.id)) return { id: x.id, hot: !!x.hot };
  if (!/^p:[a-z0-9]{8,24}$/.test(x.id)) return null;
  if (x.del) return { id: x.id, del: true };
  const lat = Number(x.lat), lng = Number(x.lng);
  if (!(lat > 40 && lat < 41.5 && lng > -75 && lng < -73)) return null;
  const text = (v, n) => typeof v === 'string' ? v.replace(/[\u0000-\u001f]/g, ' ').trim().slice(0, n) : '';
  return { id: x.id, lat: +lat.toFixed(6), lng: +lng.toFixed(6), note: text(x.note, 140), addr: text(x.addr, 120), hot: !!x.hot };
}

function put(raw, ts) {
  const item = clean(raw);
  if (!item) return null;
  const old = items.get(item.id);
  if (!old && items.size >= MAX_ITEMS) return null;
  if (old && old.ts >= ts) return null;
  item.ts = ts;
  items.set(item.id, item);
  save(item);
  return item;
}

const server = http.createServer((req, res) => {
  res.writeHead(200, { 'content-type': 'application/json', 'access-control-allow-origin': '*' });
  res.end(JSON.stringify({ ok: true, database: !!pool }));
});
const wss = new WebSocketServer({ server, maxPayload: 2 * 1024 * 1024,
  verifyClient: ({ origin }) => !ORIGINS.length || ORIGINS.includes(origin) });
const everyone = msg => { const s = JSON.stringify(msg); for (const c of wss.clients) if (c.readyState === 1) c.send(s); };

wss.on('connection', ws => {
  ws.alive = true;
  let windowStart = Date.now(), count = 0, restored = false;
  ws.on('pong', () => { ws.alive = true; });
  ws.on('error', () => {});
  ws.send(JSON.stringify({ t: 'all', items: [...items.values()] }));
  everyone({ t: 'online', n: wss.clients.size });
  ws.on('close', () => everyone({ t: 'online', n: wss.clients.size }));
  ws.on('message', buf => {
    const now = Date.now();
    if (now - windowStart > 10000) { windowStart = now; count = 0; }
    if (++count > 40) return;
    let m; try { m = JSON.parse(buf); } catch { return; }
    if (m?.t === 'set') {
      const old = items.get(m.item?.id);
      const item = put(m.item, Math.max(now, (old?.ts || 0) + 1));
      if (item) everyone({ t: 'items', items: [item] });
    } else if (m?.t === 'restore' && !restored && Array.isArray(m.items)) {
      // A phone hands back its saved copy, in case this server lost its data.
      restored = true;
      const back = m.items.slice(0, MAX_ITEMS).filter(x => x && Number.isInteger(x.ts) && x.ts > 0 && x.ts <= now).map(x => put(x, x.ts)).filter(Boolean);
      if (back.length) everyone({ t: 'items', items: back });
    }
  });
});
setInterval(() => { for (const c of wss.clients) { if (!c.alive) { c.terminate(); continue; } c.alive = false; c.ping(); } }, 30000);
server.listen(PORT, () => console.log('listening on', PORT));
