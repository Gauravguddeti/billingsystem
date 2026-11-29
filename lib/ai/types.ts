/**
 * @billing-version 2.0
 * Core types for conversational AI workflows, live invoice drafts,
 * interactive UI message blocks, and confirmed write audit logs.
 */

export interface AiDraftItem {
  id: string;
  product_id?: string | null;
  item_name: string;
  hsn: string;
  quantity: number;
  unit: string;
  rate: number;
  mrp: number;
  discount: number;
  discount_amount: number;
  free_qty: number;
  free_unit: string;
  available_stock?: number | null;
  configured_unit?: string | null;
  stock_warning?: string | null;
  rate_warning?: string | null;
}

export interface AiInvoiceDraft {
  customer_id?: string | null;
  customer_name: string;
  customer_address?: string;
  customer_phone?: string;
  customer_gstin?: string;
  customer_outstanding?: number;
  customer_prev_discount?: {
    discount: number;
    discount_amount: number;
    invoice_number?: string;
  } | null;
  date: string;
  tax_inclusive: boolean;
  discount: number;
  discount_amount: number;
  category_id?: string | null;
  business_id?: string | null;
  type: 'invoice' | 'credit_note';
  ignore_stock: boolean;
  saved_invoice_id?: string | null;
  saved_invoice_number?: string | null;
  items: AiDraftItem[];
  subtotal: number;
  effective_discount_amount: number;
  after_discount: number;
  cgst_total: number;
  sgst_total: number;
  grand_total: number;
  total_qty: number;
  amount_words: string;
}

export type AiUiBlock =
  | {
      type: 'quick_replies';
      options: Array<{
        label: string;
        value: string;
        style?: 'primary' | 'secondary' | 'warning';
      }>;
    }
  | {
      type: 'candidate_picker';
      entity: 'customer' | 'product';
      prompt: string;
      candidates: Array<{
        id: string;
        label: string;
        detail: string;
        selectValue: string;
      }>;
    }
  | {
      type: 'rate_editor';
      action_id: string;
      idempotency_key: string;
      product_id: string;
      product_name: string;
      current_rate: number;
      suggested_rate: number;
      unit: string;
      mrp: number;
      stock_qty?: number | null;
    }
  | {
      type: 'confirm_action';
      action_id: string;
      idempotency_key: string;
      action_type: 'update_product' | 'save_invoice' | 'record_payment';
      title: string;
      summary: string;
      details: Array<{ label: string; value: string }>;
      confirm_label: string;
      variant?: 'primary' | 'warning' | 'danger';
    }
  | {
      type: 'action_receipt';
      action_type: string;
      title: string;
      subtitle: string;
      invoice_id?: string;
      invoice_number?: string;
      product_id?: string;
      sync_topics: string[];
    };

export interface AiMessageRecord {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  ui_payload?: AiUiBlock[] | null;
  created_at: string;
}

export interface AiConversationSummary {
  id: string;
  title: string;
  draft_json: AiInvoiceDraft;
  created_at: string;
  updated_at: string;
}
