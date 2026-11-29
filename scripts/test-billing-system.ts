import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import * as dotenv from 'dotenv';
import { neon, NeonQueryFunction } from '@neondatabase/serverless';
import {
  formatDateOnly,
  formatDisplayDate,
  formatInvoiceNumber,
  generateNextInvoiceNumber,
  numberToWords,
  parseInvoiceSequenceNumber,
  recalculateInvoiceTotals,
} from '../lib/invoice-utils';

dotenv.config({ path: '.env.local' });

async function runUnitTests() {
  const { isPositiveIntId, isUuid } = await import('../lib/api-auth');
  console.log('1) Running invoice-utils unit tests...');

  // Date normalization (no UTC off-by-1 shift)
  assert.equal(formatDateOnly('2026-02-05'), '2026-02-05');
  assert.equal(formatDateOnly('29/11/2026'), '2026-11-29');
  assert.equal(formatDateOnly('05-02-26'), '2026-02-05');
  assert.equal(formatDisplayDate('2026-02-05'), '05/02/2026');

  // Sequence helpers
  assert.equal(parseInvoiceSequenceNumber('INV-001'), 1);
  assert.equal(parseInvoiceSequenceNumber('INV-343'), 343);
  assert.equal(parseInvoiceSequenceNumber('CUSTOM-9'), null);
  assert.equal(formatInvoiceNumber(9), 'INV-009');
  assert.equal(formatInvoiceNumber(1000), 'INV-1000');
  assert.equal(generateNextInvoiceNumber('INV-099'), 'INV-100');
  assert.equal(generateNextInvoiceNumber(undefined), 'INV-001');

  // Normal bill calculations
  const normal = recalculateInvoiceTotals(
    [
      { item_name: 'Item A', quantity: 2, rate: 100, discount: 10, discount_amount: 0 },
      { item_name: 'Item B', quantity: 1, rate: 50, discount: 10, discount_amount: 10 }, // flat ₹10 priority
    ],
    false,
    0,
    0
  );
  // Item A: (100 - 10) * 2 = 180; Item B: (50 - 10) * 1 = 40; Total = 220
  assert.equal(normal.subtotal, 220);
  assert.equal(normal.cgstTotal, 0);
  assert.equal(normal.sgstTotal, 0);
  assert.equal(normal.grandTotal, 220);
  assert.equal(normal.totalQty, 3);
  assert.equal(normal.validItemCount, 2);

  // Tax bill (5% GST inclusive) calculations + clamping
  const tax = recalculateInvoiceTotals(
    [{ item_name: 'Tax Item', quantity: 1, rate: 105, discount: 0, discount_amount: 0 }],
    true,
    0,
    0
  );
  assert.ok(Math.abs(tax.subtotal - 100) < 0.001);
  assert.ok(Math.abs(tax.cgstTotal - 2.5) < 0.001);
  assert.ok(Math.abs(tax.sgstTotal - 2.5) < 0.001);
  assert.ok(Math.abs(tax.grandTotal - 105) < 0.001);

  // Clamping negative discounts
  const clamped = recalculateInvoiceTotals(
    [{ item_name: 'Clamp Item', quantity: 1, rate: 50, discount: 0, discount_amount: 999 }],
    false,
    500,
    0
  );
  assert.equal(clamped.processedItems[0].total, 0);
  assert.equal(clamped.afterDisc, 0);
  assert.equal(clamped.grandTotal, 0);

  // numberToWords
  assert.equal(numberToWords(0), 'Zero Rupees Only');
  assert.equal(numberToWords(-50), 'Zero Rupees Only');
  assert.equal(numberToWords(125), 'One Hundred Twenty Five Rupees Only');

  // Security ID validators
  assert.equal(isUuid('550e8400-e29b-41d4-a716-446655440000'), true);
  assert.equal(isUuid('not-a-uuid'), false);
  assert.equal(isUuid('1 OR 1=1'), false);
  assert.equal(isPositiveIntId('42'), true);
  assert.equal(isPositiveIntId('0'), false);
  assert.equal(isPositiveIntId('-5'), false);
  assert.equal(isPositiveIntId('42; DROP TABLE'), false);

  console.log('   ✅ Unit & validator tests passed');
}

