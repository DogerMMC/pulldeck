import type {
  AlertEvent,
  AlertRule,
  AlertRuleInput,
  AlertSeverity,
  ContainerSummary,
  HostMetrics,
  NotificationChannel,
  NotificationChannelInput,
  NotificationChannelType,
  NotificationTestResult,
} from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { AlertRepository } from '../db/repos/ops.js';
import { parseJson } from '../db/database.js';
import type { DockerRuntime } from '../docker/types.js';
import { badRequest, notFound } from '../lib/errors.js';
import type { EventBus } from '../lib/events.js';
import { newId } from '../lib/ids.js';
import { verifyHmacSignature } from '../security/crypto.js';
import type { SecretBox } from '../security/crypto.js';
import type { AuditService } from './audit.js';
import type { MetricsService } from './metrics.js';
import type { SettingsService } from './settings.js';

type Comparator = AlertRule['comparator'];

function compare(value: number, comparator: Comparator, threshold: number): boolean {
  switch (comparator) {
    case 'gt':
      return value > threshold;
    case 'gte':
      return value >= threshold;
    case 'lt':
      return value < threshold;
    case 'lte':
      return value <= threshold;
    case 'eq':
      return value === threshold;
    default:
      return false;
  }
}

export interface AlertEvaluationContext {
  host?: HostMetrics;
  containers: ContainerSummary[];
  containerStats: Map<string, { cpuPercent: number; memPercent: number }>;
  /** Container down events detected since the last pass (app/container ids). */
  downContainers: string[];
}

interface PendingState {
  since: number;
  dedupeKey: string;
}

const MASK = '****';

/** Fields that hold secrets inside channel configs (encrypted at rest, masked on read). */
const SECRET_FIELDS: Record<NotificationChannelType, string[]> = {
  webhook: ['secret', 'token', 'headers'],
  feishu: ['secret'],
  dingtalk: ['secret'],
  wecom: ['secret'],
  email: ['password'],
};

export class AlertService {
  private readonly pending = new Map<string, PendingState>();
  private timer: NodeJS.Timeout | undefined;
  private evaluating = false;
  private lastContainerStates = new Map<string, string>();

  constructor(
    private readonly repo: AlertRepository,
    private readonly docker: DockerRuntime,
    private readonly metrics: MetricsService,
    private readonly settings: SettingsService,
    private readonly box: SecretBox,
    private readonly bus: EventBus,
    private readonly audit: AuditService,
    private readonly logger: Logger,
  ) {}

