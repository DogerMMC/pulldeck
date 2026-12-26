import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import {
  ConfigGroupInput,
  ConfigSecretInput,
  ConfigVariableInput,
} from '@pulldeck/shared';
import type { AppContext } from '../../context.js';
import { getPrincipal } from '../auth-middleware.js';

export function registerConfigRoutes(app: Hono, context: AppContext): void {
  // ---------------- variables ----------------

  app.get('/config/variables', (c) => {
    return c.json({ items: context.config.listVariables() });
  });

  app.put('/config/variables', zValidator('json', ConfigVariableInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.config.upsertVariable(c.req.valid('json'), principal.actor));
  });

  app.delete('/config/variables/:id', (c) => {
    const principal = getPrincipal(c);
    context.config.deleteVariable(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- secrets (masked on read) ----------------

  app.get('/config/secrets', (c) => {
    return c.json({ items: context.config.listSecrets() });
  });

  app.put('/config/secrets', zValidator('json', ConfigSecretInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.config.setSecret(c.req.valid('json'), principal.actor));
  });

  app.get('/config/secrets/:id/versions', (c) => {
    return c.json({ items: context.config.listSecretVersions(c.req.param('id')) });
  });

  app.post('/config/secrets/:id/rollback', zValidator('json', z.object({ version: z.number().int().min(1) })), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.config.rollbackSecret(c.req.param('id'), c.req.valid('json').version, principal.actor));
  });

  app.delete('/config/secrets/:id', (c) => {
    const principal = getPrincipal(c);
    context.config.deleteSecret(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- groups ----------------

  app.get('/config/groups', (c) => {
    return c.json({ items: context.config.listGroups() });
  });

  app.post('/config/groups', zValidator('json', ConfigGroupInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.config.createGroup(c.req.valid('json'), principal.actor), 201);
  });

  app.put('/config/groups/:id', zValidator('json', ConfigGroupInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.config.updateGroup(c.req.param('id'), c.req.valid('json'), principal.actor));
  });

  app.delete('/config/groups/:id', (c) => {
    const principal = getPrincipal(c);
    context.config.deleteGroup(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  // ---------------- references / impact ----------------

  app.get('/config/references', (c) => {
    return c.json(
      context.config.references({
        ...(c.req.query('key') ? { key: c.req.query('key')! } : {}),
        ...(c.req.query('group') ? { group: c.req.query('group')! } : {}),
      }),
    );
  });

  // ---------------- tokens ----------------

  app.get('/config-tokens', (c) => {
    return c.json({ items: context.config.listConfigTokens(c.req.query('appId')) });
  });
}
