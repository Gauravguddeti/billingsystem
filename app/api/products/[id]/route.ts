import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import {
  getPgErrorCode,
  isPositiveIntId,
  isUuid,
  jsonNoStore,
  requireAuthUser,
  serverErrorJson,
} from '@/lib/api-auth';

interface UpdateProductBody {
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

export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid product ID' }, 400);
    }

    const existing = await queryAsTenant<{ id: string; name: string }>(
      user.id,
      (txn) => txn`
        SELECT id, name
        FROM product_rates
        WHERE id = ${id}::uuid AND user_id = ${user.id}
        LIMIT 1
      `
    );
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Product not found or unauthorized' }, 404);
    }

    const body = (await request.json()) as UpdateProductBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Product name is required' }, 400);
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

    const existingOriginalName = String(existing[0].name || '');
    const conflictCheck = await queryAsTenant<{ id: string; name: string }>(
      user.id,
      (txn) => txn`
        SELECT id, name
        FROM product_rates
        WHERE user_id = ${user.id}
          AND id != ${id}::uuid
          AND LOWER(TRIM(name)) = LOWER(${cleanName})
        LIMIT 1
      `
    );

    let targetName = cleanName;
    if (conflictCheck.length > 0) {
      if (existingOriginalName.trim().toLowerCase() !== cleanName.toLowerCase()) {
        return jsonNoStore({ error: 'Another product with this name already exists' }, 409);
      }
      const exactSameTextConflict = await queryAsTenant(
        user.id,
        (txn) => txn`
          SELECT id FROM product_rates
          WHERE user_id = ${user.id} AND id != ${id}::uuid AND name = ${cleanName}
          LIMIT 1
        `
      );
      if (exactSameTextConflict.length > 0) {
        targetName = existingOriginalName;
      }
    }

    const cleanHsn =
      typeof body.hsn === 'string' && body.hsn.trim() ? body.hsn.trim().slice(0, 20) : '33074100';
    const cleanUnit =
      typeof body.unit === 'string' && body.unit.trim() ? body.unit.trim().slice(0, 20) : null;
    const cleanDescription =
      body.description !== undefined
        ? typeof body.description === 'string' && body.description.trim()
          ? body.description.trim().slice(0, 500)
          : null
        : undefined;
    let cleanPurchaseRate: number | null | undefined = undefined;
    if (body.purchase_rate !== undefined) {
      if (body.purchase_rate === null || String(body.purchase_rate).trim() === '') {
        cleanPurchaseRate = null;
      } else {
        const parsedPurchase = Number(body.purchase_rate);
        if (!Number.isFinite(parsedPurchase) || parsedPurchase < 0 || parsedPurchase > 10_000_000) {
          return jsonNoStore({ error: 'Purchase rate must be between 0 and 10,000,000' }, 400);
        }
        cleanPurchaseRate = parsedPurchase;
      }
    }

    const updatedProduct = await queryAsTenant(
      user.id,
      (txn) => txn`
        UPDATE product_rates SET
          name = ${targetName},
          rate = ${cleanRate},
          mrp = ${cleanMrp},
          hsn = ${cleanHsn},
          unit = COALESCE(${cleanUnit}, unit, 'Pcs'),
          description = CASE WHEN ${cleanDescription !== undefined} THEN ${cleanDescription ?? null} ELSE description END,
          purchase_rate = CASE WHEN ${cleanPurchaseRate !== undefined} THEN ${cleanPurchaseRate ?? null} ELSE purchase_rate END,
          category_id = ${categoryId},
          stock_qty = ${cleanStock},
          updated_at = NOW()
        WHERE id = ${id}::uuid AND user_id = ${user.id}
        RETURNING *
      `
    );

    if (updatedProduct.length === 0) {
      return jsonNoStore({ error: 'Product not found or unauthorized' }, 404);
    }

    return jsonNoStore(updatedProduct[0]);
  } catch (error) {
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore({ error: 'Another product with this name already exists' }, 409);
    }
    return serverErrorJson('PUT /api/products/[id] error:', error);
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isUuid(id)) {
      return jsonNoStore({ error: 'Invalid product ID' }, 400);
    }

    const deleted = await queryAsTenant(
      user.id,
      (txn) => txn`
        DELETE FROM product_rates
        WHERE id = ${id}::uuid AND user_id = ${user.id}
        RETURNING id
      `
    );
    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Product not found or unauthorized' }, 404);
    }

    return jsonNoStore({ success: true, deletedId: id });
  } catch (error) {
    return serverErrorJson('DELETE /api/products/[id] error:', error);
  }
}
