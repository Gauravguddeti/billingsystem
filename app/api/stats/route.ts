import { sql } from '@/lib/db';
import { getErrorMessage, jsonNoStore, requireAuthUser } from '@/lib/api-auth';

interface TopCustomerRow {
  customer_name: string;
  total: string | number;
}

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const [invStats] = await sql`
      SELECT
        COUNT(*) FILTER (WHERE COALESCE(type, 'invoice') != 'credit_note')::int AS total_invoices,
        COALESCE(
          SUM(CASE WHEN COALESCE(type, 'invoice') = 'credit_note' THEN -grand_total ELSE grand_total END),
          0
        ) AS total_revenue
      FROM invoices
      WHERE user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
    `;

    const [monthStats] = await sql`
      SELECT
        COALESCE(
          SUM(CASE WHEN COALESCE(type, 'invoice') = 'credit_note' THEN -grand_total ELSE grand_total END),
          0
        ) AS this_month_revenue
      FROM invoices
      WHERE user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
        AND date >= date_trunc('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)::date
    `;

    const [custStats] = await sql`
      SELECT COUNT(*)::int AS total_customers
      FROM customers
      WHERE user_id = ${user.id}
    `;

    const recentInvoices = await sql`
      SELECT id, invoice_number, customer_name, grand_total, type, payment_status, date::text AS date
      FROM invoices
      WHERE user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
      ORDER BY
        date DESC,
        CASE
          WHEN invoice_number ~ '^INV-[0-9]+$'
          THEN substring(invoice_number from '^INV-([0-9]+)$')::bigint
          ELSE 0
        END DESC,
        created_at DESC
      LIMIT 5
    `;

    const topCustomers = (await sql`
      SELECT
        customer_name,
        SUM(CASE WHEN COALESCE(type, 'invoice') = 'credit_note' THEN -grand_total ELSE grand_total END) AS total
      FROM invoices
      WHERE user_id = ${user.id}
        AND COALESCE(is_deleted, false) = false
        AND customer_name IS NOT NULL
      GROUP BY customer_name
      ORDER BY total DESC
      LIMIT 5
    `) as TopCustomerRow[];

    return jsonNoStore({
      totalRevenue: Number(invStats?.total_revenue || 0),
      totalInvoices: Number(invStats?.total_invoices || 0),
      thisMonthRevenue: Number(monthStats?.this_month_revenue || 0),
      totalCustomers: Number(custStats?.total_customers || 0),
      recentInvoices,
      topCustomers: topCustomers.map((tc) => [tc.customer_name, Number(tc.total)]),
    });
  } catch (error) {
    console.error('GET /api/stats error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
