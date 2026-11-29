import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import {
  isPositiveIntId,
  jsonNoStore,
  requireAuthUser,
  serverErrorJson,
} from '@/lib/api-auth';

interface UpdateCategoryBody {
  name?: string;
  description?: string;
  default_hsn?: string;
  has_mrp?: boolean;
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isPositiveIntId(id)) {
      return jsonNoStore({ error: 'Invalid category ID' }, 400);
    }

    const body = (await req.json()) as UpdateCategoryBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Category name required' }, 400);
    }
    if (cleanName.length > 200) {
      return jsonNoStore({ error: 'Category name too long (max 200 chars)' }, 400);
    }

    const cleanDescription =
      typeof body.description === 'string' ? body.description.trim().slice(0, 500) : '';
    const cleanHsn =
      typeof body.default_hsn === 'string' && body.default_hsn.trim()
        ? body.default_hsn.trim().slice(0, 20)
        : '33074100';

    const result = await queryAsTenant(
      user.id,
      (txn) => txn`
        UPDATE categories SET
          name = ${cleanName},
          description = ${cleanDescription},
          default_hsn = ${cleanHsn},
          has_mrp = ${Boolean(body.has_mrp)},
          updated_at = NOW()
        WHERE id = ${id}::bigint AND user_id = ${user.id}
        RETURNING *
      `
    );
    if (result.length === 0) {
      return jsonNoStore({ error: 'Category not found' }, 404);
    }
    return jsonNoStore(result[0]);
  } catch (error) {
    return serverErrorJson('PUT /api/categories/[id] error:', error);
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    if (!isPositiveIntId(id)) {
      return jsonNoStore({ error: 'Invalid category ID' }, 400);
    }

    const deleted = await queryAsTenant(
      user.id,
      (txn) => txn`
        DELETE FROM categories WHERE id = ${id}::bigint AND user_id = ${user.id} RETURNING id
      `
    );
    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Category not found' }, 404);
    }
    return jsonNoStore({ ok: true });
  } catch (error) {
    return serverErrorJson('DELETE /api/categories/[id] error:', error);
  }
}
