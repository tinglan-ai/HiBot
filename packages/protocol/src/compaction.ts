import { z } from "zod";

const originalEntry = z.object({ id: z.string(), text: z.string() });

/** Durable context-compaction payload. Older rows may only contain foldedCount and summary. */
export const CompactionPayload = z
  .looseObject({
    summary: z.string().min(1),
    foldedCount: z.number().int().nonnegative(),
    level: z.number().int().positive().default(1),
    coversFromSeq: z.number().int().nonnegative().default(0),
    coversToSeq: z.number().int().nonnegative().default(0),
    superseded: z.boolean().optional(),
    edited: z.boolean().optional(),
    editedAt: z.number().int().nonnegative().optional(),
    original: z.array(originalEntry).optional(),
    originalTruncated: z.boolean().optional(),
    originalRedacted: z.boolean().optional(),
  })
  .refine((payload) => payload.coversFromSeq <= payload.coversToSeq);

export type CompactionPayload = z.infer<typeof CompactionPayload>;

export const UpdateCompactionRequest = z.object({
  summary: z
    .string()
    .refine((value) => value.trim().length > 0, "summary 不能为空")
    .refine((value) => new TextEncoder().encode(value).length <= 8192, "summary 超过 8KB"),
});
export type UpdateCompactionRequest = z.infer<typeof UpdateCompactionRequest>;

export function parseCompactionPayload(raw: string): CompactionPayload | null {
  try {
    const value: unknown = JSON.parse(raw);
    return CompactionPayload.parse(value);
  } catch {
    return null;
  }
}
