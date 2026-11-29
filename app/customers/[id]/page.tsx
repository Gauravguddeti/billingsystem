'use client';

import React, { useState, useEffect, useCallback, useRef } from 'react';
import { useRouter, useParams } from 'next/navigation';
import { ArrowLeft, Printer, CheckCircle, Edit2, X, Phone, MapPin, Building2, FileText } from 'lucide-react';
import { Navbar } from '@/components/layout/Navbar';
import { TabNav } from '@/components/layout/TabNav';
import { Toast, ToastProps } from '@/components/ui/Toast';
import { Skeleton, TableRowSkeleton } from '@/components/ui/Skeleton';
import { InvoicePrint } from '@/components/invoice/InvoicePrint';
import { formatDisplayDate } from '@/lib/invoice-utils';
import { notifyDataChanged, useRealtimeSync } from '@/lib/realtime-sync';
import { useEscapeLayer, useRegisterShortcuts } from '@/hooks/useShortcuts';
import { Business, Customer, Invoice, InvoiceItem } from '@/types';

interface CustomerDetailStats extends Customer {
  total_invoices?: number;
  total_billed?: number;
  total_outstanding?: number;
  last_invoice_date?: string;
}

interface CustomerDetailPayload {
  customer: CustomerDetailStats;
  invoices: Invoice[];
  error?: string;
}

function PaymentBadge({ status }: { status?: string }) {
  const s = status || 'unpaid';
  const map: Record<string, { label: string; cls: string }> = {
    paid: { label: 'Paid', cls: 'badge badge-paid' },
    unpaid: { label: 'Unpaid', cls: 'badge badge-unpaid' },
    partial: { label: 'Partial', cls: 'badge badge-partial' },
  };
  const { label, cls } = map[s] || map.unpaid;
  return <span className={cls}>{label}</span>;
}