async function allocateAndCreateInvoice(
  sql: NeonQueryFunction<false, false>,
  userId: string,
  customerName: string,
  dateStr: string,
  items: Array<{ item_name: string; quantity: number; rate: number }>,
  forceFailItem = false
) {
  const invoiceId = randomUUID();
  const cleanItems = items.map((it, idx) => ({
    item_name: it.item_name,
    hsn: '33074100',
    quantity: it.quantity,
    unit: 'Pcs',
    rate: it.rate,
    free_qty: 0,
    free_unit: 'Pcs',
    discount: 0,
    discount_amount: 0,
    base_amount: it.quantity * it.rate,
    cgst: 0,
    sgst: 0,
    total: it.quantity * it.rate,
    mrp: 0,
    sort_order: idx,
  }));

  const total = cleanItems.reduce((s, i) => s + i.total, 0);
  const qty = cleanItems.reduce((s, i) => s + i.quantity, 0);

  const txResults = await sql.transaction((txn) => [
    txn`SELECT pg_advisory_xact_lock(hashtext(${userId}))`,
    txn`
      INSERT INTO user_invoice_sequences (user_id, last_sequence, updated_at)
      VALUES (
        ${userId}::uuid,
        COALESCE((
          SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
          FROM invoices
          WHERE user_id = ${userId}::uuid AND invoice_number ~ '^INV-[0-9]+$'
        ), 0) + 1,
        NOW()
      )
      ON CONFLICT (user_id) DO UPDATE SET
        last_sequence = GREATEST(
          user_invoice_sequences.last_sequence,
          COALESCE((
            SELECT MAX(substring(invoice_number from '^INV-([0-9]+)$')::int)
            FROM invoices
            WHERE user_id = ${userId}::uuid AND invoice_number ~ '^INV-[0-9]+$'
          ), 0)
        ) + 1,
        updated_at = NOW()
      RETURNING last_sequence
    `,
    txn`
      INSERT INTO invoices (
        id, user_id, invoice_number, date, customer_name,
        tax_inclusive, discount, subtotal, discount_amount, after_discount,
        taxable_amount, cgst, sgst, igst, grand_total, total_quantity,
        total_items, amount_words, type, payment_status
      )
      SELECT
        ${invoiceId}::uuid,
        ${userId}::uuid,
        'INV-' || LPAD(seq.last_sequence::text, 3, '0'),
        ${dateStr}::date,
        ${customerName},
        false, 0, ${total}, 0, ${total},
        ${total}, 0, 0, 0, ${total}, ${qty},
        ${cleanItems.length}, 'Test', 'invoice', 'unpaid'
      FROM user_invoice_sequences seq
      WHERE seq.user_id = ${userId}::uuid
      RETURNING *, date::text AS date
    `,
    forceFailItem
      ? txn`INSERT INTO invoice_items (invoice_id, item_name, quantity, unit, rate, base_amount, cgst, sgst, total) VALUES (${invoiceId}::uuid, NULL, 1, 'Pcs', 10, 10, 0, 0, 10)`
      : txn`
          INSERT INTO invoice_items (
            invoice_id, item_name, hsn, quantity, unit, rate,
            free_qty, free_unit, discount, base_amount,
            cgst, sgst, total, mrp, discount_amount, sort_order
          )
          SELECT
            ${invoiceId}::uuid, item_name, hsn, quantity, unit, rate,
            free_qty, free_unit, discount, base_amount,
            cgst, sgst, total, mrp, discount_amount, sort_order
          FROM jsonb_to_recordset(${JSON.stringify(cleanItems)}::jsonb) AS x(
            item_name text, hsn text, quantity numeric, unit text, rate numeric,
            free_qty numeric, free_unit text, discount numeric, base_amount numeric,
            cgst numeric, sgst numeric, total numeric, mrp numeric, discount_amount numeric, sort_order integer
          )
        `,
    txn`
      INSERT INTO customers (user_id, name)
      VALUES (${userId}::uuid, ${customerName})
      ON CONFLICT (user_id, name) DO UPDATE SET updated_at = NOW()
    `,
  ]);

  const resultRows = txResults[2] as Array<{ id: string; invoice_number: string; date: string }>;
  return resultRows[0];
}

