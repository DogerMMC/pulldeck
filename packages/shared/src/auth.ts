import { z } from 'zod';
import { Id, Timestamp } from './common.js';

export const Role = z.enum(['admin', 'operator', 'viewer']);
export type Role = z.infer<typeof Role>;

export const ROLE_RULES: Record<Role, { write: boolean; deploy: boolean; admin: boolean }> = {
  viewer: { write: false, deploy: false, admin: false },
  operator: { write: true, deploy: true, admin: false },
  admin: { write: true, deploy: true, admin: true },
};

export const User = z.object({
  id: Id,
  username: z.string().min(1).max(64),
  role: Role,
  displayName: z.string().optional(),
  disabled: z.boolean().default(false),
  lastLoginAt: Timestamp.optional(),
  createdAt: Timestamp,
  updatedAt: Timestamp,
});
export type User = z.infer<typeof User>;

export const UserCreateInput = z.object({
  username: z.string().min(3).max(64),
  password: z.string().min(8).max(200),
  role: Role.default('viewer'),
  displayName: z.string().max(120).optional(),
});
export type UserCreateInput = z.infer<typeof UserCreateInput>;

export const UserUpdateInput = z.object({
  password: z.string().min(8).max(200).optional(),
  role: Role.optional(),
  displayName: z.string().max(120).optional(),
  disabled: z.boolean().optional(),
});
export type UserUpdateInput = z.infer<typeof UserUpdateInput>;

export const LoginInput = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(200),
});
export type LoginInput = z.infer<typeof LoginInput>;

export const LoginResult = z.object({
  token: z.string(),
  expiresAt: Timestamp,
  user: User,
});
export type LoginResult = z.infer<typeof LoginResult>;

/** Bearer token kinds. Desktop machine tokens and browser sessions are distinct. */
export const TokenKind = z.enum(['session', 'desktop']);
export type TokenKind = z.infer<typeof TokenKind>;

export const ApiToken = z.object({
  id: Id,
  name: z.string(),
  kind: TokenKind,
  prefix: z.string().describe('first 8 chars, safe to display'),
  scopes: z.array(z.string()).default([]),
  createdAt: Timestamp,
  lastUsedAt: Timestamp.optional(),
  expiresAt: Timestamp.optional(),
  revokedAt: Timestamp.optional(),
});
export type ApiToken = z.infer<typeof ApiToken>;

export const ApiTokenCreateInput = z.object({
  name: z.string().min(1).max(120),
  kind: TokenKind.default('desktop'),
  expiresInDays: z.number().int().min(0).max(3650).optional(),
});
export type ApiTokenCreateInput = z.infer<typeof ApiTokenCreateInput>;

export const ApiTokenCreated = z.object({
  token: z.string().describe('plaintext value, shown once'),
  record: ApiToken,
});
export type ApiTokenCreated = z.infer<typeof ApiTokenCreated>;

export const MeResponse = z.object({
  user: User,
  authType: z.enum(['session', 'desktop-token', 'bootstrap']),
  scopes: z.array(z.string()).default([]),
});
export type MeResponse = z.infer<typeof MeResponse>;
