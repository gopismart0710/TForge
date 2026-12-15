// Stock adjustments and stock transfers (Stage 5A). Adjustments are approved and posted in one step;
// transfers go DRAFT -> APPROVED -> IN_TRANSIT (dispatch) -> RECEIVED.
import { useEffect, useState, type FormEvent } from "react";
import { api, explain, newKey, type Item, type Warehouse } from "./api";
import { Modal } from "./Modal";

interface PlantOpt { plant_id: string; code: string; name: string }
interface Fy { fy_id: string; code: string }
interface AdjRow { adjustment_id: string; doc_number: string; doc_date: string; status: string; plant_code: string; line_count: number }
interface AdjLine { line_no: number; warehouse_code: string; item_code: string; description: string; qty: string; unit_cost: string | null; reason_code: string }
interface AdjDetail { adjustment_id: string; doc_number: string; doc_date: string; status: string; remarks: string | null; approved_by: string | null; approved_at: string | null; lines: AdjLine[] }
interface TrRow { transfer_id: string; doc_number: string; doc_date: string; status: string; from_code: string; to_code: string; line_count: number }
interface TrLine { line_no: number; item_code: string; description: string; qty: string; dispatched_value: string | null }
interface TrDetail { transfer_id: string; doc_number: string; doc_date: string; status: string; from_warehouse_id: string; from_code: string; to_code: string; remarks: string | null; lines: TrLine[] }

const REASONS = ["FOUND", "COUNT", "DAMAGED", "EXPIRED", "LOST", "OTHER"];
const QTY_SIGNED = /^-?\d+(\.\d{1,3})?$/;
const QTY = /^\d+(\.\d{1,3})?$/;
const today = () => new Date().toISOString().slice(0, 10);

export function StockMoves() {
  const [tab, setTab] = useState<"adj" | "tr">("adj");
  return (
    <section>
      <div className="page-head">
        <h2>Stock adjustments and transfers</h2>
        <p className="muted">Corrections to stock with a reason, and moves between stores or plants.</p>
      </div>
      <div className="tabs-row" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "adj"} className={tab === "adj" ? "tab active" : "tab"} onClick={() => setTab("adj")}>Stock adjustments</button>
        <button type="button" role="tab" aria-selected={tab === "tr"} className={tab === "tr" ? "tab active" : "tab"} onClick={() => setTab("tr")}>Stock transfers</button>
      </div>
      {tab === "adj" ? <Adjustments /> : <Transfers />}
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
      await api("POST", `/stock-adjustments/${id}/approve`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: "Approved and posted to stock." });
      setDetail(await api<AdjDetail>("GET", `/stock-adjustments/${id}`));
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
  const { years, stores, items } = useLookups();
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
      await api("POST", `/stock-transfers/${id}/${action}`, undefined, { idempotencyKey: newKey() });
      setMessage({ kind: "ok", text: action === "approve" ? "Transfer approved." : action === "dispatch" ? "Goods dispatched; they are in transit." : "Goods received into the receiving store." });
      setDetail(await api<TrDetail>("GET", `/stock-transfers/${id}`));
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
            <label>From store
              <select value={head.from} required onChange={(e) => setHead({ ...head, from: e.target.value })}>
                <option value="">-</option>{stores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
              </select></label>
            <label>To store
              <select value={head.to} required onChange={(e) => setHead({ ...head, to: e.target.value })}>
                <option value="">-</option>{stores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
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
