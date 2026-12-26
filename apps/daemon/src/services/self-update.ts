import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import type { SelfUpdateStatus } from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { DaemonEnv } from '../config/env.js';
import type { SettingsService } from './settings.js';

export interface SelfUpdateDeps {
  env: DaemonEnv;
  logger: Logger;
  settings: SettingsService;
}

interface StoredUpdateState {
  lastCheckedAt?: string;
  lastAppliedAt?: string;
  lastError?: string;
  remoteVersion?: string;
}

/**
 * Self-update: checks a version manifest (JSON `{ "version": "x.y.z" }` from
 * `PULLDECK_UPDATE_URL`), and applies via the configured shell command
 * (e.g. `systemctl restart pulldeck` or a deploy hook). systemd Restart=always
 * is the documented crash-recovery backstop.
 */
export class SelfUpdateService {
  private state: StoredUpdateState = {};
  private timer: NodeJS.Timeout | undefined;
  private checking = false;

  constructor(private readonly deps: SelfUpdateDeps) {
    const stateFile = path.join(deps.env.dataDir, 'self-update.json');
    try {
      if (fs.existsSync(stateFile)) this.state = JSON.parse(fs.readFileSync(stateFile, 'utf8')) as StoredUpdateState;
    } catch {
      this.state = {};
    }
  }

  start(): void {
    const settings = this.deps.settings.get().selfUpdate;
    if (!settings.enabled) return;
    this.timer = setInterval(() => void this.check(), settings.checkIntervalMinutes * 60_000);
    this.timer.unref?.();
    void this.check();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
  }

  private persist(): void {
    try {
      fs.writeFileSync(path.join(this.deps.env.dataDir, 'self-update.json'), JSON.stringify(this.state, null, 2));
    } catch (error) {
      this.deps.logger.debug({ err: error }, 'could not persist self-update state');
    }
  }

  async check(): Promise<SelfUpdateStatus> {
    if (this.checking) return this.status();
    this.checking = true;
    try {
      const url = process.env.PULLDECK_UPDATE_URL;
      if (!url) {
        this.state.lastError = 'PULLDECK_UPDATE_URL is not configured';
        return this.status();
      }
      const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (!response.ok) throw new Error(`update manifest returned ${response.status}`);
      const manifest = (await response.json()) as { version?: string };
      this.state.lastCheckedAt = new Date().toISOString();
      this.state.remoteVersion = manifest.version;
      this.state.lastError = undefined;
      this.persist();
    } catch (error) {
      this.state.lastCheckedAt = new Date().toISOString();
      this.state.lastError = (error as Error).message;
      this.persist();
    } finally {
      this.checking = false;
    }
    return this.status();
  }

  status(): SelfUpdateStatus {
    const settings = this.deps.settings.get().selfUpdate;
    const status: SelfUpdateStatus = {
      enabled: settings.enabled,
      currentVersion: this.deps.env.version,
      channel: settings.channel,
      updateAvailable: false,
    };
    if (this.state.remoteVersion) {
      status.remoteVersion = this.state.remoteVersion;
      status.updateAvailable = compareVersions(this.state.remoteVersion, this.deps.env.version) > 0;
    }
    if (this.state.lastCheckedAt) status.lastCheckedAt = this.state.lastCheckedAt;
    if (this.state.lastAppliedAt) status.lastAppliedAt = this.state.lastAppliedAt;
    if (this.state.lastError) status.lastError = this.state.lastError;
    return status;
  }

  /** Run the configured apply command (e.g. systemctl restart). */
  async apply(): Promise<{ ok: boolean; message: string }> {
    const settings = this.deps.settings.get().selfUpdate;
    if (!settings.enabled) return { ok: false, message: 'self-update is disabled in settings' };
    if (!settings.applyCommand) return { ok: false, message: 'selfUpdate.applyCommand is not configured' };
    try {
      const output = await runShell(settings.applyCommand, 60_000);
      this.state.lastAppliedAt = new Date().toISOString();
      this.state.lastError = undefined;
      this.persist();
      return { ok: true, message: output.trim() || 'update command completed' };
    } catch (error) {
      this.state.lastError = (error as Error).message;
      this.persist();
      return { ok: false, message: (error as Error).message };
    }
  }
}

export function compareVersions(a: string, b: string): number {
  const parse = (version: string) =>
    version
      .replace(/^v/, '')
      .split('-')[0]!
      .split('.')
      .map((part) => Number.parseInt(part, 10) || 0);
  const left = parse(a);
  const right = parse(b);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const diff = (left[i] ?? 0) - (right[i] ?? 0);
    if (diff !== 0) return diff;
  }
  return 0;
}

function runShell(command: string, timeoutMs: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, { shell: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`command timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk: Buffer) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(stdout);
      else reject(new Error(`command exited ${code}: ${stderr.trim().slice(-300)}`));
    });
  });
}
