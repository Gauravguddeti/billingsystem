import { NextRequest } from 'next/server';
import { sql } from '@/lib/db';
import { getErrorMessage, jsonNoStore, requireAuthUser } from '@/lib/api-auth';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const data = await sql`
      SELECT * FROM categories WHERE user_id = ${user.id} ORDER BY created_at ASC
    `;
    return jsonNoStore(data);
  } catch (error) {
    console.error('GET /api/categories error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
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
      const bizCheck = await sql`
        SELECT id FROM businesses WHERE id::text = ${String(body.business_id)} AND user_id = ${user.id} LIMIT 1
      `;
      if (bizCheck.length === 0) {
        return jsonNoStore({ error: 'Invalid business selected' }, 400);
      }
      businessId = String(bizCheck[0].id);
    } else {
      const defaultBiz = await sql`
        SELECT id FROM businesses WHERE user_id = ${user.id} ORDER BY is_default DESC, created_at ASC LIMIT 1
      `;
      if (defaultBiz.length > 0) {
        businessId = String(defaultBiz[0].id);
      }
    }

    const result = await sql`
      INSERT INTO categories (user_id, business_id, name, description, default_hsn, has_mrp)
      VALUES (
        ${user.id},
        ${businessId},
        ${cleanName},
        ${body.description?.trim() || ''},
        ${body.default_hsn?.trim() || '33074100'},
        ${Boolean(body.has_mrp)}
      )
      RETURNING *
    `;
    return jsonNoStore(result[0]);
  } catch (error) {
    console.error('POST /api/categories error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
