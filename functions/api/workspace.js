// Cloudflare Pages Function: /api/workspace
// Aislado estrictamente por usuario autenticado + protección anti-colisión de IDs (orders, quotes, visits)

import { jsonResponse, randomHex, ensureAuthAndAppSchema, getSessionUser } from './_auth.js';

function stripBizCollections(biz) {
  const copy = { ...biz };
  delete copy.orders;
  delete copy.quotes;
  delete copy.visits;
  return copy;
}

async function userOwnsBusiness(db, userId, businessId) {
  const row = await db.prepare('SELECT id FROM workspaces WHERE id = ? AND user_id = ? LIMIT 1')
    .bind(businessId, userId).first();
  return !!row;
}

async function ensureOwnedRowId(db, table, rawId, userId) {
  const safeTable = table === 'quotes' ? 'quotes' : table === 'visits' ? 'visits' : 'orders';
  const row = await db.prepare(
    `SELECT w.user_id AS owner_id
     FROM ${safeTable} t
     LEFT JOIN workspaces w ON w.id = t.business_id
     WHERE t.id = ? LIMIT 1`
  ).bind(rawId).first();
  if (row && row.owner_id && row.owner_id !== userId) {
    return `${rawId}-${userId.slice(-6)}-${randomHex(2)}`;
  }
  return rawId;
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

  try {
    await ensureAuthAndAppSchema(env.DB);
    const user = await getSessionUser(request, env.DB);
    if (!user) {
      return jsonResponse({ ok: false, cloud: 'cloudflare-d1', authRequired: true, error: 'Inicia sesión para continuar.' }, 401);
    }

    const wsRes = await env.DB.prepare(
      'SELECT id, active, data_json, updated_at FROM workspaces WHERE user_id = ? ORDER BY rowid ASC'
    ).bind(user.id).all();

    const wsRows = wsRes.results || [];
    if (!wsRows.length) {
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', empty: true, user });
    }

    const [ordRes, qRes, vRes] = await env.DB.batch([
      env.DB.prepare(
        `SELECT o.id, o.business_id, o.data_json
         FROM orders o
         INNER JOIN workspaces w ON w.id = o.business_id
         WHERE w.user_id = ?
         ORDER BY o.number DESC`
      ).bind(user.id),
      env.DB.prepare(
        `SELECT q.id, q.business_id, q.data_json
         FROM quotes q
         INNER JOIN workspaces w ON w.id = q.business_id
         WHERE w.user_id = ?
         ORDER BY q.number DESC`
      ).bind(user.id),
      env.DB.prepare(
        `SELECT v.id, v.business_id, v.data_json
         FROM visits v
         INNER JOIN workspaces w ON w.id = v.business_id
         WHERE w.user_id = ?
         ORDER BY v.visit_date ASC, v.visit_time ASC`
      ).bind(user.id)
    ]);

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

    const visitsByBiz = {};
    for (const r of (vRes.results || [])) {
      try {
        const parsed = JSON.parse(r.data_json);
        (visitsByBiz[r.business_id] = visitsByBiz[r.business_id] || []).push(parsed);
      } catch (_) {}
    }

    let activeBusinessId = wsRows[0].id;
    const businesses = wsRows.map(r => {
      if (Number(r.active) === 1) activeBusinessId = r.id;
      const biz = JSON.parse(r.data_json);
      biz.orders = ordersByBiz[r.id] || [];
      biz.quotes = quotesByBiz[r.id] || [];
      biz.visits = visitsByBiz[r.id] || [];
      return biz;
    });

    return jsonResponse({
      ok: true,
      cloud: 'cloudflare-d1',
      empty: false,
      user,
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

  try {
    await ensureAuthAndAppSchema(env.DB);
    const user = await getSessionUser(request, env.DB);
    if (!user) {
      return jsonResponse({ ok: false, cloud: 'cloudflare-d1', authRequired: true, error: 'Sesión expirada. Inicia sesión nuevamente.' }, 401);
    }

    const body = await request.json().catch(() => ({}));
    const action = body?.action || 'sync_all';
    const now = new Date().toISOString();

    if (action === 'save_order' && body.businessId && body.order?.id) {
      const owns = await userOwnsBusiness(env.DB, user.id, body.businessId);
      if (!owns) return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Sin permiso sobre este taller.' }, 403);

      const safeOrderId = await ensureOwnedRowId(env.DB, 'orders', body.order.id, user.id);
      const o = { ...body.order, id: safeOrderId };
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
      if (body.businessMeta?.id === body.businessId) {
        stmts.push(
          env.DB.prepare(
            `UPDATE workspaces SET data_json = ?, updated_at = ? WHERE id = ? AND user_id = ?`
          ).bind(JSON.stringify(stripBizCollections(body.businessMeta)), now, body.businessId, user.id)
        );
      }
      if (body.updatedQuote?.id) {
        const safeQId = await ensureOwnedRowId(env.DB, 'quotes', body.updatedQuote.id, user.id);
        const q = { ...body.updatedQuote, id: safeQId };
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
      await env.DB.prepare(
        `DELETE FROM orders WHERE id = ? AND business_id IN (SELECT id FROM workspaces WHERE user_id = ?)`
      ).bind(body.orderId, user.id).run();
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'save_quote' && body.businessId && body.quote?.id) {
      const owns = await userOwnsBusiness(env.DB, user.id, body.businessId);
      if (!owns) return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Sin permiso sobre este taller.' }, 403);

      const safeQId = await ensureOwnedRowId(env.DB, 'quotes', body.quote.id, user.id);
      const q = { ...body.quote, id: safeQId };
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
      if (body.businessMeta?.id === body.businessId) {
        stmts.push(
          env.DB.prepare(
            `UPDATE workspaces SET data_json = ?, updated_at = ? WHERE id = ? AND user_id = ?`
          ).bind(JSON.stringify(stripBizCollections(body.businessMeta)), now, body.businessId, user.id)
        );
      }
      await env.DB.batch(stmts);
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'delete_quote' && body.quoteId) {
      await env.DB.prepare(
        `DELETE FROM quotes WHERE id = ? AND business_id IN (SELECT id FROM workspaces WHERE user_id = ?)`
      ).bind(body.quoteId, user.id).run();
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'save_visit' && body.businessId && body.visit?.id) {
      const owns = await userOwnsBusiness(env.DB, user.id, body.businessId);
      if (!owns) return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Sin permiso sobre este taller.' }, 403);

      const safeVId = await ensureOwnedRowId(env.DB, 'visits', body.visit.id, user.id);
      const v = { ...body.visit, id: safeVId };
      const stmts = [
        env.DB.prepare(
          `INSERT OR REPLACE INTO visits (id, business_id, visit_date, visit_time, status, data_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          v.id,
          body.businessId,
          String(v.date || ''),
          String(v.time || '09:00'),
          String(v.status || 'Programada'),
          JSON.stringify(v),
          String(v.createdAt || now),
          String(v.updatedAt || now)
        )
      ];
      if (body.businessMeta?.id === body.businessId) {
        stmts.push(
          env.DB.prepare(
            `UPDATE workspaces SET data_json = ?, updated_at = ? WHERE id = ? AND user_id = ?`
          ).bind(JSON.stringify(stripBizCollections(body.businessMeta)), now, body.businessId, user.id)
        );
      }
      await env.DB.batch(stmts);
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'delete_visit' && body.visitId) {
      await env.DB.prepare(
        `DELETE FROM visits WHERE id = ? AND business_id IN (SELECT id FROM workspaces WHERE user_id = ?)`
      ).bind(body.visitId, user.id).run();
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1', action, savedAt: now });
    }

    if (action === 'sync_all' && body.appState && Array.isArray(body.appState.businesses)) {
      const state = body.appState;
      const stmts = [
        env.DB.prepare(`DELETE FROM orders WHERE business_id IN (SELECT id FROM workspaces WHERE user_id = ?)`).bind(user.id),
        env.DB.prepare(`DELETE FROM quotes WHERE business_id IN (SELECT id FROM workspaces WHERE user_id = ?)`).bind(user.id),
        env.DB.prepare(`DELETE FROM visits WHERE business_id IN (SELECT id FROM workspaces WHERE user_id = ?)`).bind(user.id),
        env.DB.prepare(`DELETE FROM workspaces WHERE user_id = ?`).bind(user.id)
      ];

      for (const b of state.businesses) {
        const isActive = b.id === state.activeBusinessId ? 1 : 0;
        const otherOwner = await env.DB.prepare('SELECT user_id FROM workspaces WHERE id = ? LIMIT 1').bind(b.id).first();
        const safeBizId = (otherOwner && otherOwner.user_id && otherOwner.user_id !== user.id)
          ? `${b.id}-${user.id.slice(-6)}`
          : b.id;

        const cleanBiz = stripBizCollections({ ...b, id: safeBizId });
        stmts.push(
          env.DB.prepare(
            `INSERT OR REPLACE INTO workspaces (id, user_id, active, data_json, updated_at) VALUES (?, ?, ?, ?, ?)`
          ).bind(safeBizId, user.id, isActive, JSON.stringify(cleanBiz), String(b.updatedAt || now))
        );

        for (const o of (b.orders || [])) {
          const safeOrderId = await ensureOwnedRowId(env.DB, 'orders', o.id, user.id);
          const safeOrder = safeOrderId === o.id ? o : { ...o, id: safeOrderId };
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO orders (id, business_id, number, stage, date_delivery, data_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              safeOrder.id,
              safeBizId,
              Number(safeOrder.number) || 0,
              String(safeOrder.stage || 'Recibido'),
              String(safeOrder.dateDelivery || ''),
              JSON.stringify(safeOrder),
              String(safeOrder.createdAt || now),
              String(safeOrder.updatedAt || now)
            )
          );
        }

        for (const q of (b.quotes || [])) {
          const safeQuoteId = await ensureOwnedRowId(env.DB, 'quotes', q.id, user.id);
          const safeQuote = safeQuoteId === q.id ? q : { ...q, id: safeQuoteId };
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO quotes (id, business_id, number, status, data_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              safeQuote.id,
              safeBizId,
              Number(safeQuote.number) || 0,
              String(safeQuote.status || 'Enviada'),
              JSON.stringify(safeQuote),
              String(safeQuote.createdAt || now),
              String(safeQuote.updatedAt || now)
            )
          );
        }

        for (const v of (b.visits || [])) {
          const safeVisitId = await ensureOwnedRowId(env.DB, 'visits', v.id, user.id);
          const safeVisit = safeVisitId === v.id ? v : { ...v, id: safeVisitId };
          stmts.push(
            env.DB.prepare(
              `INSERT OR REPLACE INTO visits (id, business_id, visit_date, visit_time, status, data_json, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
            ).bind(
              safeVisit.id,
              safeBizId,
              String(safeVisit.date || ''),
              String(safeVisit.time || '09:00'),
              String(safeVisit.status || 'Programada'),
              JSON.stringify(safeVisit),
              String(safeVisit.createdAt || now),
              String(safeVisit.updatedAt || now)
            )
          );
        }
      }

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
