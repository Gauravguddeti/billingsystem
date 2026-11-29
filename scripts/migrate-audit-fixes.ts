import { neon } from '@neondatabase/serverless';
import * as dotenv from 'dotenv';

dotenv.config({ path: '.env.local' });

async function migrate() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing');
  }

  const sql = neon(process.env.DATABASE_URL);

  console.log('Running non-destructive schema audit fixes...');

  // 1. Create atomic per-user invoice sequence table (no fragile FK to auth.users)
  await sql`
    CREATE TABLE IF NOT EXISTS public.user_invoice_sequences (
      user_id UUID PRIMARY KEY,
      last_sequence INTEGER NOT NULL DEFAULT 0,
      created_at TIMESTAMPTZ DEFAULT NOW(),
      updated_at TIMESTAMPTZ DEFAULT NOW()
    )
  `;

  // 2. Seed/sync sequences from ALL existing invoices (including soft-deleted ones so numbers never collide)
  await sql`
    INSERT INTO public.user_invoice_sequences (user_id, last_sequence, updated_at)
    SELECT
      user_id,
      COALESCE(MAX(substring(invoice_number from '^INV-([0-9]+)$')::int), 0) AS max_seq,
      NOW()
    FROM public.invoices
    WHERE invoice_number ~ '^INV-[0-9]+$'
    GROUP BY user_id
    ON CONFLICT (user_id) DO UPDATE SET
      last_sequence = GREATEST(public.user_invoice_sequences.last_sequence, EXCLUDED.last_sequence),
      updated_at = NOW()
  `;

  // 3. Add sort_order to invoice_items for deterministic item ordering
  await sql`
    ALTER TABLE public.invoice_items
    ADD COLUMN IF NOT EXISTS sort_order INTEGER DEFAULT 0
  `;

  // 4. Add helpful performance indexes for active invoice queries and item ordering
  await sql`
    CREATE INDEX IF NOT EXISTS idx_invoices_user_deleted_date
    ON public.invoices (user_id, is_deleted, date DESC, created_at DESC)
  `;
  await sql`
    CREATE INDEX IF NOT EXISTS idx_invoice_items_sort
    ON public.invoice_items (invoice_id, sort_order, created_at)
  `;

  // 5. Drop stale legacy Supabase auth.users FKs that block new Neon Auth users
  await sql`ALTER TABLE public.categories DROP CONSTRAINT IF EXISTS categories_user_id_fkey`;
  await sql`ALTER TABLE public.customers DROP CONSTRAINT IF EXISTS customers_user_id_fkey`;
  await sql`ALTER TABLE public.invoices DROP CONSTRAINT IF EXISTS invoices_user_id_fkey`;
  await sql`ALTER TABLE public.product_rates DROP CONSTRAINT IF EXISTS product_rates_user_id_fkey`;

  const seqRows = await sql`SELECT user_id, last_sequence FROM public.user_invoice_sequences ORDER BY last_sequence DESC`;
  console.log('Seeded user_invoice_sequences:', seqRows);
  console.log('Audit DB migration complete.');
}

migrate().catch((err) => {
  console.error('Migration failed:', err);
  process.exit(1);
});
