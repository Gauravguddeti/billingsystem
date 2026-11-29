import { NextRequest } from 'next/server';
import { sql } from '@/lib/db';
import { getErrorMessage, jsonNoStore, requireAuthUser } from '@/lib/api-auth';

interface UpdateBusinessBody {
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

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    const body = (await req.json()) as UpdateBusinessBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Business name required' }, 400);
    }

    const result = await sql`
      UPDATE businesses SET
        name = ${cleanName},
        address = ${body.address?.trim() || ''},
        gstin = ${body.gstin?.trim() || ''},
        phone = ${body.phone?.trim() || ''},
        email = ${body.email?.trim() || ''},
        bank_name = ${body.bank_name?.trim() || ''},
        branch_name = ${body.branch_name?.trim() || ''},
        account_no = ${body.account_no?.trim() || ''},
        ifsc = ${body.ifsc?.trim() || ''},
        terms_conditions = ${body.terms_conditions?.trim() || ''},
        upi_id = ${body.upi_id?.trim() || ''},
        updated_at = NOW()
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING *
    `;
    if (result.length === 0) {
      return jsonNoStore({ error: 'Business not found' }, 404);
    }
    return jsonNoStore(result[0]);
  } catch (error) {
    console.error('PUT /api/businesses/[id] error:', error);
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

    const existing = await sql`
      SELECT id, is_default FROM businesses WHERE id = ${id} AND user_id = ${user.id} LIMIT 1
    `;
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Business not found' }, 404);
    }
    if (existing[0].is_default) {
      return jsonNoStore({ error: 'Cannot delete the default business' }, 400);
    }

    await sql`DELETE FROM businesses WHERE id = ${id} AND user_id = ${user.id}`;
    return jsonNoStore({ ok: true });
  } catch (error) {
    console.error('DELETE /api/businesses/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}

export async function PATCH(
  _req: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    const existing = await sql`
      SELECT id FROM businesses WHERE id = ${id} AND user_id = ${user.id} LIMIT 1
    `;
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Business not found' }, 404);
    }

    await sql.transaction((txn) => [
      txn`UPDATE businesses SET is_default = FALSE, updated_at = NOW() WHERE user_id = ${user.id}`,
      txn`UPDATE businesses SET is_default = TRUE, updated_at = NOW() WHERE id = ${id} AND user_id = ${user.id}`,
    ]);

    return jsonNoStore({ ok: true });
  } catch (error) {
    console.error('PATCH /api/businesses/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
