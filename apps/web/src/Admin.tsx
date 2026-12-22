// Company settings and document numbering. Numbers can move forward only; the server refuses anything else.
import { useEffect, useState } from "react";
import { api, explain } from "./api";
import { Modal } from "./Modal";
import { RolesAccess, ShortReasonsAdmin } from "./AdminAccess";

interface Company {
  name: string;
  gstin: string | null;
  pan: string | null;
  state_code: string;
  rounding_mode: string;
  valuation_method: string;
  tracking_mode: string;
  use_warehouses: boolean;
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

interface AppUser { user_id: string; username: string; display_name: string }
interface Grant { approval_grant_id: string; user_id: string; approval_type: string }

// The approval types a user can be given rights for. The order is the column order on screen.
type AdminTab = "company" | "stock" | "numbering" | "approvals" | "users" | "resets" | "roles" | "reasons";
const ADMIN_TABS: [AdminTab, string][] = [
  ["company", "Company profile"],
  ["stock", "Stock and costing"],
  ["numbering", "Document numbering"],
  ["approvals", "Approval matrix"],
  ["users", "Users and access"],
  ["resets", "Password resets"],
  ["roles", "Roles and rights"],
  ["reasons", "Short-output reasons"],
];

// Point 9: only the approvals the system enforces are shown, so the grant grid lists only what is used.
const APPROVAL_LABELS: [string, string][] = [
  ["STOCK_ADJUSTMENT", "Stock adjustment"],
  ["STOCK_TRANSFER", "Stock transfer"],
  ["STOCK_COUNT", "Stock count"],
  ["MATERIAL_REQUEST", "Material request"],
  ["PRODUCTION_ORDER", "Production order"],
];

interface IssuedCode {
  code: string;
  username: string;
  display_name: string;
  expires_in_minutes: number;
}

export function Admin() {
  const [newOpen, setNewOpen] = useState(false);
  const [tab, setTab] = useState<AdminTab>("company");
  const [company, setCompany] = useState<Company | null>(null);
  const [seqs, setSeqs] = useState<Seq[]>([]);
  const [plants, setPlants] = useState<Plant[]>([]);
  const [years, setYears] = useState<Fy[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [seq, setSeq] = useState({ plant_id: "", fy_id: "", doc_type: "", prefix: "", next_value: "1" });
  const [requests, setRequests] = useState<ResetRequest[]>([]);
  const [issued, setIssued] = useState<IssuedCode | null>(null);
  const [users, setUsers] = useState<AppUser[]>([]);
  const [grants, setGrants] = useState<Grant[]>([]);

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
    await loadApprovals();
  }
  useEffect(() => { void load(); }, []);

  async function loadApprovals() {
    try {
      setUsers(await api<AppUser[]>("GET", "/lookups/users"));
      setGrants(await api<Grant[]>("GET", "/approval-grants"));
    } catch {
      // Users without the approval view right do not see the matrix.
      setUsers([]);
      setGrants([]);
    }
  }

  // Ticking a box grants the right; unticking revokes the grant. The server records who did it.
  async function setGrant(user: AppUser, type: string, granted: Grant | undefined, on: boolean) {
    setError(null); setMessage(null);
    try {
      if (on) {
        await api("POST", "/approval-grants", { user_id: user.user_id, approval_type: type });
      } else if (granted) {
        await api("POST", `/approval-grants/${granted.approval_grant_id}/revoke`);
      }
      await loadApprovals();
    } catch (err) {
      setError(explain(err));
      await loadApprovals();
    }
  }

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

  const [bulk, setBulk] = useState({ prefix: "User", from: "1", to: "15" });
  const [renaming, setRenaming] = useState<AppUser | null>(null);
  const [rename, setRename] = useState({ display_name: "", username: "" });

  function startRename(u: AppUser) {
    setError(null); setMessage(null);
    setRenaming(u);
    setRename({ display_name: u.display_name, username: u.username });
  }

  async function saveRename(e: React.FormEvent) {
    e.preventDefault();
    if (!renaming) return;
    setError(null); setMessage(null);
    try {
      await api("PATCH", `/users/${renaming.user_id}`, {
        display_name: rename.display_name,
        username: rename.username,
      });
      setMessage(`Saved. ${rename.username} is now the sign-in name, and ${rename.display_name} the display name.`);
      setRenaming(null);
      await loadApprovals();
    } catch (err) {
      setError(explain(err));
    }
  }

  async function createUsers(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setMessage(null);
    try {
      const r = await api<{ created: string[] }>("POST", "/users/bulk", {
        prefix: bulk.prefix, from: Number(bulk.from), to: Number(bulk.to),
      });
      setMessage(`Created ${r.created.length} users: ${r.created.join(", ")}. Each needs a password set through Forgot password.`);
      await loadApprovals();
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
      <div className="page-head">
        <h2>Administration</h2>
        <p className="muted">Company set-up, stock settings, document numbering and user access.</p>
      </div>
      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}

      <div className="tabs-row" role="tablist" aria-label="Administration sections">
        {ADMIN_TABS.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key}
            className={tab === key ? "tab active" : "tab"} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>

      {tab === "company" && company && (
        <form onSubmit={saveCompany} className="card">
          <h3>Company profile</h3>
          <p className="muted">Legal name and registration details printed on documents.</p>
          <div className="grid">
            <label className="field"><span>Name</span>
              <input value={company.name} onChange={(e) => setCompany({ ...company, name: e.target.value })} required /></label>
            <label className="field"><span>GSTIN</span>
              <input value={company.gstin ?? ""} onChange={(e) => setCompany({ ...company, gstin: e.target.value })} /></label>
            <label className="field"><span>PAN</span>
              <input value={company.pan ?? ""} onChange={(e) => setCompany({ ...company, pan: e.target.value })} /></label>
            <label className="field"><span>State code</span>
              <input value={company.state_code} onChange={(e) => setCompany({ ...company, state_code: e.target.value })} required /></label>
          </div>
          <div className="actions"><button type="submit">Save company profile</button></div>
        </form>
      )}

      {tab === "stock" && company && (
        <form onSubmit={saveCompany} className="card">
          <h3>Stock and costing</h3>
          <p className="muted">These settings control how stock, value and item tracking behave across the company.</p>
          <div className="grid">
            <label className="field"><span>Rounding</span>
              <select value={company.rounding_mode} onChange={(e) => setCompany({ ...company, rounding_mode: e.target.value })}>
                <option value="PAISE">Paise</option><option value="RUPEE">Rupee</option>
              </select></label>
            <label className="field"><span>Costing method</span>
              <select value={company.valuation_method} onChange={(e) => setCompany({ ...company, valuation_method: e.target.value })}>
                <option value="FIFO">FIFO</option><option value="WEIGHTED_AVG">Weighted average</option>
              </select>
              <small>Can only be changed before the first stock movement.</small></label>
            <label className="field"><span>Item tracking</span>
              <select value={company.tracking_mode} onChange={(e) => setCompany({ ...company, tracking_mode: e.target.value })}>
                <option value="NONE">Neither batch nor serial</option><option value="BATCH">Batch tracking</option>
                <option value="SERIAL">Serial tracking</option><option value="BOTH">Batch and serial</option>
              </select>
              <small>Items can be flagged for tracking only where the company allows it.</small></label>
            <label className="field"><span>Warehouses</span>
              <span className="check-row">
                <input type="checkbox" checked={company.use_warehouses} onChange={(e) => setCompany({ ...company, use_warehouses: e.target.checked })} />
                <span>Use warehouses</span>
              </span>
              <small>Turn off for clients who keep stock by plant only. Each plant then uses one default warehouse per kind. Refresh the page after changing this.</small></label>
          </div>
          <div className="actions"><button type="submit">Save stock settings</button></div>
        </form>
      )}

      {tab === "numbering" && (
        <>
          <div className="section-head"><h3>Document numbering</h3></div>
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
            <div className="grid">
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
            </div>
            <div className="actions"><button type="submit">Save numbering</button></div>
          </form>
        </>
      )}

      {tab === "users" && (
        <>
          <div className="section-head">
            <h3>Users</h3>
            <button onClick={() => setNewOpen(true)}>Add users</button>
          </div>
          <table>
        <thead><tr><th>Sign-in name</th><th>Display name</th><th /></tr></thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.user_id}>
              <td>{u.username}</td><td>{u.display_name}</td>
              <td><button type="button" className="link" onClick={() => startRename(u)}>Change names</button></td>
            </tr>
          ))}
          {users.length === 0 && <tr><td colSpan={3}>No users to show.</td></tr>}
        </tbody>
          </table>


