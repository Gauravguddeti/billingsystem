import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import {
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
        SELECT * FROM categories WHERE user_id = ${user.id} ORDER BY created_at ASC
      `
    );
    return jsonNoStore(data);
  } catch (error) {
    return serverErrorJson('GET /api/categories error:', error);
  }
}

interface CategoryBody {
  name?: string;
  description?: string;
  default_hsn?: string;
  has_mrp?: boolean;
  business_id?: string | number | null;
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await req.json()) as CategoryBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Category name required' }, 400);
    }
    if (cleanName.length > 200) {
      return jsonNoStore({ error: 'Category name too long (max 200 chars)' }, 400);
    }

    let businessId: string | null = null;
    if (body.business_id !== undefined && body.business_id !== null && String(body.business_id).trim() !== '') {
      const rawBizId = String(body.business_id).trim();
      if (!isPositiveIntId(rawBizId)) {
        return jsonNoStore({ error: 'Invalid business ID' }, 400);
      }
      const bizCheck = await queryAsTenant<{ id: string }>(
        user.id,
        (txn) => txn`
          SELECT id::text AS id FROM businesses WHERE id = ${rawBizId}::bigint AND user_id = ${user.id} LIMIT 1
        `
      );
      if (bizCheck.length === 0) {
        return jsonNoStore({ error: 'Invalid business selected' }, 400);
      }
      businessId = String(bizCheck[0].id);
    } else {
      const defaultBiz = await queryAsTenant<{ id: string }>(
        user.id,
        (txn) => txn`
          SELECT id::text AS id FROM businesses WHERE user_id = ${user.id} ORDER BY is_default DESC, created_at ASC LIMIT 1
        `
      );
      if (defaultBiz.length > 0) {
        businessId = String(defaultBiz[0].id);
      }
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
        INSERT INTO categories (user_id, business_id, name, description, default_hsn, has_mrp)
        VALUES (
          ${user.id},
          ${businessId},
          ${cleanName},
          ${cleanDescription},
          ${cleanHsn},
          ${Boolean(body.has_mrp)}
        )
        RETURNING *
      `
    );
    return jsonNoStore(result[0]);
  } catch (error) {
    return serverErrorJson('POST /api/categories error:', error);
  }
}