export default function CustomerDetailPage() {
  const router = useRouter();
  const params = useParams();
  const id = params.id as string;

  const [data, setData] = useState<CustomerDetailPayload | null>(null);
  const [loading, setLoading] = useState(true);
  const [toast, setToast] = useState<ToastProps | null>(null);
  const [printInvoice, setPrintInvoice] = useState<{ inv: Invoice; items: InvoiceItem[] } | null>(null);
  const [businessData, setBusinessData] = useState<Business | null>(null);

  const [showEdit, setShowEdit] = useState(false);
  const [editForm, setEditForm] = useState({ name: '', address: '', phone: '', gstin: '' });
  const [saving, setSaving] = useState(false);
  const hasLoadedRef = useRef(false);

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info') => {
    setToast({ message, type, onClose: () => setToast(null) });
  }, []);

  const loadCustomer = useCallback(
    async (silent = false) => {
      if (!silent && !hasLoadedRef.current) {
        setLoading(true);
      }
      try {
        const [custRes, bizRes] = await Promise.all([
          fetch(`/api/customers/${id}`, { cache: 'no-store' }),
          fetch('/api/settings', { cache: 'no-store' }),
        ]);
        const custData = (await custRes.json()) as CustomerDetailPayload;
        const bizData = (await bizRes.json()) as Business & { error?: string };
        if (!custRes.ok || custData.error) {
          if (!silent) showToast(custData.error || 'Customer not found', 'error');
          return;
        }
        setData(custData);
        if (!bizData.error) setBusinessData(bizData);
        hasLoadedRef.current = true;
      } catch {
        if (!silent) showToast('Failed to load customer', 'error');
      } finally {
        setLoading(false);
      }
    },
    [id, showToast]
  );

  useEffect(() => {
    const timer = setTimeout(() => {
      void loadCustomer(true);
    }, 0);
    return () => clearTimeout(timer);
  }, [loadCustomer]);

  useRealtimeSync(['customers', 'invoices', 'settings', 'businesses'], () => {
    void loadCustomer(true);
  });

  useEffect(() => {
    if (!printInvoice) return;
    const handleAfterPrint = () => setPrintInvoice(null);
    window.addEventListener('afterprint', handleAfterPrint);
    const printTimer = setTimeout(() => window.print(), 150);
    const fallbackTimer = setTimeout(() => setPrintInvoice(null), 60_000);
    return () => {
      clearTimeout(printTimer);
      clearTimeout(fallbackTimer);
      window.removeEventListener('afterprint', handleAfterPrint);
    };
  }, [printInvoice]);

  const handleMarkPaid = async (invId: string) => {
    try {
      const res = await fetch(`/api/invoices/${invId}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ _action: 'mark_paid' }),
      });
      if (!res.ok) throw new Error();
      showToast('Marked as paid', 'success');
      await loadCustomer(true);
      notifyDataChanged(['invoices', 'customers', 'stats']);
    } catch {
      showToast('Failed to update', 'error');
    }
  };

  const handlePrint = async (invId: string) => {
    try {
      const res = await fetch(`/api/invoices/${invId}`, { cache: 'no-store' });
      if (!res.ok) throw new Error();
      const inv = (await res.json()) as Invoice & { items?: InvoiceItem[] };
      setPrintInvoice({ inv, items: inv.items || [] });
    } catch {
      showToast('Failed to load invoice', 'error');
    }
  };

  const handleSaveEdit = async () => {
    if (saving || !editForm.name.trim()) return;
    setSaving(true);
    try {
      const res = await fetch(`/api/customers/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: editForm.name.trim(),
          address: editForm.address.trim(),
          phone: editForm.phone.trim(),
          gstin: editForm.gstin.trim(),
        }),
      });
      const resData = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(resData.error || 'Failed to update');
      showToast('Customer updated', 'success');
      setShowEdit(false);
      await loadCustomer(true);
      notifyDataChanged(['customers', 'invoices', 'stats']);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to update';
      showToast(msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  useEscapeLayer(showEdit, () => setShowEdit(false), 65);
  useEscapeLayer(Boolean(printInvoice), () => setPrintInvoice(null), 70);

  useRegisterShortcuts([
    {
      id: 'cust-detail-save',
      key: 'enter',
      ctrlOrMeta: true,
      allowInInputs: true,
      category: 'Page',
      description: 'Save customer edit modal',
      priority: 30,
      handler: () => {
        if (showEdit) void handleSaveEdit();
      },
    },
    {
      id: 'cust-detail-back',
      key: 'b',
      alt: true,
      category: 'Page',
      description: 'Back to customers list',
      priority: 20,
      handler: () => router.push('/customers'),
    },
  ]);

  const renderBody = () => {
    if (loading) {
      return (
        <div className="max-w-5xl mx-auto pb-24 md:pb-8" style={{ paddingTop: '16px' }}>
          <Skeleton className="h-5 w-32 mb-6" />
          <div
            className="rounded-xl p-6 border mb-6"
            style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg-card)' }}
          >
            <div className="flex gap-4 items-start mb-6">
              <Skeleton
                className="w-13 h-13 rounded-full flex-shrink-0"
                style={{ width: 52, height: 52 }}
              />
              <div className="flex-1 space-y-2">
                <Skeleton className="h-5 w-48" />
                <Skeleton className="h-3.5 w-32" />
                <Skeleton className="h-3.5 w-40" />
              </div>
            </div>
            <div
              className="grid grid-cols-2 md:grid-cols-5 gap-3 pt-4"
              style={{ borderTop: '1px solid var(--color-border)' }}
            >
              {[1, 2, 3, 4, 5].map((i) => (
                <div key={i} className="space-y-1">
                  <Skeleton className="h-3 w-16" />
                  <Skeleton className="h-4 w-20" />
                </div>
              ))}
            </div>
          </div>
          <div
            className="rounded-xl border overflow-hidden"
            style={{ borderColor: 'var(--color-border)', background: 'var(--color-bg-card)' }}
          >
            <div className="px-5 py-4" style={{ borderBottom: '1px solid var(--color-border)' }}>
              <Skeleton className="h-4 w-32" />
            </div>
            <table className="w-full">
              <tbody>
                {[1, 2, 3].map((i) => (
                  <TableRowSkeleton key={i} cols={5} />
                ))}
              </tbody>
            </table>
          </div>
        </div>
      );
    }

    if (!data) {
      return (
        <div className="max-w-5xl mx-auto py-16 text-center">
          <p className="text-gray-500 mb-4">Customer not found.</p>
          <button
            onClick={() => router.push('/customers')}
            className="btn-secondary px-4 py-2 text-sm"
          >
            Back to Customers
          </button>
        </div>
      );
    }

    const { customer, invoices } = data;
    const totalBilled = Number(customer.total_billed || 0);
    const totalOutstanding = Number(customer.total_outstanding || 0);
    const totalPaid = totalBilled - totalOutstanding;

    const stats: Array<{ label: string; value: string | number; highlight?: boolean }> = [
      { label: 'Total Invoices', value: customer.total_invoices || 0 },
      {
        label: 'Total Billed',
        value: `₹${totalBilled.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`,
      },
      {
        label: 'Total Paid',
        value: `₹${totalPaid.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`,
      },
      {
        label: 'Outstanding',
        value: `₹${totalOutstanding.toLocaleString('en-IN', { maximumFractionDigits: 0 })}`,
        highlight: totalOutstanding > 0,
      },
      {
        label: 'Last Invoice',
        value: customer.last_invoice_date ? formatDisplayDate(customer.last_invoice_date) : '—',
      },
    ];

    const editFields: Array<{
      label: string;
      key: 'name' | 'phone' | 'gstin' | 'address';
      placeholder: string;
    }> = [
      { label: 'Name *', key: 'name', placeholder: 'Customer name' },
      { label: 'Phone', key: 'phone', placeholder: '9876543210' },
      { label: 'GSTIN', key: 'gstin', placeholder: '27AADCB2230M1Z2' },
      { label: 'Address', key: 'address', placeholder: 'Billing address' },
    ];

    return (
      <div className="max-w-5xl mx-auto pb-24 md:pb-8 no-print">
        <button
          onClick={() => router.push('/customers')}
          className="flex items-center gap-2 text-sm font-medium transition mt-2 mb-6"
          style={{ color: 'var(--color-text-secondary)' }}
          onMouseEnter={(e) => (e.currentTarget.style.color = 'var(--color-text-primary)')}
          onMouseLeave={(e) => (e.currentTarget.style.color = 'var(--color-text-secondary)')}
        >
          <ArrowLeft className="w-4 h-4" /> Back to Customers
        </button>

        {/* Customer info card */}
        <div
          style={{
            background: 'var(--color-bg-card)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            padding: '24px',
            marginBottom: '24px',
          }}
        >
          <div className="flex flex-col md:flex-row md:items-start justify-between gap-4">
            <div className="flex items-start gap-4">
              <div
                style={{
                  width: '52px',
                  height: '52px',
                  borderRadius: '50%',
                  background: '#EEF2FF',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  fontSize: '20px',
                  fontWeight: 700,
                  color: 'var(--color-primary)',
                  flexShrink: 0,
                }}
              >
                {customer.name?.charAt(0)?.toUpperCase()}
              </div>
              <div>
                <h1
                  style={{
                    fontSize: '22px',
                    fontWeight: 700,
                    color: 'var(--color-text-primary)',
                    marginBottom: '6px',
                  }}
                >
                  {customer.name}
                </h1>
                <div className="flex flex-col gap-1">
                  {customer.phone && (
                    <div
                      className="flex items-center gap-2 text-sm"
                      style={{ color: 'var(--color-text-secondary)' }}
                    >
                      <Phone className="w-3.5 h-3.5" /> {customer.phone}
                    </div>
                  )}
                  {customer.address && (
                    <div
                      className="flex items-center gap-2 text-sm"
                      style={{ color: 'var(--color-text-secondary)' }}
                    >
                      <MapPin className="w-3.5 h-3.5" /> {customer.address}
                    </div>
                  )}
                  {customer.gstin && (
                    <div
                      className="flex items-center gap-2 text-sm font-mono"
                      style={{ color: 'var(--color-text-secondary)' }}
                    >
                      <Building2 className="w-3.5 h-3.5" /> GSTIN: {customer.gstin}
                    </div>
                  )}
                </div>
              </div>
            </div>
            <button
              onClick={() => {
                setEditForm({
                  name: customer.name,
                  address: customer.address || '',
                  phone: customer.phone || '',
                  gstin: customer.gstin || '',
                });
                setShowEdit(true);
              }}
              className="flex items-center gap-2 text-sm font-medium px-4 py-2 btn-secondary"
            >
              <Edit2 className="w-4 h-4" /> Edit
            </button>
          </div>

          <div
            className="grid grid-cols-2 md:grid-cols-5 gap-3 mt-6 pt-6"
            style={{ borderTop: '1px solid var(--color-border)' }}
          >
            {stats.map((s, i) => (
              <div key={i} className="flex flex-col gap-0.5">
                <p className="stat-label">{s.label}</p>
                <p
                  style={{
                    fontSize: '16px',
                    fontWeight: 600,
                    color: s.highlight ? 'var(--color-danger)' : 'var(--color-text-primary)',
                  }}
                >
                  {s.value}
                </p>
              </div>
            ))}
          </div>
        </div>

        {/* Invoice history */}
        <div
          style={{
            background: 'var(--color-bg-card)',
            border: '1px solid var(--color-border)',
            borderRadius: '12px',
            overflow: 'hidden',
          }}
        >
          <div
            style={{
              padding: '16px 20px',
              borderBottom: '1px solid var(--color-border)',
              display: 'flex',
              alignItems: 'center',
              gap: '8px',
            }}
          >
            <FileText className="w-4 h-4" style={{ color: 'var(--color-text-secondary)' }} />
            <p style={{ fontSize: '14px', fontWeight: 600, color: 'var(--color-text-primary)' }}>
              Invoice History
            </p>
            <span className="ml-auto text-sm" style={{ color: 'var(--color-text-muted)' }}>
              {invoices?.length || 0} invoices
            </span>
          </div>

          {!invoices || invoices.length === 0 ? (
            <div className="py-16 text-center" style={{ color: 'var(--color-text-muted)' }}>
              No invoices found for this customer.
            </div>
          ) : (
            <>
              <div className="hidden md:block overflow-x-auto">
                <table className="w-full text-left" style={{ minWidth: '600px' }}>
                  <thead>
                    <tr
                      style={{ background: '#FAFAFA', borderBottom: '1px solid var(--color-border)' }}
                    >
                      <th className="th-label px-5 py-3">Invoice #</th>
                      <th className="th-label px-5 py-3">Date</th>
                      <th className="th-label px-5 py-3 text-right">Amount</th>
                      <th className="th-label px-5 py-3">Status</th>
                      <th className="th-label px-5 py-3 text-right">Actions</th>
                    </tr>
                  </thead>
                  <tbody>
                    {invoices.map((inv) => (
                      <tr
                        key={inv.id}
                        style={{ borderBottom: '1px solid var(--color-border)' }}
                        className="hover:bg-gray-50 transition"
                      >
                        <td
                          className="px-5 py-3 text-sm font-medium"
                          style={{ color: 'var(--color-primary)' }}
                        >
                          {inv.invoice_number}
                        </td>
                        <td
                          className="px-5 py-3 text-sm"
                          style={{ color: 'var(--color-text-secondary)' }}
                        >
                          {formatDisplayDate(inv.date)}
                        </td>
                        <td
                          className="px-5 py-3 text-sm text-right font-semibold"
                          style={{ color: 'var(--color-text-primary)' }}
                        >
                          ₹{Number(inv.grand_total).toFixed(2)}
                        </td>
                        <td className="px-5 py-3">
                          <PaymentBadge status={inv.payment_status} />
                        </td>
                        <td className="px-5 py-3 text-right">
                          <div className="flex justify-end gap-1.5">
                            <button
                              onClick={() => void handlePrint(inv.id)}
                              className="p-2 rounded-lg transition"
                              style={{ color: 'var(--color-text-secondary)' }}
                              title="Print Invoice"
                            >
                              <Printer className="w-4 h-4" />
                            </button>
                            {inv.payment_status !== 'paid' && inv.type !== 'credit_note' && (
                              <button
                                onClick={() => void handleMarkPaid(inv.id)}
                                className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-bold transition"
                                style={{
                                  background: '#16A34A',
                                  color: 'white',
                                  border: '1px solid #15803D',
                                }}
                                title="Mark as Paid"
                              >
                                <CheckCircle className="w-3.5 h-3.5" /> Mark Paid
                              </button>
                            )}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                  <tfoot>
                    <tr
                      style={{
                        background: '#F9FAFB',
                        borderTop: '2px solid var(--color-border)',
                      }}
                    >
                      <td
                        colSpan={2}
                        className="px-5 py-3 text-sm font-semibold"
                        style={{ color: 'var(--color-text-primary)' }}
                      >
                        Summary
                      </td>
                      <td
                        className="px-5 py-3 text-sm text-right font-bold"
                        style={{ color: 'var(--color-text-primary)' }}
                      >
                        ₹{totalBilled.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                      </td>
                      <td
                        colSpan={2}
                        className="px-5 py-3 text-sm"
                        style={{ color: 'var(--color-text-secondary)' }}
                      >
                        Outstanding:{' '}
                        <span
                          style={{
                            color:
                              totalOutstanding > 0 ? 'var(--color-danger)' : 'var(--color-success)',
                            fontWeight: 600,
                          }}
                        >
                          ₹{totalOutstanding.toLocaleString('en-IN', { maximumFractionDigits: 0 })}
                        </span>
                      </td>
                    </tr>
                  </tfoot>
                </table>
              </div>

              <div className="md:hidden flex flex-col gap-3 p-4">
                {invoices.map((inv) => (
                  <div
                    key={inv.id}
                    className="rounded-xl p-4 border"
                    style={{ borderColor: 'var(--color-border)', background: '#FAFAFA' }}
                  >
                    <div className="flex justify-between items-start mb-2">
                      <div>
                        <p className="font-bold text-sm" style={{ color: 'var(--color-primary)' }}>
                          {inv.invoice_number}
                        </p>
                        <p className="text-xs mt-0.5" style={{ color: 'var(--color-text-muted)' }}>
                          {formatDisplayDate(inv.date)}
                        </p>
                      </div>
                      <PaymentBadge status={inv.payment_status} />
                    </div>
                    <p
                      className="text-xl font-bold mb-3"
                      style={{ color: 'var(--color-text-primary)' }}
                    >
                      ₹{Number(inv.grand_total).toFixed(2)}
                    </p>
                    <div
                      className="flex gap-2"
                      style={{ borderTop: '1px solid var(--color-border)', paddingTop: '12px' }}
                    >
                      <button
                        onClick={() => void handlePrint(inv.id)}
                        className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-lg text-sm font-medium"
                        style={{ background: '#F3F4F6', color: 'var(--color-text-secondary)' }}
                      >
                        <Printer className="w-4 h-4" /> Print
                      </button>
                      {inv.payment_status !== 'paid' && inv.type !== 'credit_note' && (
                        <button
                          onClick={() => void handleMarkPaid(inv.id)}
                          className="flex-1 flex items-center justify-center gap-1.5 py-2.5 rounded-lg text-sm font-bold"
                          style={{ background: '#16A34A', color: 'white' }}
                        >
                          <CheckCircle className="w-4 h-4" /> Mark Paid
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            </>
          )}
        </div>

        {/* Edit Modal */}
        {showEdit && (
          <div
            className="fixed inset-0 z-[200] flex items-center justify-center p-4"
            style={{ background: 'rgba(0,0,0,0.5)', backdropFilter: 'blur(4px)' }}
          >
            <div className="bg-white rounded-xl shadow-2xl p-6 w-full max-w-sm animate-fade-in">
              <div className="flex items-center justify-between mb-5">
                <h3
                  style={{ fontSize: '16px', fontWeight: 700, color: 'var(--color-text-primary)' }}
                >
                  Edit Customer
                </h3>
                <button
                  onClick={() => setShowEdit(false)}
                  className="p-1.5 rounded-lg hover:bg-gray-100 transition"
                >
                  <X className="w-4 h-4" style={{ color: 'var(--color-text-secondary)' }} />
                </button>
              </div>
              <div className="space-y-4">
                {editFields.map((f) => (
                  <div key={f.key}>
                    <label
                      className="block text-xs font-semibold mb-1"
                      style={{ color: 'var(--color-text-secondary)' }}
                    >
                      {f.label}
                    </label>
                    <input
                      type="text"
                      value={editForm[f.key]}
                      onChange={(e) => setEditForm({ ...editForm, [f.key]: e.target.value })}
                      className="w-full border rounded-lg px-3 py-2 text-sm outline-none transition"
                      style={{ borderColor: 'var(--color-border)' }}
                      placeholder={f.placeholder}
                      onFocus={(e) => (e.target.style.borderColor = 'var(--color-primary)')}
                      onBlur={(e) => (e.target.style.borderColor = 'var(--color-border)')}
                    />
                  </div>
                ))}
                <div className="flex gap-3 pt-2">
                  <button
                    onClick={() => setShowEdit(false)}
                    disabled={saving}
                    className="flex-1 btn-secondary px-4 py-2 text-sm"
                  >
                    Cancel
                  </button>
                  <button
                    onClick={() => void handleSaveEdit()}
                    disabled={!editForm.name.trim() || saving}
                    className="flex-1 btn-primary px-4 py-2 text-sm"
                  >
                    {saving ? 'Saving...' : 'Save'}
                  </button>
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    );
  };

  return (
    <>
      <Navbar />
      <TabNav />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 pt-6 pb-24 md:pb-8">
        {renderBody()}
      </main>
      {toast && <Toast {...toast} />}
      {printInvoice && (
        <InvoicePrint
          invoice={printInvoice.inv}
          items={printInvoice.items}
          business={businessData || { id: '', user_id: '', name: 'My Business' }}
          gstEnabled={!!printInvoice.inv.tax_inclusive}
        />
      )}
    </>
  );
}
