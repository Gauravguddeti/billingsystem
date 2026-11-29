import { neon } from '@neondatabase/serverless';
import bcrypt from 'bcryptjs';
import { NextRequest } from 'next/server';
import { getErrorMessage, jsonNoStore } from '@/lib/api-auth';

interface MigrateRequestBody {
  email?: string;
  password?: string;
}

interface LegacyUserRow {
  id: string;
  email: string;
  name?: string | null;
  encrypted_password?: string | null;
}

export async function POST(req: NextRequest) {
  try {
    const body = (await req.json()) as MigrateRequestBody;
    const cleanEmail = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const password = typeof body.password === 'string' ? body.password : '';

    if (!cleanEmail || !password) {
      return jsonNoStore({ error: 'Email and password are required' }, 400);
    }

    const sql = neon(process.env.DATABASE_URL!);
    const appUrl = process.env.NEXT_PUBLIC_APP_URL || req.nextUrl.origin;

    // Find user in old auth.users table (from Supabase/custom legacy auth)
    const users = (await sql`
      SELECT id, email, encrypted_password
      FROM auth.users
      WHERE LOWER(email) = LOWER(${cleanEmail})
      LIMIT 1
    `) as LegacyUserRow[];

    if (users.length === 0) {
      return jsonNoStore({ error: 'Invalid email or password' }, 401);
    }

    const oldUser = users[0];

    if (!oldUser.encrypted_password) {
      return jsonNoStore({ error: 'No password set for this account' }, 401);
    }

    const valid = await bcrypt.compare(password, oldUser.encrypted_password);
    if (!valid) {
      return jsonNoStore({ error: 'Invalid email or password' }, 401);
    }

    let neonUserId: string | null = null;
    const signUpRes = await fetch(`${process.env.NEON_AUTH_BASE_URL}/sign-up/email`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Origin: appUrl,
      },
      body: JSON.stringify({
        email: oldUser.email,
        password,
        name: oldUser.name || oldUser.email.split('@')[0],
      }),
    });

    if (signUpRes.ok) {
      const data = (await signUpRes.json()) as { user?: { id?: string } };
      neonUserId = data.user?.id ?? null;
    } else {
      const errBody = (await signUpRes.json().catch(() => ({}))) as {
        code?: string;
        message?: string;
      };
      if (
        errBody.code === 'USER_ALREADY_EXISTS' ||
        signUpRes.status === 422 ||
        signUpRes.status === 409
      ) {
        return jsonNoStore({ success: true, alreadyExists: true });
      }
      console.error('[migrate-user] Neon Auth sign-up error:', errBody);
      return jsonNoStore({ error: errBody.message || 'Migration failed' }, 500);
    }

    if (neonUserId) {
      await sql`
        UPDATE user_profiles
        SET neon_auth_id = ${neonUserId}
        WHERE id = ${oldUser.id}
      `;
    }

    return jsonNoStore({ success: true, message: 'User migrated' });
  } catch (error) {
    console.error('[migrate-user] Error:', error);
    return jsonNoStore({ error: getErrorMessage(error) }, 500);
  }
}
