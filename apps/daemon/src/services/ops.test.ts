import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AppContext } from '../context.js';
import { createTestContext, disposeTestContext, appInput } from '../test/helpers.js';
import { isValidCron, nextCronRun, parseCron } from '../lib/cron.js';

describe('cron parser', () => {
  it('parses standard 5-field expressions', () => {
    const fields = parseCron('*/5 0-6 1,15 * 1-5');
    expect([...fields.minute].sort((a, b) => a - b)).toEqual([0, 5, 10, 15, 20, 25, 30, 35, 40, 45, 50, 55]);
    expect([...fields.hour]).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect([...fields.dayOfMonth].sort((a, b) => a - b)).toEqual([1, 15]);
    expect([...fields.dayOfWeek]).toEqual([1, 2, 3, 4, 5]);
    expect(fields.month.size).toBe(12);
  });

  it('rejects malformed expressions', () => {
    expect(isValidCron('* * * *')).toBe(false);
    expect(isValidCron('60 * * * *')).toBe(false);
    expect(isValidCron('* * * * * *')).toBe(false);
    expect(isValidCron('not a cron at all x')).toBe(false);
    expect(isValidCron('*/5 * * * *')).toBe(true);
  });

  it('computes the next run strictly in the future', () => {
    const from = new Date('2026-01-01T10:02:30.000Z');
    const next = nextCronRun('*/5 * * * *', from);
    expect(next.getTime()).toBeGreaterThan(from.getTime());
    expect(next.getSeconds()).toBe(0);
    expect(next.getMinutes() % 5).toBe(0);

    // Cron fields are evaluated in local time.
    const daily = nextCronRun('20 3 * * *', from);
    expect(daily.getHours()).toBe(3);
    expect(daily.getMinutes()).toBe(20);
    expect(daily.getTime()).toBeGreaterThan(from.getTime());
  });
});

describe('alerts + notifications', () => {
  let context: AppContext;
  let channelId: string;
  let received: Array<{ title: string; message: string }>;

  beforeAll(async () => {
    context = await createTestContext();
    received = [];
    // Local webhook receiver
    const http = await import('node:http');
    const receiver = http.createServer((request, response) => {
      let body = '';
      request.on('data', (chunk: Buffer) => {
        body += chunk.toString('utf8');
      });
      request.on('end', () => {
        try {
          received.push(JSON.parse(body) as { title: string; message: string });
        } catch {
          received.push({ title: 'raw', message: body });
        }
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end('{"ok":true}');
      });
    });
    await new Promise<void>((resolve) => receiver.listen(0, '127.0.0.1', resolve));
    const address = receiver.address() as { port: number };
    const channel = context.alerts.createChannel(
      { name: 'test-webhook', type: 'webhook', enabled: true, config: { url: `http://127.0.0.1:${address.port}/hook`, secret: 'hook-secret' } },
      'admin',
    );
    channelId = channel.id;
    (context as unknown as { __receiver: typeof receiver }).__receiver = receiver;
  });

  afterAll(async () => {
    const receiver = (context as unknown as { __receiver?: import('node:http').Server }).__receiver;
    receiver?.close();
    await disposeTestContext(context);
  });

  it('masks channel secrets and encrypts them at rest', () => {
    const channels = context.alerts.listChannels();
    const channel = channels.find((item) => item.id === channelId)!;
    expect(channel.hasSecrets).toBe(true);
    expect(channel.config.secret).toBe('****');
    const row = context.repos.alerts.findChannel(channelId)!;
    expect(JSON.stringify(row.config)).not.toContain('hook-secret');
  });

  it('delivers a test notification to the webhook channel', async () => {
    const result = await context.alerts.testChannel(channelId);
    expect(result.ok).toBe(true);
    expect(received.some((item) => item.title.includes('TEST'))).toBe(true);
  });

  it('fires an alert when a rule breaches, dedupes, and resolves when it recovers', async () => {
    const rule = context.alerts.createRule(
      {
        name: 'High CPU',
        metric: 'cpu',
        comparator: 'gt',
        threshold: 1,
        durationSeconds: 0,
        severity: 'warning',
        enabled: true,
        channels: [channelId],
        target: {},
        silenceSeconds: 900,
      },
      'admin',
    );
    // Feed a synthetic host sample above threshold through the metrics pipeline.
    const sample = {
      tsMs: Date.now(),
      ts: new Date().toISOString(),
      hostname: 'test',
      platform: 'test',
      cpuPercent: 99,
      cpuCores: 2,
      loadAvg: [1, 1, 1] as [number, number, number],
      memUsedBytes: 100,
      memTotalBytes: 1000,
      memPercent: 10,
      swapUsedBytes: 0,
      swapTotalBytes: 0,
      disks: [{ mount: '/', totalBytes: 1000, usedBytes: 500, freeBytes: 500, percent: 50 }],
      netRxBytesPerSec: 0,
      netTxBytesPerSec: 0,
      uptimeSeconds: 100,
    };
    (context.metrics as unknown as { latestHost?: unknown }).latestHost = sample;
    const result = await context.alerts.evaluate();
    expect(result.fired).toBeGreaterThanOrEqual(1);
    const events = context.alerts.listEvents({ status: 'firing' });
    const event = events.find((item) => item.ruleId === rule.id)!;
    expect(event.severity).toBe('warning');
    expect(event.notificationStatus).toBe('sent');
    expect(received.some((item) => item.title.includes('High CPU'))).toBe(true);

    // Same breach within the silence window → no duplicate notification.
    const before = received.length;
    const second = await context.alerts.evaluate();
    expect(second.fired).toBe(0);
    expect(received.length).toBe(before);

    // Recovery resolves the firing event.
    (context.metrics as unknown as { latestHost?: unknown }).latestHost = { ...sample, cpuPercent: 0.2 };
    const third = await context.alerts.evaluate();
    expect(third.resolved).toBeGreaterThanOrEqual(1);
    expect(context.alerts.listEvents({ status: 'firing' }).find((item) => item.ruleId === rule.id)).toBeUndefined();
    expect(context.alerts.listEvents({ status: 'resolved' }).some((item) => item.ruleId === rule.id)).toBe(true);
  });

  it('supports dry-run rule testing', () => {
    const rule = context.alerts.listRules()[0]!;
    expect(context.alerts.testRule(rule, 99).fired).toBe(true);
    expect(context.alerts.testRule(rule, 0).fired).toBe(false);
  });

  it('validates channel config per type', () => {
    expect(() => context.alerts.createChannel({ name: 'bad', type: 'webhook', enabled: true, config: {} }, 'admin')).toThrow(/url/);
    expect(() =>
      context.alerts.createChannel({ name: 'bad-mail', type: 'email', enabled: true, config: { smtpHost: 'smtp.example.com' } }, 'admin'),
    ).toThrow(/email channel requires/);
  });
});

