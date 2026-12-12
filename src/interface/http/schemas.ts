import { z } from 'zod';

export const uuid = z.string().uuid();
const date = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'expected YYYY-MM-DD');
const minor = z.number().int().min(0).max(1_000_000_000_000);
const positiveMinor = minor.refine((v) => v > 0, 'must be positive');
const qty = z.number().int().min(1).max(1_000_000);

export const requisitionSchema = z.object({
  department: z.string().trim().min(1).max(80),
  justification: z.string().trim().min(5).max(1000),
  lines: z
    .array(
      z.object({
        description: z.string().trim().min(1).max(200),
        quantity: qty,
        estUnitPriceMinor: minor,
      }),
    )
    .min(1)
    .max(50),
});

export const rfqSchema = z.object({ supplierIds: z.array(uuid).min(1).max(20), dueDate: date });

export const quoteSchema = z.object({
  supplierId: uuid,
  leadTimeDays: z.number().int().min(0).max(365),
  paymentTermsDays: z.number().int().min(0).max(180),
  validUntil: date,
  notes: z.string().max(2000).default(''),
  prices: z
    .array(z.object({ requisitionLineId: uuid, unitPriceMinor: positiveMinor }))
    .min(1)
    .max(50),
});

export const createPoSchema = z.object({
  rfqId: uuid,
  supplierId: uuid,
  rationale: z.string().trim().max(1200).default(''),
});

export const decisionSchema = z.object({ comment: z.string().trim().max(1000).default('') });

export const receiptSchema = z.object({
  lines: z
    .array(z.object({ poLineId: uuid, quantity: qty }))
    .min(1)
    .max(50),
  receivedAt: z.coerce.date().optional(),
  note: z.string().max(500).default(''),
});

export const invoiceSchema = z.object({
  poId: uuid,
  invoiceNumber: z.string().trim().min(1).max(60),
  invoiceDate: date,
  lines: z
    .array(z.object({ poLineId: uuid, quantity: qty, unitPriceMinor: positiveMinor }))
    .min(1)
    .max(50),
});

export const resolveSchema = z.object({
  decision: z.enum(['approve', 'reject']),
  reason: z.string().trim().min(1).max(1000),
});

export const toleranceSchema = z.object({
  supplierId: uuid.nullable().default(null),
  pricePct: z.number().min(0).max(100),
  priceAbsMinor: minor,
  qtyPct: z.number().min(0).max(100),
});
