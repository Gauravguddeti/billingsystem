import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import {
  getPgErrorCode,
  isPositiveIntId,
  jsonNoStore,
  requireAuthUser,
  serverErrorJson,
} from '@/lib/api-auth';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const data = await queryAsTenant(
      user.id,
      (txn) => txn`
        SELECT pr.*, c.name AS category_name
        FROM product_rates pr
        LEFT JOIN categories c
          ON c.id::text = pr.category_id::text AND c.user_id = pr.user_id
        WHERE pr.user_id = ${user.id}
        ORDER BY pr.name ASC
      `
    );
    return jsonNoStore(data);
  } catch (error) {
    return serverErrorJson('GET /api/products error:', error);
  }
}

interface CreateProductBody {
  name?: string;
  rate?: number | string;
  mrp?: number | string;
  hsn?: string;
  unit?: string;
  description?: string;
  purchase_rate?: number | string | null;
  category_id?: string | number | null;
  stock_qty?: number | string | null;
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await request.json()) as CreateProductBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Valid product name is required' }, 400);
    }
    if (cleanName.length > 200) {
      return jsonNoStore({ error: 'Product name too long (max 200 chars)' }, 400);
    }

    const cleanRate = Number(body.rate ?? 0);
    const cleanMrp = Number(body.mrp ?? 0);
    if (
      !Number.isFinite(cleanRate) ||
      !Number.isFinite(cleanMrp) ||
      cleanRate < 0 ||
      cleanMrp < 0 ||
      cleanRate > 10_000_000 ||
      cleanMrp > 10_000_000
    ) {
      return jsonNoStore({ error: 'Rate and MRP must be between 0 and 10,000,000' }, 400);
    }

    let cleanStock: number | null = null;
    if (body.stock_qty !== undefined && body.stock_qty !== null && String(body.stock_qty).trim() !== '') {
      const parsedStock = Number(body.stock_qty);
      if (!Number.isFinite(parsedStock) || parsedStock < 0 || !Number.isInteger(parsedStock)) {
        return jsonNoStore({ error: 'Stock quantity must be a non-negative whole number' }, 400);
      }
      cleanStock = parsedStock;
    }

    let categoryId: string | null = null;
    if (body.category_id !== undefined && body.category_id !== null && String(body.category_id).trim() !== '') {
      const rawCatId = String(body.category_id).trim();
      if (!isPositiveIntId(rawCatId)) {
        return jsonNoStore({ error: 'Invalid category ID' }, 400);
      }
      const catCheck = await queryAsTenant<{ id: string }>(
        user.id,
        (txn) => txn`
          SELECT id::text AS id FROM categories WHERE id = ${rawCatId}::bigint AND user_id = ${user.id} LIMIT 1
        `
      );
      if (catCheck.length === 0) {
        return jsonNoStore({ error: 'Invalid category selected' }, 400);
      }
      categoryId = String(catCheck[0].id);
    }

    const dupCheck = await queryAsTenant(
      user.id,
      (txn) => txn`
        SELECT id FROM product_rates
        WHERE user_id = ${user.id} AND LOWER(TRIM(name)) = LOWER(${cleanName})
        LIMIT 1
      `
    );
    if (dupCheck.length > 0) {
      return jsonNoStore({ error: 'Product already exists' }, 409);
    }

    const cleanHsn =
      typeof body.hsn === 'string' && body.hsn.trim() ? body.hsn.trim().slice(0, 20) : '33074100';
    const cleanUnit =
      typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim().slice(0, 20) : 'Pcs';
    const cleanDescription =
      typeof body.description === 'string' && body.description.trim()
        ? body.description.trim().slice(0, 500)
        : null;
    let cleanPurchaseRate: number | null = null;
    if (
      body.purchase_rate !== undefined &&
      body.purchase_rate !== null &&
      String(body.purchase_rate).trim() !== ''
    ) {
      const parsedPurchase = Number(body.purchase_rate);
      if (!Number.isFinite(parsedPurchase) || parsedPurchase < 0 || parsedPurchase > 10_000_000) {
        return jsonNoStore({ error: 'Purchase rate must be between 0 and 10,000,000' }, 400);
      }
      cleanPurchaseRate = parsedPurchase;
    }

    const newProduct = await queryAsTenant(
      user.id,
      (txn) => txn`
        INSERT INTO product_rates (user_id, name, rate, mrp, hsn, unit, description, purchase_rate, category_id, stock_qty)
        VALUES (
          ${user.id},
          ${cleanName},
          ${cleanRate},
          ${cleanMrp},
          ${cleanHsn},
          ${cleanUnit},
          ${cleanDescription},
          ${cleanPurchaseRate},
          ${categoryId},
          ${cleanStock}
        )
        RETURNING *
      `
    );
    return jsonNoStore(newProduct[0]);
  } catch (error) {
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore({ error: 'Product already exists' }, 409);
    }
    return serverErrorJson('POST /api/products error:', error);
  }
}
