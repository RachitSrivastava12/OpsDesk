import { Sparkles } from 'lucide-react';
import { useState, type FormEvent } from 'react';
import { api, ApiError, errorText, type Session } from '../lib/api.ts';
import { Link, navigate } from '../lib/router.tsx';
import { useSession } from '../lib/session.tsx';
import { Button, Callout, Card, Field, Input } from '../lib/ui.tsx';
import { SiteNav, useStartDemo } from './Landing.tsx';

function safeNext() {
  const next = new URLSearchParams(location.search).get('next');
  // Only allow in-app paths (no open redirects).
  return next && /^\/app(\/[\w-]*)*$/.test(next) ? next : null;
}

function AuthLayout({ children }: { children: React.ReactNode }) {
  return (
    <div className="auth">
      <SiteNav />
      <main className="auth-main">{children}</main>
    </div>
  );
}

export function LoginPage() {
  const { apply } = useSession();
  const demo = useStartDemo();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(undefined);
    try {
      const s = await api<Session>('/api/auth/login', { method: 'POST', body: { email, password } });
      apply(s);
      navigate(s.activeWorkspace?.onboardingCompleted ? (safeNext() ?? '/app/overview') : '/onboarding');
    } catch (err) {
      setError(err instanceof ApiError && err.status === 429 ? 'Too many sign-in attempts. Please wait a few minutes and try again.' : errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-card">
        <Card>
          <form onSubmit={submit} className="stack" noValidate>
            <div>
              <h1>Sign in</h1>
              <p className="muted small" style={{ marginTop: 4 }}>
                Welcome back to OpsDesk.
              </p>
            </div>
            {error && (
              <Callout tone="bad">
                <span role="alert">{error}</span>
              </Callout>
            )}
            <Field label="Email" htmlFor="login-email">
              <Input id="login-email" type="email" autoComplete="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoFocus />
            </Field>
            <Field label="Password" htmlFor="login-password">
              <Input id="login-password" type="password" autoComplete="current-password" value={password} onChange={(e) => setPassword(e.target.value)} required />
            </Field>
            <Button variant="primary" type="submit" loading={busy} disabled={!email || !password}>
              Sign in
            </Button>
            <div className="or">or</div>
            <Button type="button" icon={Sparkles} onClick={demo.start} loading={demo.busy}>
              Explore the demo instead
            </Button>
          </form>
        </Card>
        <p className="auth-footer">
          New to OpsDesk?{' '}
          <Link to="/register" className="link">
            Create an account
          </Link>
        </p>
      </div>
    </AuthLayout>
  );
}

export function RegisterPage() {
  const { apply } = useSession();
  const [form, setForm] = useState({ name: '', email: '', password: '' });
  const [errors, setErrors] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const tooShort = form.password.length > 0 && form.password.length < 10;

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErrors([]);
    try {
      const s = await api<Session>('/api/auth/register', { method: 'POST', body: form });
      apply(s);
      navigate('/onboarding');
    } catch (err) {
      setErrors(err instanceof ApiError && err.details?.length ? err.details : [errorText(err)]);
    } finally {
      setBusy(false);
    }
  };

  return (
    <AuthLayout>
      <div className="auth-card">
        <Card>
          <form onSubmit={submit} className="stack" noValidate>
            <div>
              <h1>Create your account</h1>
              <p className="muted small" style={{ marginTop: 4 }}>
                You will set up your first workspace next.
              </p>
            </div>
            {errors.length > 0 && (
              <Callout tone="bad">
                <span role="alert">{errors.join(' · ')}</span>
              </Callout>
            )}
            <Field label="Full name" htmlFor="reg-name">
              <Input id="reg-name" autoComplete="name" value={form.name} onChange={(e) => setForm({ ...form, name: e.target.value })} required maxLength={100} autoFocus />
            </Field>
            <Field label="Work email" htmlFor="reg-email">
              <Input id="reg-email" type="email" autoComplete="email" value={form.email} onChange={(e) => setForm({ ...form, email: e.target.value })} required />
            </Field>
            <Field label="Password" htmlFor="reg-password" hint="At least 10 characters. A short phrase works well." error={tooShort ? 'Use at least 10 characters' : undefined}>
              <Input
                id="reg-password"
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(e) => setForm({ ...form, password: e.target.value })}
                required
                minLength={10}
                aria-invalid={tooShort || undefined}
              />
            </Field>
            <Button variant="primary" type="submit" loading={busy} disabled={!form.name || !form.email || form.password.length < 10}>
              Create account
            </Button>
          </form>
        </Card>
        <p className="auth-footer">
          Already have an account?{' '}
          <Link to="/login" className="link">
            Sign in
          </Link>
        </p>
      </div>
    </AuthLayout>
  );
}
