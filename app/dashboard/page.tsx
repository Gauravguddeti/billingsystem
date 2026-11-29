import React from 'react';
import { Navbar } from '@/components/layout/Navbar';
import { TabNav } from '@/components/layout/TabNav';
import { DashboardStats } from '@/components/dashboard/DashboardStats';
import { requirePageSession } from '@/lib/page-auth';

export const dynamic = 'force-dynamic';

export default async function DashboardPage() {
  await requirePageSession();

  return (
    <>
      <Navbar />
      <TabNav />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-8 pb-24 md:pb-8">
        <DashboardStats />
      </main>
    </>
  );
}
