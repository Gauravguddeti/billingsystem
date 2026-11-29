import { NextRequest } from 'next/server';
import { sql } from '@/lib/db';
import { getErrorMessage, jsonNoStore, requireAuthUser } from '@/lib/api-auth';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const data = await sql`
      SELECT *
      FROM businesses
      WHERE user_id = ${user.id}
      ORDER BY is_default DESC, created_at ASC
      LIMIT 1
    `;
    if (data.length > 0) {
      return jsonNoStore(data[0]);
    }
    return jsonNoStore({ name: 'My Business' });
  } catch (error) {
    console.error('GET /api/settings error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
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
      ? body.name.trim()
      : 'My Business';

    const existing = await sql`
      SELECT id
      FROM businesses
      WHERE user_id = ${user.id}
      ORDER BY is_default DESC, created_at ASC
      LIMIT 1
    `;

    let updated;
    if (existing.length > 0) {
      updated = await sql`
        UPDATE businesses SET
          name = ${cleanName},
          address = ${body.address?.trim() || ''},
          phone = ${body.phone?.trim() || ''},
          email = ${body.email?.trim() || ''},
          gstin = ${body.gstin?.trim() || ''},
          bank_name = ${body.bank_name?.trim() || ''},
          branch_name = ${body.branch_name?.trim() || ''},
          account_no = ${body.account_no?.trim() || ''},
          ifsc = ${body.ifsc?.trim() || ''},
          terms_conditions = ${body.terms_conditions?.trim() || ''},
          upi_id = ${body.upi_id?.trim() || ''},
          updated_at = NOW()
        WHERE id = ${existing[0].id} AND user_id = ${user.id}
        RETURNING *
      `;
    } else {
      updated = await sql`
        INSERT INTO businesses (
          user_id, name, address, phone, email, gstin,
          bank_name, branch_name, account_no, ifsc,
          terms_conditions, upi_id, is_default
        ) VALUES (
          ${user.id},
          ${cleanName},
          ${body.address?.trim() || ''},
          ${body.phone?.trim() || ''},
          ${body.email?.trim() || ''},
          ${body.gstin?.trim() || ''},
          ${body.bank_name?.trim() || ''},
          ${body.branch_name?.trim() || ''},
          ${body.account_no?.trim() || ''},
          ${body.ifsc?.trim() || ''},
          ${body.terms_conditions?.trim() || ''},
          ${body.upi_id?.trim() || ''},
          TRUE
        )
        RETURNING *
      `;
    }

    return jsonNoStore(updated[0]);
  } catch (error) {
    console.error('PUT /api/settings error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
