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
        LIMIT 1
      `
    );
    if (data.length > 0) {
      return jsonNoStore(data[0]);
    }
    return jsonNoStore({ name: 'My Business' });
  } catch (error) {
    return serverErrorJson('GET /api/settings error:', error);
  }
}

interface UpdateSettingsBody {
  name?: string;
  address?: string;
  phone?: string;
  email?: string;
  gstin?: string;
  bank_name?: string;
  branch_name?: string;
  account_no?: string;
  ifsc?: string;
  terms_conditions?: string;
  upi_id?: string;
}

export async function PUT(request: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await request.json()) as UpdateSettingsBody;
    const cleanName = typeof body.name === 'string' && body.name.trim()
      ? body.name.trim().slice(0, 200)
      : 'My Business';

    const existing = await queryAsTenant<{ id: string }>(
      user.id,
      (txn) => txn`
        SELECT id::text AS id
        FROM businesses
        WHERE user_id = ${user.id}
        ORDER BY is_default DESC, created_at ASC
        LIMIT 1
      `
    );

    const updated = existing.length > 0
      ? await queryAsTenant(
          user.id,
          (txn) => txn`
            UPDATE businesses SET
              name = ${cleanName},
              address = ${(body.address?.trim() || '').slice(0, 500)},
              phone = ${(body.phone?.trim() || '').slice(0, 30)},
              email = ${(body.email?.trim() || '').slice(0, 150)},
              gstin = ${(body.gstin?.trim() || '').slice(0, 20)},
              bank_name = ${(body.bank_name?.trim() || '').slice(0, 120)},
              branch_name = ${(body.branch_name?.trim() || '').slice(0, 120)},
              account_no = ${(body.account_no?.trim() || '').slice(0, 60)},
              ifsc = ${(body.ifsc?.trim() || '').slice(0, 30)},
              terms_conditions = ${(body.terms_conditions?.trim() || '').slice(0, 2000)},
              upi_id = ${(body.upi_id?.trim() || '').slice(0, 120)},
              updated_at = NOW()
            WHERE id = ${existing[0].id}::bigint AND user_id = ${user.id}
            RETURNING *
          `
        )
      : await queryAsTenant(
          user.id,
          (txn) => txn`
            INSERT INTO businesses (
              user_id, name, address, phone, email, gstin,
              bank_name, branch_name, account_no, ifsc,
              terms_conditions, upi_id, is_default
            ) VALUES (
              ${user.id},
              ${cleanName},
              ${(body.address?.trim() || '').slice(0, 500)},
              ${(body.phone?.trim() || '').slice(0, 30)},
              ${(body.email?.trim() || '').slice(0, 150)},
              ${(body.gstin?.trim() || '').slice(0, 20)},
              ${(body.bank_name?.trim() || '').slice(0, 120)},
              ${(body.branch_name?.trim() || '').slice(0, 120)},
              ${(body.account_no?.trim() || '').slice(0, 60)},
              ${(body.ifsc?.trim() || '').slice(0, 30)},
              ${(body.terms_conditions?.trim() || '').slice(0, 2000)},
              ${(body.upi_id?.trim() || '').slice(0, 120)},
              TRUE
            )
            RETURNING *
          `
        );

    return jsonNoStore(updated[0]);
  } catch (error) {
    return serverErrorJson('PUT /api/settings error:', error);
  }
}
