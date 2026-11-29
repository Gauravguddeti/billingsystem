import React from 'react';
import { notFound } from 'next/navigation';
import { InvoiceForm } from '@/components/invoice/InvoiceForm';
import { Navbar } from '@/components/layout/Navbar';
import { TabNav } from '@/components/layout/TabNav';
import { requirePageSession } from '@/lib/page-auth';
import { isUuid } from '@/lib/api-auth';

export const dynamic = 'force-dynamic';

export default async function EditInvoicePage({ params }: { params: Promise<{ id: string }> }) {
  const session = await requirePageSession();
  const { id } = await params;
  if (!isUuid(id)) {
    notFound();
  }

  return (
    <>
      <Navbar />
      <TabNav />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-8">
        <InvoiceForm initialInvoiceId={id} userId={session.user.id} />
      </main>
    </>
  );
}
