import React from 'react';
import { requirePageSession } from '@/lib/page-auth';

export const dynamic = 'force-dynamic';

export default async function CustomerDetailLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  await requirePageSession();
  return <>{children}</>;
}
