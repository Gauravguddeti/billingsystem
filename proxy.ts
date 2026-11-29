import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';

// ─── Simple per-instance in-memory rate limiter ───────────────────────────────
// Protects against bursts/brute-force within each server instance.
const RATE_LIMIT = 120;
const AUTH_MIGRATE_LIMIT = 15;
const AI_EXTRACT_LIMIT = 20;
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

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

function getAllowedOrigins(request: NextRequest): Set<string> {
  const allowed = new Set<string>();
  allowed.add(request.nextUrl.origin);

  const host = request.headers.get('host');
  if (host) {
    allowed.add(`https://${host}`);
    allowed.add(`http://${host}`);
  }

  const xfHost = request.headers.get('x-forwarded-host')?.split(',')[0]?.trim();
  const xfProto = request.headers.get('x-forwarded-proto')?.split(',')[0]?.trim();
  if (xfHost) {
    if (xfProto) allowed.add(`${xfProto}://${xfHost}`);
    allowed.add(`https://${xfHost}`);
    allowed.add(`http://${xfHost}`);
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL;
  if (appUrl) {
    try {
      allowed.add(new URL(appUrl).origin);
    } catch {
      // Ignore invalid env URL
    }
  }

  return allowed;
}

function isSameOriginMutation(request: NextRequest): boolean {
  const fetchSite = request.headers.get('sec-fetch-site');
  if (fetchSite && fetchSite === 'cross-site') {
    return false;
  }

  const allowed = getAllowedOrigins(request);
  const origin = request.headers.get('origin');
  if (origin) {
    return allowed.has(origin);
  }

  const referer = request.headers.get('referer');
  if (referer) {
    try {
      return allowed.has(new URL(referer).origin);
    } catch {
      return false;
    }
  }

  return true;
}

export function proxy(request: NextRequest) {
  const requestHeaders = new Headers(request.headers);
  const { pathname } = request.nextUrl;
  const ip = getClientIp(request);

  // ── CSRF / same-origin protection on mutating API calls ────────────────────
  const isNeonAuthProxy = pathname.startsWith('/api/auth/') && pathname !== '/api/auth/migrate-user';
  if (pathname.startsWith('/api/') && !isNeonAuthProxy && MUTATING_METHODS.has(request.method)) {
    if (!isSameOriginMutation(request)) {
      return NextResponse.json({ error: 'Cross-site request blocked' }, { status: 403 });
    }
  }

  // ── Auth routes: rate-limit legacy password migration & rewrite origin headers for Neon Auth ──
  if (pathname.startsWith('/api/auth/')) {
    if (pathname === '/api/auth/migrate-user') {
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

  // ── Rate limiting on API routes (tighter quota for AI routes) ──────────────
  if (pathname.startsWith('/api/')) {
    if (pathname === '/api/extract-order' && !checkRateLimit(`ai:${ip}`, AI_EXTRACT_LIMIT)) {
      return NextResponse.json(
        { error: 'AI extraction rate limit exceeded. Please wait a minute.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }

    if (pathname.startsWith('/api/ai/') && !checkRateLimit(`aichat:${ip}`, 45)) {
      return NextResponse.json(
        { error: 'AI assistant rate limit exceeded. Please wait a moment.' },
        { status: 429, headers: { 'Retry-After': '60' } }
      );
    }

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
