import { NextRequest } from 'next/server';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import {
  isPositiveIntId,
  jsonNoStore,
  requireAuthUser,
  serverErrorJson,
} from '@/lib/api-auth';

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

    if (!isPositiveIntId(id)) {
      return jsonNoStore({ error: 'Invalid business ID' }, 400);
    }

    const body = (await req.json()) as UpdateBusinessBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';
    if (!cleanName) {
      return jsonNoStore({ error: 'Business name required' }, 400);
    }
    if (cleanName.length > 200) {
      return jsonNoStore({ error: 'Business name too long (max 200 chars)' }, 400);
    }

    const result = await queryAsTenant(
      user.id,
      (txn) => txn`
        UPDATE businesses SET
          name = ${cleanName},
          address = ${(body.address?.trim() || '').slice(0, 500)},
          gstin = ${(body.gstin?.trim() || '').slice(0, 20)},
          phone = ${(body.phone?.trim() || '').slice(0, 30)},
          email = ${(body.email?.trim() || '').slice(0, 150)},
          bank_name = ${(body.bank_name?.trim() || '').slice(0, 120)},
          branch_name = ${(body.branch_name?.trim() || '').slice(0, 120)},
          account_no = ${(body.account_no?.trim() || '').slice(0, 60)},
          ifsc = ${(body.ifsc?.trim() || '').slice(0, 30)},
          terms_conditions = ${(body.terms_conditions?.trim() || '').slice(0, 2000)},
          upi_id = ${(body.upi_id?.trim() || '').slice(0, 120)},
          updated_at = NOW()
        WHERE id = ${id}::bigint AND user_id = ${user.id}
        RETURNING *
      `
    );
    if (result.length === 0) {
      return jsonNoStore({ error: 'Business not found' }, 404);
    }
    return jsonNoStore(result[0]);
  } catch (error) {
    return serverErrorJson('PUT /api/businesses/[id] error:', error);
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
      return jsonNoStore({ error: 'Invalid business ID' }, 400);
    }

    const existing = await queryAsTenant<{ id: string; is_default: boolean }>(
      user.id,
      (txn) => txn`
        SELECT id, is_default FROM businesses WHERE id = ${id}::bigint AND user_id = ${user.id} LIMIT 1
      `
    );
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Business not found' }, 404);
    }
    if (existing[0].is_default) {
      return jsonNoStore({ error: 'Cannot delete the default business' }, 400);
    }

    await queryAsTenant(
      user.id,
      (txn) => txn`DELETE FROM businesses WHERE id = ${id}::bigint AND user_id = ${user.id}`
    );
    return jsonNoStore({ ok: true });
  } catch (error) {
    return serverErrorJson('DELETE /api/businesses/[id] error:', error);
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

    if (!isPositiveIntId(id)) {
      return jsonNoStore({ error: 'Invalid business ID' }, 400);
    }

    const existing = await queryAsTenant(
      user.id,
      (txn) => txn`
        SELECT id FROM businesses WHERE id = ${id}::bigint AND user_id = ${user.id} LIMIT 1
      `
    );
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Business not found' }, 404);
    }

    await runAsTenant(user.id, (txn) => [
      txn`UPDATE businesses SET is_default = FALSE, updated_at = NOW() WHERE user_id = ${user.id}`,
      txn`UPDATE businesses SET is_default = TRUE, updated_at = NOW() WHERE id = ${id}::bigint AND user_id = ${user.id}`,
    ]);

    return jsonNoStore({ ok: true });
  } catch (error) {
    return serverErrorJson('PATCH /api/businesses/[id] error:', error);
  }
}
