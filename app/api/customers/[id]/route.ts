import { NextRequest } from 'next/server';
import { sql } from '@/lib/db';
import {
  getErrorMessage,
  getPgErrorCode,
  jsonNoStore,
  requireAuthUser,
} from '@/lib/api-auth';

export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    const customers = await sql`
      SELECT
        c.*,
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
      WHERE c.id = ${id} AND c.user_id = ${user.id}
      GROUP BY c.id
    `;

    if (customers.length === 0) {
      return jsonNoStore({ error: 'Not found' }, 404);
    }

    const invoices = await sql`
      SELECT
        *,
        date::text AS date,
        payment_date::text AS payment_date
      FROM invoices
      WHERE user_id = ${user.id}
        AND customer_name = ${customers[0].name}
        AND COALESCE(is_deleted, false) = false
      ORDER BY
        date DESC,
        CASE
          WHEN invoice_number ~ '^INV-[0-9]+$'
          THEN substring(invoice_number from '^INV-([0-9]+)$')::bigint
          ELSE 0
        END DESC,
        created_at DESC
    `;

    return jsonNoStore({ customer: customers[0], invoices });
  } catch (error) {
    console.error('GET /api/customers/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}

interface UpdateCustomerBody {
  name?: string;
  address?: string | null;
  phone?: string | null;
  gstin?: string | null;
}

export async function PATCH(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    const existing = await sql`
      SELECT * FROM customers WHERE id = ${id} AND user_id = ${user.id} LIMIT 1
    `;
    if (existing.length === 0) {
      return jsonNoStore({ error: 'Customer not found' }, 404);
    }

    const body = (await request.json()) as UpdateCustomerBody;
    const oldName = String(existing[0].name);
    const nextName =
      body.name !== undefined ? String(body.name).trim() : oldName;

    if (!nextName) {
      return jsonNoStore({ error: 'Valid customer name is required' }, 400);
    }
    if (nextName.length > 200) {
      return jsonNoStore({ error: 'Customer name too long (max 200 chars)' }, 400);
    }

    const nextAddress =
      body.address !== undefined ? (body.address?.trim() || null) : existing[0].address;
    const nextPhone =
      body.phone !== undefined ? (body.phone?.trim() || null) : existing[0].phone;
    const nextGstin =
      body.gstin !== undefined ? (body.gstin?.trim() || null) : existing[0].gstin;

    if (nextName !== oldName) {
      // Atomically rename customer and update linked invoices so history stays intact
      const txResults = await sql.transaction((txn) => [
        txn`
          UPDATE customers
          SET
            name = ${nextName},
            address = ${nextAddress},
            phone = ${nextPhone},
            gstin = ${nextGstin},
            updated_at = NOW()
          WHERE id = ${id} AND user_id = ${user.id}
          RETURNING *
        `,
        txn`
          UPDATE invoices
          SET customer_name = ${nextName}, updated_at = NOW()
          WHERE user_id = ${user.id} AND customer_name = ${oldName}
        `,
      ]);
      return jsonNoStore(txResults[0][0]);
    }

    const updated = await sql`
      UPDATE customers
      SET
        address = ${nextAddress},
        phone = ${nextPhone},
        gstin = ${nextGstin},
        updated_at = NOW()
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING *
    `;

    return jsonNoStore(updated[0]);
  } catch (error) {
    console.error('PATCH /api/customers/[id] error:', error);
    if (getPgErrorCode(error) === '23505') {
      return jsonNoStore({ error: 'Customer name already exists' }, 409);
    }
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}

export async function DELETE(
  _request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;
    const { id } = await params;

    const deleted = await sql`
      DELETE FROM customers
      WHERE id = ${id} AND user_id = ${user.id}
      RETURNING id
    `;

    if (deleted.length === 0) {
      return jsonNoStore({ error: 'Customer not found' }, 404);
    }
    return jsonNoStore({ success: true, id: deleted[0].id });
  } catch (error) {
    console.error('DELETE /api/customers/[id] error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
