import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { listProducts, getProduct, createProduct, updateProduct } from '../services/productService.js';

export const productsRouter = Router();

// ---- GET /api/products ------------------------------------------------------
// ?limit=10&after=<cursor>   next page
// ?limit=10&before=<cursor>  previous page
// ?status=active|draft|archived  &vendor=  &productType=  &search=  &sort=title|updated_at|created_at&order=asc|desc

const SORT_KEYS = { title: 'TITLE', updated_at: 'UPDATED_AT', created_at: 'CREATED_AT', id: 'ID' };

const listQuery = z
  .object({
    limit: z.coerce.number().int().min(1).max(25).default(10),
    after: z.string().min(1).optional(),
    before: z.string().min(1).optional(),
    status: z
      .string()
      .transform((s) => s.toUpperCase())
      .pipe(z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED']))
      .optional(),
    vendor: z.string().trim().min(1).max(255).optional(),
    productType: z.string().trim().min(1).max(255).optional(),
    search: z.string().trim().min(1).max(255).optional(),
    sort: z.enum(['title', 'updated_at', 'created_at', 'id']).default('id'),
    order: z.enum(['asc', 'desc']).default('asc'),
  })
  .refine((q) => !(q.after && q.before), { message: 'Use either "after" or "before", not both' });

productsRouter.get('/', validate({ query: listQuery }), async (req, res) => {
  const q = req.valid.query;
  const result = await listProducts({
    ...q,
    sortKey: SORT_KEYS[q.sort],
    reverse: q.order === 'desc',
  });
  res.json(result);
});

// ---- GET /api/products/:id --------------------------------------------------
const idParams = z.object({
  id: z.string().regex(/^(\d+|gid:\/\/shopify\/Product\/\d+)$/, 'id must be a numeric product ID or a Product GID'),
});

productsRouter.get('/:id', validate({ params: idParams }), async (req, res) => {
  res.json({ data: await getProduct(req.valid.params.id) });
});

// ---- Shared body schemas ------------------------------------------------------

// Money is sent to Shopify as a decimal string. Accept 19.99 or "19.99".
const money = z
  .union([z.string(), z.number()])
  .transform(String)
  .pipe(z.string().regex(/^\d{1,12}(\.\d{1,2})?$/, 'must be a decimal amount like "19.99"'));

const productStatus = z
  .string()
  .transform((s) => s.toUpperCase())
  .pipe(z.enum(['ACTIVE', 'DRAFT', 'ARCHIVED', 'UNLISTED']));

const locationGid = z.string().regex(/^gid:\/\/shopify\/Location\/\d+$/, 'must be a Location GID');
const quantity = z.number().int().min(0).max(1_000_000);

// ---- POST /api/products -------------------------------------------------------

const createBody = z
  .object({
    title: z.string().trim().min(1).max(255),
    description: z.string().max(65_535).optional(), // HTML allowed
    vendor: z.string().trim().max(255).optional(),
    productType: z.string().trim().max(255).optional(),
    tags: z.array(z.string().trim().min(1).max(255)).max(250).optional(),
    status: productStatus.default('DRAFT'), // draft by default: nothing goes live by accident
    options: z
      .array(
        z.object({
          name: z.string().trim().min(1).max(255),
          values: z.array(z.string().trim().min(1).max(255)).min(1).max(100),
        })
      )
      .max(3) // Shopify allows at most 3 options per product
      .optional(),
    variants: z
      .array(
        z.object({
          options: z.record(z.string(), z.string()).optional(), // { "Size": "M", "Color": "Red" }
          price: money,
          compareAtPrice: money.nullable().optional(),
          sku: z.string().trim().max(255).optional(),
          inventoryQuantity: quantity.optional(),
        })
      )
      .min(1)
      .max(100),
    locationId: locationGid.optional(),
  })
  .superRefine((body, ctx) => {
    const options = body.options ?? [];
    if (!options.length) {
      if (body.variants.length !== 1) {
        ctx.addIssue({ code: 'custom', path: ['variants'], message: 'A product without options must have exactly one variant' });
      }
      return;
    }
    // Every variant must pick one valid value for every option, and combinations must be unique.
    const seen = new Set();
    body.variants.forEach((v, i) => {
      for (const o of options) {
        const value = v.options?.[o.name];
        if (!value || !o.values.includes(value)) {
          ctx.addIssue({
            code: 'custom',
            path: ['variants', i, 'options', o.name],
            message: `must be one of: ${o.values.join(', ')}`,
          });
        }
      }
      const extra = Object.keys(v.options ?? {}).filter((k) => !options.some((o) => o.name === k));
      if (extra.length) {
        ctx.addIssue({ code: 'custom', path: ['variants', i, 'options'], message: `unknown option(s): ${extra.join(', ')}` });
      }
      const key = options.map((o) => v.options?.[o.name]).join(' / ');
      if (seen.has(key)) ctx.addIssue({ code: 'custom', path: ['variants', i], message: `duplicate variant "${key}"` });
      seen.add(key);
    });
  });

productsRouter.post('/', validate({ body: createBody }), async (req, res) => {
  const product = await createProduct(req.valid.body);
  res.status(201).location(`/api/products/${product.numericId}`).json({ data: product });
});

// ---- PUT /api/products/:id ----------------------------------------------------
// Partial update: only the fields that are sent are changed.

const variantId = z.union([
  z.number().int().positive(),
  z.string().regex(/^(\d+|gid:\/\/shopify\/ProductVariant\/\d+)$/, 'must be a numeric variant ID or a ProductVariant GID'),
]);

const updateBody = z
  .object({
    title: z.string().trim().min(1).max(255).optional(),
    description: z.string().max(65_535).optional(),
    vendor: z.string().trim().max(255).optional(),
    productType: z.string().trim().max(255).optional(),
    tags: z.array(z.string().trim().min(1).max(255)).max(250).optional(), // replaces all tags
    status: productStatus.optional(),
    variants: z
      .array(
        z
          .object({
            id: variantId,
            price: money.optional(),
            compareAtPrice: money.nullable().optional(),
            sku: z.string().trim().max(255).optional(),
            inventoryQuantity: quantity.optional(),
            // Optional compare-and-swap: only set stock if it currently equals this.
            expectedQuantity: z.number().int().min(-1_000_000).max(1_000_000).optional(),
          })
          .strict()
          .refine((v) => Object.keys(v).length > 1, { message: 'variant has nothing to update' })
          .refine((v) => v.expectedQuantity === undefined || v.inventoryQuantity !== undefined, {
            message: 'expectedQuantity requires inventoryQuantity',
            path: ['expectedQuantity'],
          })
      )
      .max(100)
      .optional(),
    locationId: locationGid.optional(),
  })
  .strict() // unknown fields are an error, not silently ignored
  .refine((b) => Object.keys(b).some((k) => k !== 'locationId'), { message: 'Request body has nothing to update' })
  .refine((b) => new Set((b.variants ?? []).map((v) => String(v.id))).size === (b.variants ?? []).length, {
    message: 'Each variant may appear only once',
    path: ['variants'],
  });

productsRouter.put('/:id', validate({ params: idParams, body: updateBody }), async (req, res) => {
  res.json({ data: await updateProduct(req.valid.params.id, req.valid.body) });
});
