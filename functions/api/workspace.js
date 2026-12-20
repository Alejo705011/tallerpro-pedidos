// Cloudflare Pages Function: /api/workspace
// Requiere binding D1 con nombre de variable: DB
// Variable de entorno opcional (recomendada): TALLER_PIN

function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store'
    }
  });
}

function checkAuth(request, env) {
  const requiredPin = String(env.TALLER_PIN || '').trim();
  if (!requiredPin) return { ok: true, authRequired: false };
  const sentPin = String(request.headers.get('X-Taller-Pin') || '').trim();
  return { ok: sentPin === requiredPin, authRequired: true };
}

async function ensureSchema(db) {
  await db.batch([
    db.prepare(`CREATE TABLE IF NOT EXISTS workspaces (
      id TEXT PRIMARY KEY,
      active INTEGER NOT NULL DEFAULT 0,
      data_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE TABLE IF NOT EXISTS orders (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      number INTEGER NOT NULL,
      stage TEXT NOT NULL DEFAULT 'Recibido',
      date_delivery TEXT DEFAULT '',
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_orders_business ON orders (business_id, number DESC)`),
    db.prepare(`CREATE TABLE IF NOT EXISTS quotes (
      id TEXT PRIMARY KEY,
      business_id TEXT NOT NULL,
      number INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'Enviada',
      data_json TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`),
    db.prepare(`CREATE INDEX IF NOT EXISTS idx_quotes_business ON quotes (business_id, number DESC)`)
  ]);
}

