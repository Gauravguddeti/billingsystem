import { runAsTenant } from '@/lib/db';
import { jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';

interface TopCustomerRow {
  customer_name: string;
  total: string | number;
}

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const [invRows, monthRows, custRows, recentInvoices, topCustomers] = await runAsTenant(
      user.id,
      (txn) => [
        txn`
          SELECT
            COUNT(*) FILTER (WHERE COALESCE(type, 'invoice') != 'credit_note')::int AS total_invoices,
            COALESCE(
              SUM(CASE WHEN COALESCE(type, 'invoice') = 'credit_note' THEN -grand_total ELSE grand_total END),
              0
            ) AS total_revenue
          FROM invoices
          WHERE user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
        `,
        txn`
          SELECT
            COALESCE(
              SUM(CASE WHEN COALESCE(type, 'invoice') = 'credit_note' THEN -grand_total ELSE grand_total END),
              0
            ) AS this_month_revenue
          FROM invoices
          WHERE user_id = ${user.id}
            AND COALESCE(is_deleted, false) = false
            AND date >= date_trunc('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)::date
        `,
        txn`
          SELECT COUNT(*)::int AS total_customers
          FROM customers
          WHERE user_id = ${user.id}
        `,
        txn`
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
        `,
        txn`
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
        `,
      ]
    );

    const invStats = invRows[0];
    const monthStats = monthRows[0];
    const custStats = custRows[0];
    const topList = topCustomers as unknown as TopCustomerRow[];

    return jsonNoStore({
      totalRevenue: Number(invStats?.total_revenue || 0),
      totalInvoices: Number(invStats?.total_invoices || 0),
      thisMonthRevenue: Number(monthStats?.this_month_revenue || 0),
      totalCustomers: Number(custStats?.total_customers || 0),
      recentInvoices,
      topCustomers: topList.map((tc) => [tc.customer_name, Number(tc.total)]),
    });
  } catch (error) {
    return serverErrorJson('GET /api/stats error:', error);
  }
}
