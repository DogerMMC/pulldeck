import { randomBytes, randomUUID } from 'node:crypto';

/** Short, prefixed, sortable-enough ids: `dep_3f2a9c1b7d4e5f60`. */
export function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll('-', '').slice(0, 16)}`;
}

export function shortId(length = 8): string {
  return randomBytes(Math.ceil(length / 2))
    .toString('hex')
    .slice(0, length);
}

export function nowIso(): string {
  return new Date().toISOString();
}

export function slugify(name: string): string {
  return name
    .toLowerCase()
    .normalize('NFKD')
    .replaceAll(/[\u0300-\u036f]/g, '')
    .replaceAll(/[^a-z0-9]+/g, '-')
    .replaceAll(/^-+|-+$/g, '')
    .slice(0, 60) || 'app';
}

export function commitShort(sha: string | undefined, length = 8): string {
  if (!sha) return 'unknown';
  return sha.slice(0, length);
}
