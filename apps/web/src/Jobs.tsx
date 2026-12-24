import { LineGrid } from "./LineGrid";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, money, newKey, type Warehouse } from "./api";
import { Modal } from "./Modal";

interface JobRow { job_card_id: string; doc_number: string; status: string; qty: string; pending_qty: string; production_order?: string; item_code?: string; item_description?: string; plant_code?: string }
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
  at_vendor_qty: string;
  at_vendor_value: string;
}
interface RequestRow {
  request_id: string;
  doc_number: string;
  item_id: string;
  item_code: string;
  item_description: string;
  qty: string;
  issued_qty: string;
  outstanding_qty: string;
  status: string;
  reason: string | null;
}
interface OpRow {
  job_card_operation_id: string;
  is_subcontract: boolean;
  operation_id: string;
  code: string;
  name: string;
  seq_no: number;
  status: string;
  good_qty: string;
  rejected_qty: string;
  scrap_qty: string;
  inspected_qty: string;
  in_qty: string;
  in_process_qty: string;
}
interface OrderRow {
  production_order_id: string;
  doc_number: string;
  doc_date: string;
  status: string;
  item_code: string;
  item_description: string;
  planned_qty: string;
  produced_qty: string;
  unplanned_qty: string;
}
interface BomHead { bom_id: string; parent_code: string; approved_revision: number | null }
interface BomVersion { bom_version_id: string; revision: number; status: string }
interface PlantOpt { plant_id: string; code: string; name: string }
const QTY = /^\d+(\.\d{1,3})?$/;
const ENTRIES = ["START", "PAUSE", "RESUME", "COMPLETE"] as const;

