// Routes per finished product: the steps a product goes through, each with a process, a plant, materials and an
// output. The planner picks a route on a production order and can check its materials first. Shortages are warnings.
import { useEffect, useState, type FormEvent } from "react";
import { api, explain, newKey } from "./api";
import { Modal } from "./Modal";

export interface RouteRow { route_id: string; code: string; name: string; is_active: boolean; item_code: string; item_description: string; step_count: number }
interface RouteStep { step_no: number; operation_code: string; operation_name: string; plant_code: string; output_item_code: string | null; inputs: { component_code: string; component_description: string; qty_per_unit: string }[] }
interface RouteDetail { route_id: string; steps: RouteStep[] }
export interface CheckResult {
  qty: string; short_count: number; note: string;
  steps: { step_no: number; operation_code: string; plant_code: string; output_item_code: string | null; live_orders: number;
    inputs: { component_code: string; required: string; available: string; short: boolean }[] }[];
}
interface ItemOpt { item_id: string; code: string; description: string; is_active?: boolean }
interface OpOpt { operation_id: string; code: string; name: string; is_active?: boolean }
interface PlantOpt { plant_id: string; code: string; name: string }

const QTY = /^\d+(\.\d{1,6})?$/;

export function RoutesTab({ perms }: { perms: Set<string> }) {
  const [rows, setRows] = useState<RouteRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [openId, setOpenId] = useState<string | null>(null);
  const [detail, setDetail] = useState<RouteDetail | null>(null);
  const load = () => api<RouteRow[]>("GET", "/routes").then(setRows).catch((e) => setError(explain(e)));
  useEffect(() => { load(); }, []);
  async function toggle(r: RouteRow) {
    if (openId === r.route_id) { setOpenId(null); setDetail(null); return; }
    setOpenId(r.route_id);
    setDetail(await api<RouteDetail>("GET", `/routes/${r.route_id}`).catch((e) => { setError(explain(e)); return null; }));
  }
  async function setActive(r: RouteRow, active: boolean) {
    setError(null);
    try {
      await api("PUT", `/routes/${r.route_id}/active`, { is_active: active }, { idempotencyKey: newKey() });
      load();
    } catch (e) { setError(explain(e)); }
  }
  if (error && !rows) return <p className="error" role="alert">{error}</p>;
  if (!rows) return <p>Loading…</p>;
  return (
    <>
      <div className="section-head">
        <span className="muted">A route is the set of steps a product goes through. Several routes can exist for one product.</span>
        {perms.has("BOM.CREATE") && <button type="button" onClick={() => setCreating(true)}>New route</button>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {rows.length === 0 ? <p className="muted">No routes yet.</p> : (
        <table>
          <thead><tr><th>Product</th><th>Route</th><th>Name</th><th>Steps</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.route_id}>
                <td>{r.item_code}</td><td>{r.code}</td><td>{r.name}</td><td>{r.step_count}</td>
                <td>{r.is_active ? "active" : "off"}</td>
                <td>
                  <button type="button" className="link" onClick={() => toggle(r)}>{openId === r.route_id ? "Hide" : "View"}</button>
                  {perms.has("BOM.EDIT") && <> · <button type="button" className="link" onClick={() => setActive(r, !r.is_active)}>{r.is_active ? "Switch off" : "Switch on"}</button></>}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {openId && detail && detail.route_id === openId && (
        <div className="card">
          {detail.steps.map((s) => (
            <div key={s.step_no} style={{ marginBottom: 10 }}>
              <strong>Step {s.step_no}: {s.operation_code} {s.operation_name}</strong> · plant {s.plant_code}
              {s.output_item_code ? ` · makes ${s.output_item_code}` : ""}
              <div className="muted">
                {s.inputs.length === 0 ? "No materials" : s.inputs.map((i) => `${i.component_code} ${i.qty_per_unit} per unit`).join(" · ")}
              </div>
            </div>
          ))}
        </div>
      )}
      {creating && <RouteModal onClose={() => setCreating(false)} onDone={() => { setCreating(false); load(); }} />}
    </>
  );
}

interface StepDraft { operation_id: string; plant_id: string; output_item_id: string; inputs: { component_item_id: string; qty_per_unit: string }[] }

function RouteModal({ onClose, onDone }: { onClose: () => void; onDone: () => void }) {
  const [items, setItems] = useState<ItemOpt[]>([]);
  const [ops, setOps] = useState<OpOpt[]>([]);
  const [plants, setPlants] = useState<PlantOpt[]>([]);
  const [item, setItem] = useState("");
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [steps, setSteps] = useState<StepDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    Promise.all([api<ItemOpt[]>("GET", "/items"), api<OpOpt[]>("GET", "/operations"), api<PlantOpt[]>("GET", "/lookups/plants")])
      .then(([i, o, p]) => {
        setItems(i.filter((x) => x.is_active !== false));
        setOps(o.filter((x) => x.is_active !== false));
        setPlants(p);
        setItem(i[0]?.item_id ?? "");
      }).catch((e) => setError(explain(e)));
  }, []);
  const blankStep = (): StepDraft => ({ operation_id: ops[0]?.operation_id ?? "", plant_id: plants[0]?.plant_id ?? "", output_item_id: "", inputs: [] });
  function setStep(i: number, patch: Partial<StepDraft>) { setSteps(steps.map((s, j) => (j === i ? { ...s, ...patch } : s))); }
  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (steps.length === 0) { setError("Add at least one step."); return; }
    for (const s of steps) for (const inp of s.inputs) {
      if (!inp.component_item_id) { setError("Choose a material for every material line."); return; }
      if (!QTY.test(inp.qty_per_unit) || Number(inp.qty_per_unit) <= 0) { setError("Quantity per unit must be a positive number."); return; }
    }
    setBusy(true);
    try {
      await api("POST", "/routes", {
        item_id: item, code, name,
        steps: steps.map((s) => ({ operation_id: s.operation_id, plant_id: s.plant_id, output_item_id: s.output_item_id || null, inputs: s.inputs })),
      }, { idempotencyKey: newKey() });
      onDone();
    } catch (err) { setError(explain(err)); } finally { setBusy(false); }
  }
  return (
    <Modal title="New route" onClose={onClose}>
      <form className="grid" onSubmit={submit}>
        <label>Product
          <select value={item} onChange={(e) => setItem(e.target.value)} required>
            {items.map((i) => <option key={i.item_id} value={i.item_id}>{i.code} – {i.description}</option>)}
          </select>
        </label>
        <label>Route code <input value={code} onChange={(e) => setCode(e.target.value)} required /></label>
        <label className="full">Route name <input value={name} onChange={(e) => setName(e.target.value)} required /></label>
        {steps.map((s, i) => (
          <div key={i} className="full card" style={{ padding: 10 }}>
            <strong>Step {i + 1}</strong>{" "}
            <button type="button" className="link" onClick={() => setSteps(steps.filter((_, j) => j !== i))}>Remove step</button>
            <div className="grid">
              <label>Process
                <select value={s.operation_id} onChange={(e) => setStep(i, { operation_id: e.target.value })}>
                  {ops.map((o) => <option key={o.operation_id} value={o.operation_id}>{o.code} {o.name}</option>)}
                </select>
              </label>
              <label>Plant
                <select value={s.plant_id} onChange={(e) => setStep(i, { plant_id: e.target.value })}>
                  {plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
                </select>
              </label>
              <label>Makes (leave blank for the product itself)
                <select value={s.output_item_id} onChange={(e) => setStep(i, { output_item_id: e.target.value })}>
                  <option value="">Same as product</option>
                  {items.map((x) => <option key={x.item_id} value={x.item_id}>{x.code}</option>)}
                </select>
              </label>
            </div>
            {s.inputs.map((inp, j) => (
              <div key={j} className="grid" style={{ marginTop: 6 }}>
                <label>Material
                  <select value={inp.component_item_id} onChange={(e) => setStep(i, { inputs: s.inputs.map((x, k) => (k === j ? { ...x, component_item_id: e.target.value } : x)) })}>
                    <option value="">Choose</option>
                    {items.map((x) => <option key={x.item_id} value={x.item_id}>{x.code} – {x.description}</option>)}
                  </select>
                </label>
                <label>Qty per unit <input value={inp.qty_per_unit} inputMode="decimal" onChange={(e) => setStep(i, { inputs: s.inputs.map((x, k) => (k === j ? { ...x, qty_per_unit: e.target.value } : x)) })} /></label>
                <button type="button" className="link" onClick={() => setStep(i, { inputs: s.inputs.filter((_, k) => k !== j) })}>Remove material</button>
              </div>
            ))}
            <button type="button" className="secondary" onClick={() => setStep(i, { inputs: [...s.inputs, { component_item_id: "", qty_per_unit: "1" }] })}>Add material</button>
          </div>
        ))}
        <div className="actions full">
          <button type="button" className="secondary" onClick={() => setSteps([...steps, blankStep()])}>Add step</button>
        </div>
        {error && <p className="error full" role="alert">{error}</p>}
        <div className="actions full"><button type="submit" disabled={busy || !item || !code || !name}>Save route</button></div>
      </form>
    </Modal>
  );
}

