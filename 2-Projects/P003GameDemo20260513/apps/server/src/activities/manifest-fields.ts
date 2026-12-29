import { z } from 'zod';

export function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('invalid_archive');
}

// Check cardinality before zod walks each item and allocates validation errors.
export function boundedArray<T extends z.ZodTypeAny>(item: T, max: number, min = 1) {
  return z.preprocess(
    value => Array.isArray(value) && value.length <= max ? value : undefined,
    z.array(item).min(min),
  );
}
export const text = z.string().min(1).max(4096).refine(s => !!s.trim() && !/(:\/\/|javascript:|data:)/i.test(s));
export const image = z.string().regex(/\.(png|webp)$/i);
export const audio = z.string().regex(/\.(wav|ogg)$/i);
