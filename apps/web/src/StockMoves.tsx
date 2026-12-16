// Stock adjustments and stock transfers (Stage 5A). Adjustments are approved and posted in one step;
// transfers go DRAFT -> APPROVED -> IN_TRANSIT (dispatch) -> RECEIVED.
import { useEffect, useState, type FormEvent } from "react";
import { api, explain, newKey, type Item, type Warehouse } from "./api";
import { Modal } from "./Modal";

interface PlantOpt { plant_id: string; code: string; name: string }
interface Fy { fy_id: string; code: string }
interface AdjRow { adjustment_id: string; doc_number: string; doc_date: string; status: string; plant_code: string; line_count: number }
interface AdjLine { line_no: number; warehouse_code: string; item_code: string; description: string; qty: string; unit_cost: string | null; reason_code: string }
/** Message when the approval matrix needs more signatures before the document posts. */
function approvalNote(a: { state: string; signed_level: number; levels: number }): string {
  return a.state === "AWAITING_APPROVAL"
    ? `Signed (approver ${a.signed_level} of ${a.levels}). A different approver must sign before it posts.`
    : "Approved.";
}

interface AdjDetail { adjustment_id: string; doc_number: string; doc_date: string; status: string; remarks: string | null; approved_by: string | null; approved_at: string | null; lines: AdjLine[] }
interface TrRow { transfer_id: string; doc_number: string; doc_date: string; status: string; from_code: string; to_code: string; line_count: number }
interface TrLine { line_no: number; item_code: string; description: string; qty: string; dispatched_value: string | null }
interface TrDetail { transfer_id: string; doc_number: string; doc_date: string; status: string; from_warehouse_id: string; from_code: string; to_code: string; remarks: string | null; lines: TrLine[] }

const REASONS = ["FOUND", "COUNT", "DAMAGED", "EXPIRED", "LOST", "OTHER"];
const QTY_SIGNED = /^-?\d+(\.\d{1,3})?$/;
const QTY = /^\d+(\.\d{1,3})?$/;
const today = () => new Date().toISOString().slice(0, 10);

export function StockMoves() {
  const [tab, setTab] = useState<"adj" | "tr" | "cnt" | "rec" | "var">("adj");
  return (
    <section>
      <div className="page-head">
        <h2>Stock adjustments and transfers</h2>
        <p className="muted">Corrections to stock with a reason, and moves between stores or plants.</p>
      </div>
      <div className="tabs-row" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "adj"} className={tab === "adj" ? "tab active" : "tab"} onClick={() => setTab("adj")}>Stock adjustments</button>
        <button type="button" role="tab" aria-selected={tab === "tr"} className={tab === "tr" ? "tab active" : "tab"} onClick={() => setTab("tr")}>Stock transfers</button>
        <button type="button" role="tab" aria-selected={tab === "cnt"} className={tab === "cnt" ? "tab active" : "tab"} onClick={() => setTab("cnt")}>Stock counts</button>
        <button type="button" role="tab" aria-selected={tab === "rec"} className={tab === "rec" ? "tab active" : "tab"} onClick={() => setTab("rec")}>Reconciliation</button>
        <button type="button" role="tab" aria-selected={tab === "var"} className={tab === "var" ? "tab active" : "tab"} onClick={() => setTab("var")}>Cost variances</button>
      </div>
      {tab === "adj" ? <Adjustments /> : tab === "tr" ? <Transfers /> : tab === "cnt" ? <Counts /> : tab === "rec" ? <Reconciliation /> : <CostVariances />}
    </section>
  );
}

