import { NextRequest } from 'next/server';
import { queryAsTenant } from '@/lib/db';
import {
  getPgErrorCode,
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
        SELECT
          c.id, c.name, c.address, c.phone, c.gstin,
          COUNT(i.id) FILTER (WHERE COALESCE(i.is_deleted, false) = false)::int AS total_invoices,
          COALESCE(
            SUM(CASE WHEN COALESCE(i.type, 'invoice') = 'credit_note' THEN -i.grand_total ELSE i.grand_total END)
            FILTER (WHERE COALESCE(i.is_deleted, false) = false),
            0
          ) AS total_billed,
          COALESCE(
            SUM(GREATEST(0, i.grand_total - COALESCE(i.amount_paid, 0)))
            FILTER (
              WHERE COALESCE(i.is_deleted, false) = false
                AND COALESCE(i.type, 'invoice') != 'credit_note'
                AND COALESCE(i.payment_status, 'unpaid') != 'paid'
            ),
            0
          ) AS total_outstanding,
          MAX(i.date) FILTER (WHERE COALESCE(i.is_deleted, false) = false)::text AS last_invoice_date
        FROM customers c
        LEFT JOIN invoices i ON i.customer_name = c.name AND i.user_id = c.user_id
        WHERE c.user_id = ${user.id}
        GROUP BY c.id, c.name, c.address, c.phone, c.gstin
        ORDER BY c.name ASC
      `
    );

    return jsonNoStore(data);
  } catch (error) {
    return serverErrorJson('GET /api/customers error:', error);
  }
}

interface CreateCustomerBody {
  name?: string;
  address?: string;
  phone?: string;
  gstin?: string;
}

export async function POST(request: NextRequest) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const body = (await request.json()) as CreateCustomerBody;
    const cleanName = typeof body.name === 'string' ? body.name.trim() : '';

    if (!cleanName) {
      return jsonNoStore({ error: 'Valid customer name is required' }, 400);
    }
    if (cleanName.length > 200) {
      return jsonNoStore({ error: 'Customer name too long (max 200 chars)' }, 400);
    }

    const address = typeof body.address === 'string' ? body.address.trim().slice(0, 500) || null : null;
    const phone = typeof body.phone === 'string' ? body.phone.trim().slice(0, 30) || null : null;
    const gstin = typeof body.gstin === 'string' ? body.gstin.trim().slice(0, 20) || null : null;

    const newCustomer = await queryAsTenant(
      user.id,
      (txn) => txn`
        INSERT INTO customers (user_id, name, address, phone, gstin)
        VALUES (
          ${user.id},
          ${cleanName},
          ${address},
          ${phone},
          ${gstin}
        )
        RETURNING *
      `
    );

    return jsonNoStore(newCustomer[0]);
  } catch (error) {
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore({ error: 'Customer already exists' }, 409);
    }
    return serverErrorJson('POST /api/customers error:', error);
  }
}