  start(intervalMs = 5000): void {
    this.timer = setInterval(() => void this.evaluate(), intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  // ---------------------------------------------------------------- rule CRUD

  listRules(): AlertRule[] {
    return this.repo.listRules();
  }

  createRule(input: AlertRuleInput, actor: string): AlertRule {
    const rule = this.repo.createRule(input);
    this.audit.record({ actor, actorType: 'user', action: 'alert.rule.create', target: `rule:${rule.id}`, method: 'POST', path: '/api/v1/alerts/rules', details: { name: rule.name } });
    return rule;
  }

  updateRule(id: string, input: AlertRuleInput, actor: string): AlertRule {
    if (!this.repo.findRule(id)) throw notFound('alert rule', id);
    const rule = this.repo.updateRule(id, input)!;
    this.pending.delete(id);
    this.audit.record({ actor, actorType: 'user', action: 'alert.rule.update', target: `rule:${id}`, method: 'PUT', path: `/api/v1/alerts/rules/${id}`, details: { name: rule.name } });
    return rule;
  }

  deleteRule(id: string, actor: string): void {
    if (!this.repo.findRule(id)) throw notFound('alert rule', id);
    this.repo.deleteRule(id);
    this.pending.delete(id);
    this.audit.record({ actor, actorType: 'user', action: 'alert.rule.delete', target: `rule:${id}`, method: 'DELETE', path: `/api/v1/alerts/rules/${id}` });
  }

  listEvents(options: { status?: string; ruleId?: string; limit?: number } = {}): AlertEvent[] {
    return this.repo.listEvents(options);
  }

  /** Dry-run a rule against a synthetic value (used by the "test rule" button). */
  testRule(rule: AlertRule, value: number): { fired: boolean; message: string } {
    const fired = compare(value, rule.comparator, rule.threshold);
    return {
      fired,
      message: fired
        ? `${rule.name}: ${rule.metric} ${value} ${rule.comparator} ${rule.threshold} → would fire`
        : `${rule.name}: ${rule.metric} ${value} does not breach ${rule.comparator} ${rule.threshold}`,
    };
  }

  // ---------------------------------------------------------------- evaluation

  async evaluate(): Promise<{ evaluated: number; fired: number; resolved: number }> {
    if (this.evaluating) return { evaluated: 0, fired: 0, resolved: 0 };
    this.evaluating = true;
    try {
      const rules = this.repo.listRules().filter((rule) => rule.enabled);
      if (rules.length === 0) return { evaluated: 0, fired: 0, resolved: 0 };
      const latest = this.metrics.latest();
      const host = latest.host;
      const stats = new Map(latest.containers.map((item) => [item.containerId, item]));
      let containers: ContainerSummary[] = [];
      try {
        containers = await this.docker.listContainers({ all: false });
      } catch (error) {
        this.logger.debug({ err: error }, 'alert evaluation could not list containers');
      }
      const downContainers = this.detectDownContainers(containers);
      const context: AlertEvaluationContext = {
        ...(host ? { host } : {}),
        containers,
        containerStats: new Map([...stats.entries()].map(([id, value]) => [id, { cpuPercent: value.cpuPercent, memPercent: value.memPercent }])),
        downContainers,
      };

      let fired = 0;
      let resolved = 0;
      for (const rule of rules) {
        const result = this.evaluateRule(rule, context);
        if (!result) continue;
        if (result.breached) {
          const handled = await this.handleBreach(rule, result.value, result.dedupeKey, result.message);
          if (handled) fired += 1;
        } else {
          if (this.resolveRule(rule, result.dedupeKey)) resolved += 1;
        }
      }
      return { evaluated: rules.length, fired, resolved };
    } finally {
      this.evaluating = false;
    }
  }

  private detectDownContainers(running: ContainerSummary[]): string[] {
    const down: string[] = [];
    for (const container of running) {
      this.lastContainerStates.set(container.id, container.state);
    }
    // Containers that were previously seen and are no longer running are "down".
    for (const [id, state] of [...this.lastContainerStates.entries()]) {
      if (state === 'running') continue;
      const current = running.find((container) => container.id === id);
      if (!current || current.state !== 'running') {
        down.push(id);
        this.lastContainerStates.delete(id);
      }
    }
    return down;
  }

  /** Called by the runtime when a container exits unexpectedly (docker events / deploy failure). */
  notifyContainerDown(containerId: string, name: string): void {
    void this.evaluateContainerDown(containerId, name);
  }

  private async evaluateContainerDown(containerId: string, name: string): Promise<void> {
    for (const rule of this.repo.listRules().filter((item) => item.enabled && item.metric === 'container_down')) {
      const handled = await this.handleBreach(rule, 1, `container_down:${containerId}`, `${rule.name}: container ${name} is down`);
      if (handled) this.logger.info({ rule: rule.name, container: name }, 'container_down alert fired');
    }
  }

  notifyHealthcheckFailed(appId: string, appName: string, detail: string): void {
    for (const rule of this.repo.listRules().filter((item) => item.enabled && item.metric === 'healthcheck_failed')) {
      void this.handleBreach(rule, 1, `healthcheck_failed:${appId}`, `${rule.name}: healthcheck failed for ${appName} (${detail})`);
    }
  }

  notifyDeployFailed(appId: string, appName: string, detail: string): void {
    for (const rule of this.repo.listRules().filter((item) => item.enabled && item.metric === 'deploy_failed')) {
      void this.handleBreach(rule, 1, `deploy_failed:${appId}`, `${rule.name}: deployment failed for ${appName} (${detail})`);
    }
  }

  private evaluateRule(
    rule: AlertRule,
    context: AlertEvaluationContext,
  ): { breached: boolean; value: number; dedupeKey: string; message: string } | undefined {
    const { metric } = rule;
    const host = context.host;
    switch (metric) {
      case 'cpu':
        if (!host) return undefined;
        return this.pack(rule, host.cpuPercent, 'host', `${rule.name}: CPU ${host.cpuPercent.toFixed(1)}% ${rule.comparator} ${rule.threshold}%`);
      case 'memory':
        if (!host) return undefined;
        return this.pack(rule, host.memPercent, 'host', `${rule.name}: memory ${host.memPercent.toFixed(1)}% ${rule.comparator} ${rule.threshold}%`);
      case 'swap': {
        if (!host || host.swapTotalBytes === 0) return undefined;
        const percent = Number(((host.swapUsedBytes / host.swapTotalBytes) * 100).toFixed(2));
        return this.pack(rule, percent, 'host', `${rule.name}: swap ${percent}% ${rule.comparator} ${rule.threshold}%`);
      }
      case 'disk': {
        if (!host) return undefined;
        const disks = rule.target.mount
          ? host.disks.filter((disk) => disk.mount === rule.target.mount)
          : host.disks;
        const worst = disks.reduce((max, disk) => (disk.percent > (max?.percent ?? -1) ? disk : max), disks[0]);
        if (!worst) return undefined;
        return this.pack(rule, worst.percent, `disk:${worst.mount}`, `${rule.name}: disk ${worst.mount} at ${worst.percent.toFixed(1)}% ${rule.comparator} ${rule.threshold}%`);
      }
      case 'container_cpu':
      case 'container_memory': {
        const targets = context.containers.filter((container) => !rule.target.appId || container.appId === rule.target.appId);
        let worst: { container: ContainerSummary; value: number } | undefined;
        for (const container of targets) {
          const stats = context.containerStats.get(container.id);
          if (!stats) continue;
          const value = metric === 'container_cpu' ? stats.cpuPercent : stats.memPercent;
          if (!worst || value > worst.value) worst = { container, value };
        }
        if (!worst) return undefined;
        return this.pack(
          rule,
          worst.value,
          `container:${worst.container.id}:${metric}`,
          `${rule.name}: container ${worst.container.name} ${metric === 'container_cpu' ? 'CPU' : 'memory'} ${worst.value.toFixed(1)}% ${rule.comparator} ${rule.threshold}%`,
        );
      }
      case 'container_down': {
        const down = context.downContainers;
        if (down.length === 0) return { breached: false, value: 0, dedupeKey: `container_down:${rule.id}`, message: 'all containers up' };
        return this.pack(rule, down.length, `container_down:${down[0]}`, `${rule.name}: ${down.length} container(s) down`);
      }
      default:
        return undefined;
    }
  }

  private pack(rule: AlertRule, value: number, scope: string, message: string) {
    return {
      breached: compare(value, rule.comparator, rule.threshold),
      value,
      dedupeKey: `${rule.id}:${scope}`,
      message,
    };
  }

  private async handleBreach(rule: AlertRule, value: number, dedupeKey: string, message: string): Promise<boolean> {
    const now = Date.now();
    const existing = this.repo.findFiringByDedupe(dedupeKey);
    const pending = this.pending.get(dedupeKey);

    // duration gating: condition must hold for `durationSeconds` before firing
    if (rule.durationSeconds > 0) {
      if (!pending) {
        this.pending.set(dedupeKey, { since: now, dedupeKey });
        return false;
      }
      if (now - pending.since < rule.durationSeconds * 1000) return false;
    }
    if (existing) {
      // already firing: respect the silence window to avoid notification spam
      const silenceMs = Math.max(rule.silenceSeconds, this.settings.get().monitoring.alertDedupeSeconds) * 1000;
      const lastNotified = existing.notifiedAt ? Date.parse(existing.notifiedAt) : 0;
      if (now - lastNotified >= silenceMs) {
        await this.dispatch(rule, existing, message);
        this.repo.markNotified(existing.id, 'sent');
        return true;
      }
      return false;
    }
    const event = this.repo.createEvent({
      ruleId: rule.id,
      ruleName: rule.name,
      metric: rule.metric,
      severity: rule.severity,
      value,
      threshold: rule.threshold,
      message,
      dedupeKey,
    });
    this.bus.emitEvent({ channel: 'events', type: 'alert', data: event });
    await this.dispatch(rule, event, message);
    this.pending.delete(dedupeKey);
    return true;
  }

  private resolveRule(rule: AlertRule, dedupeKey: string): boolean {
    this.pending.delete(dedupeKey);
    const existing = this.repo.findFiringByDedupe(dedupeKey);
    if (!existing) return false;
    const resolved = this.repo.resolveEvent(existing.id);
    if (resolved) this.bus.emitEvent({ channel: 'events', type: 'alert.resolved', data: resolved });
    return true;
  }

  // ---------------------------------------------------------------- channels

  listChannels(): NotificationChannel[] {
    return this.repo.listChannels().map((channel) => this.publicChannel(channel));
  }

  createChannel(input: NotificationChannelInput, actor: string): NotificationChannel {
    const stored = this.storeConfig(input.type, input.config);
    const channel = this.repo.createChannel({ name: input.name, type: input.type, enabled: input.enabled, config: stored });
    this.audit.record({ actor, actorType: 'user', action: 'alert.channel.create', target: `channel:${channel.id}`, method: 'POST', path: '/api/v1/alerts/channels', details: { name: channel.name, type: channel.type } });
    return this.publicChannel(channel);
  }

  updateChannel(id: string, input: NotificationChannelInput, actor: string): NotificationChannel {
    const existing = this.repo.findChannel(id);
    if (!existing) throw notFound('notification channel', id);
    // keep old secrets when the incoming value is empty/masked
    const merged = { ...this.loadConfig(existing), ...input.config };
    const stored = this.storeConfig(input.type, merged, existing.type);
    const channel = this.repo.updateChannel(id, { name: input.name, type: input.type, enabled: input.enabled, config: stored })!;
    this.audit.record({ actor, actorType: 'user', action: 'alert.channel.update', target: `channel:${id}`, method: 'PUT', path: `/api/v1/alerts/channels/${id}` });
    return this.publicChannel(channel);
  }

  deleteChannel(id: string, actor: string): void {
    if (!this.repo.findChannel(id)) throw notFound('notification channel', id);
    this.repo.deleteChannel(id);
    this.audit.record({ actor, actorType: 'user', action: 'alert.channel.delete', target: `channel:${id}`, method: 'DELETE', path: `/api/v1/alerts/channels/${id}` });
  }

  /** Decrypt stored secrets for delivery. */
  private loadConfig(channel: NotificationChannel): Record<string, unknown> {
    const config: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(channel.config)) {
      if (typeof value === 'string' && value.startsWith('enc:v1:')) {
        try {
          config[key] = this.box.decrypt(value.slice('enc:v1:'.length));
        } catch {
          config[key] = '';
        }
      } else {
        config[key] = value;
      }
    }
    return config;
  }

  private storeConfig(
    type: NotificationChannelType,
    config: Record<string, unknown>,
    previousType?: NotificationChannelType,
  ): string {
    const secretFields = new Set(SECRET_FIELDS[type] ?? []);
    const previous = previousType && previousType !== type ? new Set(SECRET_FIELDS[previousType]) : new Set<string>();
    const out: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(config)) {
      if (value === MASK || value === undefined) continue;
      if (secretFields.has(key) && typeof value === 'string' && value.length > 0) {
        out[key] = `enc:v1:${this.box.encrypt(value)}`;
      } else if (key === 'headers' && typeof value === 'object' && value !== null) {
        out[key] = `enc:v1:${this.box.encrypt(JSON.stringify(value))}`;
      } else if (!previous.has(key)) {
        out[key] = value;
      }
    }
    this.validateChannelConfig(type, out);
    return JSON.stringify(out);
  }