function stripBizCollections(biz) {
  const copy = { ...biz };
  delete copy.orders;
  delete copy.quotes;
  return copy;
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) {
    return jsonResponse({
      ok: false,
      cloud: 'cloudflare-d1',
      error: 'Falta vincular la base de datos D1 con el nombre de variable DB en Cloudflare Pages.'
    }, 500);
  }

  const auth = checkAuth(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', authRequired: true, error: 'PIN requerido o incorrecto' }, 401);
  }

  try {
    await ensureSchema(env.DB);

    const [wsRes, ordRes, qRes] = await env.DB.batch([
      env.DB.prepare('SELECT id, active, data_json, updated_at FROM workspaces ORDER BY rowid ASC'),
      env.DB.prepare('SELECT id, business_id, data_json FROM orders ORDER BY number DESC'),
      env.DB.prepare('SELECT id, business_id, data_json FROM quotes ORDER BY number DESC')
    ]);

    const wsRows = wsRes.results || [];
    if (!wsRows.length) {
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', authRequired: auth.authRequired, empty: true });
    }

    const ordersByBiz = {};
    for (const r of (ordRes.results || [])) {
      try {
        const parsed = JSON.parse(r.data_json);
        (ordersByBiz[r.business_id] = ordersByBiz[r.business_id] || []).push(parsed);
      } catch (_) {}
    }

    const quotesByBiz = {};
    for (const r of (qRes.results || [])) {
      try {
        const parsed = JSON.parse(r.data_json);
        (quotesByBiz[r.business_id] = quotesByBiz[r.business_id] || []).push(parsed);
      } catch (_) {}
    }

    let activeBusinessId = wsRows[0].id;
    const businesses = wsRows.map(r => {
      if (Number(r.active) === 1) activeBusinessId = r.id;
      const biz = JSON.parse(r.data_json);
      biz.orders = ordersByBiz[r.id] || [];
      biz.quotes = quotesByBiz[r.id] || [];
      return biz;
    });

    return jsonResponse({
      ok: true,
      cloud: 'cloudflare-d1',
      authRequired: auth.authRequired,
      empty: false,
      appState: { activeBusinessId, businesses }
    });
  } catch (err) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: String(err?.message || err) }, 500);
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;
  if (!env.DB) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Binding D1 "DB" no configurado' }, 500);
  }

  const auth = checkAuth(request, env);
  if (!auth.ok) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', authRequired: true, error: 'PIN requerido o incorrecto' }, 401);
  }

  try {
    await ensureSchema(env.DB);
    const body = await request.json();
    const action = body?.action || 'sync_all';
    const now = new Date().toISOString();

    if (action === 'save_order' && body.businessId && body.order?.id) {
      const o = body.order;
      const stmts = [
        env.DB.prepare(
          `INSERT OR REPLACE INTO orders (id, business_id, number, stage, date_delivery, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          o.id,
          body.businessId,
          Number(o.number) || 0,
          String(o.stage || 'Recibido'),
          String(o.dateDelivery || ''),
          JSON.stringify(o),
          String(o.createdAt || now),
          String(o.updatedAt || now)
        )
      ];
      if (body.businessMeta?.id) {
        stmts.push(
          env.DB.prepare(
            `INSERT OR REPLACE INTO workspaces (id, active, data_json, updated_at) VALUES (?, ?, ?, ?)`
          ).bind(
            body.businessMeta.id,
            1,
            JSON.stringify(stripBizCollections(body.businessMeta)),
            now
          )
        );
      }
      if (body.updatedQuote?.id) {
        const q = body.updatedQuote;
        stmts.push(
          env.DB.prepare(
            `INSERT OR REPLACE INTO quotes (id, business_id, number, status, data_json, created_at, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)`
          ).bind(
            q.id,
            body.businessId,
            Number(q.number) || 0,
            String(q.status || 'Enviada'),
            JSON.stringify(q),
            String(q.createdAt || now),
            String(q.updatedAt || now)
          )
        );
      }
      await env.DB.batch(stmts);
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'delete_order' && body.orderId) {
      await env.DB.prepare('DELETE FROM orders WHERE id = ?').bind(body.orderId).run();
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'save_quote' && body.businessId && body.quote?.id) {
      const q = body.quote;
      const stmts = [
        env.DB.prepare(
          `INSERT OR REPLACE INTO quotes (id, business_id, number, status, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          q.id,
          body.businessId,
          Number(q.number) || 0,
          String(q.status || 'Enviada'),
          JSON.stringify(q),
          String(q.createdAt || now),
          String(q.updatedAt || now)
        )
      ];
      if (body.businessMeta?.id) {
        stmts.push(
          env.DB.prepare(
            `INSERT OR REPLACE INTO workspaces (id, active, data_json, updated_at) VALUES (?, ?, ?, ?)`
          ).bind(
            body.businessMeta.id,
            1,
            JSON.stringify(stripBizCollections(body.businessMeta)),
            now
          )
        );
      }
      await env.DB.batch(stmts);
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'delete_quote' && body.quoteId) {
      await env.DB.prepare('DELETE FROM quotes WHERE id = ?').bind(body.quoteId).run();
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'sync_all' && body.appState && Array.isArray(body.appState.businesses)) {
      const state = body.appState;
      const stmts = [
        env.DB.prepare('DELETE FROM workspaces'),
        env.DB.prepare('DELETE FROM orders'),
        env.DB.prepare('DELETE FROM quotes')
      ];

      for (const b of state.businesses) {
        const isActive = b.id === state.activeBusinessId ? 1 : 0;
        stmts.push(
          env.DB.prepare(
            `INSERT OR REPLACE INTO workspaces (id, active, data_json, updated_at) VALUES (?, ?, ?, ?)`
          ).bind(b.id, isActive, JSON.stringify(stripBizCollections(b)), String(b.updatedAt || now))
        );
        for (const o of (b.orders || [])) {
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO orders (id, business_id, number, stage, date_delivery, data_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              o.id,
              b.id,
              Number(o.number) || 0,
              String(o.stage || 'Recibido'),
              String(o.dateDelivery || ''),
              JSON.stringify(o),
              String(o.createdAt || now),
              String(o.updatedAt || now)
            )
          );
        }
        for (const q of (b.quotes || [])) {
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO quotes (id, business_id, number, status, data_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              q.id,
              b.id,
              Number(q.number) || 0,
              String(q.status || 'Enviada'),
              JSON.stringify(q),
              String(q.createdAt || now),
              String(q.updatedAt || now)
            )
          );
        }
      }

      // Ejecutar en lotes de 40 sentencias para respetar límites de D1
      const CHUNK = 40;
      for (let i = 0; i < stmts.length; i += CHUNK) {
        await env.DB.batch(stmts.slice(i, i + CHUNK));
      }
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Acción no reconocida' }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: String(err?.message || err) }, 500);
  }
}