describe('disk governance', () => {
  let context: AppContext;
  beforeAll(async () => {
    context = await createTestContext();
  });
  afterAll(async () => {
    await disposeTestContext(context);
  });

  it('seeds the default cleanup tasks (5min / hourly / daily tiers)', () => {
    const tasks = context.disk.listTasks();
    expect(tasks.length).toBe(3);
    expect(tasks.some((task) => task.cron === '*/5 * * * *')).toBe(true);
    expect(tasks.some((task) => task.cron === '0 * * * *')).toBe(true);
    expect(tasks.some((task) => task.cron === '20 3 * * *')).toBe(true);
    expect(tasks.every((task) => Boolean(task.nextRunAt))).toBe(true);
  });

  it('rejects invalid cron on task creation', () => {
    expect(() => context.disk.createTask({ name: 'bad', cron: 'nope', kinds: ['vacuum'], enabled: true })).toThrow(/invalid cron/);
  });

  it('runs a cleanup and records actions', async () => {
    const run = await context.disk.runNow(['dangling_images', 'container_logs', 'vacuum']);
    expect(run.status).toBe('success');
    expect(run.finishedAt).toBeDefined();
    expect(run.actions.some((action) => action.kind === 'vacuum')).toBe(true);
    expect(run.trigger).toBe('manual');
  });

  it('reports disk budget levels from settings thresholds', () => {
    const status = context.disk.status();
    expect(status.budget.totalBytes).toBeGreaterThan(0);
    expect(['ok', 'warning', 'critical']).toContain(status.budget.level);
    context.settings.update({ disk: { warnPercent: 1, criticalPercent: 2 } });
    const tight = context.disk.status();
    expect(tight.budget.level).toBe('critical');
    context.settings.update({ disk: { warnPercent: 80, criticalPercent: 90 } });
  });

  it('prunes container log history and keeps search working', async () => {
    const db = context.db;
    const now = new Date().toISOString();
    db.run('INSERT INTO container_logs (ts, container_id, app_id, stream, message) VALUES (?, ?, ?, ?, ?)', now, 'c1', null, 'stdout', 'hello pulldeck searchable line');
    const results = context.containers.searchLogs({ q: 'searchable', limit: 10 });
    expect(results.length).toBe(1);
    const removed = context.containers.pruneLogs(new Date(Date.now() + 1000).toISOString());
    expect(removed).toBe(1);
    expect(context.containers.searchLogs({ q: 'searchable', limit: 10 }).length).toBe(0);
  });
});

