import { neon, NeonQueryFunctionInTransaction, NeonQueryInTransaction } from '@neondatabase/serverless';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not defined in the environment variables');
}

const dbUrl = process.env.DATABASE_URL || '';
if (!dbUrl.startsWith('postgres')) {
  throw new Error('Invalid DATABASE_URL');
}

export const sql = neon(dbUrl);

const TENANT_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface UserProfileRecord {
  id: string;
  email: string | null;
  neon_auth_id: string | null;
  created_at?: string;
}

/**
 * Executes a batch of SQL statements inside a single Postgres transaction
 * under the unprivileged `app_tenant` role (NOBYPASSRLS) with `app.current_user_id`
 * scoped strictly to this tenant, enforcing DB-level Row-Level Security.
 */
export async function runAsTenant(
  userId: string,
  buildQueries: (txn: NeonQueryFunctionInTransaction<false, false>) => NeonQueryInTransaction[]
): Promise<Record<string, unknown>[][]> {
  if (!TENANT_UUID_RE.test(userId)) {
    throw new Error('Invalid tenant user ID');
  }
  const results = await sql.transaction((txn) => [
    txn`SELECT set_config('app.current_user_id', ${userId}, true)`,
    txn`SET LOCAL ROLE app_tenant`,
    ...buildQueries(txn),
  ]);
  return results.slice(2) as Record<string, unknown>[][];
}

/**
 * Convenience single-statement wrapper that runs the query under Postgres RLS (`app_tenant`).
 */
export async function queryAsTenant<Row = Record<string, unknown>>(
  userId: string,
  buildQuery: (txn: NeonQueryFunctionInTransaction<false, false>) => NeonQueryInTransaction
): Promise<Row[]> {
  const results = await runAsTenant(userId, (txn) => [buildQuery(txn)]);
  return (results[0] || []) as Row[];
}

// ─── User session cache ────────────────────────────────────────────────────────
// Avoids 1-2 DB round-trips on every API request while keeping TTL short (60s).
const USER_CACHE_TTL_MS = 60 * 1000;
const userCache = new Map<string, { user: UserProfileRecord; expiresAt: number }>();

function getCacheKey(neonUserId: string, email: string): string {
  return `${neonUserId}:${email.trim().toLowerCase()}`;
}

function getCachedUser(neonUserId: string, email: string): UserProfileRecord | null {
  const key = getCacheKey(neonUserId, email);
  const entry = userCache.get(key);
  if (entry && entry.expiresAt > Date.now()) return entry.user;
  userCache.delete(key);
  return null;
}

function setCachedUser(neonUserId: string, email: string, user: UserProfileRecord): void {
  if (userCache.size > 500) userCache.clear();
  userCache.set(getCacheKey(neonUserId, email), {
    user,
    expiresAt: Date.now() + USER_CACHE_TTL_MS,
  });
}

/**
 * Ensures a user exists in user_profiles, mapping their Neon Auth ID.
 * Legacy email linking ONLY binds rows whose `neon_auth_id IS NULL` so an existing
 * account can never be reassigned or hijacked via email collisions.
 */
export async function getOrCreateUser(
  neonUserId: string,
  email: string,
  _name?: string
): Promise<UserProfileRecord> {
  void _name;
  const cleanEmail = (email || '').trim();
  const cached = getCachedUser(neonUserId, cleanEmail);
  if (cached) return cached;

  // 1. Exact match by neon_auth_id
  const byNeon = (await sql`
    SELECT id, email, neon_auth_id, created_at
    FROM user_profiles
    WHERE neon_auth_id = ${neonUserId}
    LIMIT 1
  `) as UserProfileRecord[];

  if (byNeon.length > 0) {
    setCachedUser(neonUserId, cleanEmail, byNeon[0]);
    return byNeon[0];
  }

  // 2. Link legacy unlinked profile ONCE (requires neon_auth_id IS NULL)
  if (cleanEmail) {
    const linked = (await sql`
      UPDATE user_profiles
      SET neon_auth_id = ${neonUserId}
      WHERE id = (
        SELECT id FROM user_profiles
        WHERE LOWER(email) = LOWER(${cleanEmail})
          AND neon_auth_id IS NULL
        LIMIT 1
      )
      RETURNING id, email, neon_auth_id, created_at
    `) as UserProfileRecord[];

    if (linked.length > 0) {
      setCachedUser(neonUserId, cleanEmail, linked[0]);
      return linked[0];
    }
  }

  // 3. Brand new user — use Neon Auth user UUID as profile ID without overwriting another neon_auth_id
  try {
    const inserted = (await sql`
      INSERT INTO user_profiles (id, email, neon_auth_id, created_at)
      VALUES (${neonUserId}::uuid, ${cleanEmail}, ${neonUserId}, NOW())
      ON CONFLICT (id) DO UPDATE SET
        neon_auth_id = COALESCE(user_profiles.neon_auth_id, EXCLUDED.neon_auth_id),
        email = COALESCE(NULLIF(user_profiles.email, ''), EXCLUDED.email)
      RETURNING id, email, neon_auth_id, created_at
    `) as UserProfileRecord[];
    if (inserted[0]?.neon_auth_id && inserted[0].neon_auth_id !== neonUserId) {
      throw new Error('User profile identity mismatch');
    }
    setCachedUser(neonUserId, cleanEmail, inserted[0]);
    return inserted[0];
  } catch (err) {
    if (err instanceof Error && err.message === 'User profile identity mismatch') {
      throw err;
    }
    const fallback = (await sql`
      INSERT INTO user_profiles (id, email, neon_auth_id, created_at)
      VALUES (gen_random_uuid(), ${cleanEmail}, ${neonUserId}, NOW())
      ON CONFLICT (neon_auth_id) DO UPDATE SET email = COALESCE(NULLIF(user_profiles.email, ''), EXCLUDED.email)
      RETURNING id, email, neon_auth_id, created_at
    `) as UserProfileRecord[];
    setCachedUser(neonUserId, cleanEmail, fallback[0]);
    return fallback[0];
  }
}

/**
 * Clears any cached profile entries for a Neon Auth user ID.
 */
export function invalidateUserCache(neonUserId: string): void {
  const prefix = `${neonUserId}:`;
  for (const key of userCache.keys()) {
    if (key.startsWith(prefix)) {
      userCache.delete(key);
    }
  }
}
