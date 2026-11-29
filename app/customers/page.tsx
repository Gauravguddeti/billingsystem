import { Navbar } from '@/components/layout/Navbar';
import { TabNav } from '@/components/layout/TabNav';
import { CustomerList } from '@/components/customers/CustomerList';
import { requirePageSession } from '@/lib/page-auth';

export const dynamic = 'force-dynamic';

export default async function CustomersPage() {
  await requirePageSession();

  return (
    <div className="min-h-screen bg-gray-50 flex flex-col print:bg-white">
      <Navbar />
      <TabNav />
      <main className="flex-1 max-w-7xl w-full mx-auto p-4 md:p-8 print:p-0">
        <CustomerList />
      </main>
    </div>
  );
}
