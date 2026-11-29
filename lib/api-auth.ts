import { auth } from '@/lib/auth/server';
import { getOrCreateUser, UserProfileRecord } from '@/lib/db';

export const NO_STORE_HEADERS: Record<string, string> = {
  'Cache-Control': 'private, no-store, must-revalidate',
};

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
