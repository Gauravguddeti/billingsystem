'use client';
import { authClient } from '@/lib/auth/client';
import { clearAllClientBillingStorage, syncActiveBrowserUser } from '@/lib/client-storage';
import { useState } from 'react';
import { useRouter } from 'next/navigation';

interface AuthErrorLike {
  message?: string;
  status?: number;
}

export default function SignInPage() {
  const router = useRouter();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [rememberMe, setRememberMe] = useState(true);
  const [error, setError] = useState('');
  const [loading, setLoading] = useState(false);

  const handleSignIn = async (e: React.FormEvent) => {
    e.preventDefault();
    setLoading(true);
    setError('');

    let authError: AuthErrorLike | null = null;

    try {
      const { error: signInErr } = await authClient.signIn.email({ email, password, rememberMe });
      authError = signInErr as AuthErrorLike | null;
    } catch (err) {
      authError = err as AuthErrorLike;
    }

    if (authError) {
      const errMsg = authError.message?.toLowerCase() || '';
      if (
        errMsg.includes('not found') ||
        errMsg.includes('invalid') ||
        authError.status === 401 ||
        authError.status === 404
      ) {
        setError('Checking credentials...');

        try {
          const migrateRes = await fetch('/api/auth/migrate-user', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ email, password }),
          });

          if (migrateRes.ok) {
            try {
              const { error: retryError } = await authClient.signIn.email({
                email,
                password,
                rememberMe,
              });
              if (retryError) {
                setError('Invalid email or password');
              } else {
                const { data: sess } = await authClient.getSession();
                if (sess?.user?.id) syncActiveBrowserUser(sess.user.id);
                else clearAllClientBillingStorage();
                router.push('/');
                router.refresh();
              }
            } catch {
              setError('Sign in failed. Please try again.');
            }
          } else {
            const errData = (await migrateRes.json().catch(() => ({}))) as { error?: string };
            setError(errData.error || 'Invalid email or password');
          }
        } catch {
          setError('Failed to reach authentication server');
        }
      } else {
        setError(authError.message || 'Sign in failed');
      }
    } else {
      const { data: sess } = await authClient.getSession();
      if (sess?.user?.id) syncActiveBrowserUser(sess.user.id);
      else clearAllClientBillingStorage();
      router.push('/');
      router.refresh();
    }
    setLoading(false);
  };

  return (
    <div className="min-h-screen flex items-center justify-center bg-gray-950">
      <div className="bg-gray-900 p-8 rounded-xl w-full max-w-md border border-gray-800">
        <h1 className="text-2xl font-bold text-white mb-2">Sign in to Smart GST Billing</h1>
        <p className="text-gray-400 mb-6">Welcome back! Please sign in to continue.</p>
        {error && <p className="text-red-400 text-sm mb-4">{error}</p>}
        <form onSubmit={handleSignIn} className="space-y-4">
          <div>
            <label className="text-sm text-gray-300">Email address</label>
            <input
              type="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full mt-1 px-4 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-purple-500"
              required
            />
          </div>
          <div>
            <div className="flex justify-between items-center">
              <label className="text-sm text-gray-300">Password</label>
              <a href="/forgot-password" className="text-xs text-purple-400 hover:underline">
                Forgot password?
              </a>
            </div>
            <input
              type="password"
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full mt-1 px-4 py-2 bg-gray-800 border border-gray-700 rounded-lg text-white focus:outline-none focus:border-purple-500"
              required
            />
          </div>
          <div className="flex items-center">
            <input
              id="remember-me"
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              className="h-4 w-4 rounded border-gray-700 bg-gray-800 text-purple-600 focus:ring-purple-500 focus:ring-offset-gray-900"
            />
            <label htmlFor="remember-me" className="ml-2 block text-sm text-gray-300">
              Remember me
            </label>
          </div>
          <button
            type="submit"
            disabled={loading}
            className="w-full py-2 bg-purple-600 hover:bg-purple-700 text-white rounded-lg font-medium disabled:opacity-50 transition"
          >
            {loading ? 'Signing in...' : 'Continue →'}
          </button>
        </form>
        <p className="text-center text-sm text-gray-400 mt-4">
          Don&apos;t have an account?{' '}
          <a href="/sign-up" className="text-purple-400 hover:underline">
            Sign up
          </a>
        </p>
      </div>
    </div>
  );
}
