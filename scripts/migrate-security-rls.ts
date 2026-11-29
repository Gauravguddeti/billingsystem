import { neon } from '@neondatabase/serverless';
import * as dotenv from 'dotenv';

dotenv.config({ path: '.env.local' });

async function migrateSecurityRls() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing');
  }

  const sql = neon(process.env.DATABASE_URL);
  console.log('Enabling PostgreSQL multi-tenant RLS & non-bypass app_tenant role...');

  // 1. Create restricted NOLOGIN NOBYPASSRLS role and grant membership to current DB owner
  await sql`
    DO $$
    BEGIN
      IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant') THEN
        CREATE ROLE app_tenant NOLOGIN NOBYPASSRLS NOSUPERUSER NOCREATEDB NOCREATEROLE;
      END IF;
      EXECUTE format('GRANT app_tenant TO %I', current_user);
    END $$;
  `;

  // 2. Grant least-privilege table & sequence access only on public billing tables (no auth.* access)
  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'auth') THEN
        REVOKE ALL ON SCHEMA auth FROM app_tenant;
      END IF;
    END $$;
  `;
  await sql`GRANT USAGE ON SCHEMA public TO app_tenant`;
  await sql`
    GRANT SELECT, INSERT, UPDATE, DELETE ON
      public.businesses,
      public.categories,
      public.customers,
      public.product_rates,
      public.invoices,
      public.invoice_items,
      public.user_invoice_sequences,
      public.user_profiles
    TO app_tenant
  `;
  await sql`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO app_tenant`;

  // 3. Enable Row-Level Security on every tenant table
  const tables = [
    'businesses',
    'categories',
    'customers',
    'product_rates',
    'invoices',
    'invoice_items',
    'user_invoice_sequences',
    'user_profiles',
  ] as const;

  for (const tbl of tables) {
    if (tbl === 'businesses') await sql`ALTER TABLE public.businesses ENABLE ROW LEVEL SECURITY`;
    if (tbl === 'categories') await sql`ALTER TABLE public.categories ENABLE ROW LEVEL SECURITY`;
    if (tbl === 'customers') await sql`ALTER TABLE public.customers ENABLE ROW LEVEL SECURITY`;
    if (tbl === 'product_rates') await sql`ALTER TABLE public.product_rates ENABLE ROW LEVEL SECURITY`;
    if (tbl === 'invoices') await sql`ALTER TABLE public.invoices ENABLE ROW LEVEL SECURITY`;
    if (tbl === 'invoice_items') await sql`ALTER TABLE public.invoice_items ENABLE ROW LEVEL SECURITY`;
    if (tbl === 'user_invoice_sequences') {
      await sql`ALTER TABLE public.user_invoice_sequences ENABLE ROW LEVEL SECURITY`;
    }
    if (tbl === 'user_profiles') await sql`ALTER TABLE public.user_profiles ENABLE ROW LEVEL SECURITY`;
  }

  // 4. Recreate clean fail-closed tenant policies bound to app.current_user_id
  const tenantOwnedTables = [
    'businesses',
    'categories',
    'customers',
    'product_rates',
    'invoices',
    'user_invoice_sequences',
  ] as const;

  for (const tbl of tenantOwnedTables) {
    if (tbl === 'businesses') {
      await sql`DROP POLICY IF EXISTS tenant_isolation ON public.businesses`;
      await sql`
        CREATE POLICY tenant_isolation ON public.businesses
        FOR ALL TO app_tenant
        USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
        WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      `;
    }
    if (tbl === 'categories') {
      await sql`DROP POLICY IF EXISTS tenant_isolation ON public.categories`;
      await sql`
        CREATE POLICY tenant_isolation ON public.categories
        FOR ALL TO app_tenant
        USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
        WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      `;
    }
    if (tbl === 'customers') {
      await sql`DROP POLICY IF EXISTS tenant_isolation ON public.customers`;
      await sql`
        CREATE POLICY tenant_isolation ON public.customers
        FOR ALL TO app_tenant
        USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
        WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      `;
    }
    if (tbl === 'product_rates') {
      await sql`DROP POLICY IF EXISTS tenant_isolation ON public.product_rates`;
      await sql`
        CREATE POLICY tenant_isolation ON public.product_rates
        FOR ALL TO app_tenant
        USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
        WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      `;
    }
    if (tbl === 'invoices') {
      await sql`DROP POLICY IF EXISTS tenant_isolation ON public.invoices`;
      await sql`
        CREATE POLICY tenant_isolation ON public.invoices
        FOR ALL TO app_tenant
        USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
        WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      `;
    }
    if (tbl === 'user_invoice_sequences') {
      await sql`DROP POLICY IF EXISTS tenant_isolation ON public.user_invoice_sequences`;
      await sql`
        CREATE POLICY tenant_isolation ON public.user_invoice_sequences
        FOR ALL TO app_tenant
        USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
        WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
      `;
    }
  }

  await sql`DROP POLICY IF EXISTS tenant_isolation ON public.invoice_items`;
  await sql`
    CREATE POLICY tenant_isolation ON public.invoice_items
    FOR ALL TO app_tenant
    USING (
      EXISTS (
        SELECT 1 FROM public.invoices i
        WHERE i.id = invoice_items.invoice_id
          AND i.user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      )
    )
    WITH CHECK (
      EXISTS (
        SELECT 1 FROM public.invoices i
        WHERE i.id = invoice_items.invoice_id
          AND i.user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      )
    )
  `;

  await sql`DROP POLICY IF EXISTS tenant_isolation ON public.user_profiles`;
  await sql`
    CREATE POLICY tenant_isolation ON public.user_profiles
    FOR ALL TO app_tenant
    USING (id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  `;

  const [roleInfo, rlsStatus] = await Promise.all([
    sql`SELECT rolname, rolsuper, rolbypassrls FROM pg_roles WHERE rolname = 'app_tenant'`,
    sql`SELECT tablename, rowsecurity FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename`,
  ]);
  console.log('Role app_tenant:', roleInfo);
  console.log('RLS status:', rlsStatus);
  console.log('Security RLS migration complete.');
}

migrateSecurityRls().catch((err) => {
  console.error('Security RLS migration failed:', err);
  process.exit(1);
});
