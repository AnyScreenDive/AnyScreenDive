export type Rec = Record<string, unknown>;

export const str = (v: unknown): string | null =>
  typeof v === "string" && v.trim() ? v.trim() : null;
export const rawStr = (v: unknown): string | null => (typeof v === "string" ? v : null);
export const num = (v: unknown): number | null =>
  typeof v === "number" && Number.isFinite(v) ? v : null;
export const rec = (v: unknown): Rec | null =>
  v && typeof v === "object" && !Array.isArray(v) ? (v as Rec) : null;
export const val = (v: unknown): string | null =>
  typeof v === "number" || typeof v === "boolean" ? String(v) : str(v);
export const omitNull = (o: Rec): Rec =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v != null));

export function mapArr<T>(raw: unknown, fn: (e: Rec, i: number) => T | null): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  for (let i = 0; i < raw.length; i++) {
    const r = rec(raw[i]);
    const item = r ? fn(r, i) : null;
    if (item !== null) out.push(item);
  }
  return out;
}

export function reuseEqualSubtree<T>(next: T, prev: T | null | undefined): T {
  if (prev == null || Object.is(next, prev)) {
    return prev != null && Object.is(next, prev) ? prev : next;
  }
  if (typeof next !== "object" || next === null || typeof prev !== "object") return next;
  if (Array.isArray(next)) {
    if (!Array.isArray(prev) || next.length !== prev.length) return next;
    let same = true;
    const out = next.map((item, i) => {
      const r = reuseEqualSubtree(item, prev[i]);
      if (r !== prev[i]) same = false;
      return r;
    });
    return (same ? prev : out) as unknown as T;
  }
  if (Array.isArray(prev)) return next;
  const a = next as Rec;
  const b = prev as Rec;
  const out: Rec = {};
  let same = true;
  for (const k of Object.keys(a)) {
    const r = reuseEqualSubtree(a[k], b[k]);
    out[k] = r;
    if (!Object.is(r, b[k])) same = false;
  }
  if (same && Object.keys(b).some((k) => !(k in a) && b[k] !== undefined)) same = false;
  return (same ? prev : out) as T;
}

export function reuseByKey<T>(
  next: T[],
  prev: readonly T[] | null | undefined,
  keyOf: (v: T) => string,
): T[] {
  if (!prev?.length) return next.length === 0 && prev ? (prev as T[]) : next;
  const map = new Map(prev.map((x) => [keyOf(x), x]));
  let same = next.length === prev.length;
  const out = next.map((item, i) => {
    const r = reuseEqualSubtree(item, map.get(keyOf(item)));
    if (r !== prev[i]) same = false;
    return r;
  });
  return same ? (prev as T[]) : out;
}

type Parser<T> = { safeParse: (v: unknown) => { success: boolean; data?: T } };

export function parseReuse<T>(s: Parser<T>, raw: unknown, prev?: T | null): T | null {
  const r = s.safeParse(raw);
  return r.success && r.data !== undefined ? reuseEqualSubtree(r.data, prev) : null;
}

export function parseListReuse<T>(
  s: Parser<T>,
  raw: unknown,
  prev: readonly T[] | null | undefined,
  key: (v: T) => string,
): T[] {
  if (!Array.isArray(raw)) return prev?.length === 0 ? (prev as T[]) : [];
  const next: T[] = [];
  for (const x of raw) {
    const r = s.safeParse(x);
    if (r.success && r.data !== undefined) next.push(r.data);
  }
  return reuseByKey(next, prev, key);
}
