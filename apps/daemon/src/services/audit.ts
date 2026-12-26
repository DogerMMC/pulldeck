import type { AuditEntry } from '@pulldeck/shared';
import { newId, nowIso } from '../lib/ids.js';
import type { AuditRepository } from '../db/repos/ops.js';

export interface AuditInput {
  actor: string;
  actorType: AuditEntry['actorType'];
  action: string;
  target?: string;
  method: string;
  path: string;
  statusCode?: number;
  ip?: string;
  details?: Record<string, unknown>;
}

/**
 * Central audit trail: every mutation (REST + deployment + config + secret reads)
 * lands in `audit_logs` and is searchable from the web panel.
 * Never pass plaintext secrets in `details` — use hints/masks.
 */
export class AuditService {
  constructor(private readonly repo: AuditRepository) {}

  record(input: AuditInput): void {
    const entry: AuditEntry = {
      id: newId('aud'),
      ts: nowIso(),
      actor: input.actor,
      actorType: input.actorType,
      action: input.action,
      method: input.method,
      path: input.path,
      ...(input.target ? { target: input.target } : {}),
      ...(input.statusCode !== undefined ? { statusCode: input.statusCode } : {}),
      ...(input.ip ? { ip: input.ip } : {}),
      ...(input.details ? { details: input.details } : {}),
    };
    try {
      this.repo.insert(entry);
    } catch {
      // Audit must never break the primary operation; swallow storage hiccups.
    }
  }

  query(options: { actor?: string; action?: string; from?: string; to?: string; limit?: number }): AuditEntry[] {
    return this.repo.list(options);
  }
}
