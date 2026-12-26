import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { MachineInput, MachineUpdateInput, MachineGroupInput } from '@pulldeck/shared';
import type { AppContext } from '../../context.js';
import { getPrincipal } from '../auth-middleware.js';

export function registerMachineRoutes(app: Hono, context: AppContext): void {
  // ---------------- machines ----------------

  app.get('/machines', (c) => {
    return c.json({ items: context.machines.list() });
  });

  app.get('/machines/:id', (c) => {
    return c.json(context.machines.get(c.req.param('id')));
  });

  app.post('/machines', zValidator('json', MachineInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.machines.create(c.req.valid('json'), principal.actor), 201);
  });

  app.put('/machines/:id', zValidator('json', MachineUpdateInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.machines.update(c.req.param('id'), c.req.valid('json'), principal.actor));
  });

  app.delete('/machines/:id', (c) => {
    const principal = getPrincipal(c);
    context.machines.delete(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });

  app.get('/machines/:id/health', async (c) => {
    const result = await context.machines.checkHealth(c.req.param('id'));
    return c.json(result.health);
  });

  app.post('/machines/healthcheck', async (c) => {
    const results = await context.machines.checkAll();
    return c.json({ items: results });
  });

  /** Resolve batch-deploy targets by group/tag/environment. */
  app.get('/machines/select/batch', (c) => {
    const targets = context.machines.batchTargets({
      ...(c.req.query('groupId') ? { groupId: c.req.query('groupId')! } : {}),
      ...(c.req.query('tag') ? { tag: c.req.query('tag')! } : {}),
      ...(c.req.query('environment') ? { environment: c.req.query('environment') as never } : {}),
    });
    return c.json({ items: targets });
  });

  // ---------------- machine groups ----------------

  app.get('/machine-groups', (c) => {
    return c.json({ items: context.machines.listGroups() });
  });

  app.post('/machine-groups', zValidator('json', MachineGroupInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.machines.createGroup(c.req.valid('json'), principal.actor), 201);
  });

  app.put('/machine-groups/:id', zValidator('json', MachineGroupInput), (c) => {
    const principal = getPrincipal(c);
    return c.json(context.machines.updateGroup(c.req.param('id'), c.req.valid('json'), principal.actor));
  });

  app.delete('/machine-groups/:id', (c) => {
    const principal = getPrincipal(c);
    context.machines.deleteGroup(c.req.param('id'), principal.actor);
    return c.json({ ok: true, id: c.req.param('id') });
  });
}