          {renaming && (
            <form className="card" onSubmit={saveRename}>
              <h3>Change user {renaming.username}</h3>
              <div className="grid">
                <label className="field"><span>Display name</span>
                  <input value={rename.display_name} maxLength={60} required onChange={(e) => setRename({ ...rename, display_name: e.target.value })} /></label>
                <label className="field"><span>Sign-in name</span>
                  <input value={rename.username} minLength={3} maxLength={30} required onChange={(e) => setRename({ ...rename, username: e.target.value })} /></label>
              </div>
              <p className="muted">The sign-in name is what the person types at sign-in. Changes are recorded in the audit trail.</p>
              <div className="actions">
                <button type="submit">Save</button>
                <button type="button" className="link" onClick={() => setRenaming(null)}>Cancel</button>
              </div>
            </form>
          )}

          <div className="section-head"><h3>Approval rights</h3></div>
          <p className="muted">Tick the approvals each user may give. A user cannot approve a document they created. Credit limit override is a separate right.</p>
      <table>
        <thead>
          <tr><th>User name</th><th>Name</th>{APPROVAL_LABELS.map(([code, label]) => <th key={code}>{label}</th>)}</tr>
        </thead>
        <tbody>
          {users.map((u) => (
            <tr key={u.user_id}>
              <td>{u.username}</td><td>{u.display_name}</td>
              {APPROVAL_LABELS.map(([code]) => {
                const granted = grants.find((g) => g.user_id === u.user_id && g.approval_type === code);
                return (
                  <td key={code} style={{ textAlign: "center" }}>
                    <input
                      type="checkbox"
                      aria-label={`${u.username} ${code}`}
                      checked={!!granted}
                      onChange={(e) => void setGrant(u, code, granted, e.target.checked)}
                    />
                  </td>
                );
              })}
            </tr>
          ))}
          {users.length === 0 && <tr><td colSpan={2 + APPROVAL_LABELS.length}>No users to show, or you do not have the approval view right.</td></tr>}
        </tbody>
      </table>


