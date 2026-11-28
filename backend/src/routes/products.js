import { Router } from 'express';
import { z } from 'zod';
import { validate } from '../middleware/validate.js';
import { listProducts, getProduct } from '../services/productService.js';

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
    status: z.enum(['active', 'draft', 'archived', 'ACTIVE', 'DRAFT', 'ARCHIVED']).optional(),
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