describe('backups', () => {
  let context: AppContext;
  beforeAll(async () => {
    context = await createTestContext();
  });
  afterAll(async () => {
    await disposeTestContext(context);
  });

  it('backs up a bind-mount path with hardlink-incremental rotation and restores it', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const source = path.join(context.env.dataDir, 'volume-src');
    fs.mkdirSync(path.join(source, 'nested'), { recursive: true });
    fs.writeFileSync(path.join(source, 'a.txt'), 'alpha');
    fs.writeFileSync(path.join(source, 'nested', 'b.txt'), 'beta');

    const first = await context.backups.backupVolume({ volume: source, keep: 3 });
    expect(first.status).toBe('success');
    expect(first.sizeBytes).toBe(9);
    expect(first.strategy).toBe('hardlink_incremental');

    fs.writeFileSync(path.join(source, 'a.txt'), 'alpha-v2');
    const second = await context.backups.backupVolume({ volume: source, keep: 3 });
    expect(second.status).toBe('success');
    // The unchanged nested file is hardlinked to the previous snapshot (same inode).
    const prevFile = path.join(first.path, 'data', 'nested', 'b.txt');
    const nextFile = path.join(second.path, 'data', 'nested', 'b.txt');
    expect(fs.statSync(prevFile).ino).toBe(fs.statSync(nextFile).ino);

    // Rotation keeps the newest 3 snapshots.
    for (let i = 0; i < 3; i += 1) await context.backups.backupVolume({ volume: source, keep: 3 });
    const remaining = context.backups.list(source).filter((backup) => backup.status === 'success');
    expect(remaining.length).toBe(3);
    expect(remaining.some((backup) => backup.id === first.id)).toBe(false);

    // Restore into a fresh directory.
    const restoreTarget = path.join(context.env.dataDir, 'restore-target');
    const restored = await context.backups.restore({ backupId: remaining[0]!.id, targetVolume: restoreTarget });
    expect(restored.target).toBe(restoreTarget);
    expect(fs.readFileSync(path.join(restoreTarget, 'a.txt'), 'utf8')).toBe('alpha-v2');
    expect(fs.readFileSync(path.join(restoreTarget, 'nested', 'b.txt'), 'utf8')).toBe('beta');
  });

  it('schedules backup policies and custom jobs via cron', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const volume = path.join(context.env.dataDir, 'policy-volume');
    fs.mkdirSync(volume, { recursive: true });
    fs.writeFileSync(path.join(volume, 'data.txt'), 'policy');

    const policy = context.backups.createPolicy({ volume, cron: '0 2 * * *', keep: 2, enabled: true });
    expect(policy.nextRunAt).toBeTruthy();

    const job = context.backups.createJob({ name: 'nightly backup', kind: 'backup', cron: '0 3 * * *', enabled: true, payload: { volume } });
    const run = await context.backups.runJob(job.id, 'manual');
    expect(run.status).toBe('success');
    expect(run.output).toContain('backup');
    expect(context.backups.list(volume).length).toBeGreaterThanOrEqual(1);
    expect(() => context.backups.createJob({ name: 'bad', kind: 'deploy', cron: '* * * * *', enabled: true, payload: {} })).toThrow(/appId/);
  });
});

describe('watchdog self-healing', () => {
  let context: AppContext;
  beforeAll(async () => {
    context = await createTestContext();
  });
  afterAll(async () => {
    await disposeTestContext(context);
  });

  it('restarts a stopped app container and then raises an alert after repeated failures', async () => {
    const app = context.apps.create(
      appInput({ name: 'Heal', slug: 'heal', healthCheck: { ...appInput().healthCheck, intervalMs: 500, timeoutMs: 2000, retries: 2 } }) as never,
      'admin',
    );
    context.deploy.start(app.id, { commit: 'aaaa1111', rebuild: false, skipHealthcheck: false }, 'admin');
    await context.deploy.drain();
    const container = (await context.docker.listContainers({ all: true })).find((item) => item.labels['pulldeck.app'] === app.id)!;
    await context.docker.stopContainer(container.id);

    const first = await context.watchdog.tick();
    expect(first.restarted).toBe(1);
    const after = (await context.docker.listContainers({ all: true })).find((item) => item.id === container.id);
    expect(after?.state).toBe('running');

    // Repeated crashes beyond the restart budget raise container_down alerts instead of looping.
    context.alerts.createRule(
      {
        name: 'Container Down',
        metric: 'container_down',
        comparator: 'gt',
        threshold: 0,
        durationSeconds: 0,
        severity: 'critical',
        enabled: true,
        channels: [],
        target: {},
        silenceSeconds: 60,
      },
      'admin',
    );
    for (let i = 0; i < 5; i += 1) {
      await context.docker.stopContainer(container.id);
      await context.watchdog.tick();
    }
    expect(context.alerts.listEvents({ limit: 10 }).some((event) => event.metric === 'container_down')).toBe(true);
  });
});