        </>
      )}

      {tab === "approvals" && <ApprovalMatrix />}
      {tab === "roles" && <RolesAccess />}
      {tab === "reasons" && <ShortReasonsAdmin />}
      {tab === "resets" && (
        <>
          <div className="section-head">
            <h3>Password reset requests</h3>
            <button type="button" className="secondary" onClick={() => void loadRequests()}>Refresh</button>
          </div>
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


        </>
      )}

      {newOpen && (
        <Modal title="Add users" onClose={() => setNewOpen(false)}>
          <form className="card grid" onSubmit={createUsers}>
        <label>Name prefix
          <input value={bulk.prefix} onChange={(e) => setBulk({ ...bulk, prefix: e.target.value })} required />
        </label>
        <label>From
          <input type="number" min={1} value={bulk.from} onChange={(e) => setBulk({ ...bulk, from: e.target.value })} required />
        </label>
        <label>To
          <input type="number" min={1} value={bulk.to} onChange={(e) => setBulk({ ...bulk, to: e.target.value })} required />
        </label>
        <p className="full muted">Creates users such as "User 1" to "User 15", with sign-in names user1 to user15. They cannot sign in until each sets a password (Forgot password, then a code from this screen).</p>
        <div className="full actions"><button type="submit">Create users</button></div>
      </form>
        </Modal>
      )}

    </section>
  );
}

