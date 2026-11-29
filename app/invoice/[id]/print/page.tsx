import { notFound } from 'next/navigation';
import { auth } from '@/lib/auth/server';
import { getOrCreateUser, runAsTenant } from '@/lib/db';
import { isUuid } from '@/lib/api-auth';
import { Business, Invoice, InvoiceItem } from '@/types';
import InvoicePrintClient from './InvoicePrintClient';

export const dynamic = 'force-dynamic';

export default async function InvoicePrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;
  if (!isUuid(id)) notFound();

  const { data: session } = await auth.getSession();
  if (!session?.user?.id) notFound();

  const user = await getOrCreateUser(
    session.user.id,
    session.user.email || '',
    session.user.name || undefined
  );

  const [invoices, items, businessArr] = await runAsTenant(user.id, (txn) => [
    txn`
      SELECT *, date::text AS date, payment_date::text AS payment_date
      FROM invoices
      WHERE id = ${id}::uuid AND user_id = ${user.id} AND COALESCE(is_deleted, false) = false
    `,
    txn`
      SELECT *
      FROM invoice_items
      WHERE invoice_id = ${id}::uuid
      ORDER BY COALESCE(sort_order, 0) ASC, created_at ASC, id ASC
    `,
    txn`
      SELECT *
      FROM businesses
      WHERE user_id = ${user.id}
      ORDER BY is_default DESC, created_at ASC
      LIMIT 1
    `,
  ]);

  if (invoices.length === 0) notFound();

  const business: Business = (businessArr[0] as unknown as Business) || {
    id: '',
    user_id: user.id,
    name: 'My Business',
  };

  return (
    <InvoicePrintClient
      invoice={{ ...(invoices[0] as unknown as Invoice) }}
      items={items as unknown as InvoiceItem[]}
      business={business}
    />
  );
}