function useLookups() {
  const [plants, setPlants] = useState<PlantOpt[]>([]);
  const [years, setYears] = useState<Fy[]>([]);
  const [stores, setStores] = useState<Warehouse[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  useEffect(() => {
    void Promise.all([
      api<PlantOpt[]>("GET", "/lookups/plants"),
      api<Fy[]>("GET", "/financial-years"),
      api<Warehouse[]>("GET", "/warehouses"),
      api<Item[]>("GET", "/items"),
    ]).then(([p, y, w, i]) => { setPlants(p); setYears(y); setStores(w); setItems(i); }).catch(() => undefined);
  }, []);
  return { plants, years, stores, items };
}

function Adjustments() {
  const { plants, years, stores, items } = useLookups();
  const [rows, setRows] = useState<AdjRow[]>([]);
  const [detail, setDetail] = useState<AdjDetail | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [head, setHead] = useState({ plant_id: "", fy_id: "", doc_date: today(), remarks: "" });
  const [lines, setLines] = useState([{ warehouse_id: "", item_id: "", qty: "", unit_cost: "", reason_code: "FOUND" }]);

  async function load() { setRows(await api<AdjRow[]>("GET", "/stock-adjustments")); }
  useEffect(() => { void load().catch((e) => setMessage({ kind: "error", text: explain(e) })); }, []);

  async function open_(id: string) {
    setMessage(null);
    setDetail(await api<AdjDetail>("GET", `/stock-adjustments/${id}`));
  }

  async function save(e: FormEvent) {
    e.preventDefault();
    for (const l of lines) {
      if (!QTY_SIGNED.test(l.qty) || Number(l.qty) === 0) { setMessage({ kind: "error", text: "Each line needs a quantity: plus to add stock, minus to reduce it." }); return; }
      if (Number(l.qty) > 0 && !QTY.test(l.unit_cost)) { setMessage({ kind: "error", text: "An increase needs a unit cost." }); return; }
    }
    setBusy(true);
    try {
      const r = await api<{ doc_number: string }>("POST", "/stock-adjustments", {
        plant_id: head.plant_id, fy_id: head.fy_id, doc_date: head.doc_date, remarks: head.remarks,
        lines: lines.map((l) => ({ warehouse_id: l.warehouse_id, item_id: l.item_id, qty: l.qty, reason_code: l.reason_code, unit_cost: Number(l.qty) > 0 ? l.unit_cost : undefined })),
      }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `Adjustment ${r.doc_number} saved as a draft. Another user must approve it to post the stock.` });
      setOpen(false);
      await load();
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally { setBusy(false); }
  }

  async function approve(id: string) {
    setBusy(true);
    try {
      const r = await api<{ approval?: { state: string; signed_level: number; levels: number } }>("POST", `/stock-adjustments/${id}/approve`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: r.approval ? approvalNote(r.approval) : "Approved and posted to stock." });
      setDetail(await api<AdjDetail>("GET", `/stock-adjustments/${id}`));
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }
  async function cancelDraft(id: string) {
    if (!window.confirm("Cancel this draft? Nothing will be posted to stock.")) return;
    setBusy(true);
    try {
      await api("POST", `/stock-adjustments/${id}/cancel`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: "Draft cancelled. Nothing was posted." });
      setDetail(null);
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }

  const storesOf = (plant: string) => stores.filter((w) => w.plant_id === plant);
  const setLine = (i: number, patch: Partial<typeof lines[number]>) => setLines(lines.map((l, n) => (n === i ? { ...l, ...patch } : l)));

  return (
    <>
      <div className="section-head">
        <h3>Adjustments</h3>
        <button onClick={() => { setOpen(true); setHead({ ...head, plant_id: plants[0]?.plant_id ?? "", fy_id: years[0]?.fy_id ?? "" }); }}>New adjustment</button>
      </div>
      {message && <p className={message.kind === "ok" ? "ok" : "error"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      <table>
        <thead><tr><th>Document</th><th>Date</th><th>Plant</th><th>Status</th><th className="num">Lines</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.adjustment_id}>
              <td>{r.doc_number}</td><td>{r.doc_date}</td><td>{r.plant_code}</td><td>{r.status === "POSTED" ? "Posted" : "Draft"}</td>
              <td className="num">{r.line_count}</td>
              <td><button type="button" className="link" onClick={() => void open_(r.adjustment_id)}>View</button></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={6}>No stock adjustments yet.</td></tr>}
        </tbody>
      </table>

      {detail && (
        <div className="card">
          <h3>{detail.doc_number} · {detail.status === "POSTED" ? "Posted" : "Draft"}</h3>
          <p className="muted">Dated {detail.doc_date}{detail.approved_at ? `, approved ${detail.approved_at}` : ""}. Approval must come from a different user than the creator.</p>
          <table>
            <thead><tr><th>#</th><th>Store</th><th>Item</th><th className="num">Qty</th><th className="num">Unit cost</th><th>Reason</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.line_no}><td>{l.line_no}</td><td>{l.warehouse_code}</td><td>{l.item_code} {l.description}</td>
                  <td className="num">{l.qty}</td><td className="num">{l.unit_cost ?? "–"}</td><td>{l.reason_code}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="actions">
            {detail.status === "DRAFT" && <button onClick={() => void approve(detail.adjustment_id)} disabled={busy}>Approve and post</button>}
            {detail.status === "DRAFT" && <button type="button" className="secondary" onClick={() => void cancelDraft(detail.adjustment_id)} disabled={busy}>Cancel draft</button>}
            <button type="button" className="secondary" onClick={() => setDetail(null)}>Close</button>
          </div>
        </div>
      )}

      {open && (
        <Modal title="New stock adjustment" onClose={() => setOpen(false)}>
          <form className="grid" onSubmit={save}>
            <label>Plant
              <select value={head.plant_id} required onChange={(e) => setHead({ ...head, plant_id: e.target.value })}>
                {plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
              </select></label>
            <label>Financial year
              <select value={head.fy_id} required onChange={(e) => setHead({ ...head, fy_id: e.target.value })}>
                {years.map((y) => <option key={y.fy_id} value={y.fy_id}>{y.code}</option>)}
              </select></label>
            <label>Date
              <input type="date" value={head.doc_date} required onChange={(e) => setHead({ ...head, doc_date: e.target.value })} /></label>
            <label>Remarks
              <input value={head.remarks} onChange={(e) => setHead({ ...head, remarks: e.target.value })} /></label>
            <div className="full">
              <table>
                <thead><tr><th>Store</th><th>Item</th><th>Qty (+ add, – reduce)</th><th>Unit cost</th><th>Reason</th><th /></tr></thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i}>
                      <td><select value={l.warehouse_id} required onChange={(e) => setLine(i, { warehouse_id: e.target.value })}>
                        <option value="">-</option>{storesOf(head.plant_id).map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}</select></td>
                      <td><select value={l.item_id} required onChange={(e) => setLine(i, { item_id: e.target.value })}>
                        <option value="">-</option>{items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.description}</option>)}</select></td>
                      <td><input inputMode="decimal" value={l.qty} required onChange={(e) => setLine(i, { qty: e.target.value })} /></td>
                      <td><input inputMode="decimal" value={l.unit_cost} onChange={(e) => setLine(i, { unit_cost: e.target.value })} /></td>
                      <td><select value={l.reason_code} onChange={(e) => setLine(i, { reason_code: e.target.value })}>
                        {REASONS.map((r) => <option key={r} value={r}>{r}</option>)}</select></td>
                      <td>{lines.length > 1 && <button type="button" className="link" onClick={() => setLines(lines.filter((_, n) => n !== i))}>Remove</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button type="button" className="secondary" onClick={() => setLines([...lines, { warehouse_id: "", item_id: "", qty: "", unit_cost: "", reason_code: "FOUND" }])}>Add line</button>
            </div>
            <div className="actions full"><button type="submit" disabled={busy}>Save as draft</button></div>
          </form>
        </Modal>
      )}
    </>
  );
}

