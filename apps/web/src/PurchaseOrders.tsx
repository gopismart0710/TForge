// Purchase orders: draft, submit, approve (by a different person with the matrix right), send back, cancel.
// The server enforces every rule; the screen shows the next step and the buttons that apply.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, money, newKey, type Item, type Supplier } from "./api";
import { Modal } from "./Modal";

interface Plant { plant_id: string; code: string; name: string }
interface Uom { uom_id: string; code: string }
interface PoRow { purchase_order_id: string; doc_number: string; doc_date: string; status: string; total_value: string; supplier_code: string; next_step: string }
interface PoReceipt { goods_receipt_id: string; doc_number: string; doc_date: string; total_value: string }
interface PoLine { line_no: number; item_id: string; uom_id: string; qty: string; rate: string; line_value: string; received_qty: string }
interface PoDetail extends PoRow { supplier_id: string; plant_id: string; last_note: string | null; lines: PoLine[]; receipts: PoReceipt[] }
interface Draft { item_id: string; uom_id: string; qty: string; rate: string }

const QTY = /^\d+(\.\d{1,3})?$/;
const RATE = /^\d+(\.\d{1,4})?$/;
const blank = (uom: string): Draft => ({ item_id: "", uom_id: uom, qty: "", rate: "" });

export function PurchaseOrders() {
  const [rows, setRows] = useState<PoRow[]>([]);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [uoms, setUoms] = useState<Uom[]>([]);
  const [plants, setPlants] = useState<Plant[]>([]);
  const [detail, setDetail] = useState<PoDetail | null>(null);
  const [newOpen, setNewOpen] = useState(false);
  const [supplier, setSupplier] = useState("");
  const [plant, setPlant] = useState("");
  const [docDate, setDocDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [lines, setLines] = useState<Draft[]>([]);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);

  async function load() {
    try {
      setRows(await api<PoRow[]>("GET", "/purchase-orders"));
    } catch (err) { setError(explain(err)); }
  }

  useEffect(() => {
    Promise.all([
      api<Supplier[]>("GET", "/suppliers"),
      api<Item[]>("GET", "/items"),
      api<Uom[]>("GET", "/uoms"),
      api<Plant[]>("GET", "/lookups/plants"),
    ])
      .then(([s, i, u, p]) => {
        setSuppliers(s); setItems(i); setUoms(u); setPlants(p);
        setPlant(p[0]?.plant_id ?? "");
        setLines([blank(u[0]?.uom_id ?? "")]);
      })
      .catch((err) => setError(explain(err)));
    void load();
  }, []);

  async function open(id: string) {
    setError(null); setMessage(null); setNote("");
    try {
      setDetail(await api<PoDetail>("GET", `/purchase-orders/${id}`));
    } catch (err) { setError(explain(err)); }
  }

  async function act(path: string, body?: unknown, okText?: string) {
    if (!detail) return;
    setError(null); setMessage(null); setBusy(true);
    try {
      const d = await api<PoDetail>("POST", `/purchase-orders/${detail.purchase_order_id}/${path}`, body ?? {}, { idempotencyKey: newKey() });
      setDetail(d);
      setMessage(okText ?? "Done.");
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    for (const [i, l] of lines.entries()) {
      if (!l.item_id) { setError(`Line ${i + 1}: choose an item.`); return; }
      if (!QTY.test(l.qty) || Number(l.qty) <= 0) { setError(`Line ${i + 1}: quantity must be a positive number with up to 3 decimals.`); return; }
      if (!RATE.test(l.rate)) { setError(`Line ${i + 1}: rate must be a number with up to 4 decimals.`); return; }
    }
    setError(null); setMessage(null); setBusy(true);
    key.current ??= newKey();
    try {
      const r = await api<{ purchase_order_id: string; doc_number: string }>("POST", "/purchase-orders",
        { supplier_id: supplier, plant_id: plant, doc_date: docDate, lines }, { idempotencyKey: key.current });
      key.current = null;
      setNewOpen(false);
      setLines([blank(uoms[0]?.uom_id ?? "")]);
      setSupplier("");
      setMessage(`Purchase order ${r.doc_number} saved as a draft.`);
      await load();
      await open(r.purchase_order_id);
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  const itemCode = (id: string) => items.find((i) => i.item_id === id)?.code ?? id;
  const uomCode = (id: string) => uoms.find((u) => u.uom_id === id)?.code ?? "";

  return (
    <section>
      <div className="row">
        <h2>Purchase orders</h2>
        <button onClick={() => setNewOpen(true)}>New purchase order</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="ok" role="status">{message}</p>}

      {rows.length === 0 ? <p className="muted">No purchase orders yet.</p> : (
        <table>
          <thead><tr><th>Number</th><th>Date</th><th>Supplier</th><th className="num">Value</th><th>Status</th><th>Next step</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.purchase_order_id} className="clickable" onClick={() => void open(r.purchase_order_id)}>
                <td>{r.doc_number}</td>
                <td>{new Date(r.doc_date).toLocaleDateString("en-IN")}</td>
                <td>{r.supplier_code}</td>
                <td className="num">{money(r.total_value)}</td>
                <td>{r.status}</td>
                <td className="muted">{r.next_step}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {detail && (
        <div className="card">
          <h3>{detail.doc_number} · {detail.status}</h3>
          <p className="muted">{detail.next_step}</p>
          {detail.last_note && <p className="warn">Sent back: {detail.last_note}</p>}
          <table>
            <thead><tr><th>Item</th><th>Unit</th><th className="num">Qty</th><th className="num">Received</th><th className="num">Open</th><th className="num">Rate</th><th className="num">Value</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.line_no}>
                  <td>{itemCode(l.item_id)}</td><td>{uomCode(l.uom_id)}</td>
                  <td className="num">{l.qty}</td><td className="num">{l.received_qty}</td><td className="num">{(Number(l.qty) - Number(l.received_qty)).toFixed(3)}</td>
                  <td className="num">{money(l.rate)}</td><td className="num">{money(l.line_value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {detail.receipts.length > 0 && (
            <p className="muted">Received on: {detail.receipts.map((r) => `${r.doc_number} (${new Date(r.doc_date).toLocaleDateString("en-IN")})`).join(", ")}</p>
          )}
          <div className="row">
            {detail.status === "DRAFT" && <button disabled={busy} onClick={() => void act("submit", undefined, "Submitted for approval.")}>Submit for approval</button>}
            {detail.status === "SUBMITTED" && <button disabled={busy} onClick={() => void act("approve", undefined, "Approved.")}>Approve</button>}
            {detail.status === "SUBMITTED" && (
              <>
                <input placeholder="Reason for sending back" value={note} onChange={(e) => setNote(e.target.value)} />
                <button className="secondary" disabled={busy || note.trim() === ""} onClick={() => void act("send-back", { note }, "Sent back to the creator.")}>Send back</button>
              </>
            )}
            {(detail.status === "DRAFT" || detail.status === "SUBMITTED") && (
              <button className="secondary" disabled={busy} onClick={() => void act("cancel", undefined, "Cancelled.")}>Cancel order</button>
            )}
          </div>
        </div>
      )}

      {newOpen && (
        <Modal title="New purchase order" onClose={() => setNewOpen(false)}>
          <form className="grid" onSubmit={create}>
            <label>Supplier
              <select value={supplier} onChange={(e) => setSupplier(e.target.value)} required>
                <option value="">Choose a supplier</option>
                {suppliers.map((s) => <option key={s.supplier_id} value={s.supplier_id}>{s.code} – {s.name}</option>)}
              </select>
            </label>
            <label>Plant
              <select value={plant} onChange={(e) => setPlant(e.target.value)} required>
                {plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
              </select>
            </label>
            <label>Order date
              <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} required />
            </label>
            <div className="full">
              {lines.map((l, i) => (
                <div key={i} className="row">
                  <select value={l.item_id} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, item_id: e.target.value } : x))} required>
                    <option value="">Item</option>
                    {items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
                  </select>
                  <select value={l.uom_id} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, uom_id: e.target.value } : x))}>
                    {uoms.map((u) => <option key={u.uom_id} value={u.uom_id}>{u.code}</option>)}
                  </select>
                  <input placeholder="Qty" value={l.qty} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, qty: e.target.value } : x))} />
                  <input placeholder="Rate" value={l.rate} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, rate: e.target.value } : x))} />
                </div>
              ))}
              <button type="button" className="secondary" onClick={() => setLines([...lines, blank(uoms[0]?.uom_id ?? "")])}>Add line</button>
            </div>
            {error && <p className="error full" role="alert">{error}</p>}
            <div className="full actions"><button type="submit" disabled={busy || !supplier}>Save as draft</button></div>
          </form>
        </Modal>
      )}
    </section>
  );
}
