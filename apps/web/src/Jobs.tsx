import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, money, newKey, type Warehouse } from "./api";
import { Modal } from "./Modal";

interface JobRow { job_card_id: string; doc_number: string; status: string; qty: string; pending_qty: string }
interface MaterialRow {
  job_card_material_id: string;
  component_item_id: string;
  code: string;
  description: string;
  required_qty: string;
  issued_qty: string;
  returned_qty: string;
  consumed_qty: string;
  outstanding_qty: string;
  issued_value: string;
  returned_value: string;
}
const QTY = /^\d+(\.\d{1,3})?$/;
const ENTRIES = ["START", "PAUSE", "RESUME", "COMPLETE"] as const;

export function Jobs() {
  const [openForm, setOpenForm] = useState<"issue" | "return" | "output" | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [jobId, setJobId] = useState("");
  const [materials, setMaterials] = useState<MaterialRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);

  const [material, setMaterial] = useState("");
  const [qty, setQty] = useState("");
  const [raw, setRaw] = useState("");
  const [wip, setWip] = useState("");
  const [rawReturn, setRawReturn] = useState("");
  const [wipReturn, setWipReturn] = useState("");
  const key = useRef<string | null>(null);
  const [cost, setCost] = useState<Record<string, string> | null>(null);
  const [outputType, setOutputType] = useState<"PRODUCED" | "REJECTED" | "SCRAP">("PRODUCED");
  const [outQty, setOutQty] = useState("");
  const [fgStore, setFgStore] = useState("");
  const fgStores = warehouses.filter((w) => w.kind === "FINISHED");

  const job = jobs.find((j) => j.job_card_id === jobId);
  const rawStores = warehouses.filter((w) => w.kind === "RAW");
  const wipStores = warehouses.filter((w) => w.kind === "WIP");

  async function loadMaterials(id: string) {
    setMaterials(await api<MaterialRow[]>("GET", `/job-cards/${id}/materials`));
    setCost(await api<Record<string, string>>("GET", `/job-cards/${id}/cost`));
  }

  async function release() {
    setBusy(true);
    setMessage(null);
    try {
      await api("POST", `/job-cards/${jobId}/release`, {}, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: "Job released. It can now be started." });
      setJobs(await api<JobRow[]>("GET", "/job-cards"));
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function recordOutput(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(outQty) || Number(outQty) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    const body = outputType === "PRODUCED"
      ? { output_type: outputType, qty: outQty, wip_warehouse_id: wip, fg_warehouse_id: fgStore }
      : { output_type: outputType, qty: outQty };
    try {
      const r = await api<{ material_value: string }>("POST", `/job-cards/${jobId}/outputs`, body, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: outputType === "PRODUCED"
        ? `Recorded ${outQty} produced. Material charged ${r.material_value}.`
        : `Recorded ${outQty} ${outputType.toLowerCase()}.` });
      setOutQty("");
      setJobs(await api<JobRow[]>("GET", "/job-cards"));
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }


  useEffect(() => {
    Promise.all([api<JobRow[]>("GET", "/job-cards"), api<Warehouse[]>("GET", "/warehouses")])
      .then(([j, w]) => {
        setJobs(j);
        setWarehouses(w);
        setRaw(w.find((x) => x.kind === "RAW")?.warehouse_id ?? "");
        setWip(w.find((x) => x.kind === "WIP")?.warehouse_id ?? "");
        setRawReturn(w.find((x) => x.kind === "RAW")?.warehouse_id ?? "");
        setWipReturn(w.find((x) => x.kind === "WIP")?.warehouse_id ?? "");
        if (j[0]) {
          setJobId(j[0].job_card_id);
          loadMaterials(j[0].job_card_id);
        }
      })
      .catch((err) => setLoadError(explain(err)));
  }, []);

  async function choose(id: string) {
    setJobId(id);
    setMessage(null);
    await loadMaterials(id);
    const j = await api<JobRow[]>("GET", "/job-cards");
    setJobs(j);
  }

  async function change(type: (typeof ENTRIES)[number]) {
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ job_status: string }>("POST", `/job-cards/${jobId}/entries`, { entry_type: type }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `${type} recorded. Job is now ${r.job_status.replace("_", " ").toLowerCase()}.` });
      setJobs(await api<JobRow[]>("GET", "/job-cards"));
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function moveMaterial(kind: "issues" | "returns", e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    key.current ??= newKey();
    const body = kind === "issues"
      ? { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: material, qty }
      : { raw_warehouse_id: rawReturn, wip_warehouse_id: wipReturn, item_id: material, qty };
    try {
      const r = await api<{ issued_value?: string; returned_value?: string }>("POST", `/job-cards/${jobId}/${kind}`, body, { idempotencyKey: key.current });
      key.current = null;
      const value = r.issued_value ?? r.returned_value ?? "";
      setMessage({ kind: "ok", text: `${kind === "issues" ? "Issued" : "Returned"} ${qty}. Value ${value}.` });
      setQty("");
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <p className="error">{loadError}</p>;
  if (jobs.length === 0) return <p className="muted">No job cards yet.</p>;

  return (
    <section>
      <h2>Shop floor</h2>
      <div className="card grid">
        <label>Job card
          <select value={jobId} onChange={(e) => choose(e.target.value)}>
            {jobs.map((j) => <option key={j.job_card_id} value={j.job_card_id}>{j.doc_number} ({j.status.replace("_", " ").toLowerCase()})</option>)}
          </select>
        </label>
        <div className="actions full">
          {job?.status === "DRAFT" && (
            <button onClick={release} disabled={busy}>Release job</button>
          )}
          {ENTRIES.map((t) => (
            <button key={t} onClick={() => change(t)} disabled={busy || !job} className={t === "COMPLETE" ? "secondary" : undefined}>
              {t.charAt(0) + t.slice(1).toLowerCase()}
            </button>
          ))}
        </div>
        {message && <p className={message.kind === "ok" ? "ok full" : "error full"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      </div>

      {cost && (
        <div className="card">
          <h3>Material cost of this job</h3>
          <table>
            <tbody>
              <tr><td>Issued to shop floor</td><td className="num">{money(cost.material_issued)}</td></tr>
              <tr><td>Returned to store</td><td className="num">{money(cost.material_returned)}</td></tr>
              <tr><td>Consumed by production</td><td className="num">{money(cost.material_consumed)}</td></tr>
              <tr><td>Still at shop floor</td><td className="num">{money(cost.material_at_shop_floor)}</td></tr>
              <tr><td>Finished goods value</td><td className="num">{money(cost.finished_goods_value)}</td></tr>
            </tbody>
          </table>
          <p className="muted">Material cost only. Labour and overhead are not included yet.</p>
        </div>
      )}

      <h3>Materials on this job</h3>
      <table>
        <thead>
          <tr><th>Item</th><th className="num">Required</th><th className="num">Issued</th><th className="num">Returned</th><th className="num">At shop floor</th><th className="num">Issued value</th></tr>
        </thead>
        <tbody>
          {materials.map((m) => (
            <tr key={m.job_card_material_id}>
              <td>{m.code} – {m.description}</td>
              <td className="num">{m.required_qty}</td>
              <td className="num">{m.issued_qty}</td>
              <td className="num">{m.returned_qty}</td>
              <td className="num">{m.outstanding_qty}</td>
              <td className="num">{Number(m.issued_value).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <div className="grid">
        <button onClick={() => setOpenForm("issue")}>Issue material to shop floor</button>
      {openForm === "issue" && (
        <Modal title="Issue material to shop floor" onClose={() => setOpenForm(null)}>
          <form className="card grid" onSubmit={(e) => moveMaterial("issues", e)}>
          <h3 className="full">Issue to shop floor</h3>
          <label>Material
            <select value={material} onChange={(e) => setMaterial(e.target.value)} required>
              <option value="">Choose</option>
              {materials.map((m) => <option key={m.job_card_material_id} value={m.component_item_id}>{m.code}</option>)}
            </select>
          </label>
          <label>Quantity
            <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          <label>From store
            <select value={raw} onChange={(e) => setRaw(e.target.value)}>
              {rawStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
            </select>
          </label>
          <label>To shop floor (WIP)
            <select value={wip} onChange={(e) => setWip(e.target.value)}>
              {wipStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
            </select>
          </label>
          <div className="full actions"><button type="submit" disabled={busy || !job || job.status !== "IN_PROGRESS"}>Issue</button></div>
        </form>
        </Modal>
      )}

        <button onClick={() => setOpenForm("return")}>Return unused material</button>
      {openForm === "return" && (
        <Modal title="Return unused material" onClose={() => setOpenForm(null)}>
          <form className="card grid" onSubmit={(e) => moveMaterial("returns", e)}>
          <h3 className="full">Return unused material</h3>
          <label>Material
            <select value={material} onChange={(e) => setMaterial(e.target.value)} required>
              <option value="">Choose</option>
              {materials.map((m) => <option key={m.job_card_material_id} value={m.component_item_id}>{m.code}</option>)}
            </select>
          </label>
          <label>Quantity
            <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} required />
          </label>
          <label>From shop floor (WIP)
            <select value={wipReturn} onChange={(e) => setWipReturn(e.target.value)}>
              {wipStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
            </select>
          </label>
          <label>To store
            <select value={rawReturn} onChange={(e) => setRawReturn(e.target.value)}>
              {rawStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
            </select>
          </label>
          <div className="full actions"><button type="submit" disabled={busy || !job || job.status === "DRAFT" || job.status === "RELEASED"}>Return</button></div>
        </form>
        </Modal>
      )}
      </div>
      <button onClick={() => setOpenForm("output")}>Record production</button>
      {openForm === "output" && (
        <Modal title="Record production" onClose={() => setOpenForm(null)}>
          <form className="card grid" onSubmit={recordOutput}>
        <h3 className="full">Record production</h3>
        <label>What happened
          <select value={outputType} onChange={(e) => setOutputType(e.target.value as "PRODUCED" | "REJECTED" | "SCRAP")}>
            <option value="PRODUCED">Produced (good)</option>
            <option value="REJECTED">Rejected</option>
            <option value="SCRAP">Scrap</option>
          </select>
        </label>
        <label>Quantity
          <input inputMode="decimal" value={outQty} onChange={(e) => setOutQty(e.target.value)} required />
        </label>
        {outputType === "PRODUCED" && (
          <label>Finished goods store
            <select value={fgStore} onChange={(e) => setFgStore(e.target.value)} required>
              <option value="">Choose a store</option>
              {fgStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
            </select>
          </label>
        )}
        <div className="full actions">
          <button type="submit" disabled={busy || !job || job.status !== "IN_PROGRESS" || (outputType === "PRODUCED" && !fgStore)}>Record</button>
        </div>
        {outputType !== "PRODUCED" && <p className="muted full">Rejected and scrap are recorded for reporting; stock is not moved yet.</p>}
      </form>
        </Modal>
      )}
    </section>
  );
}
