import type {
  BatchDeployTarget,
  Machine,
  MachineEnvironment,
  MachineGroup,
  MachineGroupInput,
  MachineHealth,
  MachineInput,
  MachineUpdateInput,
} from '@pulldeck/shared';
import type { Logger } from 'pino';
import type { MachineRepository } from '../db/repos/machines.js';
import { badRequest, notFound } from '../lib/errors.js';
import type { SecretBox } from '../security/crypto.js';
import type { AuditService } from './audit.js';

export interface MachineServiceDeps {
  logger: Logger;
  machines: MachineRepository;
  box: SecretBox;
  audit: AuditService;
}

const HEALTH_TIMEOUT_MS = 4000;

/**
 * Machine inventory + health probes.
 * Tokens are write-only: stored encrypted (AES-256-GCM) and only a short hint is returned.
 */
export class MachineService {
  constructor(private readonly deps: MachineServiceDeps) {}

  list(): Machine[] {
    return this.deps.machines.list();
  }

  get(id: string): Machine {
    const machine = this.deps.machines.findById(id);
    if (!machine) throw notFound('machine', id);
    return machine;
  }

  create(input: MachineInput, actor: string): Machine {
    this.validateInput(input);
    const token = input.token ? this.encryptToken(input.token) : undefined;
    const machine = this.deps.machines.create(input, token);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'machine.create',
      target: `machine:${machine.id}`,
      method: 'POST',
      path: '/api/v1/machines',
      details: { name: machine.name, address: machine.address, hasToken: machine.hasToken },
    });
    return machine;
  }

  update(id: string, patch: MachineUpdateInput, actor: string): Machine {
    const existing = this.deps.machines.findById(id);
    if (!existing) throw notFound('machine', id);
    if (patch.address !== undefined) this.validateAddress(patch.address);
    const updated = this.deps.machines.update(id, patch);
    if (!updated) throw notFound('machine', id);
    if (patch.clearToken) {
      this.deps.machines.setToken(id, null, null);
    } else if (patch.token) {
      const token = this.encryptToken(patch.token);
      this.deps.machines.setToken(id, token.cipher, token.hint);
    }
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'machine.update',
      target: `machine:${id}`,
      method: 'PUT',
      path: `/api/v1/machines/${id}`,
      details: { name: updated.name, tokenChanged: Boolean(patch.token || patch.clearToken) },
    });
    return this.get(id);
  }

  delete(id: string, actor: string): void {
    const machine = this.deps.machines.findById(id);
    if (!machine) throw notFound('machine', id);
    this.deps.machines.delete(id);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'machine.delete',
      target: `machine:${id}`,
      method: 'DELETE',
      path: `/api/v1/machines/${id}`,
      details: { name: machine.name },
    });
  }

  /** Decrypted token, used by the desktop to call the remote daemon. */
  tokenFor(id: string): string | undefined {
    const cipher = this.deps.machines.getTokenCipher(id);
    if (!cipher) return undefined;
    return this.deps.box.decrypt(cipher);
  }

  private encryptToken(token: string): { cipher: string; hint: string } {
    return {
      cipher: this.deps.box.encrypt(token),
      hint: token.length > 10 ? `${token.slice(0, 4)}…${token.slice(-4)}` : '****',
    };
  }

  private validateInput(input: MachineInput): void {
    this.validateAddress(input.address);
  }

  private validateAddress(address: string): void {
    try {
      const url = new URL(address);
      if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw badRequest('machine address must be http(s)://host[:port]');
      }
    } catch {
      throw badRequest(`invalid machine address: ${address}`);
    }
  }

  // ---------------------------------------------------------------- health

  async checkHealth(id: string): Promise<{ machine: Machine; health: MachineHealth }> {
    const machine = this.deps.machines.findById(id);
    if (!machine) throw notFound('machine', id);
    const health = await this.probe(machine);
    this.deps.machines.recordHealth(id, health);
    return { machine: this.get(id), health };
  }

  async checkAll(): Promise<Array<{ machine: Machine; health: MachineHealth }>> {
    const machines = this.deps.machines.list();
    const results = await Promise.all(
      machines.map(async (machine) => {
        const health = await this.probe(machine);
        this.deps.machines.recordHealth(machine.id, health);
        return { machine, health };
      }),
    );
    return results;
  }

  private async probe(machine: Machine): Promise<MachineHealth> {
    const startedAt = Date.now();
    const checkedAt = new Date().toISOString();
    const base = machine.address.replace(/\/$/, '');
    const path = machine.healthPath ?? '/api/v1/health';
    const token = this.tokenFor(machine.id);
    try {
      const response = await fetch(`${base}${path}`, {
        method: 'GET',
        headers: token ? { authorization: `Bearer ${token}` } : {},
        signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS),
      });
      const latencyMs = Date.now() - startedAt;
      let version: string | undefined;
      let status: MachineHealth['status'] = 'ok';
      try {
        const json = (await response.json()) as { status?: string; version?: string };
        if (json.status === 'degraded') status = 'degraded';
        if (json.version) version = json.version;
      } catch {
        // non-JSON body is still a successful probe if the status code is 2xx
      }
      if (!response.ok) status = 'down';
      return {
        status,
        httpStatus: response.status,
        latencyMs,
        checkedAt,
        ...(version ? { version } : {}),
        message: response.ok ? 'ok' : `HTTP ${response.status}`,
      };
    } catch (error) {
      return {
        status: 'down',
        latencyMs: Date.now() - startedAt,
        checkedAt,
        message: (error as Error).message,
      };
    }
  }

  // ---------------------------------------------------------------- groups / batch selection

  listGroups(): MachineGroup[] {
    return this.deps.machines.listGroups();
  }

  createGroup(input: MachineGroupInput, actor: string): MachineGroup {
    this.assertMembersExist(input.machineIds);
    const group = this.deps.machines.createGroup({
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      machineIds: input.machineIds,
    });
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'machine.group.create',
      target: `group:${group.id}`,
      method: 'POST',
      path: '/api/v1/machine-groups',
      details: { name: group.name, members: group.machineIds.length },
    });
    return group;
  }

  updateGroup(id: string, input: MachineGroupInput, actor: string): MachineGroup {
    if (!this.deps.machines.findGroup(id)) throw notFound('machine group', id);
    this.assertMembersExist(input.machineIds);
    const group = this.deps.machines.updateGroup(id, {
      name: input.name,
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.color !== undefined ? { color: input.color } : {}),
      machineIds: input.machineIds,
    });
    if (!group) throw notFound('machine group', id);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'machine.group.update',
      target: `group:${id}`,
      method: 'PUT',
      path: `/api/v1/machine-groups/${id}`,
    });
    return group;
  }

  deleteGroup(id: string, actor: string): void {
    if (!this.deps.machines.deleteGroup(id)) throw notFound('machine group', id);
    this.deps.audit.record({
      actor,
      actorType: 'user',
      action: 'machine.group.delete',
      target: `group:${id}`,
      method: 'DELETE',
      path: `/api/v1/machine-groups/${id}`,
    });
  }

  /** Select machines by group, tag, environment or explicit ids (batch deploy / group ops). */
  select(query: {
    groupId?: string;
    tag?: string;
    environment?: MachineEnvironment;
    ids?: string[];
  }): Machine[] {
    let machines = this.deps.machines.list();
    if (query.ids && query.ids.length > 0) {
      const set = new Set(query.ids);
      machines = machines.filter((machine) => set.has(machine.id));
    }
    if (query.groupId) machines = machines.filter((machine) => machine.groupIds.includes(query.groupId!));
    if (query.tag) machines = machines.filter((machine) => machine.tags.includes(query.tag!));
    if (query.environment) machines = machines.filter((machine) => machine.environment === query.environment);
    return machines;
  }

  /** Target descriptors for the desktop's parallel batch deploy fan-out. */
  batchTargets(query: { groupId?: string; tag?: string; environment?: MachineEnvironment; ids?: string[] }): BatchDeployTarget[] {
    return this.select(query).map((machine) => ({
      machineId: machine.id,
      machineName: machine.name,
      address: machine.address,
      status: 'pending',
    }));
  }

  private assertMembersExist(ids: string[] | undefined): void {
    for (const id of ids ?? []) {
      if (!this.deps.machines.findById(id)) throw badRequest(`unknown machine in group: ${id}`);
    }
  }
}
