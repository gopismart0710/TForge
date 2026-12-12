import { useState, type FormEvent } from "react";
import { api, explain, session } from "./api";

type Mode = "signin" | "forgot" | "reset";

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<Mode>("signin");
  const [notice, setNotice] = useState<string | null>(null);

  function backToSignIn(message: string | null) {
    setNotice(message);
    setMode("signin");
  }

  return (
    <div className="login-page">
      <aside className="brand-panel">
        <div>
          <div className="wordmark"><span className="w-t">T</span><span className="w-rest">Forge</span></div>
          <div className="underline" />
          <div className="tagline">Production &amp; Manufacturing ERP</div>
          <div className="pitch">
            <h2>Stock, costing and production in one system, with every entry matching across reports, ledgers and print.</h2>
            <ul className="bullets">
              <li>Multi-plant stock with FIFO or weighted-average costing per company</li>
              <li>Job cards that track material issued to the shop floor</li>
              <li>Bills of material with approval before they are used</li>
            </ul>
          </div>
        </div>
        <div className="powered">
          <span className="powered-label">POWERED BY</span>
          <span className="trust-pill"><b>Trust</b><span>line</span></span>
        </div>
      </aside>

      <main className="form-panel">
        {mode === "signin" && (
          <SignInForm
            onSignedIn={onSignedIn}
            notice={notice}
            onForgot={() => { setNotice(null); setMode("forgot"); }}
          />
        )}
        {mode === "forgot" && (
          <ForgotForm onBack={() => backToSignIn(null)} onHaveCode={() => setMode("reset")} />
        )}
        {mode === "reset" && (
          <ResetForm onBack={() => backToSignIn(null)} onDone={() => backToSignIn("Your password has been set. Please sign in.")} />
        )}
      </main>
    </div>
  );
}

function SignInForm({ onSignedIn, notice, onForgot }: { onSignedIn: () => void; notice: string | null; onForgot: () => void }) {
  const [company, setCompany] = useState("");
  const [username, setUsername] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ token: string }>("POST", "/auth/login", { company, username, password });
      session.set(r.token);
      onSignedIn();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <h1>Welcome back</h1>
      <label>Company code
        <input value={company} onChange={(e) => setCompany(e.target.value)} required autoComplete="organization" />
      </label>
      <label>User name
        <input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" />
      </label>
      <div className="row-label">
        <span>Password</span>
        <button type="button" className="link-btn" onClick={onForgot}>Forgot password?</button>
      </div>
      <input aria-label="Password" type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="current-password" />
      {notice && <p className="ok" role="status">{notice}</p>}
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>{busy ? "Signing in…" : "Log in"}</button>
    </form>
  );
}

function ForgotForm({ onBack, onHaveCode }: { onBack: () => void; onHaveCode: () => void }) {
  const [company, setCompany] = useState("");
  const [username, setUsername] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ message: string }>("POST", "/auth/forgot-password", { company, username });
      setDone(r.message);
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <h1>Forgot your password?</h1>
      <p className="sub">Enter your company code and user name. Your administrator will give you a six-digit code to set a new password.</p>
      {done ? (
        <p className="ok" role="status">{done}</p>
      ) : (
        <>
          <label>Company code
            <input value={company} onChange={(e) => setCompany(e.target.value)} required autoComplete="organization" />
          </label>
          <label>User name
            <input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button type="submit" className="primary" disabled={busy}>{busy ? "Sending…" : "Request reset"}</button>
        </>
      )}
      <button type="button" className="link-btn centered" onClick={onHaveCode}>I have a reset code</button>
      <button type="button" className="link-btn centered" onClick={onBack}>Back to log in</button>
    </form>
  );
}

function ResetForm({ onBack, onDone }: { onBack: () => void; onDone: () => void }) {
  const [company, setCompany] = useState("");
  const [username, setUsername] = useState("");
  const [code, setCode] = useState("");
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!/^\d{6}$/.test(code.trim())) return setError("The code is six digits.");
    if (password.length < 12) return setError("The new password must be at least 12 characters.");
    if (password !== confirm) return setError("The two passwords do not match.");
    setBusy(true);
    try {
      await api("POST", "/auth/reset-password", { company, username, code: code.trim(), password });
      onDone();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <h1>Set a new password</h1>
      <p className="sub">Enter the six-digit code your administrator gave you. The code works once and expires after 15 minutes.</p>
      <label>Company code
        <input value={company} onChange={(e) => setCompany(e.target.value)} required autoComplete="organization" />
      </label>
      <label>User name
        <input value={username} onChange={(e) => setUsername(e.target.value)} required autoComplete="username" />
      </label>
      <label>Reset code
        <input value={code} onChange={(e) => setCode(e.target.value)} required inputMode="numeric" maxLength={6} autoComplete="one-time-code" />
      </label>
      <label>New password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="new-password" />
      </label>
      <label>Confirm new password
        <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required autoComplete="new-password" />
      </label>
      <p className="sub">At least 12 characters.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>{busy ? "Saving…" : "Set password"}</button>
      <button type="button" className="link-btn centered" onClick={onBack}>Back to log in</button>
    </form>
  );
}
