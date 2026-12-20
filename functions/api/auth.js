// Cloudflare Pages Function: /api/auth
// Registro abierto, inicio de sesión, cierre de sesión y verificación de sesión activa

import {
  jsonResponse,
  randomHex,
  hashPassword,
  verifyPassword,
  ensureAuthAndAppSchema,
  createSession,
  getSessionUser,
  deleteSession
} from './_auth.js';

function isValidEmail(email) {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export async function onRequestGet(context) {
  const { request, env } = context;
  if (!env.DB) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Binding D1 "DB" no configurado' }, 500);
  }

  try {
    await ensureAuthAndAppSchema(env.DB);
    const user = await getSessionUser(request, env.DB);
    return jsonResponse({
      ok: true,
      cloud: 'cloudflare-d1',
      authenticated: !!user,
      user: user || null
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
    const body = await request.json().catch(() => ({}));
    const action = String(body?.action || '').trim();

    if (action === 'register') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');
      const workshopName = String(body.workshopName || '').trim();
      const name = String(body.name || workshopName || '').trim();

      if (!isValidEmail(email)) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Ingresa un correo electrónico válido.' }, 400);
      }
      if (password.length < 6) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'La contraseña debe tener al menos 6 caracteres.' }, 400);
      }
      if (!name) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Ingresa el nombre de tu taller o negocio.' }, 400);
      }

      const existing = await env.DB.prepare('SELECT id FROM users WHERE email = ? LIMIT 1').bind(email).first();
      if (existing) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Ya existe una cuenta registrada con este correo.' }, 409);
      }

      const countRow = await env.DB.prepare('SELECT COUNT(*) AS cnt FROM users').first();
      const isFirstUser = Number(countRow?.cnt || 0) === 0;

      const userId = 'usr-' + randomHex(8);
      const { saltHex, hashHex } = await hashPassword(password);
      const now = new Date().toISOString();

      await env.DB.prepare(
        'INSERT INTO users (id, email, name, password_hash, password_salt, created_at) VALUES (?, ?, ?, ?, ?, ?)'
      ).bind(userId, email, name, hashHex, saltHex, now).run();

      // Si es el primer usuario y ya había datos previos sin dueño en D1 (ej. Acrílicos 3D), se vinculan a su cuenta
      let claimedExisting = false;
      if (isFirstUser) {
        const unclaimed = await env.DB.prepare("SELECT COUNT(*) AS cnt FROM workspaces WHERE user_id = ''").first();
        if (Number(unclaimed?.cnt || 0) > 0) {
          await env.DB.prepare("UPDATE workspaces SET user_id = ? WHERE user_id = ''").bind(userId).run();
          claimedExisting = true;
        }
      }

      const cookieHeader = await createSession(request, env.DB, userId);
      return jsonResponse(
        {
          ok: true,
          cloud: 'cloudflare-d1',
          claimedExisting,
          user: { id: userId, email, name }
        },
        201,
        { 'Set-Cookie': cookieHeader }
      );
    }

    if (action === 'login') {
      const email = String(body.email || '').trim().toLowerCase();
      const password = String(body.password || '');

      if (!email || !password) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Ingresa tu correo y contraseña.' }, 400);
      }

      const userRow = await env.DB.prepare(
        'SELECT id, email, name, password_hash, password_salt FROM users WHERE email = ? LIMIT 1'
      ).bind(email).first();

      if (!userRow) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Correo o contraseña incorrectos.' }, 401);
      }

      const valid = await verifyPassword(password, userRow.password_salt, userRow.password_hash);
      if (!valid) {
        return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Correo o contraseña incorrectos.' }, 401);
      }

      // Limpiar sesiones vencidas del usuario
      await env.DB.prepare('DELETE FROM sessions WHERE user_id = ? AND expires_at <= ?')
        .bind(userRow.id, new Date().toISOString()).run();

      const cookieHeader = await createSession(request, env.DB, userRow.id);
      return jsonResponse(
        {
          ok: true,
          cloud: 'cloudflare-d1',
          user: { id: userRow.id, email: userRow.email, name: userRow.name }
        },
        200,
        { 'Set-Cookie': cookieHeader }
      );
    }

    if (action === 'logout') {
      const clearCookie = await deleteSession(request, env.DB);
      return jsonResponse({ ok: true, cloud: 'cloudflare-d1' }, 200, { 'Set-Cookie': clearCookie });
    }

    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: 'Acción no válida' }, 400);
  } catch (err) {
    return jsonResponse({ ok: false, cloud: 'cloudflare-d1', error: String(err?.message || err) }, 500);
  }
}
