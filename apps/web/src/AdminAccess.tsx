// Admin: what each role may do (including the financial report), and the reasons offered for short output.
import { useEffect, useState } from "react";
import { api, explain, newKey } from "./api";

interface RoleRow { role_id: string; code: string; name: string; permissions: string[] }
interface PermRow { code: string; module: string; action: string }
interface ReasonRow { reason_id: string; code: string; label: string; is_active: boolean }

const PERM_HELP: Record<string, string> = {
  "REPORT.FINANCIAL": "See the financial report of production orders (material cost, value).",
  "STORE.CONFIRM": "Confirm or decline material returned from the shop floor to the store.",
  "PRODUCTION.CLOSE": "Close a production order, with a reason and remark when it is short.",
  "PRODUCTION.PRODUCE": "Record good, rejected and scrap output on a job card.",
  "PRODUCTION.ISSUE": "Issue material from a store to the shop floor.",
  "PRODUCTION.PLAN": "Create production orders and cut job cards.",
  "PRODUCTION.ENTRY": "Release, start, pause, resume and complete job cards.",
  "PRODUCTION.VIEW": "See production orders, job cards and the live orders by plant.",
};

export function RolesAccess() {
  const [roles, setRoles] = useState<RoleRow[] | null>(null);
  const [perms, setPerms] = useState<PermRow[]>([]);
  const [draft, setDraft] = useState<Record<string, string[]>>({});
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const load = async () => {
    const r = await api<{ roles: RoleRow[]; permissions: PermRow[] }>("GET", "/roles");
    setRoles(r.roles);
    setPerms(r.permissions);
    setDraft(Object.fromEntries(r.roles.map((x) => [x.role_id, x.permissions])));
  };
  useEffect(() => { load().catch((e) => setMessage({ kind: "error", text: explain(e) })); }, []);
  const toggle = (roleId: string, code: string) => {
    setDraft((d) => {
      const cur = d[roleId] ?? [];
      return { ...d, [roleId]: cur.includes(code) ? cur.filter((c) => c !== code) : [...cur, code] };
    });
  };
  const save = async (role: RoleRow) => {
    setBusy(role.role_id);
    setMessage(null);
    try {
      await api("PUT", `/roles/${role.role_id}/permissions`, { permissions: draft[role.role_id] ?? [] }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `Saved the rights for ${role.name}. They apply the next time those users open a screen.` });
      await load();
    } catch (e) {
      setMessage({ kind: "error", text: explain(e) });
    } finally {
      setBusy(null);
    }
  };
  if (!roles) return message ? <p className="error" role="alert">{message.text}</p> : <p>Loading…</p>;
  return (
    <>
      <p className="muted">Tick what each role may do. The owner role keeps every right. The financial report is shown only to users whose role has REPORT.FINANCIAL.</p>
      {message && <p className={message.kind === "ok" ? "ok" : "error"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      {roles.map((role) => {
        const selected = draft[role.role_id] ?? [];
        const locked = role.code === "OWNER";
        return (
          <div className="card" key={role.role_id}>
            <div className="section-head">
              <h3>{role.name} <span className="muted">({role.code})</span></h3>
              {!locked && <button type="button" disabled={busy === role.role_id} onClick={() => save(role)}>Save rights</button>}
            </div>
            {locked && <p className="muted">The owner role keeps every right and cannot be changed.</p>}
            <div className="row">
              {perms.map((p) => (
                <label key={p.code} title={PERM_HELP[p.code] ?? ""}>
                  <input type="checkbox" disabled={locked} checked={locked || selected.includes(p.code)} onChange={() => toggle(role.role_id, p.code)} />{" "}
                  {p.code}
                </label>
              ))}
            </div>
          </div>
        );
      })}
    </>
  );
}

export function ShortReasonsAdmin() {
  const [rows, setRows] = useState<ReasonRow[] | null>(null);
  const [code, setCode] = useState("");
  const [label, setLabel] = useState("");
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const load = () => api<ReasonRow[]>("GET", "/remark-reasons").then(setRows).catch((e) => setMessage({ kind: "error", text: explain(e) }));
  useEffect(() => { load(); }, []);
  const add = async () => {
    setMessage(null);
    try {
      await api("POST", "/remark-reasons", { code, label }, { idempotencyKey: newKey() });
      setCode("");
      setLabel("");
      await load();
    } catch (e) {
      setMessage({ kind: "error", text: explain(e) });
    }
  };
  const setActive = async (r: ReasonRow, active: boolean) => {
    setMessage(null);
    try {
      await api("PUT", `/remark-reasons/${r.reason_id}`, { is_active: active }, { idempotencyKey: newKey() });
      await load();
    } catch (e) {
      setMessage({ kind: "error", text: explain(e) });
    }
  };
  if (!rows) return message ? <p className="error" role="alert">{message.text}</p> : <p>Loading…</p>;
  return (
    <>
      <p className="muted">These reasons are offered when a production order is closed short. Switch a reason off to hide it from new closes.</p>
      {message && <p className={message.kind === "ok" ? "ok" : "error"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      <table>
        <thead><tr><th>Code</th><th>Reason</th><th>Offered</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.reason_id}>
              <td>{r.code}</td><td>{r.label}</td><td>{r.is_active ? "Yes" : "No"}</td>
              <td><button type="button" className="link" onClick={() => setActive(r, !r.is_active)}>{r.is_active ? "Switch off" : "Switch on"}</button></td>
            </tr>
          ))}
        </tbody>
      </table>
      <div className="row">
        <label>Code <input value={code} onChange={(e) => setCode(e.target.value)} placeholder="TOOL_WEAR" /></label>
        <label>Reason <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="Tool wear" /></label>
        <button type="button" disabled={!code.trim() || !label.trim()} onClick={add}>Add reason</button>
      </div>
    </>
  );
}
