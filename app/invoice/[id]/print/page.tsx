import { notFound } from 'next/navigation';
import { auth } from '@/lib/auth/server';
import { sql, getOrCreateUser } from '@/lib/db';
import { Business, Invoice, InvoiceItem } from '@/types';
import InvoicePrintClient from './InvoicePrintClient';

export const dynamic = 'force-dynamic';

export default async function InvoicePrintPage({
  params,
}: {
  params: Promise<{ id: string }>;
}) {
  const { id } = await params;

  const { data: session } = await auth.getSession();
  if (!session) notFound();

  const user = await getOrCreateUser(
    session.user.id,
    session.user.email || '',
    session.user.name || undefined
  );

  const invoices = (await sql`
    SELECT *, date::text AS date, payment_date::text AS payment_date
    FROM invoices
    WHERE id = ${id} AND user_id = ${user.id} AND COALESCE(is_deleted, false) = false
  `) as Invoice[];
  if (invoices.length === 0) notFound();

  const items = (await sql`
    SELECT *
    FROM invoice_items
    WHERE invoice_id = ${id}
    ORDER BY COALESCE(sort_order, 0) ASC, created_at ASC, id ASC
  `) as InvoiceItem[];

  const businessArr = (await sql`
    SELECT *
    FROM businesses
    WHERE user_id = ${user.id}
    ORDER BY is_default DESC, created_at ASC
    LIMIT 1
  `) as Business[];

  const business: Business = businessArr[0] || {
    id: '',
    user_id: user.id,
    name: 'My Business',
  };

  return (
    <InvoicePrintClient
      invoice={{ ...invoices[0] }}
      items={items}
      business={business}
    />
  );
}