function Transfers() {
  const { plants, years, stores, items } = useLookups();
  // The sending store is limited to the user's own plants (all plants for management); the receiving store can be any plant.
  const [myPlants, setMyPlants] = useState<string[] | null | undefined>(undefined);
  useEffect(() => {
    api<{ plants: string[] | null }>("GET", "/auth/me").then((me) => setMyPlants(me.plants)).catch(() => setMyPlants(undefined));
  }, []);
  const fromChoices = myPlants === undefined ? [] : stores.filter((w) => myPlants === null || myPlants.includes(w.plant_id));
  const plantCode = (id: string) => plants.find((p) => p.plant_id === id)?.code ?? "";
  const [rows, setRows] = useState<TrRow[]>([]);
  const [detail, setDetail] = useState<TrDetail | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [head, setHead] = useState({ fy_id: "", doc_date: today(), from: "", to: "", remarks: "" });
  const [lines, setLines] = useState([{ item_id: "", qty: "" }]);

  async function load() { setRows(await api<TrRow[]>("GET", "/stock-transfers")); }
  useEffect(() => { void load().catch((e) => setMessage({ kind: "error", text: explain(e) })); }, []);

  async function open_(id: string) { setMessage(null); setDetail(await api<TrDetail>("GET", `/stock-transfers/${id}`)); }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (head.from === head.to) { setMessage({ kind: "error", text: "The sending and receiving stores must be different." }); return; }
    if (lines.some((l) => !QTY.test(l.qty) || Number(l.qty) <= 0)) { setMessage({ kind: "error", text: "Each line needs a positive quantity." }); return; }
    setBusy(true);
    try {
      const r = await api<{ doc_number: string }>("POST", "/stock-transfers", {
        fy_id: head.fy_id, doc_date: head.doc_date, from_warehouse_id: head.from, to_warehouse_id: head.to, remarks: head.remarks, lines,
      }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `Transfer ${r.doc_number} saved as a draft.` });
      setOpen(false);
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }

  async function step(id: string, action: "approve" | "dispatch" | "receive") {
    setBusy(true);
    try {
      const r = await api<{ approval?: { state: string; signed_level: number; levels: number } }>("POST", `/stock-transfers/${id}/${action}`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: r.approval ? approvalNote(r.approval) : action === "approve" ? "Transfer approved." : action === "dispatch" ? "Goods dispatched; they are in transit." : "Goods received into the receiving store." });
      setDetail(await api<TrDetail>("GET", `/stock-transfers/${id}`));
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }
  async function cancelDraft(id: string) {
    if (!window.confirm("Cancel this draft? Nothing will be moved.")) return;
    setBusy(true);
    try {
      await api("POST", `/stock-transfers/${id}/cancel`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: "Draft cancelled. Nothing was moved." });
      setDetail(null);
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }

  const label: Record<string, string> = { DRAFT: "Draft", APPROVED: "Approved", IN_TRANSIT: "In transit", RECEIVED: "Received" };

  return (
    <>
      <div className="section-head">
        <h3>Transfers</h3>
        <button onClick={() => { setOpen(true); setHead({ ...head, fy_id: years[0]?.fy_id ?? "" }); }}>New transfer</button>
      </div>
      {message && <p className={message.kind === "ok" ? "ok" : "error"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      <table>
        <thead><tr><th>Document</th><th>Date</th><th>From</th><th>To</th><th>Status</th><th className="num">Lines</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.transfer_id}>
              <td>{r.doc_number}</td><td>{r.doc_date}</td><td>{r.from_code}</td><td>{r.to_code}</td><td>{label[r.status] ?? r.status}</td>
              <td className="num">{r.line_count}</td>
              <td><button type="button" className="link" onClick={() => void open_(r.transfer_id)}>View</button></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={7}>No stock transfers yet.</td></tr>}
        </tbody>
      </table>

      {detail && (
        <div className="card">
          <h3>{detail.doc_number} · {label[detail.status] ?? detail.status}</h3>
          <p className="muted">From {detail.from_code} to {detail.to_code}. Goods leave the sending store on dispatch and arrive at the same value on receipt.</p>
          <table>
            <thead><tr><th>#</th><th>Item</th><th className="num">Qty</th><th className="num">Value sent</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.line_no}><td>{l.line_no}</td><td>{l.item_code} {l.description}</td><td className="num">{l.qty}</td><td className="num">{l.dispatched_value ?? "–"}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="actions">
            {detail.status === "DRAFT" && <button onClick={() => void step(detail.transfer_id, "approve")} disabled={busy}>Approve</button>}
            {detail.status === "DRAFT" && <button type="button" className="secondary" onClick={() => void cancelDraft(detail.transfer_id)} disabled={busy}>Cancel draft</button>}
            {detail.status === "APPROVED" && <button onClick={() => void step(detail.transfer_id, "dispatch")} disabled={busy}>Dispatch</button>}
            {detail.status === "IN_TRANSIT" && <button onClick={() => void step(detail.transfer_id, "receive")} disabled={busy}>Receive</button>}
            <button type="button" className="secondary" onClick={() => setDetail(null)}>Close</button>
          </div>
        </div>
      )}

      {open && (
        <Modal title="New stock transfer" onClose={() => setOpen(false)}>
          <form className="grid" onSubmit={save}>
            <label>Financial year
              <select value={head.fy_id} required onChange={(e) => setHead({ ...head, fy_id: e.target.value })}>
                {years.map((y) => <option key={y.fy_id} value={y.fy_id}>{y.code}</option>)}
              </select></label>
            <label>Date
              <input type="date" value={head.doc_date} required onChange={(e) => setHead({ ...head, doc_date: e.target.value })} /></label>
            <label>From store (your plant)
              <select value={head.from} required onChange={(e) => setHead({ ...head, from: e.target.value })}>
                <option value="">-</option>{fromChoices.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{plantCode(w.plant_id)} · {w.code} – {w.name}</option>)}
              </select></label>
            <label>To store (receiving plant)
              <select value={head.to} required onChange={(e) => setHead({ ...head, to: e.target.value })}>
                <option value="">-</option>{stores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{plantCode(w.plant_id)} · {w.code} – {w.name}</option>)}
              </select></label>
            <div className="full">
              <table>
                <thead><tr><th>Item</th><th>Qty</th><th /></tr></thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i}>
                      <td><select value={l.item_id} required onChange={(e) => setLines(lines.map((x, n) => (n === i ? { ...x, item_id: e.target.value } : x)))}>
                        <option value="">-</option>{items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.description}</option>)}</select></td>
                      <td><input inputMode="decimal" value={l.qty} required onChange={(e) => setLines(lines.map((x, n) => (n === i ? { ...x, qty: e.target.value } : x)))} /></td>
                      <td>{lines.length > 1 && <button type="button" className="link" onClick={() => setLines(lines.filter((_, n) => n !== i))}>Remove</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button type="button" className="secondary" onClick={() => setLines([...lines, { item_id: "", qty: "" }])}>Add line</button>
            </div>
            <div className="actions full"><button type="submit" disabled={busy}>Save as draft</button></div>
          </form>
        </Modal>
      )}
    </>
  );
}

