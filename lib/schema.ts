export interface User {
  id: string; // uuid
  email: string;
  neon_auth_id?: string;
  created_at: string;
}

export interface Business {
  id: string; // bigint mapped to string
  user_id: string; // uuid
  name: string;
  address?: string;
  gstin?: string;
  phone?: string;
  email?: string;
  bank_name?: string;
  branch_name?: string;
  account_no?: string;
  ifsc?: string;
  is_default?: boolean;
  terms_conditions?: string;
  upi_id?: string;
  created_at?: string;
  updated_at?: string;
}

export interface Category {
  id: string; // bigint mapped to string
  user_id: string; // uuid
  business_id?: string | null; // bigint
  name: string;
  description?: string;
  default_hsn?: string;
  has_mrp?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface Customer {
  id: string; // uuid
  user_id: string; // uuid
  name: string;
  address?: string;
  gstin?: string;
  phone?: string;
  created_at?: string;
  updated_at?: string;
}

export interface Product {
  id: string; // uuid
  user_id: string; // uuid
  category_id?: string | null; // bigint
  category_name?: string;
  name: string;
  rate?: number;
  mrp?: number;
  hsn?: string;
  unit?: string;
  description?: string;
  purchase_rate?: number | null;
  stock_qty?: number | null;
  created_at?: string;
  updated_at?: string;
}

export interface Invoice {
  id: string; // uuid
  user_id: string; // uuid
  business_id?: string | null; // bigint
  category_id?: string | null; // bigint
  invoice_number: string;
  date: string;
  customer_name: string;
  customer_address?: string;
  customer_gstin?: string;
  customer_phone?: string;
  tax_inclusive?: boolean;
  discount?: number;
  subtotal: number;
  discount_amount?: number;
  after_discount: number;
  taxable_amount?: number;
  cgst: number;
  sgst: number;
  igst?: number;
  grand_total: number;
  total_quantity: number;
  total_items: number;
  amount_words?: string;
  payment_status?: 'unpaid' | 'paid' | 'partial';
  paid_at?: string;
  amount_paid?: number;
  payment_date?: string;
  payment_notes?: string;
  type?: 'invoice' | 'credit_note';
  reference_invoice_id?: string;
  is_deleted?: boolean;
  created_at?: string;
  updated_at?: string;
}

export interface InvoiceItem {
  id: string; // uuid
  invoice_id: string; // uuid
  item_name: string;
  hsn?: string;
  quantity: number;
  unit: string;
  rate: number;
  free_qty?: number;
  free_unit?: string;
  discount?: number;
  base_amount: number;
  cgst: number;
  sgst: number;
  total: number;
  mrp?: number;
  discount_amount?: number;
  sort_order?: number;
  created_at?: string;
}
