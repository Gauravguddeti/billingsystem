import { randomUUID } from 'node:crypto';
import type { ChatCompletionTool } from 'groq-sdk/resources/chat/completions';
import { queryAsTenant, runAsTenant } from '@/lib/db';
import { isPositiveIntId, isUuid } from '@/lib/api-auth';
import { createEmptyAiDraft, recalculateAiDraft } from '@/lib/ai/draft-utils';
import { executePendingAiAction } from '@/lib/ai/confirm-executor';
import {
  applyMemoriesToDraft,
  deleteUserMemory,
  getActiveUserMemories,
  saveUserMemory,
} from '@/lib/ai/memory';
import { AiDraftItem, AiInvoiceDraft, AiUiBlock } from '@/lib/ai/types';

export interface ToolExecutionContext {
  userId: string;
  conversationId: string;
  draft: AiInvoiceDraft;
  uiBlocks: AiUiBlock[];
  syncTopics: Set<string>;
  lastUserMessage: string;
  priorPendingActions?: Map<string, string>;
  createdActionIdsInTurn?: Set<string>;
}

const VALID_UNITS = new Map<string, string>([
  ['pc', 'Pcs'],
  ['pcs', 'Pcs'],
  ['piece', 'Pcs'],
  ['pieces', 'Pcs'],
  ['nos', 'Pcs'],
  ['no', 'Pcs'],
  ['doz', 'Dozen'],
  ['dozen', 'Dozen'],
  ['dozens', 'Dozen'],
  ['kg', 'Kg'],
  ['kgs', 'Kg'],
  ['kilogram', 'Kg'],
  ['kilograms', 'Kg'],
  ['ltr', 'Ltr'],
  ['l', 'Ltr'],
  ['liter', 'Ltr'],
  ['liters', 'Ltr'],
  ['litre', 'Ltr'],
  ['litres', 'Ltr'],
  ['box', 'Box'],
  ['boxes', 'Box'],
  ['ctn', 'Box'],
  ['carton', 'Box'],
  ['cartons', 'Box'],
  ['pack', 'Pack'],
  ['packs', 'Pack'],
  ['pkt', 'Pack'],
]);

export function normalizeUnitName(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase();
  if (!cleaned) return null;
  return VALID_UNITS.get(cleaned) || raw.trim().slice(0, 20);
}

function isAffirmativeConfirmation(msg: string): boolean {
  const normalized = msg.trim().toLowerCase();
  return /^(yes|yeah|yep|yup|confirm|save|save it|save invoice|go ahead|proceed|ok|okay|do it|sure|update|update it|approved|apply it)\b/.test(
    normalized
  );
}

async function logAuditEvent(params: {
  userId: string;
  conversationId: string;
  actionName: string;
  riskTier: 'read' | 'draft' | 'write';
  entityType?: string;
  entityId?: string;
  summary: string;
  argsJson?: unknown;
  resultJson?: unknown;
  status?: 'pending' | 'completed' | 'cancelled' | 'failed';
  idempotencyKey?: string;
}): Promise<string> {
  const id = randomUUID();
  await queryAsTenant(
    params.userId,
    (txn) => txn`
      INSERT INTO ai_audit_logs (
        id, user_id, conversation_id, idempotency_key, action_name,
        risk_tier, entity_type, entity_id, summary, args_json, result_json, status
      )
      VALUES (
        ${id}::uuid,
        ${params.userId}::uuid,
        ${isUuid(params.conversationId) ? params.conversationId : null}::uuid,
        ${params.idempotencyKey ?? null},
        ${params.actionName},
        ${params.riskTier},
        ${params.entityType ?? null},
        ${params.entityId ?? null},
        ${params.summary.slice(0, 500)},
        ${JSON.stringify(params.argsJson ?? {})}::jsonb,
        ${params.resultJson ? JSON.stringify(params.resultJson) : null}::jsonb,
        ${params.status ?? 'completed'}
      )
    `
  );
  return id;
}

