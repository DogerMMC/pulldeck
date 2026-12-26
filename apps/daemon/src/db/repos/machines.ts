import type { Machine, MachineEnvironment, MachineGroup, MachineHealth, MachineInput } from '@pulldeck/shared';
import { nowIso, newId } from '../../lib/ids.js';
import { parseJson, toBool, toIntBool, type Database, type Row } from '../database.js';

interface MachineRow extends Row {
  id: string;
  name: string;
  address: string;
  environment: string;
  tags: string;
  description: string | null;
  health_path: string | null;
  token_cipher: string | null;
  token_hint: string | null;
  online: number;
  last_health: string | null;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

interface GroupRow extends Row {
  id: string;
  name: string;
  description: string | null;
  color: string | null;
  created_at: string;
  updated_at: string;
}

export class MachineRepository {
  constructor(private readonly db: Database) {}

  private groupIdsFor(machineId: string): string[] {
    return this.db
      .all<{ group_id: string }>(
        'SELECT group_id FROM machine_group_members WHERE machine_id = ?',
        machineId,
      )
      .map((row) => row.group_id);
  }

  private toMachine(row: MachineRow): Machine {
    const machine: Machine = {
      id: row.id,
      name: row.name,
      address: row.address,
      environment: row.environment as MachineEnvironment,
      tags: parseJson<string[]>(row.tags, []),
      groupIds: this.groupIdsFor(row.id),
      hasToken: Boolean(row.token_cipher),
      online: toBool(row.online),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (row.description) machine.description = row.description;
    if (row.health_path) machine.healthPath = row.health_path;
    if (row.token_hint) machine.tokenHint = row.token_hint;
    if (row.last_health) machine.lastHealth = parseJson<MachineHealth | undefined>(row.last_health, undefined);
    if (row.last_seen_at) machine.lastSeenAt = row.last_seen_at;
    return machine;
  }

  list(): Machine[] {
    return this.db
      .all<MachineRow>('SELECT * FROM machines ORDER BY name COLLATE NOCASE ASC')
      .map((row) => this.toMachine(row));
  }

  findById(id: string): Machine | undefined {
    const row = this.db.get<MachineRow>('SELECT * FROM machines WHERE id = ?', id);
    return row ? this.toMachine(row) : undefined;
  }

  create(input: MachineInput, token?: { cipher: string; hint: string }): Machine {
    const id = newId('mch');
    const ts = nowIso();
    this.db.run(
      `INSERT INTO machines (id, name, address, environment, tags, description, health_path, token_cipher, token_hint, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.name,
      input.address,
      input.environment ?? 'prod',
      JSON.stringify(input.tags ?? []),
      input.description ?? null,
      input.healthPath ?? null,
      token?.cipher ?? null,
      token?.hint ?? null,
      ts,
      ts,
    );
    for (const groupId of input.groupIds ?? []) this.addMember(groupId, id);
    return this.findById(id)!;
  }

  update(id: string, patch: Partial<MachineInput>): Machine | undefined {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    const push = (column: string, value: string | number | null) => {
      sets.push(`${column} = ?`);
      params.push(value);
    };
    if (patch.name !== undefined) push('name', patch.name);
    if (patch.address !== undefined) push('address', patch.address);
    if (patch.environment !== undefined) push('environment', patch.environment);
    if (patch.tags !== undefined) push('tags', JSON.stringify(patch.tags));
    if (patch.description !== undefined) push('description', patch.description ?? null);
    if (patch.healthPath !== undefined) push('health_path', patch.healthPath ?? null);
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(nowIso(), id);
      this.db.run(`UPDATE machines SET ${sets.join(', ')} WHERE id = ?`, ...params);
    }
    if (patch.groupIds !== undefined) {
      this.db.run('DELETE FROM machine_group_members WHERE machine_id = ?', id);
      for (const groupId of patch.groupIds) this.addMember(groupId, id);
    }
    return this.findById(id);
  }

  delete(id: string): boolean {
    this.db.run('DELETE FROM machine_group_members WHERE machine_id = ?', id);
    return this.db.run('DELETE FROM machines WHERE id = ?', id).changes > 0;
  }

  setToken(id: string, cipher: string | null, hint: string | null): void {
    this.db.run(
      'UPDATE machines SET token_cipher = ?, token_hint = ?, updated_at = ? WHERE id = ?',
      cipher,
      hint,
      nowIso(),
      id,
    );
  }

  getTokenCipher(id: string): string | undefined {
    const row = this.db.get<{ token_cipher: string | null }>(
      'SELECT token_cipher FROM machines WHERE id = ?',
      id,
    );
    return row?.token_cipher ?? undefined;
  }

  recordHealth(id: string, health: MachineHealth): void {
    this.db.run(
      'UPDATE machines SET online = ?, last_health = ?, last_seen_at = ?, updated_at = ? WHERE id = ?',
      toIntBool(health.status === 'ok'),
      JSON.stringify(health),
      health.checkedAt,
      nowIso(),
      id,
    );
  }

  // ---- groups ----

  private groupIdsByGroup(): Map<string, string[]> {
    const map = new Map<string, string[]>();
    for (const row of this.db.all<{ group_id: string; machine_id: string }>(
      'SELECT group_id, machine_id FROM machine_group_members',
    )) {
      const list = map.get(row.group_id) ?? [];
      list.push(row.machine_id);
      map.set(row.group_id, list);
    }
    return map;
  }

  private toGroup(row: GroupRow, memberMap: Map<string, string[]>): MachineGroup {
    const group: MachineGroup = {
      id: row.id,
      name: row.name,
      machineIds: memberMap.get(row.id) ?? [],
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    };
    if (row.description) group.description = row.description;
    if (row.color) group.color = row.color;
    return group;
  }

  listGroups(): MachineGroup[] {
    const memberMap = this.groupIdsByGroup();
    return this.db
      .all<GroupRow>('SELECT * FROM machine_groups ORDER BY name COLLATE NOCASE ASC')
      .map((row) => this.toGroup(row, memberMap));
  }

  findGroup(id: string): MachineGroup | undefined {
    const row = this.db.get<GroupRow>('SELECT * FROM machine_groups WHERE id = ?', id);
    return row ? this.toGroup(row, this.groupIdsByGroup()) : undefined;
  }

  createGroup(input: { name: string; description?: string; color?: string; machineIds?: string[] }): MachineGroup {
    const id = newId('grp');
    const ts = nowIso();
    this.db.run(
      'INSERT INTO machine_groups (id, name, description, color, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)',
      id,
      input.name,
      input.description ?? null,
      input.color ?? null,
      ts,
      ts,
    );
    for (const machineId of input.machineIds ?? []) this.addMember(id, machineId);
    return this.findGroup(id)!;
  }

  updateGroup(
    id: string,
    patch: { name?: string; description?: string; color?: string; machineIds?: string[] },
  ): MachineGroup | undefined {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.name !== undefined) {
      sets.push('name = ?');
      params.push(patch.name);
    }
    if (patch.description !== undefined) {
      sets.push('description = ?');
      params.push(patch.description);
    }
    if (patch.color !== undefined) {
      sets.push('color = ?');
      params.push(patch.color);
    }
    if (sets.length > 0) {
      sets.push('updated_at = ?');
      params.push(nowIso(), id);
      this.db.run(`UPDATE machine_groups SET ${sets.join(', ')} WHERE id = ?`, ...params);
    }
    if (patch.machineIds !== undefined) {
      this.db.run('DELETE FROM machine_group_members WHERE group_id = ?', id);
      for (const machineId of patch.machineIds) this.addMember(id, machineId);
    }
    return this.findGroup(id);
  }

  deleteGroup(id: string): boolean {
    this.db.run('DELETE FROM machine_group_members WHERE group_id = ?', id);
    return this.db.run('DELETE FROM machine_groups WHERE id = ?', id).changes > 0;
  }

  private addMember(groupId: string, machineId: string): void {
    this.db.run(
      'INSERT OR IGNORE INTO machine_group_members (group_id, machine_id) VALUES (?, ?)',
      groupId,
      machineId,
    );
  }
}
