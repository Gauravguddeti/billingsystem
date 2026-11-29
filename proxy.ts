import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// ─── Simple in-memory rate limiter ────────────────────────────────────────────
// Limits: 120 API requests per minute per IP (and tighter limit for auth migration).
const RATE_LIMIT = 120;
const AUTH_MIGRATE_LIMIT = 15;
const RATE_WINDOW_MS = 60_000;

const rateLimitMap = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(key: string, limit: number): boolean {
  const now = Date.now();
  const entry = rateLimitMap.get(key);

  if (!entry || entry.resetAt < now) {
    if (rateLimitMap.size > 10_000) rateLimitMap.clear();
    rateLimitMap.set(key, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }

  if (entry.count >= limit) return false;

  entry.count++;
  return true;
}

function getClientIp(request: NextRequest): string {
  return (
    request.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ||
    request.headers.get('x-real-ip') ||
    '127.0.0.1'
  );
}

export function proxy(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  const { pathname } = request.nextUrl;

  // ── Auth routes: rate-limit legacy password migration & rewrite origin headers for Neon Auth ──
  if (pathname.startsWith('/api/auth/')) {
    if (pathname === '/api/auth/migrate-user') {
      const ip = getClientIp(request);
      if (!checkRateLimit(`migrate:${ip}`, AUTH_MIGRATE_LIMIT)) {
        return NextResponse.json(
          { error: 'Too many login attempts. Please wait a minute and try again.' },
          { status: 429, headers: { 'Retry-After': '60' } }
        );
      }
    }

    const neonBaseUrl = process.env.NEON_AUTH_BASE_URL;
    if (neonBaseUrl) {
      try {
        const expected = new URL(neonBaseUrl);
        requestHeaders.set('origin', expected.origin);
        requestHeaders.set('host', expected.host);
        requestHeaders.set('x-forwarded-host', expected.host);
      } catch {
        // Malformed URL — pass through unchanged
      }
    }
    return NextResponse.next({ request: { headers: requestHeaders } });
  }

  // ── Rate limiting on all API routes ────────────────────────────────────────
  if (pathname.startsWith('/api/')) {
    const ip = getClientIp(request);

    if (!checkRateLimit(`api:${ip}`, RATE_LIMIT)) {
      return NextResponse.json(
        { error: 'Too many requests. Please slow down.' },
        {
          status: 429,
          headers: {
            'Retry-After': '60',
            'X-RateLimit-Limit': String(RATE_LIMIT),
          },
        }
      );
    }
  }

  // ── Optimistic session cookie check ────────────────────────────────────────
  const token =
    request.cookies.get('__Secure-neon-auth.session_token') ||
    request.cookies.get('neon-auth.session_token');

  if (!token) {
    // Return 401 JSON for API requests instead of HTML redirect
    if (pathname.startsWith('/api/')) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    const signInUrl = new URL('/sign-in', request.url);
    return NextResponse.redirect(signInUrl);
  }

  return NextResponse.next();
}

export const config = {
  matcher: [
    '/((?!_next|sign-in|sign-up|forgot-password|reset-password|[^?]*\\.(?:html?|css|js(?!on)|jpe?g|webp|png|gif|svg|ttf|woff2?|ico|csv|docx?|xlsx?|zip|webmanifest)).*)',
  ],
};
