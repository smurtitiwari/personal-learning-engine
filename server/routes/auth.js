import { Router } from 'express';
import { createClient } from '@supabase/supabase-js';
import { getSessionUser, REQUIRE_AUTH } from '../db/supabase.js';

const router = Router();

// Google sign-in uses the PKCE code flow so the server receives `?code=` on the
// callback (the implicit flow returns tokens in the URL fragment, which never
// reaches the server). Serverless requests share no memory, so the code
// verifier created in /google travels to /callback in a short-lived cookie.
const PKCE_COOKIE = 'le_pkce';
const isSecure = () => process.env.NODE_ENV === 'production' || process.env.VERCEL === '1';

function pkceClient(store) {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {
    auth: {
      flowType: 'pkce',
      persistSession: true,
      autoRefreshToken: false,
      detectSessionInUrl: false,
      storage: {
        getItem: (key) => (key in store ? store[key] : null),
        setItem: (key, value) => { store[key] = value; },
        removeItem: (key) => { delete store[key]; },
      },
    },
  });
}

function readCookie(req, name) {
  const match = (req.headers.cookie || '').match(new RegExp(`(?:^|;\\s*)${name}=([^;]+)`));
  return match ? decodeURIComponent(match[1]) : null;
}

function verifierStore(req) {
  try {
    const raw = readCookie(req, PKCE_COOKIE);
    const parsed = raw ? JSON.parse(Buffer.from(raw, 'base64url').toString('utf8')) : {};
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch { return {}; }
}

function appOrigin(req) {
  const protocol = req.headers['x-forwarded-proto'] || req.protocol || 'https';
  const host = req.headers['x-forwarded-host'] || req.get('host');
  return process.env.APP_URL || `${protocol}://${host}`;
}

router.get('/session', async (req, res) => {
  try {
    const user = await getSessionUser(req);
    res.json({
      data: {
        require_auth: REQUIRE_AUTH,
        user: user ? {
          id: user.id,
          email: user.email || '',
          name: user.user_metadata?.full_name || user.user_metadata?.name || user.email?.split('@')[0] || 'Learner',
        } : null,
      },
    });
  } catch {
    res.json({ data: { require_auth: REQUIRE_AUTH, user: null } });
  }
});

router.get('/google', async (req, res) => {
  try {
    const store = {};
    const { data, error } = await pkceClient(store).auth.signInWithOAuth({
      provider: 'google',
      options: { redirectTo: `${appOrigin(req)}/api/auth/callback`, skipBrowserRedirect: true },
    });
    if (error || !data?.url) throw error || new Error('Google sign-in is unavailable');
    const verifier = Object.fromEntries(Object.entries(store).filter(([key]) => key.endsWith('-code-verifier')));
    res.cookie(PKCE_COOKIE, Buffer.from(JSON.stringify(verifier)).toString('base64url'), {
      httpOnly: true,
      secure: isSecure(),
      sameSite: 'lax',
      maxAge: 10 * 60 * 1000,
      path: '/api/auth',
    });
    res.redirect(302, data.url);
  } catch (error) {
    // Do not expose the Auth service's raw validation payload to learners.
    // Google provider configuration lives in Supabase, outside this application.
    const code = String(error?.code || '').toLowerCase();
    const message = String(error?.message || '').toLowerCase();
    const providerDisabled = code === 'validation_failed' && message.includes('provider is not enabled');
    res.redirect(`/?auth_error=${providerDisabled ? 'google_provider_disabled' : 'google_signin_failed'}#learning`);
  }
});

router.get('/callback', async (req, res, next) => {
  try {
    res.clearCookie(PKCE_COOKIE, { path: '/api/auth' });
    if (req.query.error) {
      console.warn('[auth] Google sign-in returned an error:', req.query.error, req.query.error_description || '');
      return res.redirect('/?auth_error=google_signin_failed#learning');
    }
    const code = String(req.query.code || '');
    if (!code) return res.redirect('/?auth_error=missing_code#learning');
    const { data, error } = await pkceClient(verifierStore(req)).auth.exchangeCodeForSession(code);
    if (error || !data?.session) {
      console.warn('[auth] Code exchange failed:', error?.message || 'no session returned');
      return res.redirect('/?auth_error=google_signin_failed#learning');
    }
    res.cookie('le_session', data.session.access_token, {
      httpOnly: true,
      secure: isSecure(),
      sameSite: 'lax',
      maxAge: Math.max(60_000, (data.session.expires_in || 3600) * 1000),
      path: '/',
    });
    res.redirect('/?welcome=1#learning');
  } catch (error) { next(error); }
});

router.post('/signout', (_req, res) => {
  res.clearCookie('le_session', { path: '/' });
  res.status(204).end();
});

export default router;