interface CountRow { count_id: string; doc_number: string; doc_date: string; status: string; plant_code: string; warehouse_code: string; line_count: number }
interface CountLine { line_no: number; item_id: string; item_code: string; description: string; system_qty: string; counted_qty: string; unit_cost?: string | null; variance: string; posted_variance: string | null }
interface CountDetail { count_id: string; doc_number: string; doc_date: string; status: string; warehouse_code: string; approved_at: string | null; lines: CountLine[] }
interface Recon { checked_at: string; clean: boolean; quantity_differences: { warehouse_code: string; item_code: string; balance_qty: string; ledger_qty: string; difference: string }[]; value_differences: { warehouse_code: string; item_code: string; balance_qty: string; layer_qty: string; balance_value: string; layer_value: string }[] }

function Counts() {
  const { plants, years, stores, items } = useLookups();
  const [rows, setRows] = useState<CountRow[]>([]);
  const [detail, setDetail] = useState<CountDetail | null>(null);
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const [head, setHead] = useState({ plant_id: "", fy_id: "", warehouse_id: "", doc_date: today(), remarks: "" });
  const [lines, setLines] = useState([{ item_id: "", counted_qty: "", unit_cost: "" }]);
  // Set when a draft count is being edited; the header stays as it was saved.
  const [editingId, setEditingId] = useState<string | null>(null);

  async function load() { setRows(await api<CountRow[]>("GET", "/stock-counts")); }

  function startEdit(d: CountDetail) {
    setEditingId(d.count_id);
    setLines(d.lines.map((l) => ({ item_id: l.item_id, counted_qty: l.counted_qty, unit_cost: l.unit_cost ?? "" })));
    setMessage(null);
    setOpen(true);
  }
  useEffect(() => { void load().catch((e) => setMessage({ kind: "error", text: explain(e) })); }, []);

  async function open_(id: string) { setMessage(null); setDetail(await api<CountDetail>("GET", `/stock-counts/${id}`)); }

  async function save(e: FormEvent) {
    e.preventDefault();
    if (lines.some((l) => !QTY.test(l.counted_qty))) { setMessage({ kind: "error", text: "Each line needs the counted quantity (zero or more)." }); return; }
    setBusy(true);
    try {
      if (editingId) {
        await api("PUT", `/stock-counts/${editingId}`, {
          lines: lines.map((l) => ({ item_id: l.item_id, counted_qty: l.counted_qty, unit_cost: l.unit_cost || undefined })),
        });
        setMessage({ kind: "ok", text: "Draft count updated. Its book quantities were refreshed from stock." });
        setDetail(await api<CountDetail>("GET", `/stock-counts/${editingId}`));
        setEditingId(null);
        setOpen(false);
        await load();
        return;
      }
      const r = await api<{ doc_number: string }>("POST", "/stock-counts", {
        plant_id: head.plant_id, fy_id: head.fy_id, warehouse_id: head.warehouse_id, doc_date: head.doc_date, remarks: head.remarks,
        lines: lines.map((l) => ({ item_id: l.item_id, counted_qty: l.counted_qty, unit_cost: l.unit_cost || undefined })),
      }, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: `Count ${r.doc_number} saved. Another user must approve it to post the differences.` });
      setOpen(false);
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }

  async function approve(id: string) {
    setBusy(true);
    try {
      await api("POST", `/stock-counts/${id}/approve`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: "Count approved. Differences are posted to stock." });
      setDetail(await api<CountDetail>("GET", `/stock-counts/${id}`));
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }
  async function cancelDraft(id: string) {
    if (!window.confirm("Cancel this draft? Nothing will be posted to stock.")) return;
    setBusy(true);
    try {
      await api("POST", `/stock-counts/${id}/cancel`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: "Draft cancelled. Nothing was posted." });
      setDetail(null);
      await load();
    } catch (err) { setMessage({ kind: "error", text: explain(err) }); }
    finally { setBusy(false); }
  }

  const storesOf = (plant: string) => stores.filter((w) => w.plant_id === plant);

  return (
    <>
      <div className="section-head">
        <h3>Stock counts</h3>
        <button onClick={() => { setEditingId(null); setOpen(true); setHead({ ...head, plant_id: plants[0]?.plant_id ?? "", fy_id: years[0]?.fy_id ?? "" }); }}>New count</button>
      </div>
      <p className="muted">Enter what is physically there. On approval, the difference from the books is posted: plus lines at the cost entered, minus lines at the current cost.</p>
      {message && <p className={message.kind === "ok" ? "ok" : "error"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}
      <table>
        <thead><tr><th>Document</th><th>Date</th><th>Plant</th><th>Store</th><th>Status</th><th className="num">Lines</th><th /></tr></thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.count_id}>
              <td>{r.doc_number}</td><td>{r.doc_date}</td><td>{r.plant_code}</td><td>{r.warehouse_code}</td>
              <td>{r.status === "POSTED" ? "Approved" : "Draft"}</td><td className="num">{r.line_count}</td>
              <td><button type="button" className="link" onClick={() => void open_(r.count_id)}>View</button></td>
            </tr>
          ))}
          {rows.length === 0 && <tr><td colSpan={7}>No stock counts yet.</td></tr>}
        </tbody>
      </table>

      {detail && (
        <div className="card">
          <h3>{detail.doc_number} · {detail.status === "POSTED" ? "Approved" : "Draft"}</h3>
          <p className="muted">Store {detail.warehouse_code}, dated {detail.doc_date}{detail.approved_at ? `, approved ${detail.approved_at}` : ""}.</p>
          <table>
            <thead><tr><th>#</th><th>Item</th><th className="num">Books when counted</th><th className="num">Counted</th><th className="num">Difference</th><th className="num">Posted</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.line_no}><td>{l.line_no}</td><td>{l.item_code} {l.description}</td>
                  <td className="num">{l.system_qty}</td><td className="num">{l.counted_qty}</td><td className="num">{l.variance}</td><td className="num">{l.posted_variance ?? "–"}</td></tr>
              ))}
            </tbody>
          </table>
          <div className="actions">
            {detail.status === "DRAFT" && <button onClick={() => void approve(detail.count_id)} disabled={busy}>Approve and post differences</button>}
            {detail.status === "DRAFT" && <button type="button" className="secondary" onClick={() => startEdit(detail)} disabled={busy}>Edit draft</button>}
            {detail.status === "DRAFT" && <button type="button" className="secondary" onClick={() => void cancelDraft(detail.count_id)} disabled={busy}>Cancel draft</button>}
            <button type="button" className="secondary" onClick={() => setDetail(null)}>Close</button>
          </div>
        </div>
      )}

      {open && (
        <Modal title={editingId ? "Edit draft count" : "New stock count"} onClose={() => { setOpen(false); setEditingId(null); }}>
          <form className="grid" onSubmit={save}>
            {!editingId && <>
            <label>Plant
              <select value={head.plant_id} required onChange={(e) => setHead({ ...head, plant_id: e.target.value, warehouse_id: "" })}>
                {plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
              </select></label>
            <label>Store counted
              <select value={head.warehouse_id} required onChange={(e) => setHead({ ...head, warehouse_id: e.target.value })}>
                <option value="">-</option>{storesOf(head.plant_id).map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
              </select></label>
            <label>Financial year
              <select value={head.fy_id} required onChange={(e) => setHead({ ...head, fy_id: e.target.value })}>
                {years.map((y) => <option key={y.fy_id} value={y.fy_id}>{y.code}</option>)}
              </select></label>
            <label>Date
              <input type="date" value={head.doc_date} required onChange={(e) => setHead({ ...head, doc_date: e.target.value })} /></label>
            </>}
            <div className="full">
              <table>
                <thead><tr><th>Item</th><th>Counted qty</th><th>Unit cost (if above books)</th><th /></tr></thead>
                <tbody>
                  {lines.map((l, i) => (
                    <tr key={i}>
                      <td><select value={l.item_id} required onChange={(e) => setLines(lines.map((x, n) => (n === i ? { ...x, item_id: e.target.value } : x)))}>
                        <option value="">-</option>{items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.description}</option>)}</select></td>
                      <td><input inputMode="decimal" value={l.counted_qty} required onChange={(e) => setLines(lines.map((x, n) => (n === i ? { ...x, counted_qty: e.target.value } : x)))} /></td>
                      <td><input inputMode="decimal" value={l.unit_cost} onChange={(e) => setLines(lines.map((x, n) => (n === i ? { ...x, unit_cost: e.target.value } : x)))} /></td>
                      <td>{lines.length > 1 && <button type="button" className="link" onClick={() => setLines(lines.filter((_, n) => n !== i))}>Remove</button>}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <button type="button" className="secondary" onClick={() => setLines([...lines, { item_id: "", counted_qty: "", unit_cost: "" }])}>Add line</button>
            </div>
            <div className="actions full"><button type="submit" disabled={busy}>{editingId ? "Save changes" : "Save count"}</button></div>
          </form>
        </Modal>
      )}
    </>
  );
}

function Reconciliation() {
  const [report, setReport] = useState<Recon | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  async function run() {
    setMessage(null);
    try { setReport(await api<Recon>("GET", "/stock-reconciliation")); }
    catch (err) { setMessage(explain(err)); }
  }
  useEffect(() => { void run(); }, []);
  return (
    <>
      <div className="section-head">
        <h3>Reconciliation</h3>
        <button type="button" className="secondary" onClick={() => void run()}>Run check now</button>
      </div>
      <p className="muted">Checks that stock on hand agrees with the stock ledger, and that value agrees with the costing layers. Run it at the end of each day.</p>
      {message && <p className="error" role="alert">{message}</p>}
      {report && (
        <>
          <p className={report.clean ? "ok" : "error"}>
            {report.clean ? "Clean: the books agree with the ledger and the costing layers." : "Differences found. Each one needs an investigation before the day is closed."}
            <span className="muted"> Checked {new Date(report.checked_at).toLocaleString("en-IN")}.</span>
          </p>
          {report.quantity_differences.length > 0 && (
            <table>
              <thead><tr><th>Store</th><th>Item</th><th className="num">On hand</th><th className="num">Ledger</th><th className="num">Difference</th></tr></thead>
              <tbody>{report.quantity_differences.map((d, i) => (
                <tr key={`q${i}`}><td>{d.warehouse_code}</td><td>{d.item_code}</td><td className="num">{d.balance_qty}</td><td className="num">{d.ledger_qty}</td><td className="num">{d.difference}</td></tr>
              ))}</tbody>
            </table>
          )}
          {report.value_differences.length > 0 && (
            <table>
              <thead><tr><th>Store</th><th>Item</th><th className="num">Qty on hand</th><th className="num">Qty in layers</th><th className="num">Value on hand</th><th className="num">Value in layers</th></tr></thead>
              <tbody>{report.value_differences.map((d, i) => (
                <tr key={`v${i}`}><td>{d.warehouse_code}</td><td>{d.item_code}</td><td className="num">{d.balance_qty}</td><td className="num">{d.layer_qty}</td><td className="num">{d.balance_value}</td><td className="num">{d.layer_value}</td></tr>
              ))}</tbody>
            </table>
          )}
        </>
      )}
    </>
  );
}

// Stage 5 part 3: receipts that settled a negative balance. The variance has to reach the accounts in Stage 6.
interface VarRow { variance_id: string; plant_code: string; warehouse_code: string; item_code: string; receipt_doc_type: string; receipt_movement: string; receipt_date: string; settled_qty: string; cover_value: string; purchase_value: string; variance_amount: string }

function CostVariances() {
  const [data, setData] = useState<{ total_variance: string; rows: VarRow[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ total_variance: string; rows: VarRow[] }>("GET", "/stock-cost-variances").then(setData).catch((e) => setError(explain(e)));
  }, []);
  return (
    <div className="card">
      <div className="section-head">
        <h3>Cost variances</h3>
        {data && <span className="muted">Total variance: {data.total_variance}</span>}
      </div>
      <p className="muted">Stock received while the store was negative. Settled units are covered at the average cost of the shortfall; the difference to purchase cost is shown here.</p>
      {error && <p className="error">{error}</p>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && data.rows.length === 0 && <p className="muted">No cost variances.</p>}
      {data && data.rows.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr><th>Date</th><th>Plant</th><th>Store</th><th>Item</th><th>Receipt</th><th className="num">Settled qty</th><th className="num">Cover value</th><th className="num">Purchase value</th><th className="num">Variance</th></tr>
            </thead>
            <tbody>
              {data.rows.map((r) => (
                <tr key={r.variance_id}>
                  <td>{r.receipt_date}</td><td>{r.plant_code}</td><td>{r.warehouse_code}</td><td>{r.item_code}</td><td>{r.receipt_movement}</td>
                  <td className="num">{r.settled_qty}</td><td className="num">{r.cover_value}</td><td className="num">{r.purchase_value}</td><td className="num">{r.variance_amount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
