import { neon } from '@neondatabase/serverless';
import * as dotenv from 'dotenv';

dotenv.config({ path: '.env.local' });

/**
 * Billing 2.0 non-destructive schema migration:
 * - Adds unit, description, and optional purchase_rate on product_rates
 * - Creates ai_conversations, ai_messages, and ai_audit_logs tables
 * - Enforces tenant RLS on all new tables under app_tenant
 */
async function migrateAiAssistant() {
  if (!process.env.DATABASE_URL) {
    throw new Error('DATABASE_URL is missing');
  }

  const sql = neon(process.env.DATABASE_URL);
  console.log('Running Billing 2.0 AI Assistant & Product Unit schema migration...');

  // 1. Add product unit / description / purchase_rate (non-destructive)
  await sql`
    ALTER TABLE public.product_rates
    ADD COLUMN IF NOT EXISTS unit TEXT DEFAULT 'Pcs',
    ADD COLUMN IF NOT EXISTS description TEXT,
    ADD COLUMN IF NOT EXISTS purchase_rate NUMERIC(10, 2)
  `;

  // 2. AI Conversations table (stores conversation history + live draft JSON per thread)
  await sql`
    CREATE TABLE IF NOT EXISTS public.ai_conversations (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      title TEXT NOT NULL DEFAULT 'New Conversation',
      draft_json JSONB NOT NULL DEFAULT '{}'::jsonb,
      is_archived BOOLEAN NOT NULL DEFAULT FALSE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_ai_conversations_user_updated
    ON public.ai_conversations (user_id, is_archived, updated_at DESC)
  `;

  // 3. AI Messages table
  await sql`
    CREATE TABLE IF NOT EXISTS public.ai_messages (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      conversation_id UUID NOT NULL REFERENCES public.ai_conversations(id) ON DELETE CASCADE,
      user_id UUID NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      content TEXT NOT NULL DEFAULT '',
      ui_payload JSONB,
      tool_calls JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_ai_messages_conv_created
    ON public.ai_messages (conversation_id, created_at ASC)
  `;

  // 4. AI Audit Logs table (tracks read/draft/confirmed write actions + idempotency key)
  await sql`
    CREATE TABLE IF NOT EXISTS public.ai_audit_logs (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      user_id UUID NOT NULL,
      conversation_id UUID REFERENCES public.ai_conversations(id) ON DELETE SET NULL,
      idempotency_key TEXT,
      action_name TEXT NOT NULL,
      risk_tier TEXT NOT NULL CHECK (risk_tier IN ('read', 'draft', 'write')),
      entity_type TEXT,
      entity_id TEXT,
      summary TEXT NOT NULL DEFAULT '',
      args_json JSONB,
      result_json JSONB,
      status TEXT NOT NULL DEFAULT 'completed' CHECK (status IN ('pending', 'completed', 'cancelled', 'failed')),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `;

  await sql`
    CREATE UNIQUE INDEX IF NOT EXISTS idx_ai_audit_user_idempotency
    ON public.ai_audit_logs (user_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL AND status = 'completed'
  `;

  await sql`
    CREATE INDEX IF NOT EXISTS idx_ai_audit_user_created
    ON public.ai_audit_logs (user_id, created_at DESC)
  `;

  // 5. Grant app_tenant access & enable strict RLS on all new tables
  await sql`
    DO $$
    BEGIN
      IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'app_tenant') THEN
        GRANT SELECT, INSERT, UPDATE, DELETE ON
          public.ai_conversations,
          public.ai_messages,
          public.ai_audit_logs
        TO app_tenant;
      END IF;
    END $$;
  `;

  await sql`ALTER TABLE public.ai_conversations ENABLE ROW LEVEL SECURITY`;
  await sql`ALTER TABLE public.ai_messages ENABLE ROW LEVEL SECURITY`;
  await sql`ALTER TABLE public.ai_audit_logs ENABLE ROW LEVEL SECURITY`;

  await sql`DROP POLICY IF EXISTS tenant_isolation ON public.ai_conversations`;
  await sql`
    CREATE POLICY tenant_isolation ON public.ai_conversations
    FOR ALL TO app_tenant
    USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  `;

  await sql`DROP POLICY IF EXISTS tenant_isolation ON public.ai_messages`;
  await sql`
    CREATE POLICY tenant_isolation ON public.ai_messages
    FOR ALL TO app_tenant
    USING (
      user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      AND EXISTS (
        SELECT 1 FROM public.ai_conversations c
        WHERE c.id = ai_messages.conversation_id
          AND c.user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      )
    )
    WITH CHECK (
      user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      AND EXISTS (
        SELECT 1 FROM public.ai_conversations c
        WHERE c.id = ai_messages.conversation_id
          AND c.user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid
      )
    )
  `;

  await sql`DROP POLICY IF EXISTS tenant_isolation ON public.ai_audit_logs`;
  await sql`
    CREATE POLICY tenant_isolation ON public.ai_audit_logs
    FOR ALL TO app_tenant
    USING (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
    WITH CHECK (user_id = NULLIF(current_setting('app.current_user_id', true), '')::uuid)
  `;

  console.log('Billing 2.0 AI Assistant DB migration complete.');
}

migrateAiAssistant().catch((err) => {
  console.error('Billing 2.0 AI migration failed:', err);
  process.exit(1);
});