  private validateChannelConfig(type: NotificationChannelType, stored: Record<string, unknown>): void {
    const has = (key: string) => typeof stored[key] === 'string' && (stored[key] as string).length > 0;
    if (type === 'webhook' && !has('url')) throw badRequest('webhook channel requires config.url');
    if ((type === 'feishu' || type === 'dingtalk' || type === 'wecom') && !has('webhookUrl') && !has('url')) {
      throw badRequest(`${type} channel requires config.webhookUrl`);
    }
    if (type === 'email') {
      if (!has('smtpHost') || !has('from') || !Array.isArray(stored.to)) {
        throw badRequest('email channel requires config.smtpHost, config.from and config.to[]');
      }
    }
  }

  private publicChannel(channel: NotificationChannel): NotificationChannel {
    const config: Record<string, unknown> = {};
    let hasSecrets = false;
    for (const [key, value] of Object.entries(channel.config)) {
      if (typeof value === 'string' && value.startsWith('enc:v1:')) {
        config[key] = MASK;
        hasSecrets = true;
      } else {
        config[key] = value;
      }
    }
    return { ...channel, config, hasSecrets };
  }

  // ---------------------------------------------------------------- delivery

  async dispatch(rule: AlertRule, event: AlertEvent, message: string): Promise<NotificationTestResult[]> {
    const channels = this.repo
      .listChannels()
      .filter((channel) => channel.enabled && rule.channels.includes(channel.id));
    const results: NotificationTestResult[] = [];
    if (channels.length === 0) {
      this.repo.setNotificationStatus(event.id, 'skipped');
      return results;
    }
    for (const channel of channels) {
      const result = await this.sendToChannel(channel, {
        title: `[${event.severity.toUpperCase()}] ${rule.name}`,
        message,
        event,
      });
      results.push(result);
    }
    this.repo.markNotified(event.id, results.some((result) => result.ok) ? 'sent' : 'failed');
    return results;
  }