interface MatrixRow { section: string; enabled: boolean; threshold_value: string; levels: number }
// Point 9: which menu each matrix section belongs to, so the matrix can be read by menu.
const SECTION_MENU: Record<string, string> = {
  STOCK_ADJUSTMENT: "Inventory", STOCK_TRANSFER: "Inventory", STOCK_COUNT: "Inventory",
  MATERIAL_REQUEST: "Production", PRODUCTION_ORDER: "Production",
};
const MENU_ORDER = ["Inventory", "Production"];
const SECTION_NAMES: Record<string, string> = {
  STOCK_ADJUSTMENT: "Stock adjustments",
  STOCK_TRANSFER: "Stock transfers (approval step)",
  STOCK_COUNT: "Stock counts (variance approval)",
  MATERIAL_REQUEST: "Material requests to the shop floor",
  PRODUCTION_ORDER: "Production orders (before job cards are cut)",
};

/** Approval matrix by section: switch on, the value above which it applies, and how many different approvers sign. */
function ApprovalMatrix() {
  const [rows, setRows] = useState<MatrixRow[]>([]);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () => api<MatrixRow[]>("GET", "/approval-settings").then(setRows).catch((e) => setMessage({ kind: "error", text: explain(e) }));
  useEffect(() => { void load(); }, []);

  function edit(section: string, patch: Partial<MatrixRow>) {
    setRows((rs) => rs.map((r) => (r.section === section ? { ...r, ...patch } : r)));
  }
  async function save(r: MatrixRow) {
    setBusy(true);
    try {
      await api("PUT", `/approval-settings/${r.section}`, { enabled: r.enabled, threshold_value: r.threshold_value, levels: r.levels });
      setMessage({ kind: "ok", text: `${SECTION_NAMES[r.section]} saved.` });
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }

  return (
    <div className="card">
      <h3>Approval matrix</h3>
      <p className="muted">
        When a section is on, a document whose value is at or above the threshold needs signatures from the set number of different
        users. Each approver must hold the section's approval grant (set under Approval grants). The person who made the document cannot sign it.
        Below the threshold, the document posts on one approval as before.
      </p>
      {message && <p className={message.kind === "error" ? "error" : "ok"}>{message.text}</p>}
      <table>
        <thead><tr><th>Menu</th><th>Section</th><th>On</th><th>Threshold (₹)</th><th>Approvers needed</th><th></th></tr></thead>
        <tbody>
          {[...rows].sort((a, b) => MENU_ORDER.indexOf(SECTION_MENU[a.section] ?? "") - MENU_ORDER.indexOf(SECTION_MENU[b.section] ?? "")).map((r) => (
            <tr key={r.section}>
              <td>{SECTION_MENU[r.section] ?? ""}</td>
              <td>{SECTION_NAMES[r.section] ?? r.section}</td>
              <td><input type="checkbox" checked={r.enabled} onChange={(e) => edit(r.section, { enabled: e.target.checked })} /></td>
              <td><input value={r.threshold_value} onChange={(e) => edit(r.section, { threshold_value: e.target.value })} inputMode="decimal" /></td>
              <td>
                <select value={r.levels} onChange={(e) => edit(r.section, { levels: Number(e.target.value) })}>
                  <option value={1}>1 approver</option>
                  <option value={2}>2 different approvers</option>
                </select>
              </td>
              <td><button type="button" onClick={() => void save(r)} disabled={busy}>Save</button></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
