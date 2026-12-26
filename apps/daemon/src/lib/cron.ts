/**
 * Minimal 5-field cron (minute hour day-of-month month day-of-week) with
 * `*`, lists, ranges and steps. Enough for cleanup/backup/deploy schedules
 * without pulling a dependency into the low-memory daemon.
 */
export interface CronFields {
  minute: Set<number>;
  hour: Set<number>;
  dayOfMonth: Set<number>;
  month: Set<number>;
  dayOfWeek: Set<number>;
}

const RANGES: Array<[number, number]> = [
  [0, 59],
  [0, 23],
  [1, 31],
  [1, 12],
  [0, 6],
];

function parseField(field: string, index: number): Set<number> {
  const [min, max] = RANGES[index]!;
  const values = new Set<number>();
  for (const part of field.split(',')) {
    const trimmed = part.trim();
    if (trimmed.length === 0) throw new Error(`empty cron segment in "${field}"`);
    const [rangePart, stepPart] = trimmed.split('/');
    const step = stepPart === undefined ? 1 : Number(stepPart);
    if (!Number.isInteger(step) || step < 1) throw new Error(`invalid cron step "${trimmed}"`);
    let from: number;
    let to: number;
    if (rangePart === '*') {
      from = min;
      to = max;
    } else if (rangePart!.includes('-')) {
      const [a, b] = rangePart!.split('-').map(Number);
      if (a === undefined || b === undefined || Number.isNaN(a) || Number.isNaN(b)) {
        throw new Error(`invalid cron range "${trimmed}"`);
      }
      from = a;
      to = b;
    } else {
      const value = Number(rangePart);
      if (!Number.isInteger(value)) throw new Error(`invalid cron value "${trimmed}"`);
      from = value;
      to = stepPart === undefined ? value : max;
    }
    if (from < min || to > max || from > to) {
      throw new Error(`cron value out of range "${trimmed}" (${min}-${max})`);
    }
    for (let v = from; v <= to; v += step) values.add(v);
  }
  return values;
}

export function parseCron(expression: string): CronFields {
  const parts = expression.trim().split(/\s+/);
  if (parts.length !== 5) throw new Error('cron expression must have exactly 5 fields');
  return {
    minute: parseField(parts[0]!, 0),
    hour: parseField(parts[1]!, 1),
    dayOfMonth: parseField(parts[2]!, 2),
    month: parseField(parts[3]!, 3),
    dayOfWeek: parseField(parts[4]!, 4),
  };
}

export function isValidCron(expression: string): boolean {
  try {
    parseCron(expression);
    return true;
  } catch {
    return false;
  }
}

/** Next fire time strictly after `from` (minute resolution). */
export function nextCronRun(expression: string, from: Date = new Date()): Date {
  const fields = parseCron(expression);
  const cursor = new Date(from.getTime());
  cursor.setSeconds(0, 0);
  cursor.setMinutes(cursor.getMinutes() + 1);

  const limit = 366 * 24 * 60; // search at most ~1 year of minutes
  for (let i = 0; i < limit; i += 1) {
    if (
      fields.month.has(cursor.getMonth() + 1) &&
      fields.dayOfMonth.has(cursor.getDate()) &&
      fields.dayOfWeek.has(cursor.getDay()) &&
      fields.hour.has(cursor.getHours()) &&
      fields.minute.has(cursor.getMinutes())
    ) {
      return new Date(cursor.getTime());
    }
    cursor.setMinutes(cursor.getMinutes() + 1);
  }
  throw new Error(`cron expression never fires: ${expression}`);
}