export function Jobs() {
  const [openForm, setOpenForm] = useState<"request" | "return" | "output" | null>(null);
  const [jobs, setJobs] = useState<JobRow[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [jobId, setJobId] = useState("");
  const [materials, setMaterials] = useState<MaterialRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [tab, setTab] = useState<"cards" | "work" | "material">("cards");
  const [requests, setRequests] = useState<RequestRow[]>([]);
  const [reqItem, setReqItem] = useState("");
  const [reqQty, setReqQty] = useState("");
  const [reqReason, setReqReason] = useState("");
  const [reqLines, setReqLines] = useState<{ item_id: string; qty: string; reason: string }[]>([{ item_id: "", qty: "", reason: "" }]);

  const [material, setMaterial] = useState("");
  const [qty, setQty] = useState("");
  const [raw, setRaw] = useState("");
  const [wip, setWip] = useState("");
  const [rawReturn, setRawReturn] = useState("");
  const [wipReturn, setWipReturn] = useState("");
  const key = useRef<string | null>(null);
  const [outputType, setOutputType] = useState<"PRODUCED" | "REJECTED" | "SCRAP">("PRODUCED");
  const [outRemark, setOutRemark] = useState("");
  const [outQty, setOutQty] = useState("");
  const [ops, setOps] = useState<OpRow[]>([]);
  // Points 8 and 16: time per process and the reject reasons for the open job.
  const [opTimes, setOpTimes] = useState<{ operation_code: string; active_minutes: string }[]>([]);
  // Points 19 and 20: material against the BOM (5% limit) and material loss, flagged rows are highlighted.
  const [variance, setVariance] = useState<{ limit_pct: number; rows: { operation_code: string; component_code: string; standard_qty: string; actual_qty: string; variance_pct: number | null; flagged: boolean }[] } | null>(null);
  const [loss, setLoss] = useState<{ completed: boolean; rows: { component_code: string; issued_qty: string; returned_qty: string; consumed_qty: string; loss_qty: string; loss_value?: string; flagged: boolean }[] } | null>(null);
  // Point 7: job-order material by process (sent to vendor, used, returned unused, still at vendor).
  const [jobOrder, setJobOrder] = useState<{ seq_no: number; operation_code: string; component_code: string; vendor_issued_qty: string; consumed_qty: string; vendor_returned_qty: string; at_vendor_qty: string; good_qty_from_vendor: string }[]>([]);
  const [rejectLog, setRejectLog] = useState<{ production_entry_id: string; operation_code: string | null; entry_type: string; qty: string; reason: string; operator: string | null; entered_at: string }[]>([]);
  const [opQty, setOpQty] = useState<Record<string, string>>({});
  const [opReason, setOpReason] = useState<Record<string, string>>({});
  const [orders, setOrders] = useState<OrderRow[]>([]);
  const [planModal, setPlanModal] = useState<"order" | "job" | null>(null);
  const [boms, setBoms] = useState<BomHead[]>([]);
  const [plants, setPlants] = useState<PlantOpt[]>([]);
  const [poBom, setPoBom] = useState("");
  const [poPlant, setPoPlant] = useState("");
  const [poDate, setPoDate] = useState(new Date().toISOString().slice(0, 10));
  const [poQty, setPoQty] = useState("");
  const [jcOrder, setJcOrder] = useState("");
  const [jcQty, setJcQty] = useState("");
  const [vItem, setVItem] = useState("");
  const [vQty, setVQty] = useState("");
  const [vStore, setVStore] = useState("");
  // A job can have several job-order processes (BOM level); the vendor section works on the one picked here.
  const [vOpId, setVOpId] = useState("");
  const [fgStore, setFgStore] = useState("");
  const fgStores = warehouses.filter((w) => w.kind === "FINISHED");

  const job = jobs.find((j) => j.job_card_id === jobId);
  const rawStores = warehouses.filter((w) => w.kind === "RAW");
  const wipStores = warehouses.filter((w) => w.kind === "WIP");

  async function loadMaterials(id: string) {
    setMaterials(await api<MaterialRow[]>("GET", `/job-cards/${id}/materials`));
    setRequests(await api<RequestRow[]>("GET", `/job-cards/${id}/material-requests`));
    setOps(await api<OpRow[]>("GET", `/job-cards/${id}/operations`));
    setOpTimes((await api<{ operations: { operation_code: string; active_minutes: string }[] }>("GET", `/job-cards/${id}/operation-times`)).operations);
    setRejectLog(await api("GET", `/job-cards/${id}/reject-log`));
    setVariance(await api("GET", `/job-cards/${id}/material-variance`));
    setJobOrder(await api("GET", `/job-cards/${id}/job-order-materials`));
    setLoss(await api("GET", `/job-cards/${id}/material-loss`));
  }

  async function operationAction(op: OpRow, action: "START" | "PAUSE" | "RESUME" | "FINISH") {
    setBusy(true);
    setMessage(null);
    try {
      await api("POST", `/job-cards/${jobId}/operations/${op.operation_id}/actions`, { action }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `${op.code}: ${action.toLowerCase()} recorded.` });
      setJobs(await api<JobRow[]>("GET", "/job-cards"));
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function operationReject(op: OpRow, kind: "REJECTED" | "SCRAP") {
    const q = opQty[op.operation_id] ?? "";
    const reason = (opReason[op.operation_id] ?? "").trim();
    const store = warehouses.find((w) => w.kind === kind);
    if (!QTY.test(q) || Number(q) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    if (!reason) {
      setMessage({ kind: "error", text: `Give a reason code for the ${kind === "SCRAP" ? "scrap" : "rejection"}.` });
      return;
    }
    if (!store) {
      setMessage({ kind: "error", text: `Create a ${kind === "SCRAP" ? "scrap" : "rejected"} store for this plant first.` });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ material_value: string }>("POST", `/job-cards/${jobId}/operations/${op.operation_id}/rejects`,
        { kind, qty: q, reason_code: reason, wip_warehouse_id: wip, store_warehouse_id: store.warehouse_id }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `${op.code}: ${q} ${kind === "SCRAP" ? "scrapped" : "rejected"}. Material charged ${r.material_value}.` });
      setOpQty((prev) => ({ ...prev, [op.operation_id]: "" }));
      setJobs(await api<JobRow[]>("GET", "/job-cards"));
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function operationInspect(op: OpRow) {
    const q = opQty[op.operation_id] ?? "";
    if (!QTY.test(q) || Number(q) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      await api("POST", `/job-cards/${jobId}/operations/${op.operation_id}/inspections`, { qty: q }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `${op.code}: ${q} inspected and accepted. Only accepted units can be recorded as good.` });
      setOpQty((prev) => ({ ...prev, [op.operation_id]: "" }));
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function openPlanModal(kind: "order" | "job") {
    setMessage(null);
    if (kind === "order") {
      const [b, p] = await Promise.all([api<BomHead[]>("GET", "/boms"), api<PlantOpt[]>("GET", "/lookups/plants")]);
      setBoms(b.filter((x) => x.approved_revision !== null));
      setPlants(p);
      setPoPlant((prev) => prev || p[0]?.plant_id || "");
    } else {
      const open = (await api<OrderRow[]>("GET", "/production-orders")).filter((o) => o.status === "APPROVED" && Number(o.unplanned_qty) > 0);
      setOrders(open);
      setJcOrder(open[0]?.production_order_id ?? "");
      setJcQty(open[0]?.unplanned_qty ?? "");
    }
    setPlanModal(kind);
  }

  async function createOrder(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(poQty) || Number(poQty) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    try {
      const bomId = poBom;
      const versions = await api<BomVersion[]>("GET", `/boms/${bomId}/versions`);
      const approved = versions.find((v) => v.status === "APPROVED");
      if (!approved) throw new Error("This BOM has no approved version.");
      const r = await api<{ doc_number: string }>("POST", "/production-orders",
        { bom_version_id: approved.bom_version_id, plant_id: poPlant, doc_date: poDate, qty: poQty }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `Production order ${r.doc_number} created for ${poQty} units.` });
      setPlanModal(null);
      setPoQty("");
      setOrders(await api<OrderRow[]>("GET", "/production-orders"));
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error && !("status" in err) ? err.message : explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function createJob(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(jcQty) || Number(jcQty) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    try {
      const r = await api<{ job_card_id: string; doc_number: string; material_lines: number }>("POST", "/job-cards",
        { production_order_id: jcOrder, qty: jcQty }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `Job card ${r.doc_number} cut with ${r.material_lines} material lines. Release it to start.` });
      setPlanModal(null);
      const j = await api<JobRow[]>("GET", "/job-cards");
      setJobs(j);
      setOrders(await api<OrderRow[]>("GET", "/production-orders"));
      setJobId(r.job_card_id);
      await loadMaterials(r.job_card_id);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  const subOps = ops.filter((o) => o.is_subcontract);
  const subOp = subOps.find((o) => o.operation_id === vOpId) ?? subOps[0];
  const vendorStores = warehouses.filter((w) => w.kind === "VENDOR");

  async function vendorAction(kind: "send" | "receive" | "return") {
    const q = vQty;
    if (!QTY.test(q) || Number(q) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    if (!vStore) {
      setMessage({ kind: "error", text: "Choose the vendor store first (create one if there is none)." });
      return;
    }
    if (kind !== "receive" && !vItem) {
      setMessage({ kind: "error", text: "Choose the material." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      if (kind === "send") {
        if (!subOp) throw new Error("This job has no job-order process.");
        await api("POST", `/job-cards/${jobId}/operations/${subOp.operation_id}/vendor-issues`,
          { item_id: vItem, qty: q, raw_warehouse_id: raw, vendor_warehouse_id: vStore }, { idempotencyKey: newKey() });
        setMessage({ kind: "ok", text: `${q} sent to the vendor. It stays on the job until used or returned.` });
      } else if (kind === "receive") {
        if (!subOp) throw new Error("This job has no job-order process.");
        await api("POST", `/job-cards/${jobId}/operations/${subOp.operation_id}/vendor-receipts`,
          { qty: q, vendor_warehouse_id: vStore }, { idempotencyKey: newKey() });
        setMessage({ kind: "ok", text: `${q} received back from the vendor. Material used at the vendor is charged to the job.` });
      } else {
        await api("POST", `/job-cards/${jobId}/vendor-returns`,
          { item_id: vItem, qty: q, vendor_warehouse_id: vStore, raw_warehouse_id: raw }, { idempotencyKey: newKey() });
        setMessage({ kind: "ok", text: `${q} returned from the vendor to the store.` });
      }
      setVQty("");
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: err instanceof Error && !("status" in err) ? err.message : explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function operationOutput(op: OpRow) {
    const q = opQty[op.operation_id] ?? "";
    if (!QTY.test(q) || Number(q) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    try {
      const r = await api<{ good_qty: string }>("POST", `/job-cards/${jobId}/operations/${op.operation_id}/outputs`, { qty: q }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `${op.code}: good quantity is now ${r.good_qty}.` });
      setOpQty((prev) => ({ ...prev, [op.operation_id]: "" }));
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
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
    if (outputType !== "PRODUCED" && outRemark.trim() === "") {
      setMessage({ kind: "error", text: "Give the remark: why it was rejected, and whether it goes to scrap or is returned." });
      return;
    }
    const body = outputType === "PRODUCED"
      ? { output_type: outputType, qty: outQty, wip_warehouse_id: wip, fg_warehouse_id: fgStore }
      : { output_type: outputType, qty: outQty, remark: outRemark.trim() };
    try {
      const r = await api<{ material_value: string }>("POST", `/job-cards/${jobId}/outputs`, body, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: outputType === "PRODUCED"
        ? `Recorded ${outQty} produced. Material charged ${r.material_value}.`
        : `Recorded ${outQty} ${outputType.toLowerCase()}.` });
      setOutQty("");
      setOutRemark("");
      setJobs(await api<JobRow[]>("GET", "/job-cards"));
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }


  useEffect(() => {
    api<OrderRow[]>("GET", "/production-orders").then(setOrders).catch(() => undefined);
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

  async function requestMaterial(e: FormEvent) {
    e.preventDefault();
    const lines = reqLines.filter((l) => l.item_id || l.qty.trim());
    if (lines.length === 0) { setMessage({ kind: "error", text: "Add at least one item." }); return; }
    if (lines.some((l) => !l.item_id || !QTY.test(l.qty) || Number(l.qty) <= 0)) {
      setMessage({ kind: "error", text: "Every line needs an item and a positive quantity with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    key.current ??= newKey();
    try {
      const r = await api<{ requests: { doc_number: string }[] }>("POST", `/job-cards/${jobId}/material-requests`,
        { lines: lines.map((l) => ({ item_id: l.item_id, qty: l.qty, reason: l.reason.trim() || undefined })) }, { idempotencyKey: key.current });
      key.current = null;
      setMessage({ kind: "ok", text: `Material request ${r.requests.map((x) => x.doc_number).join(", ")} sent for approval.` });
      setReqLines([{ item_id: "", qty: "", reason: "" }]);
      setOpenForm(null);
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  async function moveMaterial(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    key.current ??= newKey();
    const body = { raw_warehouse_id: rawReturn, wip_warehouse_id: wipReturn, item_id: material, qty };
    try {
      const r = await api<{ returned_value?: string }>("POST", `/job-cards/${jobId}/returns`, body, { idempotencyKey: key.current });
      key.current = null;
      setMessage({ kind: "ok", text: `Returned ${qty}. Value ${r.returned_value ?? ""}.` });
      setQty("");
      await loadMaterials(jobId);
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <p className="error">{loadError}</p>;

  return (
    <section>
      <h2>Routed processes</h2>
      <div className="actions">
        <button className={tab === "cards" ? undefined : "secondary"} onClick={() => setTab("cards")}>Job cards</button>
        <button className={tab === "work" ? undefined : "secondary"} onClick={() => setTab("work")}>Process work</button>
        <button className={tab === "material" ? undefined : "secondary"} onClick={() => setTab("material")}>Material</button>
      </div>

      {tab === "cards" && (
        <>
          <div className="card">
            <div className="actions">
              <button onClick={() => openPlanModal("job")} disabled={busy || orders.length === 0}>New job card</button>
            </div>
            <h3>All job cards</h3>
            {jobs.length === 0 ? (
              <p className="muted">No job cards yet. Cut one from a production order below.</p>
            ) : (
              <table>
                <thead><tr><th>Job card</th><th>Production order</th><th>Item</th><th>Plant</th><th className="num">Qty</th><th className="num">Not yet passed</th><th>Status</th></tr></thead>
                <tbody>
                  {jobs.map((j) => (
                    <tr key={j.job_card_id}>
                      <td>{j.doc_number}</td><td>{j.production_order ?? "—"}</td><td>{j.item_code ?? "—"} {j.item_description ?? ""}</td>
                      <td>{j.plant_code ?? "—"}</td><td className="num">{j.qty}</td><td className="num">{j.pending_qty}</td><td>{j.status.replace("_", " ").toLowerCase()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
          <div className="card">
            <h3>Production orders ready to cut</h3>
            {orders.length === 0 ? (
              <p className="muted">No production orders yet. Create one from an approved BOM, then cut job cards from it.</p>
            ) : (
              <table>
                <thead><tr><th>Order</th><th>Date</th><th>Item</th><th className="num">Planned</th><th className="num">Not yet cut</th><th>Status</th></tr></thead>
                <tbody>
                  {orders.map((o) => (
                    <tr key={o.production_order_id}>
                      <td>{o.doc_number}</td><td>{o.doc_date}</td><td>{o.item_code} {o.item_description}</td>
                      <td className="num">{o.planned_qty}</td><td className="num">{o.unplanned_qty}</td><td>{o.status.toLowerCase()}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </>
      )}

      {planModal === "job" && (
        <Modal title="New job card" onClose={() => setPlanModal(null)}>
          <form className="grid" onSubmit={createJob}>
            <label>Production order
              <select value={jcOrder} onChange={(e) => { setJcOrder(e.target.value); const o = orders.find((x) => x.production_order_id === e.target.value); setJcQty(o?.unplanned_qty ?? ""); }} required>
                {orders.map((o) => <option key={o.production_order_id} value={o.production_order_id}>{o.doc_number} – {o.item_code} ({o.unplanned_qty} not yet cut)</option>)}
              </select>
            </label>
            <label>Quantity for this job card
              <input inputMode="decimal" value={jcQty} onChange={(e) => setJcQty(e.target.value)} required />
            </label>
            <p className="muted full">Materials are copied from the BOM, with the scrap allowance added. The job card starts as a draft; release it to start.</p>
            <div className="actions full"><button type="submit" disabled={busy || !jcOrder}>Cut job card</button></div>
          </form>
        </Modal>
      )}

      {tab === "work" && (
        <>
      {jobs.length === 0 ? (
        <p className="muted">No job cards yet. Cut one from a production order above.</p>
      ) : (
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
          {ops.length === 0 && ENTRIES.map((t) => (
            <button key={t} onClick={() => change(t)} disabled={busy || !job} className={t === "COMPLETE" ? "secondary" : undefined}>
              {t.charAt(0) + t.slice(1).toLowerCase()}
            </button>
          ))}
        </div>
        {message && <p className={message.kind === "ok" ? "ok full" : "error full"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      </div>
      )}

      {variance && variance.rows.length > 0 && (
        <div className="card">
          <h3>Material against the BOM</h3>
          <p className="muted">Standard is the BOM quantity for the job quantity. Rows more than {variance.limit_pct}% over the standard are highlighted.</p>
          <table>
            <thead><tr><th>Process</th><th>Component</th><th className="num">Standard</th><th className="num">Actual used</th><th className="num">Over standard (%)</th></tr></thead>
            <tbody>
              {variance.rows.map((r, i) => (
                <tr key={i} style={r.flagged ? { background: "#fde8e8", fontWeight: 600 } : undefined}>
                  <td>{r.operation_code}</td><td>{r.component_code}</td>
                  <td className="num">{r.standard_qty}</td><td className="num">{r.actual_qty}</td>
                  <td className="num">{r.variance_pct === null ? "—" : `${r.variance_pct}%`}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {loss && loss.rows.length > 0 && (
        <div className="card">
          <h3>Material usage and loss</h3>
          <p className="muted">{loss.completed ? "Loss on a completed job is highlighted." : "The job is not completed yet, so no loss is highlighted."}</p>
          <table>
            <thead><tr><th>Component</th><th className="num">Issued</th><th className="num">Returned</th><th className="num">Consumed</th><th className="num">Loss</th>{loss.rows.some((r) => r.loss_value !== undefined) && <th className="num">Loss value (₹)</th>}</tr></thead>
            <tbody>
              {loss.rows.map((r, i) => (
                <tr key={i} style={r.flagged ? { background: "#fde8e8", fontWeight: 600 } : undefined}>
                  <td>{r.component_code}</td>
                  <td className="num">{r.issued_qty}</td><td className="num">{r.returned_qty}</td><td className="num">{r.consumed_qty}</td>
                  <td className="num">{r.loss_qty}</td>
                  {loss.rows.some((x) => x.loss_value !== undefined) && <td className="num">{r.loss_value ?? "—"}</td>}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {rejectLog.length > 0 && (
        <div className="card">
          <h3>Rejects and scrap, with reasons</h3>
          <table>
            <thead><tr><th>Process</th><th>Type</th><th className="num">Qty</th><th>Reason</th><th>Operator</th><th>When</th></tr></thead>
            <tbody>
              {rejectLog.map((r) => (
                <tr key={r.production_entry_id}>
                  <td>{r.operation_code ?? "–"}</td>
                  <td>{r.entry_type === "SCRAP" ? "Scrap" : "Rejected"}</td>
                  <td className="num">{r.qty}</td>
                  <td>{r.reason}</td>
                  <td>{r.operator ?? "–"}</td>
                  <td>{r.entered_at}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {ops.length > 0 && (
        <div className="card">
          <h3>Processes</h3>
          <p className="muted">Run one process at a time, in order. Material for an operation can only be issued while it runs.</p>
          <table>
            <thead>
              <tr><th>#</th><th>Process</th><th>Status</th><th className="num">Intended (passed in)</th><th className="num">Inspected</th><th className="num">Produced (good)</th><th className="num">Rejected</th><th className="num">Scrap</th><th className="num">In process</th><th className="num">Active minutes</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {ops.map((o) => {
                const isLast = o.seq_no === ops.length;
                return (
                  <tr key={o.operation_id}>
                    <td>{o.seq_no}</td>
                    <td>{o.code} {o.name}</td>
                    <td>{o.status.replace("_", " ").toLowerCase()}</td>
                    <td className="num">{o.in_qty}</td>
                    <td className="num">{o.inspected_qty}</td>
                    <td className="num">{o.good_qty}</td>
                    <td className="num">{o.rejected_qty}</td>
                    <td className="num">{o.scrap_qty}</td>
                    <td className="num">{o.in_process_qty}</td>
                    <td className="num">{opTimes.find((t) => t.operation_code === o.code)?.active_minutes ?? "–"}</td>
                    <td>
                      <div className="actions">
                        {o.status === "NOT_STARTED" && <button onClick={() => operationAction(o, "START")} disabled={busy}>Start</button>}
                        {o.status === "RUNNING" && <button className="secondary" onClick={() => operationAction(o, "PAUSE")} disabled={busy}>Pause</button>}
                        {o.status === "PAUSED" && <button onClick={() => operationAction(o, "RESUME")} disabled={busy}>Resume</button>}
                        {(o.status === "RUNNING" || o.status === "PAUSED") && (
                          <>
                            <input aria-label={`${o.code} quantity`} value={opQty[o.operation_id] ?? ""} placeholder="Qty"
                              onChange={(e) => setOpQty((prev) => ({ ...prev, [o.operation_id]: e.target.value }))} />
                            <button className="secondary" onClick={() => operationInspect(o)} disabled={busy || o.status !== "RUNNING"}>Inspect</button>
                            {!isLast && (
                              <button onClick={() => operationOutput(o)} disabled={busy || o.status !== "RUNNING"}>Record good</button>
                            )}
                            <input aria-label={`${o.code} reason code`} value={opReason[o.operation_id] ?? ""} placeholder="Reason"
                              onChange={(e) => setOpReason((prev) => ({ ...prev, [o.operation_id]: e.target.value }))} />
                            <button className="secondary" onClick={() => operationReject(o, "REJECTED")} disabled={busy || o.status !== "RUNNING"}>Reject</button>
                            <button className="secondary" onClick={() => operationReject(o, "SCRAP")} disabled={busy || o.status !== "RUNNING"}>Scrap</button>
                            <button className="secondary" onClick={() => operationAction(o, "FINISH")} disabled={busy}>Finish</button>
                          </>
                        )}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <p className="muted">The last process posts finished goods in the output section below.</p>
        </div>
      )}

      {jobOrder.length > 0 && (
        <div className="card">
          <h3>Job-order material by process</h3>
          <p className="muted">For each sub-contract process: sent to the vendor, used, returned unused, still at the vendor, and goods received back.</p>
          <table>
            <thead><tr><th>#</th><th>Process</th><th>Material</th><th className="num">Sent</th><th className="num">Used</th><th className="num">Returned</th><th className="num">At vendor</th><th className="num">Goods received</th></tr></thead>
            <tbody>
              {jobOrder.map((r, i) => (
                <tr key={i}><td>{r.seq_no}</td><td>{r.operation_code}</td><td>{r.component_code}</td>
                  <td className="num">{r.vendor_issued_qty}</td><td className="num">{r.consumed_qty}</td><td className="num">{r.vendor_returned_qty}</td>
                  <td className="num">{r.at_vendor_qty}</td><td className="num">{r.good_qty_from_vendor}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {subOp && (
        <div className="card">
          <h3>Job order (vendor): {subOp.code} {subOp.name}</h3>
          {subOps.length > 1 && (
            <label>Process
              <select value={subOp.operation_id} onChange={(e) => setVOpId(e.target.value)}>
                {subOps.map((o) => <option key={o.operation_id} value={o.operation_id}>{o.seq_no}. {o.code} {o.name}</option>)}
              </select>
            </label>
          )}
          <p className="muted">Material sent to the vendor stays on the job until it is used or returned. Only the material is charged to the job.</p>
          <div className="grid">
            <label>Vendor store
              <select value={vStore} onChange={(e) => setVStore(e.target.value)}>
                <option value="">Choose</option>
                {vendorStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} {w.name}</option>)}
              </select>
            </label>
            <label>Material
              <select value={vItem} onChange={(e) => setVItem(e.target.value)}>
                <option value="">Choose</option>
                {materials.map((m) => <option key={m.component_item_id} value={m.component_item_id}>{m.code} {m.description}</option>)}
              </select>
            </label>
            <label>Quantity
              <input value={vQty} onChange={(e) => setVQty(e.target.value)} />
            </label>
            <div className="actions full">
              <button onClick={() => vendorAction("send")} disabled={busy || subOp.status !== "RUNNING"}>Send material to vendor</button>
              <button onClick={() => vendorAction("receive")} disabled={busy || subOp.status !== "RUNNING"}>Receive units back</button>
              <button className="secondary" onClick={() => vendorAction("return")} disabled={busy}>Return unused material</button>
            </div>
          </div>
          <table>
            <thead><tr><th>Material</th><th className="num">At vendor</th><th className="num">Value at vendor</th></tr></thead>
            <tbody>
              {materials.filter((m) => m.at_vendor_qty !== "0.000").length === 0 && (
                <tr><td colSpan={3} className="muted">Nothing is at the vendor.</td></tr>
              )}
              {materials.filter((m) => m.at_vendor_qty !== "0.000").map((m) => (
                <tr key={m.job_card_material_id}><td>{m.code} {m.description}</td><td className="num">{m.at_vendor_qty}</td><td className="num">{m.at_vendor_value == null ? "—" : money(m.at_vendor_value)}</td></tr>
              ))}
            </tbody>
          </table>
        </div>
      )}


      <button onClick={() => setOpenForm("output")}>Record production</button>
      {openForm === "output" && (
        <Modal title="Record production" onClose={() => setOpenForm(null)}>
          <form className="card grid" onSubmit={recordOutput}>
        <h3 className="full">Record production</h3>
        <label>What happened
          <select value={outputType} onChange={(e) => setOutputType(e.target.value as "PRODUCED" | "REJECTED" | "SCRAP")}>
            <option value="PRODUCED">Produced (good)</option>
            <option value="REJECTED">Rejected (returned to the rejected store)</option>
            <option value="SCRAP">Scrap</option>
          </select>
        </label>
        <label>Quantity
          <input inputMode="decimal" value={outQty} onChange={(e) => setOutQty(e.target.value)} required />
        </label>
        {outputType !== "PRODUCED" && (
          <label className="full">Remark (required: why it was rejected, and whether it is scrapped or returned)
            <input value={outRemark} onChange={(e) => setOutRemark(e.target.value)} required />
          </label>
        )}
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
        </>
      )}

      {tab === "material" && (
        <>
          <p className="muted">Stores issue material to the shop floor against a request. Raise the request here; it goes to the approval matrix first.</p>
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
                  <td className="num">{m.issued_value == null ? "—" : Number(m.issued_value).toLocaleString("en-IN", { minimumFractionDigits: 2 })}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="grid">
            <button onClick={() => setOpenForm("request")} disabled={!job || job.status === "DRAFT"}>Request material</button>
            <button className="secondary" onClick={() => setOpenForm("return")}>Return unused material</button>
          </div>

          <h3>Material requests</h3>
          <table>
            <thead>
              <tr><th>Request</th><th>Material</th><th className="num">Asked</th><th className="num">Issued</th><th className="num">To issue</th><th>Status</th><th>Reason</th></tr>
            </thead>
            <tbody>
              {requests.length === 0 && <tr><td colSpan={7} className="muted">No requests yet.</td></tr>}
              {requests.map((r) => (
                <tr key={r.request_id}>
                  <td>{r.doc_number}</td>
                  <td>{r.item_code} – {r.item_description}</td>
                  <td className="num">{r.qty}</td>
                  <td className="num">{r.issued_qty}</td>
                  <td className="num">{r.outstanding_qty}</td>
                  <td>{r.status}</td>
                  <td>{r.reason ?? ""}</td>
                </tr>
              ))}
            </tbody>
          </table>

          {openForm === "request" && (
            <Modal title="Request material" onClose={() => setOpenForm(null)}>
              <form className="card grid" onSubmit={requestMaterial}>
                <h3 className="full">Request material for this job</h3>
                <div className="full">
                  <LineGrid<{ item_id: string; qty: string; reason: string }>
                    rows={reqLines}
                    setRows={setReqLines}
                    blank={() => ({ item_id: "", qty: "", reason: "" })}
                    addLabel="Add line"
                    addCount={[1, 5]}
                    cols={[
                      { key: "item", head: "Material", width: "2fr", cell: (l, set) => (
                        <select value={l.item_id} onChange={(e) => set({ item_id: e.target.value })} aria-label="Material">
                          <option value="">Choose</option>
                          {materials.map((m) => <option key={m.component_item_id} value={m.component_item_id}>{m.code} – {m.description}</option>)}
                        </select>) },
                      { key: "qty", head: "Quantity", width: "1fr", cell: (l, set) => (
                        <input aria-label="Quantity" inputMode="decimal" value={l.qty} onChange={(e) => set({ qty: e.target.value })} />) },
                      { key: "reason", head: "Reason (optional)", width: "2fr", cell: (l, set) => (
                        <input aria-label="Reason" value={l.reason} onChange={(e) => set({ reason: e.target.value })} />) },
                    ]}
                  />
                </div>
                <div className="full actions"><button type="submit" disabled={busy}>Send request</button></div>
                <p className="muted full">Several items can go in one request. After approval, stores issue the approved quantity to the shop floor.</p>
              </form>
            </Modal>
          )}

          {openForm === "return" && (
            <Modal title="Return unused material" onClose={() => setOpenForm(null)}>
              <form className="card grid" onSubmit={moveMaterial}>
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
        </>
      )}
    </section>
  );
}
