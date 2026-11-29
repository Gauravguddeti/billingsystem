import { redirect } from 'next/navigation';
import { auth } from '@/lib/auth/server';

/**
 * Server-side session check for protected App Router pages/layouts.
 * Redirects to /sign-in if the Neon Auth session is missing, expired, or invalid.
 */
export async function requirePageSession() {
  const { data: session } = await auth.getSession();
  if (!session?.user?.id) {
    redirect('/sign-in');
  }
  return session;
}