  async testChannel(id: string): Promise<NotificationTestResult> {
    const channel = this.repo.findChannel(id);
    if (!channel) throw notFound('notification channel', id);
    const result = await this.sendToChannel(channel, {
      title: '[TEST] PullDeck notification channel test',
      message: `This is a test notification from PullDeck daemon at ${new Date().toISOString()}.`,
    });
    this.repo.recordChannelTest(id, result.ok ? 'sent' : 'failed');
    return result;
  }

  private async sendToChannel(
    channel: NotificationChannel,
    payload: { title: string; message: string; event?: AlertEvent },
  ): Promise<NotificationTestResult> {
    const config = this.loadConfig(channel);
    try {
      switch (channel.type) {
        case 'webhook':
          return await this.sendWebhook(config, payload);
        case 'feishu':
          return await this.sendFeishu(config, payload);
        case 'dingtalk':
          return await this.sendDingtalk(config, payload);
        case 'wecom':
          return await this.sendWecom(config, payload);
        case 'email':
          return await this.sendEmail(config, payload);
        default:
          return { ok: false, message: `unsupported channel type ${String(channel.type)}` };
      }
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  private async postJson(url: string, body: unknown, timeoutMs = 5000): Promise<Response> {
    return fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  }

  private async sendWebhook(config: Record<string, unknown>, payload: { title: string; message: string; event?: AlertEvent }): Promise<NotificationTestResult> {
    const url = String(config.url ?? '');
    const body = { title: payload.title, message: payload.message, event: payload.event ?? null, source: 'pulldeck' };
    const raw = JSON.stringify(body);
    const headers: Record<string, string> = { 'content-type': 'application/json' };
    if (typeof config.headers === 'string' && config.headers.length > 0) {
      try {
        Object.assign(headers, JSON.parse(config.headers) as Record<string, string>);
      } catch {
        // ignore malformed custom headers
      }
    }
    const secret = typeof config.secret === 'string' ? config.secret : '';
    if (secret) {
      const { createHmac } = await import('node:crypto');
      headers['x-pulldeck-signature'] = `sha256=${createHmac('sha256', secret).update(raw).digest('hex')}`;
    }
    const response = await fetch(url, { method: 'POST', headers, body: raw, signal: AbortSignal.timeout(5000) });
    return { ok: response.ok, message: response.ok ? `webhook delivered (${response.status})` : `webhook failed (${response.status})` };
  }

  private async sendFeishu(config: Record<string, unknown>, payload: { title: string; message: string }): Promise<NotificationTestResult> {
    const url = String(config.webhookUrl ?? config.url ?? '');
    const secret = typeof config.secret === 'string' ? config.secret : '';
    const body: Record<string, unknown> = {
      msg_type: 'text',
      content: { text: `${payload.title}\n${payload.message}` },
    };
    if (secret) {
      const { createHmac } = await import('node:crypto');
      const timestamp = Math.floor(Date.now() / 1000);
      body.timestamp = String(timestamp);
      body.sign = createHmac('sha256', `${timestamp}\n${secret}`).update('').digest('base64');
    }
    const response = await this.postJson(url, body);
    return this.checkBotResponse('feishu', response);
  }

  private async sendDingtalk(config: Record<string, unknown>, payload: { title: string; message: string }): Promise<NotificationTestResult> {
    const url = String(config.webhookUrl ?? config.url ?? '');
    const secret = typeof config.secret === 'string' ? config.secret : '';
    let target = url;
    if (secret) {
      const { createHmac } = await import('node:crypto');
      const timestamp = Date.now();
      const sign = encodeURIComponent(createHmac('sha256', secret).update(`${timestamp}\n${secret}`).digest('base64'));
      target = `${url}${url.includes('?') ? '&' : '?'}timestamp=${timestamp}&sign=${sign}`;
    }
    const response = await this.postJson(target, {
      msgtype: 'markdown',
      markdown: { title: payload.title, text: `### ${payload.title}\n\n${payload.message}` },
    });
    return this.checkBotResponse('dingtalk', response);
  }

  private async sendWecom(config: Record<string, unknown>, payload: { title: string; message: string }): Promise<NotificationTestResult> {
    const url = String(config.webhookUrl ?? config.url ?? '');
    const response = await this.postJson(url, {
      msgtype: 'markdown',
      markdown: { content: `**${payload.title}**\n${payload.message}` },
    });
    return this.checkBotResponse('wecom', response);
  }

  private async checkBotResponse(kind: string, response: Response): Promise<NotificationTestResult> {
    const text = await response.text().catch(() => '');
    if (!response.ok) return { ok: false, message: `${kind} webhook failed (${response.status})` };
    try {
      const json = JSON.parse(text) as { code?: number; errcode?: number; msg?: string; errmsg?: string };
      const code = json.code ?? json.errcode ?? 0;
      if (code !== 0) return { ok: false, message: `${kind} rejected: ${json.msg ?? json.errmsg ?? code}` };
    } catch {
      // non-JSON success body is acceptable
    }
    return { ok: true, message: `${kind} notification delivered` };
  }

  private async sendEmail(config: Record<string, unknown>, payload: { title: string; message: string }): Promise<NotificationTestResult> {
    // Minimal SMTP client over net/tls; keeps the daemon free of heavy mail dependencies.
    const host = String(config.smtpHost ?? '');
    const port = Number(config.smtpPort ?? 587);
    const secure = Boolean(config.secure ?? port === 465);
    const username = String(config.username ?? '');
    const password = String(config.password ?? '');
    const from = String(config.from ?? '');
    const to = Array.isArray(config.to) ? (config.to as string[]) : [];
    if (!host || !from || to.length === 0) return { ok: false, message: 'email channel misconfigured' };
    const net = await import('node:net');
    const tls = await import('node:tls');
    const subject = `=?UTF-8?B?${Buffer.from(payload.title, 'utf8').toString('base64')}?=`;
    const message = [
      `From: ${from}`,
      `To: ${to.join(', ')}`,
      `Subject: ${subject}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
      payload.message,
    ].join('\r\n');

    return new Promise<NotificationTestResult>((resolve) => {
      const socket = secure
        ? tls.connect({ host, port, servername: host, rejectUnauthorized: false })
        : net.connect({ host, port });
      let buffer = '';
      let finished = false;
      // Each entry is a command to send after receiving a 2xx/3xx reply; `data` writes a raw block.
      const commands: Array<{ line: string; raw?: boolean }> = [];
      if (username && password) {
        commands.push({ line: 'EHLO pulldeck' });
        commands.push({ line: 'AUTH LOGIN' });
        commands.push({ line: Buffer.from(username).toString('base64') });
        commands.push({ line: Buffer.from(password).toString('base64') });
      } else {
        commands.push({ line: 'EHLO pulldeck' });
      }
      commands.push({ line: `MAIL FROM:<${from}>` });
      for (const recipient of to) commands.push({ line: `RCPT TO:<${recipient}>` });
      commands.push({ line: 'DATA' });
      commands.push({ line: `${message}\r\n.`, raw: true });
      commands.push({ line: 'QUIT' });
      let index = 0;

      const fail = (reason: string) => {
        if (finished) return;
        finished = true;
        socket.destroy();
        resolve({ ok: false, message: `email failed: ${reason}` });
      };
      const sendNext = () => {
        const command = commands[index];
        if (!command) return;
        index += 1;
        socket.write(command.raw ? `${command.line}\r\n` : `${command.line}\r\n`);
        if (command.line === 'QUIT') {
          finished = true;
          socket.end();
          resolve({ ok: true, message: 'email sent' });
        }
      };
      socket.setTimeout(8000, () => fail('timeout'));
      socket.on('error', (error: Error) => fail(error.message));
      socket.on('data', (chunk: Buffer) => {
        buffer += chunk.toString('utf8');
        let newline = buffer.indexOf('\n');
        while (newline >= 0) {
          const line = buffer.slice(0, newline).trim();
          buffer = buffer.slice(newline + 1);
          // Multi-line replies (e.g. EHLO) end with "250 " (space), continuation lines use "250-".
          if (/^\d{3} /.test(line)) {
            const code = Number(line.slice(0, 3));
            if (code >= 400) {
              fail(line);
              return;
            }
            sendNext();
          }
          newline = buffer.indexOf('\n');
        }
      });
      // The first reply is the 220 greeting; everything else is handled by sendNext().
      let greeted = false;
      socket.on('data', () => {
        if (greeted || finished) return;
        greeted = true;
      });
      socket.once('connect', () => {
        // Wait for the server greeting before sending EHLO.
        const onGreeting = (chunk: Buffer) => {
          if (!chunk.toString('utf8').startsWith('220')) return;
          socket.removeListener('data', onGreeting);
          sendNext();
        };
        socket.on('data', onGreeting);
      });
    });
  }

  // ---------------------------------------------------------------- inbound webhook helper

  verifyInbound(body: string, signature: string | undefined, secret: string): boolean {
    return verifyHmacSignature(body, signature, secret);
  }
}

export function buildChannelEvent(rule: AlertRule, message: string, severity: AlertSeverity): { title: string; message: string } {
  return { title: `[${severity.toUpperCase()}] ${rule.name}`, message };
}

export { newId, parseJson };