// Shows the material check for a route at a quantity. Shortages are shown as warnings; the planner decides.
export function RouteCheckPanel({ routeId, qty, onResult }: { routeId: string; qty: string; onResult?: (r: CheckResult) => void }) {
  const [result, setResult] = useState<CheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  async function check() {
    setError(null);
    if (!QTY.test(qty) || Number(qty) <= 0) { setError("Enter the order quantity first."); return; }
    try {
      const r = await api<CheckResult>("GET", `/routes/${routeId}/check/${qty}`);
      setResult(r);
      onResult?.(r);
    } catch (e) { setError(explain(e)); }
  }
  return (
    <div className="full">
      <button type="button" className="secondary" onClick={check}>Check materials for this route</button>
      {error && <p className="error" role="alert">{error}</p>}
      {result && (
        <div className="card" style={{ marginTop: 8 }}>
          {result.short_count > 0
            ? <p className="error">{result.short_count} material line(s) are short. This is a warning: you can still raise the order.</p>
            : <p className="ok">All materials are available for this quantity.</p>}
          {result.steps.map((s) => (
            <div key={s.step_no} style={{ marginBottom: 8 }}>
              <strong>Step {s.step_no}: {s.operation_code}</strong> · plant {s.plant_code} · {s.live_orders} live order(s) in this plant
              <table>
                <thead><tr><th>Material</th><th>Needed</th><th>Free in plant</th><th /></tr></thead>
                <tbody>
                  {s.inputs.map((i) => (
                    <tr key={i.component_code}><td>{i.component_code}</td><td>{i.required}</td><td>{i.available}</td><td>{i.short ? <span className="error">short</span> : "ok"}</td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
          <p className="muted">{result.note}</p>
        </div>
      )}
    </div>
  );
}
