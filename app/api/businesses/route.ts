import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import { jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const data = await queryAsTenant(
      user.id,
      (txn) => txn`
        SELECT *
        FROM businesses
        WHERE user_id = ${user.id}
        ORDER BY is_default DESC, created_at ASC
      `
    );
    return jsonNoStore(data);
  } catch (error) {
    return serverErrorJson('GET /api/businesses error:', error);
  }
}

interface BusinessBody {
  name?: string;
  address?: string;
  gstin?: string;
  phone?: string;
  email?: string;
  bank_name?: string;
  branch_name?: string;
  account_no?: string;
  ifsc?: string;
  terms_conditions?: string;
  upi_id?: string;
}

export async function POST(req: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await req.json()) as BusinessBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Business name required' }, 400);
    }
    if (cleanName.length > 200) {
      return jsonNoStore({ error: 'Business name too long (max 200 chars)' }, 400);
    }

    const existingCount = await queryAsTenant<{ cnt: number }>(
      user.id,
      (txn) => txn`
        SELECT COUNT(*)::int AS cnt FROM businesses WHERE user_id = ${user.id}
      `
    );
    const isFirst = Number(existingCount[0]?.cnt || 0) === 0;

    const result = await queryAsTenant(
      user.id,
      (txn) => txn`
        INSERT INTO businesses (
          user_id, name, address, gstin, phone, email,
          bank_name, branch_name, account_no, ifsc,
          terms_conditions, upi_id, is_default
        )
        VALUES (
          ${user.id},
          ${cleanName},
          ${(body.address?.trim() || '').slice(0, 500)},
          ${(body.gstin?.trim() || '').slice(0, 20)},
          ${(body.phone?.trim() || '').slice(0, 30)},
          ${(body.email?.trim() || '').slice(0, 150)},
          ${(body.bank_name?.trim() || '').slice(0, 120)},
          ${(body.branch_name?.trim() || '').slice(0, 120)},
          ${(body.account_no?.trim() || '').slice(0, 60)},
          ${(body.ifsc?.trim() || '').slice(0, 30)},
          ${(body.terms_conditions?.trim() || '').slice(0, 2000)},
          ${(body.upi_id?.trim() || '').slice(0, 120)},
          ${isFirst}
        )
        RETURNING *
      `
    );
    return jsonNoStore(result[0]);
  } catch (error) {
    return serverErrorJson('POST /api/businesses error:', error);
  }
}
