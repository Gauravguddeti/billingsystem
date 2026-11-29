import { NextRequest } from 'next/server';
import { sql } from '@/lib/db';
import { getErrorMessage, jsonNoStore, requireAuthUser } from '@/lib/api-auth';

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

    const body = (await req.json()) as UpdateCategoryBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Category name required' }, 400);
    }

    const result = await sql`
      UPDATE categories SET
        name = ${cleanName},
        description = ${body.description?.trim() || ''},
        default_hsn = ${body.default_hsn?.trim() || '33074100'},
        has_mrp = ${Boolean(body.has_mrp)},
        updated_at = NOW()
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING *
    `;
    if (result.length === 0) {
      return jsonNoStore({ error: 'Category not found' }, 404);
    }
    return jsonNoStore(result[0]);
  } catch (error) {
    console.error('PUT /api/categories/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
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

    const deleted = await sql`
      DELETE FROM categories WHERE id = ${id} AND user_id = ${user.id} RETURNING id
    `;
    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Category not found' }, 404);
    }
    return jsonNoStore({ ok: true });
  } catch (error) {
    console.error('DELETE /api/categories/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