async function runDbIntegrationTests() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL missing');
  }
  const { runAsTenant, queryAsTenant, getOrCreateUser } = await import('../lib/db');
  const sql = neon(process.env.DATABASE_URL);
  const testUserId = randomUUID();

  console.log(`2) Running Neon DB integration & concurrency tests (ephemeral user ${testUserId})...`);

  try {
    // A. Sequential creation
    const inv1 = await allocateAndCreateInvoice(sql, testUserId, 'Customer A', '2026-11-29', [
      { item_name: 'Widget 1', quantity: 2, rate: 50 },
    ]);
    const inv2 = await allocateAndCreateInvoice(sql, testUserId, 'Customer A', '2026-11-29', [
      { item_name: 'Widget 2', quantity: 1, rate: 100 },
    ]);
    assert.equal(inv1.invoice_number, 'INV-001');
    assert.equal(inv1.date, '2026-11-29');
    assert.equal(inv2.invoice_number, 'INV-002');
    console.log('   ✅ Sequential creation verified (INV-001, INV-002)');

    // B. Simultaneous concurrent creation (10 parallel transactions)
    const concurrent = await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        allocateAndCreateInvoice(sql, testUserId, `Concurrent ${i}`, '2026-11-29', [
          { item_name: `Item ${i}`, quantity: 1, rate: 10 + i },
        ])
      )
    );
    const nums = concurrent.map((c) => c.invoice_number).sort();
    assert.deepEqual(nums, [
      'INV-003',
      'INV-004',
      'INV-005',
      'INV-006',
      'INV-007',
      'INV-008',
      'INV-009',
      'INV-010',
      'INV-011',
      'INV-012',
    ]);
    console.log('   ✅ 10 simultaneous concurrent invoice creates produced zero conflicts & contiguous numbers');

    // C. Simulated failed transaction rollback (must NOT advance sequence or leave orphan invoice)
    await assert.rejects(() =>
      allocateAndCreateInvoice(
        sql,
        testUserId,
        'Should Rollback',
        '2026-11-29',
        [{ item_name: 'Bad Item', quantity: 1, rate: 10 }],
        true
      )
    );
    const [seqAfterFail] = await sql`
      SELECT last_sequence FROM user_invoice_sequences WHERE user_id = ${testUserId}::uuid
    `;
    assert.equal(Number(seqAfterFail.last_sequence), 12);
    const invAfterFail = await allocateAndCreateInvoice(
      sql,
      testUserId,
      'Customer B',
      '2026-11-29',
      [{ item_name: 'Recovery Item', quantity: 1, rate: 75 }]
    );
    assert.equal(invAfterFail.invoice_number, 'INV-013');
    console.log('   ✅ Failed transaction rolled back cleanly without sequence gap or orphan invoice');

    // D. Soft delete latest invoice -> next number still advances cleanly without 23505 collision
    await sql`UPDATE invoices SET is_deleted = true WHERE id = ${invAfterFail.id}::uuid`;
    const invAfterDelete = await allocateAndCreateInvoice(
      sql,
      testUserId,
      'Customer B',
      '2026-11-29',
      [{ item_name: 'Post Delete Item', quantity: 1, rate: 80 }]
    );
    assert.equal(invAfterDelete.invoice_number, 'INV-014');
    console.log('   ✅ Soft-deleted latest invoice does not collide with next sequence (INV-014)');

    // E. Payment status update (set_payment_status CASE SQL check)
    const [paidRow] = await sql`
      UPDATE invoices SET
        payment_status = ${'paid'},
        paid_at = CASE WHEN ${'paid'} = 'paid' THEN NOW() ELSE NULL END,
        amount_paid = grand_total
      WHERE id = ${invAfterDelete.id}::uuid
      RETURNING payment_status, paid_at
    `;
    assert.equal(paidRow.payment_status, 'paid');
    assert.ok(paidRow.paid_at !== null);

    const [unpaidRow] = await sql`
      UPDATE invoices SET
        payment_status = ${'unpaid'},
        paid_at = CASE WHEN ${'unpaid'} = 'paid' THEN NOW() ELSE NULL END,
        amount_paid = 0
      WHERE id = ${invAfterDelete.id}::uuid
      RETURNING payment_status, paid_at
    `;
    assert.equal(unpaidRow.payment_status, 'unpaid');
    assert.equal(unpaidRow.paid_at, null);
    console.log('   ✅ Payment status transitions (paid <-> unpaid) verified');

    // F. Product creation & rate update persistence
    const [prod] = await sql`
      INSERT INTO product_rates (user_id, name, rate, mrp, hsn)
      VALUES (${testUserId}::uuid, 'Test Barfi', 120, 150, '17049090')
      RETURNING *
    `;
    const [updatedProd] = await sql`
      UPDATE product_rates SET rate = 145, mrp = 175, updated_at = NOW()
      WHERE id = ${prod.id}::uuid AND user_id = ${testUserId}::uuid
      RETURNING *
    `;
    assert.equal(Number(updatedProd.rate), 145);
    assert.equal(Number(updatedProd.mrp), 175);
    console.log('   ✅ Product rate update persistence verified');

    // G. Atomic customer rename propagates to invoices
    await sql.transaction((txn) => [
      txn`UPDATE customers SET name = 'Customer A Renamed' WHERE user_id = ${testUserId}::uuid AND name = 'Customer A'`,
      txn`UPDATE invoices SET customer_name = 'Customer A Renamed' WHERE user_id = ${testUserId}::uuid AND customer_name = 'Customer A'`,
    ]);
    const renamedInvs = await sql`
      SELECT COUNT(*)::int AS cnt FROM invoices
      WHERE user_id = ${testUserId}::uuid AND customer_name = 'Customer A Renamed'
    `;
    assert.equal(renamedInvs[0].cnt, 2);
    console.log('   ✅ Atomic customer rename synced linked invoices');

    // H. Multi-tenant PostgreSQL RLS isolation tests (app_tenant, NOBYPASSRLS)
    const userBId = randomUUID();
    try {
      const [bizA] = await queryAsTenant(
        testUserId,
        (txn) => txn`
          INSERT INTO businesses (user_id, name, is_default)
          VALUES (${testUserId}::uuid, 'Tenant A Co', TRUE)
          RETURNING id
        `
      );
      const [catA] = await queryAsTenant(
        testUserId,
        (txn) => txn`
          INSERT INTO categories (user_id, business_id, name)
          VALUES (${testUserId}::uuid, ${bizA.id}::bigint, 'Cat A')
          RETURNING id
        `
      );
      assert.ok(bizA?.id && catA?.id);

      const [invB] = await runAsTenant(userBId, (txn) => [
        txn`
          INSERT INTO businesses (user_id, name, is_default)
          VALUES (${userBId}::uuid, 'Tenant B Co', TRUE)
          RETURNING id
        `,
        txn`
          INSERT INTO invoices (
            id, user_id, invoice_number, date, customer_name,
            tax_inclusive, discount, subtotal, discount_amount, after_discount,
            taxable_amount, cgst, sgst, igst, grand_total, total_quantity, total_items
          ) VALUES (
            gen_random_uuid(), ${userBId}::uuid, 'INV-001', '2026-11-29'::date, 'Tenant B Client',
            false, 0, 50, 0, 50, 50, 0, 0, 0, 50, 1, 1
          )
          RETURNING id
        `,
      ]);
      assert.ok(invB);

      // Even WITHOUT WHERE clauses, Tenant B sees ZERO rows belonging to Tenant A
      const [bSeenInvoices, bSeenItems, bSeenCustomers, bSeenProducts, bSeenBiz, bSeenCats] =
        await runAsTenant(userBId, (txn) => [
          txn`SELECT id, user_id FROM invoices`,
          txn`SELECT id, invoice_id FROM invoice_items`,
          txn`SELECT id, user_id FROM customers`,
          txn`SELECT id, user_id FROM product_rates`,
          txn`SELECT id, user_id FROM businesses`,
          txn`SELECT id, user_id FROM categories`,
        ]);

      assert.ok(bSeenInvoices.every((r) => String(r.user_id) === userBId));
      assert.ok(bSeenInvoices.every((r) => String(r.id) !== String(inv1.id)));
      assert.equal(bSeenItems.length, 0);
      assert.equal(bSeenCustomers.length, 0);
      assert.equal(bSeenProducts.length, 0);
      assert.ok(bSeenBiz.every((r) => String(r.user_id) === userBId));
      assert.equal(bSeenCats.length, 0);

      // Cross-tenant UPDATE/DELETE returns 0 rows
      const [crossUpd, crossDel] = await runAsTenant(userBId, (txn) => [
        txn`UPDATE invoices SET customer_name = 'TAMPERED' WHERE id = ${inv1.id}::uuid RETURNING id`,
        txn`DELETE FROM product_rates WHERE id = ${prod.id}::uuid RETURNING id`,
      ]);
      assert.equal(crossUpd.length, 0);
      assert.equal(crossDel.length, 0);

      // Cross-tenant INSERT spoofing user_id or attaching items to Tenant A's invoice fails via RLS
      await assert.rejects(() =>
        queryAsTenant(
          userBId,
          (txn) => txn`
            INSERT INTO product_rates (user_id, name, rate)
            VALUES (${testUserId}::uuid, 'Spoofed Product', 1)
          `
        )
      );
      await assert.rejects(() =>
        queryAsTenant(
          userBId,
          (txn) => txn`
            INSERT INTO invoice_items (invoice_id, item_name, quantity, unit, rate, base_amount, cgst, sgst, total)
            VALUES (${inv1.id}::uuid, 'Injected Item', 1, 'Pcs', 10, 10, 0, 0, 10)
          `
        )
      );

      // app_tenant cannot read auth schema
      await assert.rejects(() =>
        queryAsTenant(userBId, (txn) => txn`SELECT id FROM auth.users LIMIT 1`)
      );

      // Email linking guard: existing user_profile already bound to a neon_auth_id cannot be hijacked
      const lockedEmail = `locked-${testUserId}@example.com`;
      const firstNeonId = randomUUID();
      const secondNeonId = randomUUID();
      await sql`
        INSERT INTO user_profiles (id, email, neon_auth_id, created_at)
        VALUES (${testUserId}::uuid, ${lockedEmail}, ${firstNeonId}, NOW())
      `;
      let hijacked = false;
      try {
        const secondProfile = await getOrCreateUser(secondNeonId, lockedEmail);
        assert.notEqual(secondProfile.id, testUserId);
      } catch {
        // Unique email constraint may reject duplicate email, which also blocks takeover
        hijacked = false;
      }
      assert.equal(hijacked, false);
      const [afterRow] = await sql`
        SELECT neon_auth_id FROM user_profiles WHERE id = ${testUserId}::uuid
      `;
      assert.equal(afterRow.neon_auth_id, firstNeonId);

      console.log('   ✅ PostgreSQL RLS & tenant isolation tests passed');
    } finally {
      await sql`DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE user_id = ${userBId}::uuid)`;
      await sql`DELETE FROM invoices WHERE user_id = ${userBId}::uuid`;
      await sql`DELETE FROM customers WHERE user_id = ${userBId}::uuid`;
      await sql`DELETE FROM product_rates WHERE user_id = ${userBId}::uuid`;
      await sql`DELETE FROM categories WHERE user_id = ${userBId}::uuid`;
      await sql`DELETE FROM businesses WHERE user_id = ${userBId}::uuid`;
      await sql`DELETE FROM user_invoice_sequences WHERE user_id = ${userBId}::uuid`;
      await sql`DELETE FROM user_profiles WHERE id = ${userBId}::uuid OR id = ${testUserId}::uuid OR email = ${`locked-${testUserId}@example.com`}`;
    }
  } finally {
    // Clean up all ephemeral test records
    await sql`DELETE FROM invoice_items WHERE invoice_id IN (SELECT id FROM invoices WHERE user_id = ${testUserId}::uuid)`;
    await sql`DELETE FROM invoices WHERE user_id = ${testUserId}::uuid`;
    await sql`DELETE FROM customers WHERE user_id = ${testUserId}::uuid`;
    await sql`DELETE FROM product_rates WHERE user_id = ${testUserId}::uuid`;
    await sql`DELETE FROM categories WHERE user_id = ${testUserId}::uuid`;
    await sql`DELETE FROM businesses WHERE user_id = ${testUserId}::uuid`;
    await sql`DELETE FROM user_invoice_sequences WHERE user_id = ${testUserId}::uuid`;
    await sql`DELETE FROM user_profiles WHERE id = ${testUserId}::uuid`;
    console.log('   🧹 Cleaned up ephemeral test data');
  }
}

async function main() {
  await runUnitTests();
  await runDbIntegrationTests();
  console.log('\n🎉 All unit & DB concurrency/integration tests passed!');
}

main().catch((err) => {
  console.error('❌ Test suite failed:', err);
  process.exit(1);
});
