// Company settings and document numbering. Numbers can move forward only; the server refuses anything else.
import { useEffect, useState } from "react";
import { api, explain } from "./api";

interface Company {
  name: string;
  gstin: string | null;
  pan: string | null;
  state_code: string;
  rounding_mode: string;
  valuation_method: string;
}
interface Seq {
  plant_id: string; plant_code: string; fy_id: string; fy_code: string;
  doc_type: string; prefix: string; next_value: string | number;
}
interface Plant { plant_id: string; code: string; name: string }
interface Fy { fy_id: string; code: string }

interface ResetRequest {
  reset_id: string;
  username: string;
  display_name: string;
  status: string;
  requested_at: string;
  attempts: number;
}

interface IssuedCode {
  code: string;
  username: string;
  display_name: string;
  expires_in_minutes: number;
}

export function Admin() {
  const [company, setCompany] = useState<Company | null>(null);
  const [seqs, setSeqs] = useState<Seq[]>([]);
  const [plants, setPlants] = useState<Plant[]>([]);
  const [years, setYears] = useState<Fy[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [seq, setSeq] = useState({ plant_id: "", fy_id: "", doc_type: "", prefix: "", next_value: "1" });
  const [requests, setRequests] = useState<ResetRequest[]>([]);
  const [issued, setIssued] = useState<IssuedCode | null>(null);

  async function load() {
    setError(null);
    try {
      setCompany(await api<Company>("GET", "/company"));
      setSeqs(await api<Seq[]>("GET", "/document-sequences"));
      setPlants(await api<Plant[]>("GET", "/lookups/plants"));
      setYears(await api<Fy[]>("GET", "/financial-years"));
    } catch (err) {
      setError(explain(err));
    }
    // Loaded on its own, so a problem with the other lists does not hide the reset requests.
    await loadRequests();
  }
  useEffect(() => { void load(); }, []);

  async function loadRequests() {
    try {
      setRequests(await api<ResetRequest[]>("GET", "/reset-requests"));
    } catch {
      // Users without the reset permission do not see the list.
      setRequests([]);
    }
  }

  async function generateCode(r: ResetRequest) {
    setError(null); setMessage(null); setIssued(null);
    try {
      setIssued(await api<IssuedCode>("POST", `/reset-requests/${r.reset_id}/code`));
      await loadRequests();
    } catch (err) {
      setError(explain(err));
    }
  }

  async function saveCompany(e: React.FormEvent) {
    e.preventDefault();
    if (!company) return;
    setError(null); setMessage(null);
    try {
      setCompany(await api<Company>("PATCH", "/company", company));
      setMessage("Company settings saved.");
    } catch (err) {
      setError(explain(err));
    }
  }

  async function saveSeq(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setMessage(null);
    try {
      await api("POST", "/document-sequences", {
        plant_id: seq.plant_id, fy_id: seq.fy_id, doc_type: seq.doc_type.toUpperCase(),
        prefix: seq.prefix || undefined, next_value: Number(seq.next_value),
      });
      setMessage("Numbering saved.");
      setSeq({ ...seq, doc_type: "", prefix: "" });
      setSeqs(await api<Seq[]>("GET", "/document-sequences"));
    } catch (err) {
      setError(explain(err));
    }
  }

  return (
    <section>
      <h2>Company</h2>
      {company && (
        <form onSubmit={saveCompany} className="card">
          <label className="field"><span>Name</span>
            <input value={company.name} onChange={(e) => setCompany({ ...company, name: e.target.value })} required /></label>
          <label className="field"><span>GSTIN</span>
            <input value={company.gstin ?? ""} onChange={(e) => setCompany({ ...company, gstin: e.target.value })} /></label>
          <label className="field"><span>PAN</span>
            <input value={company.pan ?? ""} onChange={(e) => setCompany({ ...company, pan: e.target.value })} /></label>
          <label className="field"><span>State code</span>
            <input value={company.state_code} onChange={(e) => setCompany({ ...company, state_code: e.target.value })} required /></label>
          <label className="field"><span>Rounding</span>
            <select value={company.rounding_mode} onChange={(e) => setCompany({ ...company, rounding_mode: e.target.value })}>
              <option value="PAISE">Paise</option><option value="RUPEE">Rupee</option>
            </select></label>
          <label className="field"><span>Costing method</span>
            <select value={company.valuation_method} onChange={(e) => setCompany({ ...company, valuation_method: e.target.value })}>
              <option value="FIFO">FIFO</option><option value="WEIGHTED_AVG">Weighted average</option>
            </select>
            <small>Can only be changed before the first stock movement.</small></label>
          <button type="submit">Save company</button>
        </form>
      )}

      <h2>Document numbering</h2>
      <table>
        <thead><tr><th>Plant</th><th>Year</th><th>Type</th><th>Prefix</th><th>Next number</th></tr></thead>
        <tbody>
          {seqs.map((s) => (
            <tr key={`${s.plant_id}-${s.fy_id}-${s.doc_type}`}>
              <td>{s.plant_code}</td><td>{s.fy_code}</td><td>{s.doc_type}</td><td>{s.prefix}</td><td>{String(s.next_value)}</td>
            </tr>
          ))}
          {seqs.length === 0 && <tr><td colSpan={5}>No numbers issued yet.</td></tr>}
        </tbody>
      </table>

      <form onSubmit={saveSeq} className="card">
        <h3>Set a sequence</h3>
        <label className="field"><span>Plant</span>
          <select value={seq.plant_id} required onChange={(e) => setSeq({ ...seq, plant_id: e.target.value })}>
            <option value="">-</option>
            {plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} {p.name}</option>)}
          </select></label>
        <label className="field"><span>Financial year</span>
          <select value={seq.fy_id} required onChange={(e) => setSeq({ ...seq, fy_id: e.target.value })}>
            <option value="">-</option>
            {years.map((y) => <option key={y.fy_id} value={y.fy_id}>{y.code}</option>)}
          </select></label>
        <label className="field"><span>Document type (e.g. PO)</span>
          <input value={seq.doc_type} required maxLength={6} onChange={(e) => setSeq({ ...seq, doc_type: e.target.value })} /></label>
        <label className="field"><span>Prefix</span>
          <input value={seq.prefix} maxLength={10} onChange={(e) => setSeq({ ...seq, prefix: e.target.value })} /></label>
        <label className="field"><span>Next number</span>
          <input type="number" min={1} value={seq.next_value} required onChange={(e) => setSeq({ ...seq, next_value: e.target.value })} /></label>
        <button type="submit">Save numbering</button>
      </form>

      <h2>Password reset requests <button type="button" className="secondary" onClick={() => void loadRequests()}>Refresh</button></h2>
      <table>
        <thead><tr><th>User name</th><th>Name</th><th>Requested</th><th>Status</th><th></th></tr></thead>
        <tbody>
          {requests.map((r) => (
            <tr key={r.reset_id}>
              <td>{r.username}</td><td>{r.display_name}</td>
              <td>{new Date(r.requested_at).toLocaleString("en-IN")}</td>
              <td>{r.status === "CODE_ISSUED" ? "Code issued, not yet used" : "Waiting for a code"}</td>
              <td><button type="button" onClick={() => void generateCode(r)}>Generate code</button></td>
            </tr>
          ))}
          {requests.length === 0 && <tr><td colSpan={5}>No open requests.</td></tr>}
        </tbody>
      </table>
      {issued && (
        <div className="card" role="status">
          <p>Code for <b>{issued.display_name}</b> (user name <b>{issued.username}</b>):</p>
          <p style={{ fontSize: 28, letterSpacing: 6, fontWeight: 700 }}>{issued.code}</p>
          <p>Confirm the person before you give this code. It works once, for {issued.expires_in_minutes} minutes, and only for {issued.username}. It is not shown again.</p>
        </div>
      )}

      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}
    </section>
  );
}
