import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import {
  ApiTokenCreateInput,
  LoginInput,
  UserCreateInput,
  UserUpdateInput,
} from '@pulldeck/shared';
import type { AppContext } from '../../context.js';
import { clientIp, getPrincipal, authMiddleware } from '../auth-middleware.js';
import { newId } from '../../lib/ids.js';

export function registerAuthRoutes(app: Hono, context: AppContext): void {
  // ---------------- session login ----------------

  app.post('/auth/login', zValidator('json', LoginInput), async (c) => {
    const input = c.req.valid('json');
    const result = context.auth.login(input, c.req.header('user-agent'));
    context.audit.record({
      actor: result.user.username,
      actorType: 'user',
      action: 'auth.login',
      target: `user:${result.user.id}`,
      method: 'POST',
      path: '/api/v1/auth/login',
      statusCode: 200,
      ip: clientIp(c),
    });
    return c.json(result);
  });

  app.post('/auth/logout', authMiddleware(context), async (c) => {
    const token = (c.req.header('authorization') ?? '').replace(/^Bearer\s+/i, '').trim();
    if (token) context.auth.logout(token);
    const principal = getPrincipal(c);
    context.audit.record({
      actor: principal.actor,
      actorType: principal.actorType,
      action: 'auth.logout',
      method: 'POST',
      path: '/api/v1/auth/logout',
      statusCode: 200,
    });
    return c.json({ ok: true });
  });

  app.get('/auth/me', authMiddleware(context), (c) => {
    return c.json(context.auth.me(getPrincipal(c)));
  });

  // ---------------- users ----------------

  app.get('/users', authMiddleware(context), (c) => {
    context.auth.requireAdmin(getPrincipal(c));
    return c.json({ items: context.auth.listUsers() });
  });

  app.post('/users', authMiddleware(context), zValidator('json', UserCreateInput), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    const user = context.auth.createUser(c.req.valid('json'));
    context.audit.record({
      actor: principal.actor,
      actorType: principal.actorType,
      action: 'user.create',
      target: `user:${user.id}`,
      method: 'POST',
      path: '/api/v1/users',
      statusCode: 201,
      details: { username: user.username, role: user.role },
    });
    return c.json(user, 201);
  });

  app.put('/users/:id', authMiddleware(context), zValidator('json', UserUpdateInput), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    const user = context.auth.updateUser(c.req.param('id'), c.req.valid('json'), principal.userId);
    return c.json(user);
  });

  app.delete('/users/:id', authMiddleware(context), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    context.auth.deleteUser(c.req.param('id'), principal.userId);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- desktop / API tokens ----------------

  app.get('/tokens', authMiddleware(context), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    return c.json({ items: context.auth.listTokens() });
  });

  app.post('/tokens', authMiddleware(context), zValidator('json', ApiTokenCreateInput), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    const created = context.auth.createToken(c.req.valid('json'), principal.actor);
    context.audit.record({
      actor: principal.actor,
      actorType: principal.actorType,
      action: 'token.create',
      target: `token:${created.record.id}`,
      method: 'POST',
      path: '/api/v1/tokens',
      statusCode: 201,
      details: { name: created.record.name, kind: created.record.kind },
    });
    return c.json(created, 201);
  });

  app.post('/tokens/:id/revoke', authMiddleware(context), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    return c.json(context.auth.revokeToken(c.req.param('id')));
  });

  app.delete('/tokens/:id', authMiddleware(context), (c) => {
    const principal = getPrincipal(c);
    context.auth.requireAdmin(principal);
    context.auth.deleteToken(c.req.param('id'));
    return c.json({ ok: true, id: c.req.param('id') });
  });

  void newId;
}
