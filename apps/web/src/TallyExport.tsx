// Point 18: download the Tally voucher file (sales, sales return, purchase, purchase return) for a date range.
import { useState, type FormEvent } from "react";
import { api, explain, newKey } from "./api";

interface ExportResult { file_name: string; xml: string; vouchers: number; skipped: string[] }

const today = () => new Date().toLocaleDateString("en-CA");
const monthStart = () => { const d = new Date(); return new Date(d.getFullYear(), d.getMonth(), 1).toLocaleDateString("en-CA"); };

export function TallyExport() {
  const [from, setFrom] = useState(monthStart());
  const [to, setTo] = useState(today());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<ExportResult | null>(null);

  async function run(e: FormEvent) {
    e.preventDefault();
    setError(null); setResult(null);
    if (from > to) { setError("The 'from' date must be on or before the 'to' date."); return; }
    setBusy(true);
    try {
      const r = await api<ExportResult>("POST", "/tally/export", { from, to }, { idempotencyKey: newKey() });
      setResult(r);
      // Save the file to the computer.
      const blob = new Blob([r.xml], { type: "application/xml" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = r.file_name;
      document.body.appendChild(a);
      a.click();
      a.remove();
      URL.revokeObjectURL(url);
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <div className="page-head">
        <h2>Tally export</h2>
        <p className="muted">Creates the Tally file for sales, sales returns, purchases and purchase returns in the date range. Only these four voucher types are exported. Ledger names must match the Tally company.</p>
      </div>
      <form className="grid" onSubmit={run}>
        <label>From<input type="date" value={from} onChange={(e) => setFrom(e.target.value)} required /></label>
        <label>To<input type="date" value={to} onChange={(e) => setTo(e.target.value)} required /></label>
        <div className="full actions"><button type="submit" disabled={busy}>{busy ? "Creating…" : "Create Tally file"}</button></div>
      </form>
      {error && <p className="error" role="alert">{error}</p>}
      {result && (
        <div className="card">
          <p>{result.vouchers} voucher{result.vouchers === 1 ? "" : "s"} written to <strong>{result.file_name}</strong>.</p>
          {result.skipped.length > 0 && (
            <p className="error">These vouchers did not balance and were left out: {result.skipped.join(", ")}.</p>
          )}
        </div>
      )}
    </section>
  );
}
