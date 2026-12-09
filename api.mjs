import { neon } from '@netlify/neon';
import crypto from 'node:crypto';
const sql = neon(), E = process.env;
export const config = { path: '/api/*' };
const out = (d, s = 200) => new Response(JSON.stringify(d), { status: s, headers: { 'content-type': 'application/json' } });
const PD = E.PAYDUNYA_MODE === 'live' ? 'https://app.paydunya.com/api/v1' : 'https://app.paydunya.com/sandbox-api/v1';
const PH = () => ({ 'content-type': 'application/json', 'PAYDUNYA-MASTER-KEY': E.PAYDUNYA_MASTER_KEY, 'PAYDUNYA-PRIVATE-KEY': E.PAYDUNYA_PRIVATE_KEY, 'PAYDUNYA-TOKEN': E.PAYDUNYA_TOKEN });
const hm = x => crypto.createHmac('sha256', E.SESSION_SECRET).update(x).digest('hex');
const same = (a, b) => { const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest(); return crypto.timingSafeEqual(x, y) };
const authed = req => { const [e, s] = (req.headers.get('authorization') || '').replace('Bearer ', '').split('.'); return e && s && Number(e) > Date.now() && same(hm(e), s) };
let ready;
const init = () => ready ??= (async () => {
  await sql`CREATE TABLE IF NOT EXISTS products(id serial PRIMARY KEY, name text NOT NULL, price int NOT NULL, old_price int, category text DEFAULT '', img text DEFAULT '')`;
  await sql`CREATE TABLE IF NOT EXISTS stock(product_id int REFERENCES products(id) ON DELETE CASCADE, color text, size text, qty int NOT NULL DEFAULT 0 CHECK(qty>=0), PRIMARY KEY(product_id,color,size))`;
  await sql`CREATE TABLE IF NOT EXISTS orders(id serial PRIMARY KEY, token text UNIQUE, name text, phone text, address text, total int, items jsonb, status text DEFAULT 'pending', created_at timestamptz DEFAULT now())`;
})();
const str = (v, n = 200) => String(v ?? '').slice(0, n);
const num = (v, lo, hi) => { v = Number(v); if (!Number.isInteger(v) || v < lo || v > hi) throw new Error('bad'); return v };

async function settle(token) {
  const r = await fetch(`${PD}/checkout-invoice/confirm/${encodeURIComponent(token)}`, { headers: PH() });
  const j = await r.json().catch(() => ({}));
  const [o] = await sql`SELECT status FROM orders WHERE token=${token}`;
  if (!o) return 'unknown';
  if (j.status !== 'completed') return o.status;
  const [row] = await sql`UPDATE orders SET status='paid' WHERE token=${token} AND status='pending' RETURNING items`;
  if (!row) return o.status;
  let problem = false;
  for (const i of row.items) {
    const ok = await sql`UPDATE stock SET qty=qty-${i.qty} WHERE product_id=${i.id} AND color=${i.color} AND size=${i.size} AND qty>=${i.qty} RETURNING qty`;
    if (!ok.length) problem = true;
  }
  if (problem) { await sql`UPDATE orders SET status='paid-stock-problem' WHERE token=${token}`; return 'paid-stock-problem' }
  return 'paid';
}

