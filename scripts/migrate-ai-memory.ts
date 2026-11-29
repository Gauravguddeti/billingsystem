import { neon } from '@neondatabase/serverless';
import * as dotenv from 'dotenv';

dotenv.config({ path: '.env.local' });

/**
 * Billing 2.0 user memory schema migration:
 * - Creates ai_user_memories table for long-term preferences and short-term expiring notes
 * - Enforces tenant RLS under app_tenant
 */
async function migrateAiMemory() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing');
  }

  const sql = neon(process.env.DATABASE_URL);
  console.log('Running AI User Memory schema migration...');

  await sql`
    CREATE TABLE IF NOT EXISTS public.ai_user_memories (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('long_term', 'short_term')),
      memory_key TEXT NOT NULL,
      memory_value TEXT NOT NULL,
      structured_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      confidence TEXT NOT NULL DEFAULT 'explicit',
      last_used_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      expires_at TIMESTAMPTZ,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (user_id, scope, memory_key)
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_ai_user_memories_lookup
    ON public.ai_user_memories (user_id, scope, expires_at)
  `;

  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON public.ai_user_memories TO app_tenant;
      END IF;
    END $$;
  `;

  await sql`ALTER TABLE public.ai_user_memories ENABLE ROW LEVEL SECURITY`;
  await sql`DROP POLICY IF EXISTS tenant_isolation ON public.ai_user_memories`;
  await sql`
    CREATE POLICY tenant_isolation ON public.ai_user_memories
    FOR ALL TO app_tenant
    USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  `;

  console.log('AI User Memory migration complete.');
}

migrateAiMemory().catch((err) => {
  console.error('AI User Memory migration failed:', err);
  process.exit(1);
});
