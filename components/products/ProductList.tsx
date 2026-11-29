'use client';

import React, { useRef, useState, useCallback, useEffect } from 'react';
import { Plus, Edit2, Trash2, GripVertical, Search } from 'lucide-react';
import { Product } from '@/types';
import { Toast, ToastProps } from '../ui/Toast';
import { notifyDataChanged, useRealtimeSync } from '@/lib/realtime-sync';
import { useEscapeLayer, useRegisterShortcuts } from '@/hooks/useShortcuts';

interface Category {
  id: string;
  name: string;
}

interface ProductFormState {
  name: string;
  rate: string;
  mrp: string;
  hsn: string;
  unit: string;
  category_id: string;
  stock_qty: string;
}

const emptyForm: ProductFormState = {
  name: '',
  rate: '',
  mrp: '',
  hsn: '',
  unit: 'Pcs',
  category_id: '',
  stock_qty: '',
};

export function ProductList() {
  const [products, setProducts] = useState<Product[]>([]);
  const [categories, setCategories] = useState<Category[]>([]);
  const [categoryFilter, setCategoryFilter] = useState<string>('all');
  const [searchQuery, setSearchQuery] = useState('');
  const [dragOverCategory, setDragOverCategory] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);

  const [showForm, setShowForm] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formData, setFormData] = useState<ProductFormState>({ ...emptyForm });

  const [actionSheetProduct, setActionSheetProduct] = useState<Product | null>(null);
  const [showMoveCategory, setShowMoveCategory] = useState(false);
  const [toast, setToast] = useState<ToastProps | null>(null);
  const [selectedIndex, setSelectedIndex] = useState(-1);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const addNameInputRef = useRef<HTMLInputElement>(null);
  const hasLoadedRef = useRef(false);

  const showToast = useCallback((message: string, type: 'success' | 'error' | 'info') => {
    setToast({ message, type, onClose: () => setToast(null) });
  }, []);

  const loadProducts = useCallback(async (silent = false) => {
    if (!silent && !hasLoadedRef.current) {
      setLoading(true);
    }
    try {
      const [pResp, cResp] = await Promise.all([
        fetch('/api/products', { cache: 'no-store' }),
        fetch('/api/categories', { cache: 'no-store' }),
      ]);
      const [pData, cData] = await Promise.all([pResp.json(), cResp.json()]);
      if (Array.isArray(pData)) setProducts(pData);
      if (Array.isArray(cData)) setCategories(cData);
      hasLoadedRef.current = true;
    } catch (err) {
      console.error('Failed to load products:', err);
      if (!silent) showToast('Failed to load products', 'error');
    } finally {
      setLoading(false);
    }
  }, [showToast]);

  useEffect(() => {
    const timer = setTimeout(() => {
      const qParam = new URLSearchParams(window.location.search).get('q');
      if (qParam) setSearchQuery(qParam);
      void loadProducts(true);
    }, 0);
    return () => clearTimeout(timer);
  }, [loadProducts]);

  useRealtimeSync(['products', 'categories'], () => {
    void loadProducts(true);
  });

  const handleSave = async (e?: React.FormEvent) => {
    if (e) e.preventDefault();
    if (saving) return;

    const cleanName = formData.name.trim();
    if (!cleanName) {
      showToast('Product name is required', 'error');
      return;
    }

    const cleanRate = formData.rate === '' ? 0 : Number(formData.rate);
    const cleanMrp = formData.mrp === '' ? 0 : Number(formData.mrp);
    if (!Number.isFinite(cleanRate) || cleanRate < 0 || !Number.isFinite(cleanMrp) || cleanMrp < 0) {
      showToast('Please enter valid non-negative prices', 'error');
      return;
    }

    let cleanStock: number | null = null;
    if (formData.stock_qty.trim() !== '') {
      const parsedStock = Number(formData.stock_qty);
      if (!Number.isFinite(parsedStock) || parsedStock < 0 || !Number.isInteger(parsedStock)) {
        showToast('Stock quantity must be a whole non-negative number', 'error');
        return;
      }
      cleanStock = parsedStock;
    }

    const payload = {
      name: cleanName,
      rate: cleanRate,
      mrp: cleanMrp,
      hsn: formData.hsn.trim(),
      unit: formData.unit.trim() || 'Pcs',
      category_id: formData.category_id || null,
      stock_qty: cleanStock,
    };

    const url = editingId ? `/api/products/${editingId}` : '/api/products';
    const method = editingId ? 'PUT' : 'POST';

    setSaving(true);
    try {
      const res = await fetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const data = (await res.json().catch(() => ({}))) as Product & { error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to save product', 'error');
        return;
      }

      // Immediately update local state from confirmed DB row, then sync silently
      if (editingId) {
        const catName =
          categories.find((c) => String(c.id) === String(data.category_id))?.name || undefined;
        setProducts((prev) =>
          prev.map((item) => (item.id === editingId ? { ...data, category_name: catName } : item))
        );
      } else {
        setProducts((prev) =>
          [...prev, data].sort((a, b) => a.name.localeCompare(b.name))
        );
      }

      setShowForm(false);
      setEditingId(null);
      await loadProducts(true);
      notifyDataChanged(['products']);
      showToast(editingId ? 'Product updated' : 'Product added', 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to save product';
      showToast(msg, 'error');
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string, name: string) => {
    if (!confirm(`Delete product "${name}"?`)) return;
    try {
      const res = await fetch(`/api/products/${id}`, { method: 'DELETE' });
      const data = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to delete product', 'error');
        return;
      }
      setProducts((prev) => prev.filter((p) => p.id !== id));
      await loadProducts(true);
      notifyDataChanged(['products']);
      showToast('Product deleted', 'info');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to delete product';
      showToast(msg, 'error');
    }
  };

  const updateProductCategory = async (product: Product, targetCategoryId: string | null) => {
    try {
      const res = await fetch(`/api/products/${product.id}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          name: product.name,
          rate: Number(product.rate) || 0,
          mrp: Number(product.mrp) || 0,
          hsn: product.hsn || '',
          stock_qty: product.stock_qty ?? null,
          category_id: targetCategoryId,
        }),
      });
      const data = (await res.json().catch(() => ({}))) as Product & { error?: string };
      if (!res.ok) {
        showToast(data.error || 'Failed to move product', 'error');
        return;
      }
      await loadProducts(true);
      notifyDataChanged(['products']);
      showToast('Category updated', 'success');
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to move product';
      showToast(msg, 'error');
    }
  };

  const filteredProducts = products.filter((p) => {
    const matchesCat = categoryFilter === 'all' || String(p.category_id || '') === String(categoryFilter);
    const matchesSearch =
      p.name.toLowerCase().includes(searchQuery.toLowerCase()) ||
      Boolean(p.hsn && p.hsn.includes(searchQuery));
    return matchesCat && matchesSearch;
  });

  const handleDragStart = (e: React.DragEvent, product: Product) => {
    e.dataTransfer.setData('application/json', JSON.stringify(product));
    e.dataTransfer.effectAllowed = 'copy';
  };

  const handleCategoryDrop = async (e: React.DragEvent, targetCategoryId: string | null) => {
    e.preventDefault();
    setDragOverCategory(null);
    const data = e.dataTransfer.getData('application/json');
    if (data) {
      try {
        const product = JSON.parse(data) as Product;
        if (product && product.id && String(product.category_id || '') !== String(targetCategoryId || '')) {
          await updateProductCategory(product, targetCategoryId);
        }
      } catch (err) {
        console.error('Drop parse error', err);
      }
    }
  };

  const startEditingProduct = (p: Product) => {
    setEditingId(p.id);
    setFormData({
      name: p.name || '',
      rate: p.rate != null ? String(p.rate) : '',
      mrp: p.mrp != null ? String(p.mrp) : '',
      hsn: p.hsn || '',
      unit: p.unit || 'Pcs',
      category_id: p.category_id ? String(p.category_id) : '',
      stock_qty: p.stock_qty != null ? String(p.stock_qty) : '',
    });
    setShowForm(false);
  };

  useEscapeLayer(
    Boolean(showForm || editingId || actionSheetProduct),
    () => {
      if (showMoveCategory) {
        setShowMoveCategory(false);
      } else if (actionSheetProduct) {
        setActionSheetProduct(null);
      } else if (editingId) {
        setEditingId(null);
      } else if (showForm) {
        setShowForm(false);
      }
    },
    65
  );

  useRegisterShortcuts([
    {
      id: 'products-search',
      key: '/',
      category: 'Page',
      description: 'Focus product search',
      priority: 20,
      handler: () => searchInputRef.current?.focus(),
    },
    {
      id: 'products-new',
      key: 'n',
      alt: true,
      allowInInputs: true,
      category: 'Page',
      description: 'Add a new product',
      priority: 30,
      handler: () => {
        setShowForm(true);
        setEditingId(null);
        setFormData({
          ...emptyForm,
          category_id: categoryFilter !== 'all' ? categoryFilter : '',
        });
        setTimeout(() => addNameInputRef.current?.focus(), 0);
      },
    },
    {
      id: 'products-save',
      key: 's',
      ctrlOrMeta: true,
      allowInInputs: true,
      category: 'Page',
      description: 'Save open product form',
      priority: 35,
      handler: () => {
        if (showForm || editingId) void handleSave();
      },
    },
    {
      id: 'products-ctrl-enter',
      key: 'enter',
      ctrlOrMeta: true,
      allowInInputs: true,
      category: 'Page',
      description: 'Save open product form',
      priority: 35,
      handler: () => {
        if (showForm || editingId) void handleSave();
      },
    },
    {
      id: 'products-nav-down',
      key: 'ArrowDown',
      category: 'Page',
      description: 'Highlight next product row',
      priority: 15,
      handler: () => {
        if (filteredProducts.length === 0) return;
        setSelectedIndex((i) => Math.min(i + 1, filteredProducts.length - 1));
      },
    },
    {
      id: 'products-nav-up',
      key: 'ArrowUp',
      category: 'Page',
      description: 'Highlight previous product row',
      priority: 15,
      handler: () => {
        if (filteredProducts.length === 0) return;
        setSelectedIndex((i) => Math.max(i - 1, 0));
      },
    },
    {
      id: 'products-edit-selected',
      key: 'enter',
      category: 'Page',
      description: 'Edit highlighted product row',
      priority: 15,
      handler: () => {
        if (!showForm && !editingId && selectedIndex >= 0 && filteredProducts[selectedIndex]) {
          startEditingProduct(filteredProducts[selectedIndex]);
        }
      },
    },
  ]);

  if (loading) {
    return (
      <div className="flex justify-center py-20">
        <div className="w-10 h-10 border-4 border-indigo-500 border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  const inputCls =
    'w-full px-4 py-2 border rounded-lg outline-none transition text-gray-900 min-h-[44px]';

  return (
    <div className="bg-white rounded-xl shadow-lg p-6 md:p-8">
      {/* Header */}
      <div className="flex flex-col md:flex-row justify-between items-start md:items-center mb-6 gap-4 border-b pb-4">
        <h2 style={{ fontSize: '22px', fontWeight: 700, color: 'var(--color-text-primary)' }}>
          Product List
        </h2>

        <div className="flex flex-col sm:flex-row gap-3 w-full md:w-auto">
          <div className="relative flex-1 sm:w-64">
            <Search className="w-4 h-4 absolute left-3 top-1/2 -translate-y-1/2 text-gray-400" />
            <input
              ref={searchInputRef}
              type="text"
              placeholder="Search products or HSN... (/)"
              value={searchQuery}
              onChange={(e) => {
                setSearchQuery(e.target.value);
                setSelectedIndex(0);
              }}
              onKeyDown={(e) => {
                if (e.key === 'Escape') {
                  setSearchQuery('');
                  e.currentTarget.blur();
                } else if (e.key === 'ArrowDown' && filteredProducts.length > 0) {
                  e.preventDefault();
                  setSelectedIndex((i) => Math.min(i + 1, filteredProducts.length - 1));
                } else if (e.key === 'ArrowUp' && filteredProducts.length > 0) {
                  e.preventDefault();
                  setSelectedIndex((i) => Math.max(i - 1, 0));
                } else if (e.key === 'Enter' && selectedIndex >= 0 && filteredProducts[selectedIndex]) {
                  e.preventDefault();
                  startEditingProduct(filteredProducts[selectedIndex]);
                }
              }}
              className="w-full pl-9 pr-4 py-2 border rounded-lg outline-none transition text-gray-900"
              style={{ borderColor: 'var(--color-border)' }}
              onFocus={(e) => (e.target.style.borderColor = 'var(--color-primary)')}
              onBlur={(e) => (e.target.style.borderColor = 'var(--color-border)')}
            />
          </div>
          <button
            onClick={() => {
              setShowForm(true);
              setEditingId(null);
              setFormData({
                ...emptyForm,
                category_id: categoryFilter !== 'all' ? categoryFilter : '',
              });
              setTimeout(() => addNameInputRef.current?.focus(), 0);
            }}
            className="btn-primary flex items-center gap-2 whitespace-nowrap px-5 py-2"
          >
            <Plus className="w-4 h-4 md:w-5 md:h-5" /> Add Product
          </button>
        </div>
      </div>

      {/* Categories Tab */}
      <div className="flex gap-2 mb-6 flex-wrap">
        <button
          onClick={() => setCategoryFilter('all')}
          onDragOver={(e) => {
            e.preventDefault();
            setDragOverCategory('all');
          }}
          onDragLeave={() => setDragOverCategory(null)}
          onDrop={(e) => void handleCategoryDrop(e, null)}
          className={`px-4 py-2 rounded-lg font-semibold transition text-sm ${categoryFilter === 'all' ? 'btn-primary' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'} ${dragOverCategory === 'all' ? 'ring-2 ring-offset-1 scale-105' : ''}`}
        >
          All ({products.length})
        </button>
        {categories.map((cat) => (
          <button
            key={cat.id}
            onClick={() => setCategoryFilter(cat.id)}
            onDragOver={(e) => {
              e.preventDefault();
              setDragOverCategory(cat.id);
            }}
            onDragLeave={() => setDragOverCategory(null)}
            onDrop={(e) => void handleCategoryDrop(e, cat.id)}
            className={`px-4 py-2 rounded-lg font-semibold transition text-sm ${String(categoryFilter) === String(cat.id) ? 'btn-primary' : 'bg-gray-100 text-gray-600 hover:bg-gray-200'} ${dragOverCategory === cat.id ? 'ring-2 ring-offset-1 scale-105' : ''}`}
          >
            {cat.name} ({products.filter((p) => String(p.category_id || '') === String(cat.id)).length})
          </button>
        ))}
      </div>

      {/* Add Form Inline (Top) */}
      {showForm && !editingId && (
        <div
          className="mb-6 p-4 md:p-6 rounded-xl border"
          style={{ background: 'var(--color-bg-card)', borderColor: 'var(--color-border)' }}
        >
          <h3 className="font-bold mb-4 text-lg text-gray-800">Add New Product</h3>
          <div className="flex flex-col md:grid md:grid-cols-2 lg:grid-cols-5 gap-4 mb-4">
            <div className="lg:col-span-2">
              <label className="block text-xs font-semibold text-gray-500 mb-1">Product Name</label>
              <input
                ref={addNameInputRef}
                type="text"
                placeholder="e.g. Amba Lonche"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                className={`${inputCls} min-h-[44px]`}
              />
            </div>
            <div className="grid grid-cols-2 md:contents gap-4">
              <div>
                <label className="block text-xs font-semibold text-gray-500 mb-1">Selling Price</label>
                <input
                  type="number"
                  placeholder="Rate"
                  value={formData.rate}
                  onChange={(e) => setFormData({ ...formData, rate: e.target.value })}
                  className={`${inputCls} min-h-[44px]`}
                  step="0.01"
                />
              </div>
              <div>
                <label className="block text-xs font-semibold text-gray-500 mb-1">MRP</label>
                <input
                  type="number"
                  placeholder="MRP"
                  value={formData.mrp}
                  onChange={(e) => setFormData({ ...formData, mrp: e.target.value })}
                  className={`${inputCls} min-h-[44px]`}
                  step="0.01"
                />
              </div>
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">HSN Code</label>
              <input
                type="text"
                placeholder="33074100"
                value={formData.hsn}
                onChange={(e) => setFormData({ ...formData, hsn: e.target.value })}
                className={`${inputCls} min-h-[44px]`}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Bill Category</label>
              <select
                value={formData.category_id}
                onChange={(e) => setFormData({ ...formData, category_id: e.target.value })}
                className={`${inputCls} min-h-[44px]`}
              >
                <option value="">— No Category —</option>
                {categories.map((cat) => (
                  <option key={cat.id} value={cat.id}>
                    {cat.name}
                  </option>
                ))}
              </select>
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Stock Qty</label>
              <input
                type="number"
                placeholder="Optional"
                value={formData.stock_qty}
                onChange={(e) => setFormData({ ...formData, stock_qty: e.target.value })}
                className={`${inputCls} min-h-[44px]`}
              />
            </div>
            <div>
              <label className="block text-xs font-semibold text-gray-500 mb-1">Unit</label>
              <select
                value={formData.unit}
                onChange={(e) => setFormData({ ...formData, unit: e.target.value })}
                className={`${inputCls} min-h-[44px]`}
              >
                <option value="Pcs">Pcs</option>
                <option value="Dozen">Dozen</option>
                <option value="Kg">Kg</option>
                <option value="Ltr">Ltr</option>
                <option value="Box">Box</option>
                <option value="Pack">Pack</option>
              </select>
            </div>
          </div>
          <div className="flex flex-col md:flex-row gap-3 mt-4">
            <button
              onClick={() => void handleSave()}
              disabled={!formData.name.trim() || saving}
              className="btn-primary flex-1 md:flex-none px-6 min-h-[44px] disabled:opacity-50"
            >
              {saving ? 'Saving...' : 'Save'}
            </button>
            <button
              onClick={() => setShowForm(false)}
              disabled={saving}
              className="btn-secondary flex-1 md:flex-none px-6 min-h-[44px]"
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Product List View */}
      {filteredProducts.length === 0 ? (
        <p className="text-center py-16 text-gray-500 text-lg border-2 border-dashed border-gray-200 rounded-xl">
          {searchQuery ? 'No products matched your search' : 'No products found'}
        </p>
      ) : (
        <>
          {/* Desktop Table */}
          <div className="hidden md:block overflow-x-auto border-2 border-gray-200 rounded-xl">
            <table className="w-full min-w-[700px] text-left border-collapse">
              <thead className="bg-gray-50 border-b-2 border-gray-200 text-sm font-bold text-gray-700">
                <tr>
                  <th className="px-4 py-3 w-10"></th>
                  <th className="px-4 py-3">Product Name</th>
                  <th className="px-4 py-3">HSN</th>
                  <th className="px-4 py-3">Category</th>
                  <th className="px-4 py-3 text-right">MRP (₹)</th>
                  <th className="px-4 py-3 text-right">Rate (₹)</th>
                  <th className="px-4 py-3 text-center">Stock</th>
                  <th className="px-4 py-3 text-center w-24">Actions</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-gray-200">
                {filteredProducts.map((p, rowIdx) => {
                  const isEditing = editingId === p.id;
                  const isSelected = rowIdx === selectedIndex;
                  const catName =
                    categories.find((c) => String(c.id) === String(p.category_id))?.name || '—';

                  if (isEditing) {
                    return (
                      <tr key={p.id} className="bg-purple-50">
                        <td colSpan={8} className="px-4 py-4 border-2 border-purple-200 shadow-sm">
                          <div className="flex flex-col md:flex-row gap-3 items-center">
                            <input
                              type="text"
                              value={formData.name}
                              onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                              className={inputCls}
                              placeholder="Name"
                            />
                            <input
                              type="text"
                              value={formData.hsn}
                              onChange={(e) => setFormData({ ...formData, hsn: e.target.value })}
                              className={`${inputCls} w-24`}
                              placeholder="HSN"
                            />
                            <select
                              value={formData.category_id}
                              onChange={(e) =>
                                setFormData({ ...formData, category_id: e.target.value })
                              }
                              className={inputCls}
                            >
                              <option value="">— Category —</option>
                              {categories.map((cat) => (
                                <option key={cat.id} value={cat.id}>
                                  {cat.name}
                                </option>
                              ))}
                            </select>
                            <input
                              type="number"
                              step="0.01"
                              value={formData.mrp}
                              onChange={(e) => setFormData({ ...formData, mrp: e.target.value })}
                              className={`${inputCls} w-20 text-right`}
                              placeholder="MRP"
                            />
                            <input
                              type="number"
                              step="0.01"
                              value={formData.rate}
                              onChange={(e) => setFormData({ ...formData, rate: e.target.value })}
                              className={`${inputCls} w-20 text-right`}
                              placeholder="Rate"
                            />
                            <select
                              value={formData.unit}
                              onChange={(e) => setFormData({ ...formData, unit: e.target.value })}
                              className={`${inputCls} w-24`}
                            >
                              <option value="Pcs">Pcs</option>
                              <option value="Dozen">Dozen</option>
                              <option value="Kg">Kg</option>
                              <option value="Ltr">Ltr</option>
                              <option value="Box">Box</option>
                              <option value="Pack">Pack</option>
                            </select>
                            <input
                              type="number"
                              value={formData.stock_qty}
                              onChange={(e) =>
                                setFormData({ ...formData, stock_qty: e.target.value })
                              }
                              className={`${inputCls} w-16 text-center`}
                              placeholder="Qty"
                            />
                            <div className="flex gap-2">
                              <button
                                onClick={() => void handleSave()}
                                disabled={saving || !formData.name.trim()}
                                className="bg-purple-600 text-white px-3 py-2 rounded-lg hover:bg-purple-700 font-semibold text-sm disabled:opacity-50"
                              >
                                {saving ? 'Saving...' : 'Save'}
                              </button>
                              <button
                                onClick={() => setEditingId(null)}
                                disabled={saving}
                                className="bg-gray-300 text-gray-800 px-3 py-2 rounded-lg hover:bg-gray-400 font-semibold text-sm"
                              >
                                Cancel
                              </button>
                            </div>
                          </div>
                        </td>
                      </tr>
                    );
                  }

                  return (
                    <tr
                      key={p.id}
                      onClick={() => setSelectedIndex(rowIdx)}
                      className={`hover:bg-gray-50 transition cursor-move group ${isSelected ? 'bg-indigo-50/70 ring-1 ring-inset ring-indigo-300' : ''}`}
                      draggable={true}
                      onDragStart={(e) => handleDragStart(e, p)}
                      title="Drag this product into the invoice table or press Enter to edit"
                    >
                      <td className="px-4 py-3 text-gray-400 group-hover:text-purple-500">
                        <GripVertical className="w-5 h-5" />
                      </td>
                      <td className="px-4 py-3 font-semibold text-gray-800">
                        <span>{p.name}</span>
                        {p.unit && p.unit !== 'Pcs' && (
                          <span className="ml-2 text-xs font-medium px-1.5 py-0.5 rounded bg-gray-100 text-gray-600">
                            {p.unit}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-gray-500 font-mono text-sm">{p.hsn || '—'}</td>
                      <td className="px-4 py-3 text-sm text-gray-600">
                        {catName !== '—' && (
                          <span className="bg-gray-100 px-2 py-1 rounded-md border">{catName}</span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right text-gray-500 line-through decoration-red-300">
                        {p.mrp ? `₹${p.mrp}` : '—'}
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-purple-600">₹{p.rate}</td>
                      <td className="px-4 py-3 text-center">
                        {p.stock_qty == null ? (
                          <span className="text-gray-400 text-xs">—</span>
                        ) : (
                          <span
                            className={`${Number(p.stock_qty) < 10 ? 'text-red-600 font-bold' : 'text-gray-700'} text-sm`}
                          >
                            {Number(p.stock_qty) < 10 ? '⚠ ' : ''}
                            {p.stock_qty}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex justify-center gap-2 opacity-0 group-hover:opacity-100 transition-opacity">
                          <button
                            onClick={() => startEditingProduct(p)}
                            className="text-blue-600 hover:bg-blue-100 p-1.5 rounded transition"
                          >
                            <Edit2 className="w-4 h-4" />
                          </button>
                          <button
                            onClick={() => void handleDelete(p.id, p.name)}
                            className="text-red-600 hover:bg-red-100 p-1.5 rounded transition"
                          >
                            <Trash2 className="w-4 h-4" />
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>

          {/* Mobile Card List */}
          <div className="md:hidden flex flex-col gap-3 pb-8">
            {filteredProducts.map((p) => {
              const catName =
                categories.find((c) => String(c.id) === String(p.category_id))?.name || '—';
              const isEditing = editingId === p.id;

              if (isEditing) {
                return (
                  <div
                    key={p.id}
                    className="p-4 rounded-xl border-2 flex flex-col gap-3"
                    style={{ background: '#EEF2FF', borderColor: 'var(--color-primary)' }}
                  >
                    <input
                      type="text"
                      value={formData.name}
                      onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                      className={`${inputCls} min-h-[44px]`}
                      placeholder="Name"
                    />
                    <div className="grid grid-cols-2 gap-3">
                      <input
                        type="text"
                        value={formData.hsn}
                        onChange={(e) => setFormData({ ...formData, hsn: e.target.value })}
                        className={`${inputCls} min-h-[44px]`}
                        placeholder="HSN"
                      />
                      <select
                        value={formData.category_id}
                        onChange={(e) => setFormData({ ...formData, category_id: e.target.value })}
                        className={`${inputCls} min-h-[44px]`}
                      >
                        <option value="">— Category —</option>
                        {categories.map((cat) => (
                          <option key={cat.id} value={cat.id}>
                            {cat.name}
                          </option>
                        ))}
                      </select>
                    </div>
                    <div className="grid grid-cols-3 gap-3">
                      <input
                        type="number"
                        step="0.01"
                        value={formData.mrp}
                        onChange={(e) => setFormData({ ...formData, mrp: e.target.value })}
                        className={`${inputCls} min-h-[44px]`}
                        placeholder="MRP"
                      />
                      <input
                        type="number"
                        step="0.01"
                        value={formData.rate}
                        onChange={(e) => setFormData({ ...formData, rate: e.target.value })}
                        className={`${inputCls} min-h-[44px]`}
                        placeholder="Rate"
                      />
                      <input
                        type="number"
                        value={formData.stock_qty}
                        onChange={(e) => setFormData({ ...formData, stock_qty: e.target.value })}
                        className={`${inputCls} min-h-[44px]`}
                        placeholder="Stock"
                      />
                    </div>
                    <div className="flex gap-2 mt-2">
                      <button
                        onClick={() => void handleSave()}
                        disabled={saving || !formData.name.trim()}
                        className="btn-primary flex-1 p-3 text-lg disabled:opacity-50"
                      >
                        {saving ? 'Saving...' : 'Save'}
                      </button>
                      <button
                        onClick={() => setEditingId(null)}
                        disabled={saving}
                        className="btn-secondary flex-1 p-3 text-lg"
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                );
              }

              return (
                <div
                  key={p.id}
                  onClick={() => setActionSheetProduct(p)}
                  className="bg-white border border-gray-200 rounded-xl p-4 shadow-sm active:bg-gray-50 transition"
                >
                  <div className="flex justify-between items-start mb-2">
                    <div className="font-bold text-gray-800 text-lg flex-1 pr-2">{p.name}</div>
                    <div className="text-right">
                      <div className="text-xl font-bold text-indigo-700">₹{p.rate}</div>
                      {p.mrp ? (
                        <div className="text-xs text-gray-400 line-through">₹{p.mrp}</div>
                      ) : null}
                    </div>
                  </div>
                  <div className="flex justify-between items-center text-sm text-gray-500">
                    <span className="bg-gray-100 px-2 py-1 rounded-md text-xs font-semibold">
                      {catName}
                    </span>
                    <span className="font-mono text-xs">HSN: {p.hsn || '—'}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </>
      )}

      {/* Mobile Action Sheet */}
      {actionSheetProduct && !showMoveCategory && (
        <div className="md:hidden fixed inset-0 z-[100] flex flex-col justify-end">
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            onClick={() => setActionSheetProduct(null)}
          />
          <div className="bg-white rounded-t-3xl p-6 relative z-10 pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-2xl animate-in slide-in-from-bottom duration-300">
            <div className="w-12 h-1.5 bg-gray-300 rounded-full mx-auto mb-4"></div>
            <h3 className="text-xl font-bold mb-2 text-gray-800 text-center leading-tight">
              {actionSheetProduct.name}
            </h3>
            <p className="text-center text-gray-500 mb-6 font-medium">
              ₹{actionSheetProduct.rate} •{' '}
              {categories.find((c) => String(c.id) === String(actionSheetProduct.category_id))
                ?.name || 'Uncategorized'}
            </p>

            <div className="flex flex-col gap-3">
              <button
                onClick={() => {
                  startEditingProduct(actionSheetProduct);
                  setActionSheetProduct(null);
                }}
                className="w-full bg-blue-50 text-blue-700 p-4 rounded-xl font-bold text-lg flex items-center justify-center gap-3 active:bg-blue-100"
              >
                <Edit2 className="w-5 h-5" /> Edit Product
              </button>

              <button
                onClick={() => setShowMoveCategory(true)}
                className="w-full bg-purple-50 text-purple-700 p-4 rounded-xl font-bold text-lg flex items-center justify-center gap-3 active:bg-purple-100"
              >
                <GripVertical className="w-5 h-5" /> Move to Category
              </button>

              <button
                onClick={() => {
                  void handleDelete(actionSheetProduct.id, actionSheetProduct.name);
                  setActionSheetProduct(null);
                }}
                className="w-full bg-red-50 text-red-700 p-4 rounded-xl font-bold text-lg flex items-center justify-center gap-3 active:bg-red-100"
              >
                <Trash2 className="w-5 h-5" /> Delete Product
              </button>

              <button
                onClick={() => setActionSheetProduct(null)}
                className="w-full bg-gray-100 text-gray-700 p-4 rounded-xl font-bold text-lg mt-3 active:bg-gray-200"
              >
                Cancel
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Move Category Sheet */}
      {actionSheetProduct && showMoveCategory && (
        <div className="md:hidden fixed inset-0 z-[100] flex flex-col justify-end">
          <div
            className="absolute inset-0 bg-black/40 backdrop-blur-sm"
            onClick={() => {
              setShowMoveCategory(false);
              setActionSheetProduct(null);
            }}
          />
          <div className="bg-white rounded-t-3xl p-6 relative z-10 pb-[calc(1.5rem+env(safe-area-inset-bottom))] shadow-2xl animate-in slide-in-from-bottom duration-300 max-h-[85vh] flex flex-col">
            <div className="w-12 h-1.5 bg-gray-300 rounded-full mx-auto mb-4 flex-shrink-0"></div>
            <h3 className="text-xl font-bold mb-6 text-gray-800 text-center flex-shrink-0">
              Move to Category
            </h3>

            <div className="overflow-y-auto flex-1 flex flex-col gap-3">
              <button
                onClick={async () => {
                  await updateProductCategory(actionSheetProduct, null);
                  setShowMoveCategory(false);
                  setActionSheetProduct(null);
                }}
                className={`p-4 rounded-xl font-bold text-left text-lg ${!actionSheetProduct.category_id ? 'bg-indigo-50 text-indigo-700 ring-2 ring-indigo-500' : 'bg-gray-50 text-gray-700 active:bg-gray-100'}`}
              >
                — No Category —
              </button>
              {categories.map((cat) => (
                <button
                  key={cat.id}
                  onClick={async () => {
                    await updateProductCategory(actionSheetProduct, cat.id);
                    setShowMoveCategory(false);
                    setActionSheetProduct(null);
                  }}
                  className={`p-4 rounded-xl font-bold text-left text-lg ${String(actionSheetProduct.category_id || '') === String(cat.id) ? 'bg-indigo-50 text-indigo-700 ring-2 ring-indigo-500' : 'bg-gray-50 text-gray-700 active:bg-gray-100'}`}
                >
                  {cat.name}
                </button>
              ))}
            </div>

            <button
              onClick={() => setShowMoveCategory(false)}
              className="w-full bg-gray-100 text-gray-700 p-4 rounded-xl font-bold text-lg mt-5 flex-shrink-0 active:bg-gray-200"
            >
              Back
            </button>
          </div>
        </div>
      )}

      {toast && <Toast {...toast} />}
    </div>
  );
}