export default async (req) => {
  await init();
  const p = new URL(req.url).pathname.replace(/^\/api/, ''), origin = new URL(req.url).origin;
  try {
    if (p === '/products' && req.method === 'GET') {
      const pr = await sql`SELECT * FROM products ORDER BY id DESC`, st = await sql`SELECT * FROM stock WHERE qty>0`;
      return out(pr.map(x => ({ ...x, stock: st.filter(s => s.product_id === x.id).map(s => ({ color: s.color, size: s.size, qty: s.qty })) })));
    }
    if (p === '/order' && req.method === 'POST') {
      const b = await req.json(), items = [];
      if (!Array.isArray(b.items) || !b.items.length || b.items.length > 20) return out({ error: 'Panier vide' }, 400);
      let total = 0;
      for (const i of b.items) {
        const id = num(i.id, 1, 1e9), qty = num(i.qty, 1, 20), color = str(i.color), size = str(i.size);
        const [r] = await sql`SELECT p.name,p.price,COALESCE(s.qty,0) AS qty FROM products p LEFT JOIN stock s ON s.product_id=p.id AND s.color=${color} AND s.size=${size} WHERE p.id=${id}`;
        if (!r || r.qty < qty) return out({ error: `Stock insuffisant : ${r ? r.name : 'article'} ${color} pointure ${size}` }, 409);
        total += r.price * qty; items.push({ id, name: r.name, color, size, qty });
      }
      const inv = await fetch(`${PD}/checkout-invoice/create`, { method: 'POST', headers: PH(), body: JSON.stringify({
        invoice: { total_amount: total, description: 'Commande Saynaboo Steps' }, store: { name: 'Saynaboo Steps' },
        channels: ['wave-senegal', 'orange-money-senegal'], actions: { callback_url: origin + '/api/ipn', return_url: origin + '/?paiement=retour', cancel_url: origin + '/' } }) }).then(r => r.json());
      if (inv.response_code !== '00') return out({ error: 'Paiement indisponible' }, 502);
      await sql`INSERT INTO orders(token,name,phone,address,total,items) VALUES(${inv.token},${str(b.name)},${str(b.phone, 30)},${str(b.address, 300)},${total},${JSON.stringify(items)}::jsonb)`;
      return out({ url: inv.response_text, token: inv.token });
    }
    if (p === '/verify' && req.method === 'POST') return out({ status: await settle(str((await req.json()).token, 80)) });
    if (p === '/ipn' && req.method === 'POST') {
      const t = await req.text(), m = /invoice\]?\[token\]?"?[=:]"?([A-Za-z0-9_-]+)/.exec(decodeURIComponent(t));
      if (m) await settle(m[1]);
      return out({ ok: true });
    }
    if (p === '/admin/login' && req.method === 'POST') {
      if (!E.ADMIN_PASSWORD || !same((await req.json()).password, E.ADMIN_PASSWORD)) return out({ error: 'Mot de passe incorrect' }, 401);
      const e = String(Date.now() + 8 * 3600e3); return out({ token: e + '.' + hm(e) });
    }
    if (p.startsWith('/admin/')) {
      if (!authed(req)) return out({ error: 'Non autorisé' }, 401);
      if (p === '/admin/data') return out({ products: await sql`SELECT id,name,price,old_price,category,img FROM products ORDER BY id DESC`, stock: await sql`SELECT * FROM stock ORDER BY product_id,color,size`, orders: await sql`SELECT * FROM orders ORDER BY id DESC LIMIT 200` });
      const b = await req.json();
      if (p === '/admin/product') {
        const price = num(b.price, 0, 1e8), old = b.old_price ? num(b.old_price, 0, 1e8) : null;
        if (b.id) await sql`UPDATE products SET name=${str(b.name)},price=${price},old_price=${old},category=${str(b.category, 60)},img=${str(b.img, 2e6)} WHERE id=${num(b.id, 1, 1e9)}`;
        else await sql`INSERT INTO products(name,price,old_price,category,img) VALUES(${str(b.name)},${price},${old},${str(b.category, 60)},${str(b.img, 2e6)})`;
        return out({ ok: true });
      }
      if (p === '/admin/product/delete') { await sql`DELETE FROM products WHERE id=${num(b.id, 1, 1e9)}`; return out({ ok: true }) }
      if (p === '/admin/stock') {
        const id = num(b.product_id, 1, 1e9), d = num(b.delta, -1e5, 1e5), c = str(b.color, 40), z = str(b.size, 10);
        await sql`INSERT INTO stock(product_id,color,size,qty) VALUES(${id},${c},${z},GREATEST(0,${d})) ON CONFLICT(product_id,color,size) DO UPDATE SET qty=GREATEST(0,stock.qty+${d})`;
        return out({ ok: true });
      }
      if (p === '/admin/order') { await sql`UPDATE orders SET status=${str(b.status, 30)} WHERE id=${num(b.id, 1, 1e9)}`; return out({ ok: true }) }
    }
    return out({ error: 'Introuvable' }, 404);
  } catch (e) { console.error(e); return out({ error: 'Erreur' }, 400) }
};
