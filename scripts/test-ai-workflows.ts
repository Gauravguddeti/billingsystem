import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as dotenv from 'dotenv';
import { neon } from '@neondatabase/serverless';

dotenv.config({ path: '.env.local' });

async function main() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL missing');
  }

  const { queryAsTenant, runAsTenant } = await import('../lib/db');
  const { createEmptyAiDraft } = await import('../lib/ai/draft-utils');
  const { executeAiTool } = await import('../lib/ai/tools');
  const { executePendingAiAction } = await import('../lib/ai/confirm-executor');
  const { runAiConversationTurn } = await import('../lib/ai/orchestrator');

  const sql = neon(process.env.DATABASE_URL);
  const userA = randomUUID();
  const userB = randomUUID();

  console.log(`🧪 Running Billing 2.0 AI & Tool E2E Tests (ephemeral user ${userA})...`);

  try {
    // Seed isolated catalog, customer, and historical invoice for userA
    const convId = randomUUID();
    const amsulId = randomUUID();
    const amsulSyrupId = randomUUID();
    const pachakId = randomUUID();
    const ramId = randomUUID();
    const oldInvId = randomUUID();

    await runAsTenant(userA, (txn) => [
      txn`
        INSERT INTO businesses (user_id, name, gstin, upi_id, is_default)
        VALUES (${userA}::uuid, 'Test Enterprise', '27TESTG1234F1Z5', 'test@upi', TRUE)
      `,
      txn`
        INSERT INTO product_rates (id, user_id, name, rate, mrp, hsn, unit, stock_qty)
        VALUES
          (${amsulId}::uuid, ${userA}::uuid, 'Amsul', 120, 150, '21069099', 'Dozen', 3),
          (${amsulSyrupId}::uuid, ${userA}::uuid, 'Amsul Syrup', 180, 210, '21069099', 'Pcs', 50),
          (${pachakId}::uuid, ${userA}::uuid, 'Pachak', 80, 100, '21069099', 'Pcs', 20)
      `,
      txn`
        INSERT INTO customers (id, user_id, name, address, phone)
        VALUES (${ramId}::uuid, ${userA}::uuid, 'Ram Enterprises', 'Pune Market', '9876543210')
      `,
      txn`
        INSERT INTO invoices (
          id, user_id, invoice_number, date, customer_name, tax_inclusive,
          discount, subtotal, discount_amount, after_discount, taxable_amount,
          cgst, sgst, igst, grand_total, total_quantity, total_items,
          amount_words, payment_status, amount_paid, type
        ) VALUES (
          ${oldInvId}::uuid, ${userA}::uuid, 'INV-001', '2026-11-15'::date, 'Ram Enterprises', false,
          5, 1100, 55, 1045, 1045, 0, 0, 0, 1045, 10, 1,
          'One Thousand Forty Five Rupees Only', 'partial', 445, 'invoice'
        )
      `,
      txn`
        INSERT INTO invoice_items (
          invoice_id, item_name, hsn, quantity, unit, rate,
          free_qty, free_unit, discount, base_amount, cgst, sgst, total, mrp, discount_amount, sort_order
        ) VALUES (
          ${oldInvId}::uuid, 'Amsul', '21069099', 10, 'Dozen', 110,
          0, 'Dozen', 0, 1100, 0, 0, 1100, 150, 0, 0
        )
      `,
      txn`
        INSERT INTO ai_conversations (id, user_id, title, draft_json)
        VALUES (${convId}::uuid, ${userA}::uuid, 'Tool Test Thread', ${JSON.stringify(createEmptyAiDraft())}::jsonb)
      `,
    ]);

    const ctx = {
      userId: userA,
      conversationId: convId,
      draft: createEmptyAiDraft(),
      uiBlocks: [] as never[],
      syncTopics: new Set<string>(),
      lastUserMessage: 'check',
    };

    // 1. Product rate lookup
    const searchProdRes = (await executeAiTool(
      'search_products',
      JSON.stringify({ query: 'Amsul' }),
      ctx
    )) as { count: number; products: Array<{ name: string; rate: number }> };
    assert.equal(searchProdRes.count, 2);
    assert.equal(Number(searchProdRes.products[0].rate), 120);
    console.log('   ✅ Test 1: Product rate lookup verified');

    // 2. Propose & confirm product rate update (120 -> 135)
    const propUpdate = (await executeAiTool(
      'propose_update_product',
      JSON.stringify({ product_name: 'Amsul', new_rate: 135 }),
      ctx
    )) as { status: string; action_id: string };
    assert.equal(propUpdate.status, 'confirmation_required');
    const confirmUpdate = await executePendingAiAction({
      userId: userA,
      actionId: propUpdate.action_id,
    });
    assert.equal(confirmUpdate.ok, true);
    const [amsulRow] = await queryAsTenant<{ rate: string }>(
      userA,
      (txn) => txn`SELECT rate FROM product_rates WHERE id = ${amsulId}::uuid`
    );
    assert.equal(Number(amsulRow.rate), 135);
    console.log('   ✅ Test 2: Product rate update persisted & verified (₹120 -> ₹135)');

    // 3. Unauthorized cross-user action execution rejected (RLS + user_id check)
    await assert.rejects(() =>
      executePendingAiAction({ userId: userB, actionId: propUpdate.action_id })
    );
    console.log('   ✅ Test 3: Cross-tenant action execution rejected');

    // 4. Customer search, actual outstanding balance (1045 - 445 = 600), and historical item rate (₹110!)
    const insights = (await executeAiTool(
      'get_customer_insights',
      JSON.stringify({ customer_name: 'Ram Enterprises', product_query: 'Amsul' }),
      ctx
    )) as {
      outstanding_balance: number;
      discount_history: Array<{ discount: string }>;
      historical_product_rates: Array<{ rate: string }>;
    };
    assert.equal(insights.outstanding_balance, 600);
    assert.equal(Number(insights.discount_history[0].discount), 5);
    assert.equal(Number(insights.historical_product_rates[0].rate), 110);
    console.log('   ✅ Test 4: Outstanding balance (₹600), 5% discount pattern, and historical price (₹110) verified');

    // 5. Fuzzy product disambiguation (when query matches multiple items with no exact match)
    const ambigRes = (await executeAiTool(
      'upsert_draft_item',
      JSON.stringify({ action: 'add', item_name: 'Ams', quantity: 1 }),
      ctx
    )) as { status: string; candidates?: unknown[] };
    assert.equal(ambigRes.status, 'ambiguous_product');
    assert.ok((ambigRes.candidates?.length || 0) >= 2);
    console.log('   ✅ Test 5: Ambiguous product candidate disambiguation verified');

    // 6. Customer binding + historical discount prompt + unit mismatch + stock shortage
    await executeAiTool(
      'set_draft_customer',
      JSON.stringify({ customer_name: 'Ram Enterprises' }),
      ctx
    );
    const stockUnitRes = (await executeAiTool(
      'upsert_draft_item',
      JSON.stringify({ action: 'add', item_name: 'Amsul', quantity: 5, unit: 'Pcs' }),
      ctx
    )) as {
      status: string;
      stock_shortage: { available_stock: number; requested: number } | null;
      unit_mismatch: { requested_unit: string; configured_unit: string } | null;
    };
    assert.equal(stockUnitRes.status, 'stock_shortage');
    assert.equal(stockUnitRes.stock_shortage?.available_stock, 3);
    assert.equal(stockUnitRes.unit_mismatch?.requested_unit, 'Pcs');
    assert.equal(stockUnitRes.unit_mismatch?.configured_unit, 'Dozen');
    console.log('   ✅ Test 6: Stock shortage & unit mismatch detection verified');

    // 7. Reject unconfirmed execute_confirmed_action when user did NOT say yes
    ctx.lastUserMessage = 'Actually wait';
    const rejectedExec = (await executeAiTool('execute_confirmed_action', '{}', ctx)) as {
      error?: string;
    };
    assert.ok(rejectedExec.error);
    console.log('   ✅ Test 7: Unconfirmed write execution blocked cleanly');

    // 8. Bypass stock preference remembered + conversational draft edit + idempotent save
    await executeAiTool(
      'update_draft_settings',
      JSON.stringify({ ignore_stock: true, discount: 5 }),
      ctx
    );
    await executeAiTool(
      'upsert_draft_item',
      JSON.stringify({ action: 'update', item_name: 'Amsul', quantity: 5, unit: 'Dozen' }),
      ctx
    );
    await executeAiTool(
      'upsert_draft_item',
      JSON.stringify({ action: 'add', item_name: 'Pachak', quantity: 10 }),
      ctx
    );
    // Modify quantity and remove Pachak conversationally
    await executeAiTool(
      'upsert_draft_item',
      JSON.stringify({ action: 'update', item_name: 'Amsul', quantity: 4 }),
      ctx
    );
    await executeAiTool(
      'upsert_draft_item',
      JSON.stringify({ action: 'remove', item_name: 'Pachak' }),
      ctx
    );

    // Propose save & double-trigger confirm concurrently -> must create ONLY 1 invoice without modifying Amsul stock (3)!
    const saveProp = (await executeAiTool('propose_save_invoice', '{}', ctx)) as {
      status: string;
      action_id: string;
    };
    assert.equal(saveProp.status, 'confirmation_required');

    const [saveRes1, saveRes2] = await Promise.all([
      executePendingAiAction({ userId: userA, actionId: saveProp.action_id }),
      executePendingAiAction({ userId: userA, actionId: saveProp.action_id }),
    ]);
    assert.equal(saveRes1.ok, true);
    assert.equal(saveRes2.ok, true);
    assert.equal(saveRes1.receipt.invoice_number, saveRes2.receipt.invoice_number);
    assert.ok(saveRes1.alreadyExecuted || saveRes2.alreadyExecuted);

    const [invCountRow] = await queryAsTenant<{ cnt: number }>(
      userA,
      (txn) => txn`SELECT COUNT(*)::int AS cnt FROM invoices WHERE user_id = ${userA}::uuid`
    );
    assert.equal(invCountRow.cnt, 2); // INV-001 + exactly 1 new INV-002 (no duplicate!)

    // Verify AI table RLS isolation from userB
    const [bConvs, bMsgs, bAudit] = await runAsTenant(userB, (txn) => [
      txn`SELECT id FROM ai_conversations`,
      txn`SELECT id FROM ai_messages`,
      txn`SELECT id FROM ai_audit_logs`,
    ]);
    assert.equal(bConvs.length, 0);
    assert.equal(bMsgs.length, 0);
    assert.equal(bAudit.length, 0);

    const [amsulAfterBypass] = await queryAsTenant<{ stock_qty: number }>(
      userA,
      (txn) => txn`SELECT stock_qty FROM product_rates WHERE id = ${amsulId}::uuid`
    );
    assert.equal(Number(amsulAfterBypass.stock_qty), 3); // Stock untouched when bypassed!
    console.log(
      `   ✅ Test 8: Idempotent concurrent invoice save (${saveRes1.receipt.invoice_number}) & stock-bypass preservation verified`
    );

    // 9. Stock deduction DOES run when stock check is NOT bypassed
    const convStockId = randomUUID();
    await queryAsTenant(
      userA,
      (txn) => txn`
        INSERT INTO ai_conversations (id, user_id, title, draft_json)
        VALUES (${convStockId}::uuid, ${userA}::uuid, 'Stock Deduct Thread', ${JSON.stringify(createEmptyAiDraft())}::jsonb)
      `
    );
    const ctxStock = {
      userId: userA,
      conversationId: convStockId,
      draft: createEmptyAiDraft(),
      uiBlocks: [] as never[],
      syncTopics: new Set<string>(),
      lastUserMessage: 'save',
    };
    await executeAiTool('set_draft_customer', JSON.stringify({ customer_name: 'Ram Enterprises' }), ctxStock);
    await executeAiTool('upsert_draft_item', JSON.stringify({ action: 'add', item_name: 'Pachak', quantity: 4 }), ctxStock);
    const propStockSave = (await executeAiTool('propose_save_invoice', '{}', ctxStock)) as { action_id: string };
    const savedStockRes = await executePendingAiAction({ userId: userA, actionId: propStockSave.action_id });
    assert.equal(savedStockRes.ok, true);
    const [pachakAfter] = await queryAsTenant<{ stock_qty: number }>(
      userA,
      (txn) => txn`SELECT stock_qty FROM product_rates WHERE id = ${pachakId}::uuid`
    );
    assert.equal(Number(pachakAfter.stock_qty), 16); // 20 - 4 = 16
    console.log('   ✅ Test 9: Normal invoice stock deduction (20 -> 16) verified');

    // 10. Live Groq LLM end-to-end tool-calling & streaming workflow
    if (process.env.GROQ_API_KEY) {
      console.log('   🤖 Running live Groq multi-turn conversational workflow...');
      const t1 = await runAiConversationTurn({
        userId: userA,
        userMessage: 'What is the current rate of Amsul?',
      });
      console.log('      Turn 1 reply:', t1.content.slice(0, 100));
      assert.ok(t1.content.includes('135'), `Expected ₹135 in reply, got: ${t1.content}`);

      const t2 = await runAiConversationTurn({
        userId: userA,
        conversationId: t1.conversation_id,
        userMessage: 'How much does Ram Enterprises owe us right now?',
      });
      console.log('      Turn 2 reply:', t2.content.slice(0, 100));
      assert.ok(t2.content.length > 10);

      const t3 = await runAiConversationTurn({
        userId: userA,
        conversationId: t1.conversation_id,
        userMessage:
          'Create an invoice for Ram Enterprises with 2 Pcs of Pachak, no discount, and prepare confirmation to save.',
        onEvent: (ev) => {
          if (ev.type === 'tool_status') console.log('      [Turn 3 tool]:', ev.tool);
        },
      });
      console.log('      Turn 3 reply:', t3.content.slice(0, 100), 'items:', t3.draft.items.length);
      assert.equal(t3.draft.customer_name, 'Ram Enterprises');
      assert.ok(t3.draft.items.some((i) => i.item_name === 'Pachak' && Number(i.quantity) === 2));

      const t4 = await runAiConversationTurn({
        userId: userA,
        conversationId: t1.conversation_id,
        userMessage: 'Yes, save the invoice now.',
        onEvent: (ev) => {
          if (ev.type === 'tool_status') console.log('      [Turn 4 tool]:', ev.tool);
        },
      });
      console.log('      Turn 4 reply:', t4.content.slice(0, 100), 'saved:', t4.draft.saved_invoice_number);
      assert.ok(
        t4.draft.saved_invoice_number || t4.ui_blocks.some((b) => b.type === 'action_receipt'),
        `Expected saved invoice verification in turn 4: ${t4.content}`
      );
      console.log(`   ✅ Test 10: Live Groq conversational E2E passed (${t4.draft.saved_invoice_number || 'confirmed'})`);
    } else {
      console.log('   ⚠️ Skipped live Groq test (GROQ_API_KEY not set)');
    }

    console.log('\n🎉 All Billing 2.0 AI & Multi-Tenant DB workflow tests passed!');
  } finally {
    await sql`DELETE FROM ai_audit_logs WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM ai_messages WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM ai_conversations WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE user_id IN (${userA}::uuid, ${userB}::uuid))`;
    await sql`DELETE FROM invoices WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM customers WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM product_rates WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM categories WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM businesses WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    await sql`DELETE FROM user_invoice_sequences WHERE user_id IN (${userA}::uuid, ${userB}::uuid)`;
    console.log('   🧹 Cleaned up all AI E2E test records');
  }
}

main().catch((err) => {
  console.error('❌ Billing 2.0 AI test suite failed:', err);
  process.exit(1);
});
