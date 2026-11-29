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
    `;
    return jsonNoStore(data);
  } catch (error) {
    console.error('GET /api/businesses error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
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

    // Automatically mark the user's very first business as default
    const existingCount = await sql`
      SELECT COUNT(*)::int AS cnt FROM businesses WHERE user_id = ${user.id}
    `;
    const isFirst = Number(existingCount[0]?.cnt || 0) === 0;

    const result = await sql`
      INSERT INTO businesses (
        user_id, name, address, gstin, phone, email,
        bank_name, branch_name, account_no, ifsc,
        terms_conditions, upi_id, is_default
      )
      VALUES (
        ${user.id},
        ${cleanName},
        ${body.address?.trim() || ''},
        ${body.gstin?.trim() || ''},
        ${body.phone?.trim() || ''},
        ${body.email?.trim() || ''},
        ${body.bank_name?.trim() || ''},
        ${body.branch_name?.trim() || ''},
        ${body.account_no?.trim() || ''},
        ${body.ifsc?.trim() || ''},
        ${body.terms_conditions?.trim() || ''},
        ${body.upi_id?.trim() || ''},
        ${isFirst}
      )
      RETURNING *
    `;
    return jsonNoStore(result[0]);
  } catch (error) {
    console.error('POST /api/businesses error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