export const AI_TOOL_DEFINITIONS: ChatCompletionTool[] = [
  {
    type: 'function',
    function: {
      name: 'search_products',
      description: 'Search product catalog by name or HSN for rate, unit, and stock.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string' },
          limit: { type: 'number' },
        },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_product_details',
      description: 'Get product rate, MRP, unit, stock, and recent billed prices.',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: 'string' },
          product_name: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_customers',
      description: 'Search saved customers with outstanding balances.',
      parameters: {
        type: 'object',
        properties: { query: { type: 'string' } },
        required: ['query'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_customer_insights',
      description: 'Get customer outstanding balance, discount history, and historical product rate charged.',
      parameters: {
        type: 'object',
        properties: {
          customer_id: { type: 'string' },
          customer_name: { type: 'string' },
          product_query: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_top_outstanding_customers',
      description: 'List customers ranked by highest unpaid balances.',
      parameters: {
        type: 'object',
        properties: { limit: { type: 'number' } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'search_invoices',
      description: 'Search invoices by customer, number, status, or date range.',
      parameters: {
        type: 'object',
        properties: {
          customer_name: { type: 'string' },
          invoice_number: { type: 'string' },
          payment_status: { type: 'string', enum: ['unpaid', 'paid', 'partial'] },
          from: { type: 'string' },
          to: { type: 'string' },
          limit: { type: 'number' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_invoice_details',
      description: 'Fetch full line items, discounts, and taxes for one invoice.',
      parameters: {
        type: 'object',
        properties: {
          invoice_id: { type: 'string' },
          invoice_number: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_sales_summary',
      description: 'Get sales totals, collections, pending receivables, and top products.',
      parameters: {
        type: 'object',
        properties: {
          period: { type: 'string', enum: ['today', 'week', 'month', 'all', 'custom'] },
          from: { type: 'string' },
          to: { type: 'string' },
        },
        required: ['period'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_business_settings',
      description: 'List businesses and categories.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'set_draft_customer',
      description: 'Bind a customer to active invoice draft (auto-searches & checks prior discounts).',
      parameters: {
        type: 'object',
        properties: {
          customer_id: { type: ['string', 'null'] },
          customer_name: { type: ['string', 'null'] },
          create_new_if_missing: { type: ['boolean', 'null'] },
          apply_previous_discount: { type: ['boolean', 'null'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'upsert_draft_item',
      description: 'Add, update, or remove a line item on active draft (auto-resolves product, unit, and stock).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['add', 'update', 'remove'] },
          product_id: { type: ['string', 'null'] },
          item_name: { type: 'string' },
          quantity: { type: ['number', 'null'] },
          unit: { type: ['string', 'null'] },
          rate: { type: ['number', 'null'] },
          mrp: { type: ['number', 'null'] },
          discount: { type: ['number', 'null'] },
          discount_amount: { type: ['number', 'null'] },
          free_qty: { type: ['number', 'null'] },
          bypass_stock_check: { type: ['boolean', 'null'] },
        },
        required: ['action', 'item_name'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'update_draft_settings',
      description: 'Update GST mode, overall discount, date, type, or ignore_stock on active draft.',
      parameters: {
        type: 'object',
        properties: {
          tax_inclusive: { type: ['boolean', 'null'] },
          discount: { type: ['number', 'null'] },
          discount_amount: { type: ['number', 'null'] },
          date: { type: ['string', 'null'] },
          type: { type: ['string', 'null'], enum: ['invoice', 'credit_note', null] },
          business_id: { type: ['string', 'null'] },
          category_id: { type: ['string', 'null'] },
          ignore_stock: { type: ['boolean', 'null'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'reset_draft',
      description: 'Clear active draft.',
      parameters: { type: 'object', properties: {} },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_update_product',
      description: 'Propose product price/unit/stock update (renders confirmation card).',
      parameters: {
        type: 'object',
        properties: {
          product_id: { type: ['string', 'null'] },
          product_name: { type: ['string', 'null'] },
          new_rate: { type: ['number', 'null'] },
          new_mrp: { type: ['number', 'null'] },
          new_unit: { type: ['string', 'null'] },
          new_stock_qty: { type: ['number', 'null'] },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_save_invoice',
      description: 'Propose saving the active invoice draft (renders Save confirmation card).',
      parameters: {
        type: 'object',
        properties: { notes: { type: ['string', 'null'] } },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_record_payment',
      description: 'Propose marking an invoice paid/partial/unpaid (renders confirmation card).',
      parameters: {
        type: 'object',
        properties: {
          invoice_id: { type: ['string', 'null'] },
          invoice_number: { type: ['string', 'null'] },
          payment_status: { type: 'string', enum: ['paid', 'partial', 'unpaid'] },
          amount_paid: { type: ['number', 'null'] },
          payment_notes: { type: ['string', 'null'] },
        },
        required: ['payment_status'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_delete_record',
      description:
        'Propose deleting an invoice (soft-delete), product, or customer. Always renders a red confirmation card first.',
      parameters: {
        type: 'object',
        properties: {
          entity_type: { type: 'string', enum: ['invoice', 'product', 'customer'] },
          entity_id: { type: ['string', 'null'] },
          query: { type: ['string', 'null'] },
        },
        required: ['entity_type'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'manage_user_memory',
      description:
        'Save or forget a user billing preference (long_term global rule or short_term decaying note).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', enum: ['save', 'forget'] },
          scope: { type: ['string', 'null'], enum: ['long_term', 'short_term', null] },
          memory_key: { type: 'string' },
          memory_value: { type: ['string', 'null'] },
          ignore_stock: { type: ['boolean', 'null'] },
          default_tax_inclusive: { type: ['boolean', 'null'] },
          ttl_days: { type: ['number', 'null'] },
        },
        required: ['action', 'memory_key'],
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'execute_confirmed_action',
      description: 'Execute the latest pending action ONLY after explicit user confirmation.',
      parameters: {
        type: 'object',
        properties: { action_id: { type: ['string', 'null'] } },
      },
    },
  },
];

async function persistDraft(ctx: ToolExecutionContext): Promise<void> {
  if (!isUuid(ctx.conversationId)) return;
  await queryAsTenant(
    ctx.userId,
    (txn) => txn`
      UPDATE ai_conversations
      SET draft_json = ${JSON.stringify(ctx.draft)}::jsonb, updated_at = NOW()
      WHERE id = ${ctx.conversationId}::uuid AND user_id = ${ctx.userId}::uuid
    `
  );
}

export async function executeAiTool(
  name: string,
  rawArgs: string,
  ctx: ToolExecutionContext
): Promise<unknown> {
  let args: Record<string, unknown> = {};
  try {
    args = rawArgs ? (JSON.parse(rawArgs) as Record<string, unknown>) : {};
  } catch {
    return { error: 'Invalid JSON arguments provided to tool' };
  }

  switch (name) {
    case 'search_products': {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      const limit = Math.max(1, Math.min(30, Number(args.limit) || 15));
      const pattern = `%${q}%`;
      const rows = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT pr.id, pr.name, pr.rate, pr.mrp, pr.hsn,
                 COALESCE(pr.unit, 'Pcs') AS unit,
                 pr.description, pr.purchase_rate, pr.stock_qty,
                 pr.category_id, c.name AS category_name
          FROM product_rates pr
          LEFT JOIN categories c ON c.id::text = pr.category_id::text AND c.user_id = pr.user_id
          WHERE pr.user_id = ${ctx.userId}::uuid
            AND (${q === ''} OR pr.name ILIKE ${pattern} OR COALESCE(pr.hsn, '') ILIKE ${pattern})
          ORDER BY
            CASE WHEN LOWER(TRIM(pr.name)) = LOWER(${q}) THEN 0 ELSE 1 END,
            pr.name ASC
          LIMIT ${limit}
        `
      );
      return { count: rows.length, products: rows };
    }

    case 'get_product_details': {
      const prodId = typeof args.product_id === 'string' ? args.product_id.trim() : '';
      const prodName = typeof args.product_name === 'string' ? args.product_name.trim() : '';
      const rows =
        prodId && isUuid(prodId)
          ? await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT pr.*, COALESCE(pr.unit, 'Pcs') AS unit, c.name AS category_name
                FROM product_rates pr
                LEFT JOIN categories c ON c.id::text = pr.category_id::text AND c.user_id = pr.user_id
                WHERE pr.id = ${prodId}::uuid AND pr.user_id = ${ctx.userId}::uuid
                LIMIT 1
              `
            )
          : await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT pr.*, COALESCE(pr.unit, 'Pcs') AS unit, c.name AS category_name
                FROM product_rates pr
                LEFT JOIN categories c ON c.id::text = pr.category_id::text AND c.user_id = pr.user_id
                WHERE pr.user_id = ${ctx.userId}::uuid
                  AND pr.name ILIKE ${'%' + prodName + '%'}
                ORDER BY CASE WHEN LOWER(TRIM(pr.name)) = LOWER(${prodName}) THEN 0 ELSE 1 END
                LIMIT 3
              `
            );

      if (rows.length === 0) return { found: false, products: [] };
      const targetName = String(rows[0].name);
      const history = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT i.invoice_number, i.date::text AS date, i.customer_name,
                 ii.quantity, ii.unit, ii.rate, ii.discount, ii.discount_amount
          FROM invoice_items ii
          JOIN invoices i ON i.id = ii.invoice_id
          WHERE i.user_id = ${ctx.userId}::uuid
            AND COALESCE(i.is_deleted, false) = false
            AND LOWER(TRIM(ii.item_name)) = LOWER(TRIM(${targetName}))
          ORDER BY i.date DESC, i.created_at DESC
          LIMIT 5
        `
      );
      return { found: true, product: rows[0], matches: rows, recent_sales: history };
    }

    case 'search_customers': {
      const q = typeof args.query === 'string' ? args.query.trim() : '';
      const pattern = `%${q}%`;
      const rows = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT
            c.id, c.name, c.address, c.phone, c.gstin,
            COUNT(i.id) FILTER (WHERE COALESCE(i.is_deleted, false) = false)::int AS total_invoices,
            COALESCE(
              SUM(GREATEST(0, i.grand_total - COALESCE(i.amount_paid, 0)))
              FILTER (
                WHERE COALESCE(i.is_deleted, false) = false
                  AND COALESCE(i.type, 'invoice') != 'credit_note'
                  AND COALESCE(i.payment_status, 'unpaid') != 'paid'
              ),
              0
            ) AS total_outstanding
          FROM customers c
          LEFT JOIN invoices i ON i.customer_name = c.name AND i.user_id = c.user_id
          WHERE c.user_id = ${ctx.userId}::uuid
            AND (${q === ''} OR c.name ILIKE ${pattern} OR COALESCE(c.phone, '') ILIKE ${pattern} OR COALESCE(c.gstin, '') ILIKE ${pattern})
          GROUP BY c.id, c.name, c.address, c.phone, c.gstin
          ORDER BY CASE WHEN LOWER(TRIM(c.name)) = LOWER(${q}) THEN 0 ELSE 1 END, c.name ASC
          LIMIT 12
        `
      );
      return { count: rows.length, customers: rows };
    }

    case 'get_customer_insights': {
      const custId = typeof args.customer_id === 'string' ? args.customer_id.trim() : '';
      const custName = typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
      const productQuery = typeof args.product_query === 'string' ? args.product_query.trim() : '';

      const custRows =
        custId && isUuid(custId)
          ? await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT * FROM customers WHERE id = ${custId}::uuid AND user_id = ${ctx.userId}::uuid LIMIT 1
              `
            )
          : await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT * FROM customers
                WHERE user_id = ${ctx.userId}::uuid AND name ILIKE ${'%' + custName + '%'}
                ORDER BY CASE WHEN LOWER(TRIM(name)) = LOWER(${custName}) THEN 0 ELSE 1 END, name ASC
                LIMIT 5
              `
            );

      if (custRows.length === 0) {
        return { found: false, message: 'No matching customer found' };
      }

      const exactMatch = custRows.find(
        (c) => String(c.name).trim().toLowerCase() === custName.toLowerCase()
      );
      if (!custId && custRows.length > 1 && !exactMatch) {
        ctx.uiBlocks.push({
          type: 'candidate_picker',
          entity: 'customer',
          prompt: `Multiple customers matched "${custName}". Select one:`,
          candidates: custRows.map((c) => ({
            id: String(c.id),
            label: String(c.name),
            detail: [c.address, c.phone].filter(Boolean).join(' • ') || 'Saved customer',
            selectValue: `Select customer "${String(c.name)}" (ID ${String(c.id)})`,
          })),
        });
        return { found: false, ambiguous: true, candidates: custRows };
      }

      const cust = exactMatch || custRows[0];
      const nameStr = String(cust.name);

      const [invRows, unpaidRows, discountRows, topProdRows, prodHistRows] = await runAsTenant(
        ctx.userId,
        (txn) => [
          txn`
            SELECT id, invoice_number, date::text AS date, grand_total, amount_paid, payment_status,
                   discount, discount_amount, tax_inclusive, type
            FROM invoices
            WHERE user_id = ${ctx.userId}::uuid
              AND LOWER(TRIM(customer_name)) = LOWER(TRIM(${nameStr}))
              AND COALESCE(is_deleted, false) = false
            ORDER BY date DESC, created_at DESC
            LIMIT 10
          `,
          txn`
            SELECT
              COUNT(*)::int AS unpaid_count,
              COALESCE(SUM(GREATEST(0, grand_total - COALESCE(amount_paid, 0))), 0) AS total_outstanding
            FROM invoices
            WHERE user_id = ${ctx.userId}::uuid
              AND LOWER(TRIM(customer_name)) = LOWER(TRIM(${nameStr}))
              AND COALESCE(is_deleted, false) = false
              AND COALESCE(type, 'invoice') != 'credit_note'
              AND COALESCE(payment_status, 'unpaid') != 'paid'
          `,
          txn`
            SELECT invoice_number, date::text AS date, discount, discount_amount
            FROM invoices
            WHERE user_id = ${ctx.userId}::uuid
              AND LOWER(TRIM(customer_name)) = LOWER(TRIM(${nameStr}))
              AND COALESCE(is_deleted, false) = false
              AND (COALESCE(discount, 0) > 0 OR COALESCE(discount_amount, 0) > 0)
            ORDER BY date DESC, created_at DESC
            LIMIT 5
          `,
          txn`
            SELECT ii.item_name, SUM(ii.quantity) AS total_qty, MAX(ii.rate) AS last_rate, MAX(i.date)::text AS last_date
            FROM invoice_items ii
            JOIN invoices i ON i.id = ii.invoice_id
            WHERE i.user_id = ${ctx.userId}::uuid
              AND LOWER(TRIM(i.customer_name)) = LOWER(TRIM(${nameStr}))
              AND COALESCE(i.is_deleted, false) = false
            GROUP BY ii.item_name
            ORDER BY total_qty DESC
            LIMIT 6
          `,
          productQuery
            ? txn`
                SELECT i.invoice_number, i.date::text AS date, ii.item_name, ii.quantity, ii.unit,
                       ii.rate, ii.discount, ii.discount_amount, ii.total
                FROM invoice_items ii
                JOIN invoices i ON i.id = ii.invoice_id
                WHERE i.user_id = ${ctx.userId}::uuid
                  AND LOWER(TRIM(i.customer_name)) = LOWER(TRIM(${nameStr}))
                  AND COALESCE(i.is_deleted, false) = false
                  AND ii.item_name ILIKE ${'%' + productQuery + '%'}
                ORDER BY i.date DESC, i.created_at DESC
                LIMIT 5
              `
            : txn`SELECT 1 WHERE FALSE`,
        ]
      );

      return {
        found: true,
        customer: cust,
        outstanding_balance: Number(unpaidRows[0]?.total_outstanding || 0),
        unpaid_invoice_count: Number(unpaidRows[0]?.unpaid_count || 0),
        recent_invoices: invRows,
        discount_history: discountRows,
        frequent_products: topProdRows,
        historical_product_rates: prodHistRows,
      };
    }

    case 'list_top_outstanding_customers': {
      const limit = Math.max(1, Math.min(25, Number(args.limit) || 10));
      const rows = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT
            customer_name,
            COUNT(*)::int AS pending_invoices,
            SUM(GREATEST(0, grand_total - COALESCE(amount_paid, 0))) AS outstanding_amount,
            MAX(date)::text AS latest_invoice_date
          FROM invoices
          WHERE user_id = ${ctx.userId}::uuid
            AND COALESCE(is_deleted, false) = false
            AND COALESCE(type, 'invoice') != 'credit_note'
            AND COALESCE(payment_status, 'unpaid') != 'paid'
          GROUP BY customer_name
          HAVING SUM(GREATEST(0, grand_total - COALESCE(amount_paid, 0))) > 0
          ORDER BY outstanding_amount DESC
          LIMIT ${limit}
        `
      );
      return { count: rows.length, customers: rows };
    }

    case 'search_invoices': {
      const custName = typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
      const invNum = typeof args.invoice_number === 'string' ? args.invoice_number.trim() : '';
      const status =
        typeof args.payment_status === 'string' &&
        ['unpaid', 'paid', 'partial'].includes(args.payment_status)
          ? args.payment_status
          : null;
      const from =
        typeof args.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.from) ? args.from : null;
      const to =
        typeof args.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.to) ? args.to : null;
      const limit = Math.max(1, Math.min(25, Number(args.limit) || 10));

      const rows = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT id, invoice_number, date::text AS date, customer_name,
                 grand_total, amount_paid, payment_status, tax_inclusive, discount, discount_amount, type
          FROM invoices
          WHERE user_id = ${ctx.userId}::uuid
            AND COALESCE(is_deleted, false) = false
            AND (${custName === ''} OR customer_name ILIKE ${'%' + custName + '%'})
            AND (${invNum === ''} OR invoice_number ILIKE ${'%' + invNum + '%'})
            AND (${status}::text IS NULL OR COALESCE(payment_status, 'unpaid') = ${status})
            AND (${from}::date IS NULL OR date >= ${from}::date)
            AND (${to}::date IS NULL OR date <= ${to}::date)
          ORDER BY date DESC, created_at DESC
          LIMIT ${limit}
        `
      );
      return { count: rows.length, invoices: rows };
    }

    case 'get_invoice_details': {
      const invId = typeof args.invoice_id === 'string' ? args.invoice_id.trim() : '';
      const invNum = typeof args.invoice_number === 'string' ? args.invoice_number.trim() : '';

      const invRows =
        invId && isUuid(invId)
          ? await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT *, date::text AS date, payment_date::text AS payment_date
                FROM invoices
                WHERE id = ${invId}::uuid AND user_id = ${ctx.userId}::uuid AND COALESCE(is_deleted, false) = false
                LIMIT 1
              `
            )
          : await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT *, date::text AS date, payment_date::text AS payment_date
                FROM invoices
                WHERE user_id = ${ctx.userId}::uuid
                  AND COALESCE(is_deleted, false) = false
                  AND LOWER(TRIM(invoice_number)) = LOWER(TRIM(${invNum}))
                LIMIT 1
              `
            );

      if (invRows.length === 0) return { found: false };
      const targetId = String(invRows[0].id);
      const items = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT * FROM invoice_items WHERE invoice_id = ${targetId}::uuid
          ORDER BY COALESCE(sort_order, 0) ASC, created_at ASC
        `
      );
      return { found: true, invoice: invRows[0], items };
    }

    case 'get_sales_summary': {
      const period = typeof args.period === 'string' ? args.period : 'today';
      const customFrom =
        typeof args.from === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.from) ? args.from : null;
      const customTo =
        typeof args.to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(args.to) ? args.to : null;

      const [summaryRows, topProdRows] = await runAsTenant(ctx.userId, (txn) => [
        txn`
          SELECT
            COUNT(*) FILTER (WHERE COALESCE(type, 'invoice') != 'credit_note')::int AS invoice_count,
            COALESCE(SUM(CASE WHEN COALESCE(type, 'invoice') = 'credit_note' THEN -grand_total ELSE grand_total END), 0) AS net_sales,
            COALESCE(SUM(COALESCE(amount_paid, 0)) FILTER (WHERE COALESCE(type, 'invoice') != 'credit_note'), 0) AS collected_amount,
            COALESCE(SUM(GREATEST(0, grand_total - COALESCE(amount_paid, 0))) FILTER (WHERE COALESCE(type, 'invoice') != 'credit_note' AND COALESCE(payment_status, 'unpaid') != 'paid'), 0) AS pending_receivables
          FROM invoices
          WHERE user_id = ${ctx.userId}::uuid
            AND COALESCE(is_deleted, false) = false
            AND (
              (${period} = 'all')
              OR (${period} = 'today' AND date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)
              OR (${period} = 'week' AND date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - INTERVAL '6 days'))
              OR (${period} = 'month' AND date >= date_trunc('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)::date)
              OR (${period} = 'custom' AND (${customFrom}::date IS NULL OR date >= ${customFrom}::date) AND (${customTo}::date IS NULL OR date <= ${customTo}::date))
            )
        `,
        txn`
          SELECT ii.item_name, SUM(ii.quantity) AS total_qty, SUM(ii.total) AS total_value
          FROM invoice_items ii
          JOIN invoices i ON i.id = ii.invoice_id
          WHERE i.user_id = ${ctx.userId}::uuid
            AND COALESCE(i.is_deleted, false) = false
            AND (
              (${period} = 'all')
              OR (${period} = 'today' AND i.date = (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)
              OR (${period} = 'week' AND i.date >= ((CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date - INTERVAL '6 days'))
              OR (${period} = 'month' AND i.date >= date_trunc('month', (CURRENT_TIMESTAMP AT TIME ZONE 'Asia/Kolkata')::date)::date)
              OR (${period} = 'custom' AND (${customFrom}::date IS NULL OR i.date >= ${customFrom}::date) AND (${customTo}::date IS NULL OR i.date <= ${customTo}::date))
            )
          GROUP BY ii.item_name
          ORDER BY total_value DESC
          LIMIT 5
        `,
      ]);
      return { period, summary: summaryRows[0], top_products: topProdRows };
    }

    case 'get_business_settings': {
      const [businesses, categories] = await runAsTenant(ctx.userId, (txn) => [
        txn`SELECT id, name, gstin, phone, upi_id, is_default FROM businesses WHERE user_id = ${ctx.userId}::uuid ORDER BY is_default DESC, created_at ASC`,
        txn`SELECT id, name, default_hsn, has_mrp FROM categories WHERE user_id = ${ctx.userId}::uuid ORDER BY created_at ASC`,
      ]);
      return { businesses, categories };
    }

    case 'set_draft_customer': {
      const custId = typeof args.customer_id === 'string' ? args.customer_id.trim() : '';
      const custName = typeof args.customer_name === 'string' ? args.customer_name.trim() : '';
      const createNew = Boolean(args.create_new_if_missing);
      const applyPrevDisc = Boolean(args.apply_previous_discount);

      // Reset saved flags when starting edits on a new customer
      if (ctx.draft.saved_invoice_id) {
        ctx.draft = createEmptyAiDraft();
      }

      if (custId && isUuid(custId)) {
        const rows = await queryAsTenant(
          ctx.userId,
          (txn) => txn`
            SELECT * FROM customers WHERE id = ${custId}::uuid AND user_id = ${ctx.userId}::uuid LIMIT 1
          `
        );
        if (rows.length === 0) return { error: 'Selected customer ID was not found' };
        return await bindCustomerToDraft(rows[0], ctx, applyPrevDisc);
      }

      if (!custName) return { error: 'customer_name or customer_id is required' };

      const matches = await queryAsTenant(
        ctx.userId,
        (txn) => txn`
          SELECT * FROM customers
          WHERE user_id = ${ctx.userId}::uuid AND name ILIKE ${'%' + custName + '%'}
          ORDER BY CASE WHEN LOWER(TRIM(name)) = LOWER(${custName}) THEN 0 ELSE 1 END, name ASC
          LIMIT 6
        `
      );

      const exact = matches.find(
        (m) => String(m.name).trim().toLowerCase() === custName.toLowerCase()
      );
      if (exact) {
        return await bindCustomerToDraft(exact, ctx, applyPrevDisc);
      }

      if (matches.length > 1) {
        ctx.uiBlocks.push({
          type: 'candidate_picker',
          entity: 'customer',
          prompt: `Which customer did you mean for "${custName}"?`,
          candidates: [
            ...matches.map((c) => ({
              id: String(c.id),
              label: String(c.name),
              detail: [c.address, c.phone].filter(Boolean).join(' • ') || 'Existing customer',
              selectValue: `Use existing customer "${String(c.name)}" (ID ${String(c.id)}) for this invoice`,
            })),
            {
              id: 'create-new',
              label: `New customer: "${custName}"`,
              detail: 'Create and bill under this exact name',
              selectValue: `Create new customer named "${custName}" for this invoice`,
            },
          ],
        });
        return { status: 'ambiguous', matches };
      }

      if (matches.length === 1 && !createNew) {
        return await bindCustomerToDraft(matches[0], ctx, applyPrevDisc);
      }

      // New customer
      ctx.draft.customer_id = null;
      ctx.draft.customer_name = custName;
      ctx.draft.customer_address = '';
      ctx.draft.customer_phone = '';
      ctx.draft.customer_gstin = '';
      ctx.draft.customer_outstanding = 0;
      ctx.draft.customer_prev_discount = null;
      ctx.draft = recalculateAiDraft(ctx.draft);
      await persistDraft(ctx);
      await logAuditEvent({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        actionName: 'set_draft_customer',
        riskTier: 'draft',
        entityType: 'customer',
        summary: `Set new draft customer: ${custName}`,
        argsJson: { customer_name: custName },
      });
      return { status: 'bound_new_customer', draft: ctx.draft };
    }

    case 'upsert_draft_item': {
      const action = typeof args.action === 'string' ? args.action : 'add';
      const productId = typeof args.product_id === 'string' ? args.product_id.trim() : '';
      const itemName = typeof args.item_name === 'string' ? args.item_name.trim() : '';
      const bypassStock = Boolean(args.bypass_stock_check);
      if (bypassStock) {
        ctx.draft.ignore_stock = true;
      }

      if (ctx.draft.saved_invoice_id) {
        ctx.draft = createEmptyAiDraft();
      }

      if (!itemName && !productId) {
        return { error: 'item_name or product_id is required' };
      }

      if (action === 'remove') {
        const lowerTarget = itemName.toLowerCase();
        const beforeCount = ctx.draft.items.length;
        ctx.draft.items = ctx.draft.items.filter((it) => {
          if (productId && it.product_id === productId) return false;
          if (lowerTarget && it.item_name.toLowerCase().includes(lowerTarget)) return false;
          return true;
        });
        ctx.draft = recalculateAiDraft(ctx.draft);
        await persistDraft(ctx);
        return {
          status: beforeCount !== ctx.draft.items.length ? 'removed' : 'not_found',
          draft: ctx.draft,
        };
      }

      // Lookup product if product_id provided or searching catalog
      let matchedProd: Record<string, unknown> | null = null;
      if (productId && isUuid(productId)) {
        const rows = await queryAsTenant(
          ctx.userId,
          (txn) => txn`
            SELECT pr.*, COALESCE(pr.unit, 'Pcs') AS unit
            FROM product_rates pr
            WHERE pr.id = ${productId}::uuid AND pr.user_id = ${ctx.userId}::uuid
            LIMIT 1
          `
        );
        matchedProd = rows[0] || null;
      } else {
        const rows = await queryAsTenant(
          ctx.userId,
          (txn) => txn`
            SELECT pr.*, COALESCE(pr.unit, 'Pcs') AS unit
            FROM product_rates pr
            WHERE pr.user_id = ${ctx.userId}::uuid
              AND pr.name ILIKE ${'%' + itemName + '%'}
            ORDER BY CASE WHEN LOWER(TRIM(pr.name)) = LOWER(${itemName}) THEN 0 ELSE 1 END, pr.name ASC
            LIMIT 6
          `
        );

        const exact = rows.find(
          (p) => String(p.name).trim().toLowerCase() === itemName.toLowerCase()
        );
        if (exact) {
          matchedProd = exact;
        } else if (rows.length > 1) {
          ctx.uiBlocks.push({
            type: 'candidate_picker',
            entity: 'product',
            prompt: `Multiple products matched "${itemName}". Which one should I add?`,
            candidates: rows.map((p) => ({
              id: String(p.id),
              label: String(p.name),
              detail: `₹${Number(p.rate || 0).toFixed(2)} / ${String(p.unit || 'Pcs')}${
                p.stock_qty != null ? ` • Stock: ${p.stock_qty}` : ''
              }`,
              selectValue: `Use product "${String(p.name)}" (ID ${String(p.id)})`,
            })),
          });
          return { status: 'ambiguous_product', candidates: rows };
        } else if (rows.length === 1) {
          matchedProd = rows[0];
        }
      }

      const resolvedName = matchedProd ? String(matchedProd.name) : itemName;
      const existingIdx = ctx.draft.items.findIndex(
        (it) =>
          (matchedProd && it.product_id === String(matchedProd.id)) ||
          it.item_name.trim().toLowerCase() === resolvedName.toLowerCase()
      );
      const existingItem = existingIdx >= 0 ? ctx.draft.items[existingIdx] : null;

      const requestedUnit = normalizeUnitName(typeof args.unit === 'string' ? args.unit : null);
      const configuredUnit = matchedProd
        ? normalizeUnitName(String(matchedProd.unit || 'Pcs')) || 'Pcs'
        : existingItem?.unit || 'Pcs';

      const finalUnit = requestedUnit || existingItem?.unit || configuredUnit;
      const finalQty =
        args.quantity !== undefined && args.quantity !== null
          ? Math.max(0.01, Number(args.quantity) || 1)
          : existingItem?.quantity || 1;
      const catalogRate = matchedProd ? Number(matchedProd.rate || 0) : 0;
      const finalRate =
        args.rate !== undefined && args.rate !== null
          ? Math.max(0, Number(args.rate) || 0)
          : existingItem && existingItem.rate > 0
            ? existingItem.rate
            : catalogRate;
      const finalMrp =
        args.mrp !== undefined && args.mrp !== null
          ? Math.max(0, Number(args.mrp) || 0)
          : matchedProd
            ? Number(matchedProd.mrp || 0)
            : existingItem?.mrp || 0;
      const availableStock =
        matchedProd && matchedProd.stock_qty !== null && matchedProd.stock_qty !== undefined
          ? Number(matchedProd.stock_qty)
          : existingItem?.available_stock ?? null;

      const unitMismatch =
        Boolean(requestedUnit) &&
        Boolean(matchedProd) &&
        requestedUnit !== configuredUnit;

      const stockShortage =
        !ctx.draft.ignore_stock &&
        !bypassStock &&
        availableStock !== null &&
        finalQty > availableStock;

      let rateWarning: string | null = null;
      if (args.rate !== undefined && matchedProd && catalogRate > 0) {
        const diffRatio = Math.abs(finalRate - catalogRate) / catalogRate;
        if (diffRatio > 0.2) {
          rateWarning = `Entered ₹${finalRate} differs from catalog rate ₹${catalogRate}`;
        }
      }

      const nextItem: AiDraftItem = {
        id: existingItem?.id || `draft-item-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        product_id: matchedProd ? String(matchedProd.id) : existingItem?.product_id ?? null,
        item_name: resolvedName,
        hsn: matchedProd ? String(matchedProd.hsn || '33074100') : existingItem?.hsn || '33074100',
        quantity: finalQty,
        unit: finalUnit,
        rate: finalRate,
        mrp: finalMrp,
        discount:
          args.discount !== undefined && args.discount !== null
            ? Math.max(0, Math.min(100, Number(args.discount) || 0))
            : existingItem?.discount || 0,
        discount_amount:
          args.discount_amount !== undefined && args.discount_amount !== null
            ? Math.max(0, Number(args.discount_amount) || 0)
            : existingItem?.discount_amount || 0,
        free_qty:
          args.free_qty !== undefined && args.free_qty !== null
            ? Math.max(0, Number(args.free_qty) || 0)
            : existingItem?.free_qty || 0,
        free_unit: existingItem?.free_unit || finalUnit,
        available_stock: availableStock,
        configured_unit: configuredUnit,
        rate_warning: rateWarning,
      };

      if (existingIdx >= 0) {
        ctx.draft.items[existingIdx] = nextItem;
      } else {
        ctx.draft.items.push(nextItem);
      }

      ctx.draft = recalculateAiDraft(ctx.draft);
      await persistDraft(ctx);

      if (stockShortage) {
        ctx.uiBlocks.push({
          type: 'quick_replies',
          options: [
            {
              label: `Reduce ${resolvedName} to ${availableStock}`,
              value: `Reduce ${resolvedName} quantity to ${availableStock}`,
              style: 'primary',
            },
            {
              label: `Ignore stock & keep ${finalQty}`,
              value: `Ignore stock check and keep ${finalQty} ${resolvedName}`,
              style: 'warning',
            },
            {
              label: `Remove ${resolvedName}`,
              value: `Remove ${resolvedName} from invoice`,
              style: 'secondary',
            },
          ],
        });
      } else if (unitMismatch) {
        ctx.uiBlocks.push({
          type: 'quick_replies',
          options: [
            {
              label: `${finalQty} ${requestedUnit}`,
              value: `Keep ${resolvedName} unit as ${requestedUnit}`,
              style: 'primary',
            },
            {
              label: `${finalQty} ${configuredUnit}`,
              value: `Change ${resolvedName} unit to ${configuredUnit}`,
              style: 'secondary',
            },
          ],
        });
      }

      await logAuditEvent({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        actionName: 'upsert_draft_item',
        riskTier: 'draft',
        entityType: 'product',
        entityId: matchedProd ? String(matchedProd.id) : undefined,
        summary: `${action} draft item: ${resolvedName} (${finalQty} ${finalUnit} @ ₹${finalRate})`,
        argsJson: nextItem,
      });

      return {
        status: stockShortage ? 'stock_shortage' : unitMismatch ? 'unit_clarification_needed' : 'updated',
        matched_in_catalog: Boolean(matchedProd),
        item: nextItem,
        stock_shortage: stockShortage ? { available_stock: availableStock, requested: finalQty } : null,
        unit_mismatch: unitMismatch ? { requested_unit: requestedUnit, configured_unit: configuredUnit } : null,
        rate_warning: rateWarning,
        draft_totals: {
          subtotal: ctx.draft.subtotal,
          discount: ctx.draft.effective_discount_amount,
          grand_total: ctx.draft.grand_total,
          total_qty: ctx.draft.total_qty,
        },
      };
    }

    case 'update_draft_settings': {
      if (ctx.draft.saved_invoice_id) {
        ctx.draft = applyMemoriesToDraft(
          createEmptyAiDraft(),
          await getActiveUserMemories(ctx.userId)
        );
      }
      if (args.tax_inclusive !== undefined && args.tax_inclusive !== null) {
        ctx.draft.tax_inclusive = Boolean(args.tax_inclusive);
      }
      if (args.discount !== undefined && args.discount !== null) {
        ctx.draft.discount = Math.max(0, Math.min(100, Number(args.discount) || 0));
        if (ctx.draft.discount > 0) ctx.draft.discount_amount = 0;
      }
      if (args.discount_amount !== undefined && args.discount_amount !== null) {
        ctx.draft.discount_amount = Math.max(0, Number(args.discount_amount) || 0);
        if (ctx.draft.discount_amount > 0) ctx.draft.discount = 0;
      }
      if (typeof args.date === 'string' && args.date.trim()) {
        ctx.draft.date = args.date.trim();
      }
      if (args.type === 'credit_note' || args.type === 'invoice') {
        ctx.draft.type = args.type;
      }
      if (args.ignore_stock !== undefined && args.ignore_stock !== null) {
        ctx.draft.ignore_stock = Boolean(args.ignore_stock);
      }
      if (args.business_id !== undefined && isPositiveIntId(String(args.business_id))) {
        const biz = await queryAsTenant(
          ctx.userId,
          (txn) => txn`
            SELECT id FROM businesses WHERE id = ${String(args.business_id)}::bigint AND user_id = ${ctx.userId}::uuid LIMIT 1
          `
        );
        if (biz.length > 0) ctx.draft.business_id = String(args.business_id);
      }
      if (args.category_id !== undefined && isPositiveIntId(String(args.category_id))) {
        const cat = await queryAsTenant(
          ctx.userId,
          (txn) => txn`
            SELECT id FROM categories WHERE id = ${String(args.category_id)}::bigint AND user_id = ${ctx.userId}::uuid LIMIT 1
          `
        );
        if (cat.length > 0) ctx.draft.category_id = String(args.category_id);
      }

      ctx.draft = recalculateAiDraft(ctx.draft);
      await persistDraft(ctx);
      return {
        status: 'updated',
        tax_inclusive: ctx.draft.tax_inclusive,
        discount: ctx.draft.discount,
        discount_amount: ctx.draft.discount_amount,
        ignore_stock: ctx.draft.ignore_stock,
        grand_total: ctx.draft.grand_total,
      };
    }

    case 'reset_draft': {
      const memories = await getActiveUserMemories(ctx.userId);
      ctx.draft = applyMemoriesToDraft(createEmptyAiDraft(), memories);
      await persistDraft(ctx);
      return { status: 'reset', draft: ctx.draft };
    }

    case 'propose_update_product': {
      const prodId = typeof args.product_id === 'string' ? args.product_id.trim() : '';
      const prodName = typeof args.product_name === 'string' ? args.product_name.trim() : '';

      const matches =
        prodId && isUuid(prodId)
          ? await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT id, name, rate, mrp, COALESCE(unit, 'Pcs') AS unit, stock_qty
                FROM product_rates
                WHERE id = ${prodId}::uuid AND user_id = ${ctx.userId}::uuid
                LIMIT 1
              `
            )
          : await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT id, name, rate, mrp, COALESCE(unit, 'Pcs') AS unit, stock_qty
                FROM product_rates
                WHERE user_id = ${ctx.userId}::uuid AND name ILIKE ${'%' + prodName + '%'}
                ORDER BY CASE WHEN LOWER(TRIM(name)) = LOWER(${prodName}) THEN 0 ELSE 1 END, name ASC
                LIMIT 5
              `
            );

      if (matches.length === 0) {
        return { found: false, error: `No product found matching "${prodName || prodId}"` };
      }

      const exact = matches.find(
        (m) => String(m.name).trim().toLowerCase() === prodName.toLowerCase()
      );
      if (!prodId && matches.length > 1 && !exact) {
        ctx.uiBlocks.push({
          type: 'candidate_picker',
          entity: 'product',
          prompt: `Multiple products matched "${prodName}". Which one would you like to update?`,
          candidates: matches.map((p) => ({
            id: String(p.id),
            label: String(p.name),
            detail: `Current Rate: ₹${Number(p.rate || 0).toFixed(2)}`,
            selectValue: `Update product "${String(p.name)}" (ID ${String(p.id)})`,
          })),
        });
        return { status: 'ambiguous', candidates: matches };
      }

      const target = exact || matches[0];
      const currentRate = Number(target.rate || 0);
      const newRate =
        args.new_rate !== undefined && Number.isFinite(Number(args.new_rate))
          ? Math.max(0, Number(args.new_rate))
          : currentRate;
      const newMrp =
        args.new_mrp !== undefined && Number.isFinite(Number(args.new_mrp))
          ? Math.max(0, Number(args.new_mrp))
          : null;
      const newUnit = normalizeUnitName(typeof args.new_unit === 'string' ? args.new_unit : null);
      const newStockQty =
        args.new_stock_qty !== undefined && Number.isFinite(Number(args.new_stock_qty))
          ? Math.max(0, Math.floor(Number(args.new_stock_qty)))
          : null;

      const idempotencyKey = `prod-${String(target.id)}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const actionId = await logAuditEvent({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        idempotencyKey,
        actionName: 'update_product',
        riskTier: 'write',
        entityType: 'product',
        entityId: String(target.id),
        summary: `Propose updating ${String(target.name)} rate from ₹${currentRate} to ₹${newRate}`,
        argsJson: {
          product_id: String(target.id),
          product_name: String(target.name),
          current_rate: currentRate,
          new_rate: newRate,
          new_mrp: newMrp,
          new_unit: newUnit,
          new_stock_qty: newStockQty,
        },
        status: 'pending',
      });

      ctx.uiBlocks.push({
        type: 'rate_editor',
        action_id: actionId,
        idempotency_key: idempotencyKey,
        product_id: String(target.id),
        product_name: String(target.name),
        current_rate: currentRate,
        suggested_rate: newRate,
        unit: newUnit || String(target.unit || 'Pcs'),
        mrp: newMrp ?? Number(target.mrp || 0),
        stock_qty:
          newStockQty ??
          (target.stock_qty !== null && target.stock_qty !== undefined
            ? Number(target.stock_qty)
            : null),
      });

      return {
        status: 'confirmation_required',
        action_id: actionId,
        product: target,
        proposed: { new_rate: newRate, new_mrp: newMrp, new_unit: newUnit, new_stock_qty: newStockQty },
      };
    }

    case 'propose_save_invoice': {
      if (ctx.draft.saved_invoice_id && ctx.draft.saved_invoice_number) {
        return {
          status: 'already_saved',
          invoice_number: ctx.draft.saved_invoice_number,
          message: `This draft was already saved as ${ctx.draft.saved_invoice_number}.`,
        };
      }
      if (!ctx.draft.customer_name.trim()) {
        return { error: 'Customer name is missing from the draft' };
      }
      if (ctx.draft.items.length === 0) {
        return { error: 'At least one item is required before saving an invoice' };
      }

      const idempotencyKey = `save-inv-${ctx.conversationId}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const actionId = await logAuditEvent({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        idempotencyKey,
        actionName: 'save_invoice',
        riskTier: 'write',
        entityType: 'invoice',
        summary: `Propose saving ${ctx.draft.tax_inclusive ? 'Tax ' : ''}invoice for ${ctx.draft.customer_name} (₹${ctx.draft.grand_total.toFixed(2)})`,
        argsJson: { draft: ctx.draft },
        status: 'pending',
      });

      const details: Array<{ label: string; value: string }> = [
        { label: 'Customer', value: ctx.draft.customer_name },
        { label: 'Bill Type', value: ctx.draft.tax_inclusive ? 'Tax Bill (GST 5%)' : 'Normal Bill' },
        { label: 'Items', value: `${ctx.draft.items.length} items (${ctx.draft.total_qty} total qty)` },
      ];
      if (ctx.draft.effective_discount_amount > 0) {
        details.push({
          label: 'Discount',
          value:
            ctx.draft.discount > 0
              ? `${ctx.draft.discount}% (-₹${ctx.draft.effective_discount_amount.toFixed(2)})`
              : `-₹${ctx.draft.effective_discount_amount.toFixed(2)}`,
        });
      }
      if (ctx.draft.ignore_stock) {
        details.push({ label: 'Stock Mode', value: 'Bypassed (stock unchanged)' });
      }
      details.push({ label: 'Grand Total', value: `₹${ctx.draft.grand_total.toFixed(2)}` });

      ctx.uiBlocks.push({
        type: 'confirm_action',
        action_id: actionId,
        idempotency_key: idempotencyKey,
        action_type: 'save_invoice',
        title: `Ready to Save ${ctx.draft.type === 'credit_note' ? 'Credit Note' : 'Invoice'}`,
        summary: `Please confirm saving this invoice for ${ctx.draft.customer_name}.`,
        details,
        confirm_label: 'Save Invoice',
        variant: 'primary',
      });

      return {
        status: 'confirmation_required',
        action_id: actionId,
        customer_name: ctx.draft.customer_name,
        grand_total: ctx.draft.grand_total,
        total_qty: ctx.draft.total_qty,
      };
    }

    case 'propose_record_payment': {
      const invId = typeof args.invoice_id === 'string' ? args.invoice_id.trim() : '';
      const invNum = typeof args.invoice_number === 'string' ? args.invoice_number.trim() : '';
      const status =
        typeof args.payment_status === 'string' &&
        ['paid', 'partial', 'unpaid'].includes(args.payment_status)
          ? args.payment_status
          : 'paid';

      const rows =
        invId && isUuid(invId)
          ? await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT id, invoice_number, customer_name, grand_total, payment_status, amount_paid
                FROM invoices
                WHERE id = ${invId}::uuid AND user_id = ${ctx.userId}::uuid AND COALESCE(is_deleted, false) = false
                LIMIT 1
              `
            )
          : await queryAsTenant(
              ctx.userId,
              (txn) => txn`
                SELECT id, invoice_number, customer_name, grand_total, payment_status, amount_paid
                FROM invoices
                WHERE user_id = ${ctx.userId}::uuid
                  AND COALESCE(is_deleted, false) = false
                  AND LOWER(TRIM(invoice_number)) = LOWER(TRIM(${invNum}))
                LIMIT 1
              `
            );

      if (rows.length === 0) return { error: 'Invoice not found' };
      const inv = rows[0];
      const grandTotal = Number(inv.grand_total || 0);
      const amountPaid =
        status === 'paid'
          ? grandTotal
          : status === 'partial'
            ? Math.max(0, Math.min(grandTotal, Number(args.amount_paid || 0)))
            : 0;
      const notes = typeof args.payment_notes === 'string' ? args.payment_notes.trim().slice(0, 500) : '';

      const idempotencyKey = `pay-${String(inv.id)}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const actionId = await logAuditEvent({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        idempotencyKey,
        actionName: 'record_payment',
        riskTier: 'write',
        entityType: 'invoice',
        entityId: String(inv.id),
        summary: `Propose setting ${String(inv.invoice_number)} payment status to ${status} (₹${amountPaid.toFixed(2)})`,
        argsJson: {
          invoice_id: String(inv.id),
          invoice_number: String(inv.invoice_number),
          payment_status: status,
          amount_paid: amountPaid,
          payment_notes: notes,
        },
        status: 'pending',
      });

      ctx.uiBlocks.push({
        type: 'confirm_action',
        action_id: actionId,
        idempotency_key: idempotencyKey,
        action_type: 'record_payment',
        title: `Update Payment — ${String(inv.invoice_number)}`,
        summary: `Confirm changing payment status for ${String(inv.customer_name)}.`,
        details: [
          { label: 'Invoice', value: String(inv.invoice_number) },
          { label: 'Current Status', value: String(inv.payment_status || 'unpaid').toUpperCase() },
          { label: 'New Status', value: status.toUpperCase() },
          { label: 'Amount Paid', value: `₹${amountPaid.toFixed(2)} / ₹${grandTotal.toFixed(2)}` },
        ],
        confirm_label: 'Confirm Payment Update',
        variant: 'primary',
      });

      return { status: 'confirmation_required', action_id: actionId, invoice: inv };
    }

    case 'propose_delete_record': {
      const entityType = String(args.entity_type || '').trim().toLowerCase();
      if (!['invoice', 'product', 'customer'].includes(entityType)) {
        return { error: 'entity_type must be invoice, product, or customer.' };
      }

      const entityId = typeof args.entity_id === 'string' ? args.entity_id.trim() : '';
      const q = typeof args.query === 'string' ? args.query.trim() : '';

      if (!entityId && !q) {
        return { error: `Specify which ${entityType} name, number, or ID you want to delete.` };
      }

      let matches: Array<Record<string, unknown>> = [];
      if (entityType === 'invoice') {
        matches =
          entityId && isUuid(entityId)
            ? await queryAsTenant(
                ctx.userId,
                (txn) => txn`
                  SELECT id, invoice_number, customer_name, date::text AS date, grand_total, COALESCE(payment_status, 'unpaid') AS payment_status
                  FROM invoices
                  WHERE id = ${entityId}::uuid AND user_id = ${ctx.userId}::uuid AND COALESCE(is_deleted, false) = false
                  LIMIT 1
                `
              )
            : await queryAsTenant(
                ctx.userId,
                (txn) => txn`
                  SELECT id, invoice_number, customer_name, date::text AS date, grand_total, COALESCE(payment_status, 'unpaid') AS payment_status
                  FROM invoices
                  WHERE user_id = ${ctx.userId}::uuid
                    AND COALESCE(is_deleted, false) = false
                    AND (
                      LOWER(TRIM(invoice_number)) = LOWER(TRIM(${q}))
                      OR invoice_number ILIKE ${`%${q}%`}
                      OR customer_name ILIKE ${`%${q}%`}
                    )
                  ORDER BY
                    (LOWER(TRIM(invoice_number)) = LOWER(TRIM(${q}))) DESC,
                    date DESC,
                    created_at DESC
                  LIMIT 6
                `
              );
      } else if (entityType === 'product') {
        matches =
          entityId && isUuid(entityId)
            ? await queryAsTenant(
                ctx.userId,
                (txn) => txn`
                  SELECT id, name, rate, mrp, COALESCE(unit, 'Pcs') AS unit, stock_qty
                  FROM product_rates
                  WHERE id = ${entityId}::uuid AND user_id = ${ctx.userId}::uuid
                  LIMIT 1
                `
              )
            : await queryAsTenant(
                ctx.userId,
                (txn) => txn`
                  SELECT id, name, rate, mrp, COALESCE(unit, 'Pcs') AS unit, stock_qty
                  FROM product_rates
                  WHERE user_id = ${ctx.userId}::uuid
                    AND (
                      LOWER(TRIM(name)) = LOWER(TRIM(${q}))
                      OR name ILIKE ${`%${q}%`}
                      OR hsn ILIKE ${`%${q}%`}
                    )
                  ORDER BY (LOWER(TRIM(name)) = LOWER(TRIM(${q}))) DESC, name ASC
                  LIMIT 6
                `
              );
      } else {
        matches =
          entityId && isUuid(entityId)
            ? await queryAsTenant(
                ctx.userId,
                (txn) => txn`
                  SELECT id, name, phone, address, gstin
                  FROM customers
                  WHERE id = ${entityId}::uuid AND user_id = ${ctx.userId}::uuid
                  LIMIT 1
                `
              )
            : await queryAsTenant(
                ctx.userId,
                (txn) => txn`
                  SELECT id, name, phone, address, gstin
                  FROM customers
                  WHERE user_id = ${ctx.userId}::uuid
                    AND (
                      LOWER(TRIM(name)) = LOWER(TRIM(${q}))
                      OR name ILIKE ${`%${q}%`}
                      OR phone ILIKE ${`%${q}%`}
                    )
                  ORDER BY (LOWER(TRIM(name)) = LOWER(TRIM(${q}))) DESC, name ASC
                  LIMIT 6
                `
              );
      }

      if (matches.length === 0) {
        return { error: `No active ${entityType} matched "${entityId || q}".` };
      }

      // Narrow to exact match if unique exact label matches
      const exactMatches =
        entityType === 'invoice'
          ? matches.filter(
              (m) => String(m.invoice_number || '').trim().toLowerCase() === q.toLowerCase()
            )
          : matches.filter((m) => String(m.name || '').trim().toLowerCase() === q.toLowerCase());

      if (matches.length > 1 && exactMatches.length !== 1) {
        ctx.uiBlocks.push({
          type: 'candidate_picker',
          entity: entityType as 'invoice' | 'product' | 'customer',
          prompt: `Multiple ${entityType}s match "${q}". Select which one to delete:`,
          candidates: matches.map((m) => ({
            id: String(m.id),
            label:
              entityType === 'invoice'
                ? `${m.invoice_number} — ${m.customer_name}`
                : String(m.name),
            detail:
              entityType === 'invoice'
                ? `${m.date} • ₹${Number(m.grand_total).toFixed(2)} • ${String(m.payment_status).toUpperCase()}`
                : entityType === 'product'
                  ? `Rate ₹${Number(m.rate).toFixed(2)}/${m.unit} • Stock ${m.stock_qty ?? 'N/A'}`
                  : String(m.phone || m.address || 'Customer profile'),
            selectValue: `Prepare delete confirmation for ${entityType} id "${m.id}"`,
          })),
        });
        return { status: 'needs_clarification', candidates: matches };
      }

      const target = exactMatches.length === 1 ? exactMatches[0] : matches[0];
      const targetId = String(target.id);
      const label =
        entityType === 'invoice'
          ? `${String(target.invoice_number)} — ${String(target.customer_name)}`
          : String(target.name);

      const actionId = await logAuditEvent({
        userId: ctx.userId,
        conversationId: ctx.conversationId,
        actionName: 'delete_record',
        riskTier: 'write',
        entityType,
        entityId: targetId,
        summary: `Delete ${entityType}: ${label}`,
        status: 'pending',
        argsJson: {
          entity_type: entityType,
          entity_id: targetId,
          entity_label: label,
        },
      });
      ctx.createdActionIdsInTurn?.add(actionId);

      const details =
        entityType === 'invoice'
          ? [
              { label: 'Invoice', value: String(target.invoice_number) },
              { label: 'Customer', value: String(target.customer_name) },
              { label: 'Date / Total', value: `${String(target.date)} • ₹${Number(target.grand_total).toFixed(2)}` },
              { label: 'Safety', value: 'Soft-delete (GST numbering stays intact)' },
            ]
          : entityType === 'product'
            ? [
                { label: 'Product', value: String(target.name) },
                { label: 'Rate / Unit', value: `₹${Number(target.rate).toFixed(2)} / ${String(target.unit)}` },
                { label: 'Stock', value: target.stock_qty !== null && target.stock_qty !== undefined ? String(target.stock_qty) : 'Untracked' },
                { label: 'Impact', value: 'Removed from catalog (historical bills kept)' },
              ]
            : [
                { label: 'Customer', value: String(target.name) },
                { label: 'Phone', value: String(target.phone || '—') },
                { label: 'Address', value: String(target.address || '—') },
                { label: 'Impact', value: 'Removed from directory (historical bills kept)' },
              ];

      const confirmLabels: Record<string, string> = {
        invoice: 'Confirm Delete Invoice',
        product: 'Confirm Delete Product',
        customer: 'Confirm Delete Customer',
      };

      ctx.uiBlocks.push({
        type: 'confirm_action',
        action_id: actionId,
        idempotency_key: actionId,
        action_type: 'delete_record',
        title: `Delete ${entityType.charAt(0).toUpperCase() + entityType.slice(1)}?`,
        summary: `Confirm permanent action on ${label}. Please verify before proceeding.`,
        details,
        confirm_label: confirmLabels[entityType],
        variant: 'danger',
      });

      return {
        status: 'confirmation_required',
        action_id: actionId,
        entity_type: entityType,
        target: label,
      };
    }

    case 'manage_user_memory': {
      const action = String(args.action || 'save').toLowerCase();
      const scope = args.scope === 'short_term' ? 'short_term' : 'long_term';
      const memoryKey = typeof args.memory_key === 'string' ? args.memory_key.trim() : '';
      if (!memoryKey) {
        return { error: 'memory_key is required.' };
      }

      if (action === 'forget') {
        const removed = await deleteUserMemory(ctx.userId, {
          scope: args.scope === 'long_term' || args.scope === 'short_term' ? scope : undefined,
          memory_key: memoryKey,
        });
        if (/ignore_stock|skip_stock|stock/.test(memoryKey.toLowerCase())) {
          ctx.draft.ignore_stock = false;
          await persistDraft(ctx);
        }
        ctx.syncTopics.add('ai_memories');
        return { status: removed ? 'forgotten' : 'not_found', memory_key: memoryKey };
      }

      const memoryValue =
        typeof args.memory_value === 'string' ? args.memory_value.trim() : '';
      const structured: Record<string, unknown> = {};
      if (typeof args.ignore_stock === 'boolean') {
        structured.ignore_stock = args.ignore_stock;
      }
      if (typeof args.default_tax_inclusive === 'boolean') {
        structured.default_tax_inclusive = args.default_tax_inclusive;
      }

      const saved = await saveUserMemory(ctx.userId, {
        scope,
        memory_key: memoryKey,
        memory_value: memoryValue,
        structured_json: structured,
        ttl_days: args.ttl_days !== undefined ? Number(args.ttl_days) : undefined,
      });

      let appliedToDraft = false;
      if (typeof saved.structured_json?.ignore_stock === 'boolean') {
        ctx.draft.ignore_stock = saved.structured_json.ignore_stock;
        appliedToDraft = true;
      }
      if (
        typeof saved.structured_json?.default_tax_inclusive === 'boolean' &&
        ctx.draft.items.length === 0
      ) {
        ctx.draft.tax_inclusive = saved.structured_json.default_tax_inclusive;
        appliedToDraft = true;
      }
      if (appliedToDraft) {
        ctx.draft = recalculateAiDraft(ctx.draft);
        await persistDraft(ctx);
      }

      ctx.syncTopics.add('ai_memories');
      return {
        status: 'saved',
        memory: saved,
        applied_to_current_draft: appliedToDraft,
      };
    }

    case 'execute_confirmed_action': {
      if (!isAffirmativeConfirmation(ctx.lastUserMessage)) {
        return {
          error:
            'Explicit user confirmation is required before executing this operation. Ask the user to confirm.',
        };
      }

      let actionId = typeof args.action_id === 'string' ? args.action_id.trim() : '';
      let targetActionName = '';
      if (!actionId || !isUuid(actionId)) {
        const latest = await queryAsTenant<{ id: string; action_name: string }>(
          ctx.userId,
          (txn) => txn`
            SELECT id, action_name FROM ai_audit_logs
            WHERE user_id = ${ctx.userId}::uuid
              AND conversation_id = ${ctx.conversationId}::uuid
              AND status = 'pending'
            ORDER BY created_at DESC
            LIMIT 1
          `
        );
        if (latest.length === 0) {
          return { error: 'No pending action awaiting confirmation was found in this conversation.' };
        }
        actionId = latest[0].id;
        targetActionName = String(latest[0].action_name);
      } else {
        const meta = await queryAsTenant<{ action_name: string }>(
          ctx.userId,
          (txn) => txn`
            SELECT action_name FROM ai_audit_logs
            WHERE id = ${actionId}::uuid AND user_id = ${ctx.userId}::uuid
            LIMIT 1
          `
        );
        targetActionName = meta[0] ? String(meta[0].action_name) : '';
      }

      // Mandatory 2-step safety gate for delete_record: NEVER auto-delete in the same turn it was proposed
      if (
        targetActionName === 'delete_record' &&
        (ctx.createdActionIdsInTurn?.has(actionId) ||
          (ctx.priorPendingActions && !ctx.priorPendingActions.has(actionId)))
      ) {
        return {
          error:
            'Deletion requires explicit confirmation in a separate message or by clicking the red Confirm Delete button first.',
        };
      }

      const outcome = await executePendingAiAction({ userId: ctx.userId, actionId });
      if (outcome.updatedDraft) {
        ctx.draft = outcome.updatedDraft;
      }
      ctx.uiBlocks.push(outcome.receipt);
      for (const t of outcome.receipt.sync_topics) ctx.syncTopics.add(t);
      return outcome;
    }

    case 'present_quick_replies': {
      const options = Array.isArray(args.options)
        ? (args.options as Array<{ label: string; value: string; style?: 'primary' | 'secondary' | 'warning' }>)
            .filter((o) => o && typeof o.label === 'string' && typeof o.value === 'string')
            .slice(0, 6)
        : [];
      if (options.length > 0) {
        ctx.uiBlocks.push({ type: 'quick_replies', options });
      }
      return { presented: options.length };
    }

    default:
      return { error: `Unknown tool: ${name}` };
  }
}

async function bindCustomerToDraft(
  cust: Record<string, unknown>,
  ctx: ToolExecutionContext,
  applyPrevDisc: boolean
): Promise<Record<string, unknown>> {
  const custName = String(cust.name);
  const [unpaidRows, discRows] = await runAsTenant(ctx.userId, (txn) => [
    txn`
      SELECT COALESCE(SUM(GREATEST(0, grand_total - COALESCE(amount_paid, 0))), 0) AS total_outstanding
      FROM invoices
      WHERE user_id = ${ctx.userId}::uuid
        AND LOWER(TRIM(customer_name)) = LOWER(TRIM(${custName}))
        AND COALESCE(is_deleted, false) = false
        AND COALESCE(type, 'invoice') != 'credit_note'
        AND COALESCE(payment_status, 'unpaid') != 'paid'
    `,
    txn`
      SELECT invoice_number, discount, discount_amount
      FROM invoices
      WHERE user_id = ${ctx.userId}::uuid
        AND LOWER(TRIM(customer_name)) = LOWER(TRIM(${custName}))
        AND COALESCE(is_deleted, false) = false
        AND (COALESCE(discount, 0) > 0 OR COALESCE(discount_amount, 0) > 0)
      ORDER BY date DESC, created_at DESC
      LIMIT 1
    `,
  ]);

  const outstanding = Number(unpaidRows[0]?.total_outstanding || 0);
  const prevDisc = discRows[0]
    ? {
        discount: Number(discRows[0].discount || 0),
        discount_amount: Number(discRows[0].discount_amount || 0),
        invoice_number: String(discRows[0].invoice_number || ''),
      }
    : null;

  ctx.draft.customer_id = String(cust.id);
  ctx.draft.customer_name = custName;
  ctx.draft.customer_address = cust.address ? String(cust.address) : '';
  ctx.draft.customer_phone = cust.phone ? String(cust.phone) : '';
  ctx.draft.customer_gstin = cust.gstin ? String(cust.gstin) : '';
  ctx.draft.customer_outstanding = outstanding;
  ctx.draft.customer_prev_discount = prevDisc;

  if (applyPrevDisc && prevDisc && ctx.draft.discount === 0 && ctx.draft.discount_amount === 0) {
    if (prevDisc.discount > 0) ctx.draft.discount = prevDisc.discount;
    else if (prevDisc.discount_amount > 0) ctx.draft.discount_amount = prevDisc.discount_amount;
  }

  ctx.draft = recalculateAiDraft(ctx.draft);
  await persistDraft(ctx);

  // If customer has recurring discount history and draft has no discount yet, surface quick replies
  if (
    prevDisc &&
    !applyPrevDisc &&
    ctx.draft.discount === 0 &&
    ctx.draft.discount_amount === 0
  ) {
    const discLabel =
      prevDisc.discount > 0 ? `${prevDisc.discount}%` : `₹${prevDisc.discount_amount}`;
    ctx.uiBlocks.push({
      type: 'quick_replies',
      options: [
        {
          label: `Apply ${discLabel} previous discount`,
          value: `Apply ${discLabel} discount for ${custName}`,
          style: 'primary',
        },
        {
          label: 'No discount',
          value: 'No discount for this invoice',
          style: 'secondary',
        },
      ],
    });
  }

  await logAuditEvent({
    userId: ctx.userId,
    conversationId: ctx.conversationId,
    actionName: 'set_draft_customer',
    riskTier: 'draft',
    entityType: 'customer',
    entityId: String(cust.id),
    summary: `Bound customer ${custName} to active invoice draft`,
    argsJson: { customer_id: cust.id, customer_name: custName },
  });

  return {
    status: 'bound_customer',
    customer: { id: cust.id, name: cust.name, phone: cust.phone, gstin: cust.gstin },
    outstanding_balance: outstanding,
    previous_discount: prevDisc,
  };
}
