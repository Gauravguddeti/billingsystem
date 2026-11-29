import { queryAsTenant } from '@/lib/db';
import { jsonNoStore, requireAuthUser, serverErrorJson } from '@/lib/api-auth';
import { formatInvoiceNumber } from '@/lib/invoice-utils';

export async function GET() {
  try {
    const authResult = await requireAuthUser();
    if (authResult.errorResponse) return authResult.errorResponse;
    const { user } = authResult;

    const rows = await queryAsTenant<{ max_seq: number }>(
      user.id,
      (txn) => txn`
        SELECT GREATEST(
          COALESCE((SELECT last_sequence FROM user_invoice_sequences WHERE user_id = ${user.id}), 0),
          COALESCE((
            SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
            FROM invoices
            WHERE user_id = ${user.id} AND invoice_number ~ '^INV-[0-9]+$'
          ), 0)
        )::int AS max_seq
      `
    );

    const lastSequence = Number(rows[0]?.max_seq || 0);
    return jsonNoStore({
      nextNumber: formatInvoiceNumber(lastSequence + 1),
      lastSequence,
    });
  } catch (error) {
    return serverErrorJson('Next invoice number error:', error);
  }
}
