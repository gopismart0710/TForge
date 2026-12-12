import { useState, type FormEvent } from "react";
import { api, explain, session } from "./api";

type Mode = "signin" | "forgot" | "reset";

/** The reset link from the email opens the app with ?reset=TOKEN. */
function resetTokenFromUrl(): string | null {
  return new URLSearchParams(window.location.search).get("reset");
}

export function Login({ onSignedIn }: { onSignedIn: () => void }) {
  const [mode, setMode] = useState<Mode>(() => (resetTokenFromUrl() ? "reset" : "signin"));
  const [notice, setNotice] = useState<string | null>(null);

  function backToSignIn(message: string | null) {
    // Remove ?reset=TOKEN from the address bar so a refresh does not reopen the form.
    window.history.replaceState(null, "", window.location.pathname);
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
        {mode === "forgot" && <ForgotForm onBack={() => backToSignIn(null)} />}
        {mode === "reset" && (
          <ResetForm token={resetTokenFromUrl() ?? ""} onDone={() => backToSignIn("Your password has been set. Please sign in.")} />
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

function ForgotForm({ onBack }: { onBack: () => void }) {
  const [company, setCompany] = useState("");
  const [email, setEmail] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    setBusy(true);
    try {
      const r = await api<{ message: string }>("POST", "/auth/forgot-password", { company, email });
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
      <p className="sub">Enter your company code and the email address on your account. We will send you a link to set a new password.</p>
      {done ? (
        <p className="ok" role="status">{done}</p>
      ) : (
        <>
          <label>Company code
            <input value={company} onChange={(e) => setCompany(e.target.value)} required autoComplete="organization" />
          </label>
          <label>Email
            <input type="email" value={email} onChange={(e) => setEmail(e.target.value)} required autoComplete="email" />
          </label>
          {error && <p className="error" role="alert">{error}</p>}
          <button type="submit" className="primary" disabled={busy}>{busy ? "Sending…" : "Send reset link"}</button>
        </>
      )}
      <button type="button" className="link-btn centered" onClick={onBack}>Back to log in</button>
    </form>
  );
}

function ResetForm({ token, onDone }: { token: string; onDone: () => void }) {
  const [password, setPassword] = useState("");
  const [confirm, setConfirm] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (password.length < 12) return setError("The new password must be at least 12 characters.");
    if (password !== confirm) return setError("The two passwords do not match.");
    setBusy(true);
    try {
      await api("POST", "/auth/reset-password", { token, password });
      onDone();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="card" onSubmit={submit}>
      <h1>Choose a new password</h1>
      <label>New password
        <input type="password" value={password} onChange={(e) => setPassword(e.target.value)} required autoComplete="new-password" />
      </label>
      <label>Confirm new password
        <input type="password" value={confirm} onChange={(e) => setConfirm(e.target.value)} required autoComplete="new-password" />
      </label>
      <p className="sub">At least 12 characters.</p>
      {error && <p className="error" role="alert">{error}</p>}
      <button type="submit" className="primary" disabled={busy}>{busy ? "Saving…" : "Set password"}</button>
    </form>
  );
}
