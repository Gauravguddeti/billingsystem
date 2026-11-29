import { neon } from '@neondatabase/serverless';

if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL is not defined in the environment variables');
}

const dbUrl = process.env.DATABASE_URL || '';
if (!dbUrl.startsWith('postgres')) {
  throw new Error('Invalid DATABASE_URL');
}

export const sql = neon(dbUrl);

export interface UserProfileRecord {
  id: string;
  email: string | null;
  neon_auth_id: string | null;
  created_at?: string;
}

// ─── User session cache ────────────────────────────────────────────────────────
// Avoids 1-2 DB round-trips on every API request.
// TTL of 5 minutes balances freshness vs. performance.
const USER_CACHE_TTL_MS = 5 * 60 * 1000;
const userCache = new Map<string, { user: UserProfileRecord; expiresAt: number }>();

function getCachedUser(neonUserId: string): UserProfileRecord | null {
  const entry = userCache.get(neonUserId);
  if (entry && entry.expiresAt > Date.now()) return entry.user;
  userCache.delete(neonUserId);
  return null;
}

function setCachedUser(neonUserId: string, user: UserProfileRecord): void {
  if (userCache.size > 500) userCache.clear();
  userCache.set(neonUserId, { user, expiresAt: Date.now() + USER_CACHE_TTL_MS });
}

/**
 * Ensures a user exists in user_profiles, mapping their Neon Auth ID.
 * Uses a per-process in-memory cache to avoid DB hits on every API call.
 */
export async function getOrCreateUser(
  neonUserId: string,
  email: string,
  _name?: string
): Promise<UserProfileRecord> {
  void _name;
  const cached = getCachedUser(neonUserId);
  if (cached) return cached;

  // 1. Try find by neon_auth_id
  const byNeon = (await sql`
    SELECT id, email, neon_auth_id, created_at
    FROM user_profiles
    WHERE neon_auth_id = ${neonUserId}
    LIMIT 1
  `) as UserProfileRecord[];

  if (byNeon.length > 0) {
    setCachedUser(neonUserId, byNeon[0]);
    return byNeon[0];
  }

  // 2. Link existing profile matched by email (case-insensitive) and cache the updated row
  if (email) {
    const linked = (await sql`
      UPDATE user_profiles
      SET neon_auth_id = ${neonUserId}
      WHERE id = (
        SELECT id FROM user_profiles
        WHERE LOWER(email) = LOWER(${email})
        LIMIT 1
      )
      RETURNING id, email, neon_auth_id, created_at
    `) as UserProfileRecord[];

    if (linked.length > 0) {
      setCachedUser(neonUserId, linked[0]);
      return linked[0];
    }
  }

  // 3. Brand new user — use the Neon Auth user UUID directly as profile ID
  try {
    const inserted = (await sql`
      INSERT INTO user_profiles (id, email, neon_auth_id, created_at)
      VALUES (${neonUserId}::uuid, ${email}, ${neonUserId}, NOW())
      ON CONFLICT (id) DO UPDATE SET neon_auth_id = EXCLUDED.neon_auth_id
      RETURNING id, email, neon_auth_id, created_at
    `) as UserProfileRecord[];
    setCachedUser(neonUserId, inserted[0]);
    return inserted[0];
  } catch {
    // Fallback if Neon Auth ID cannot be inserted directly as PK
    const fallback = (await sql`
      INSERT INTO user_profiles (id, email, neon_auth_id, created_at)
      VALUES (gen_random_uuid(), ${email}, ${neonUserId}, NOW())
      ON CONFLICT (neon_auth_id) DO UPDATE SET email = EXCLUDED.email
      RETURNING id, email, neon_auth_id, created_at
    `) as UserProfileRecord[];
    setCachedUser(neonUserId, fallback[0]);
    return fallback[0];
  }
}

/**
 * Invalidate a user's cache entry (call after profile updates).
 */
export function invalidateUserCache(neonUserId: string): void {
  userCache.delete(neonUserId);
}
