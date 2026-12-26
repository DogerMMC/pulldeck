export type RefKind = 'var' | 'secret' | 'group';

export interface ConfigRef {
  /** Raw token, e.g. `${var:DATABASE_URL}`. */
  raw: string;
  kind: RefKind;
  key: string;
}

/** `${var:KEY}` | `${secret:KEY}` | `${group:NAME}` */
export const REF_PATTERN = /\$\{(var|secret|group):([A-Za-z0-9_][A-Za-z0-9_.\-/]*)\}/g;
export const REF_KEY_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.\-/]*$/;

export function parseRefs(template: string): ConfigRef[] {
  const refs: ConfigRef[] = [];
  let match: RegExpExecArray | null;
  const re = new RegExp(REF_PATTERN.source, 'g');
  while ((match = re.exec(template)) !== null) {
    const [raw, kind, key] = match;
    if (!kind || !key) continue;
    refs.push({ raw: raw as string, kind: kind as RefKind, key });
  }
  return refs;
}

/** True when the whole string is exactly one reference (needed for group expansion). */
export function wholeRef(template: string): ConfigRef | null {
  const refs = parseRefs(template);
  if (refs.length !== 1) return null;
  const ref = refs[0]!;
  return ref.raw === template.trim() ? ref : null;
}

export function hasRefs(template: string): boolean {
  return parseRefs(template).length > 0;
}

export function collectRefKeys(values: Record<string, string>): Record<RefKind, string[]> {
  const out: Record<RefKind, string[]> = { var: [], secret: [], group: [] };
  for (const value of Object.values(values)) {
    for (const ref of parseRefs(value)) {
      if (!out[ref.kind].includes(ref.key)) out[ref.kind].push(ref.key);
    }
  }
  return out;
}

/** Replace references using a lookup; unknown keys throw so deploys fail closed. */
export function resolveTemplate(
  template: string,
  lookup: Record<RefKind, (key: string) => string | undefined>,
): string {
  let missing: string | null = null;
  const out = template.replace(REF_PATTERN, (_m, kind: RefKind, key: string) => {
    const value = lookup[kind]?.(key);
    if (value === undefined) {
      missing = `${kind}:${key}`;
      return _m;
    }
    return value;
  });
  if (missing) throw new Error(`unresolved config reference: ${missing}`);
  return out;
}

/** Mask a secret for API responses: keep 2 head chars and length hint. */
export function maskSecret(value: string): string {
  if (value.length <= 4) return '****';
  return `${value.slice(0, 2)}****${value.length > 12 ? '****' : ''}`;
}

export function isValidRefKey(key: string): boolean {
  return REF_KEY_PATTERN.test(key);
}
