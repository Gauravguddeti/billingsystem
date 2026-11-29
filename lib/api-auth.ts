import { auth } from '@/lib/auth/server';
import { getOrCreateUser, UserProfileRecord } from '@/lib/db';

export const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, must-revalidate',
};

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const POSITIVE_INT_RE = /^[1-9][0-9]{0,17}$/;

export function isUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_RE.test(value.trim());
}

export function isPositiveIntId(value: unknown): value is string {
  return typeof value === 'string' && POSITIVE_INT_RE.test(value.trim());
}

export function jsonNoStore(data: unknown, status = 200): Response {
  return Response.json(data, { status, headers: NO_STORE_HEADERS });
}

export function getErrorMessage(error: unknown, fallback = 'Internal Server Error'): string {
  if (error instanceof Error && error.message) return error.message;
  if (typeof error === 'object' && error !== null && 'message' in error) {
    const msg = (error as { message?: unknown }).message;
    if (typeof msg === 'string' && msg) return msg;
  }
  return fallback;
}

/**
 * Logs full error details server-side and returns a sanitized 500 JSON response
 * so internal Postgres/driver details never leak to API clients.
 */
export function serverErrorJson(
  context: string,
  error: unknown,
  publicMessage = 'Internal server error'
): Response {
  console.error(context, error);
  return jsonNoStore({ error: publicMessage }, 500);
}

export function getPgErrorCode(error: unknown): string | undefined {
  if (typeof error === 'object' && error !== null && 'code' in error) {
    const code = (error as { code?: unknown }).code;
    if (typeof code === 'string') return code;
  }
  return undefined;
}

export type AuthUserResult =
  | { user: UserProfileRecord; errorResponse?: undefined }
  | { user?: undefined; errorResponse: Response };

/**
 * Verifies the Neon Auth session and resolves the internal user_profiles record.
 */
export async function requireAuthUser(): Promise<AuthUserResult> {
  const { data: session } = await auth.getSession();
  if (!session?.user?.id) {
    return { errorResponse: jsonNoStore({ error: 'Unauthorized' }, 401) };
  }
  const user = await getOrCreateUser(
    session.user.id,
    session.user.email || '',
    session.user.name || undefined
  );
  return { user };
}
