// Sales screens (Stage 2B and 2C): orders with approval, short-close and invoice preview; customer receipts;
// and the outstanding position per customer. The server enforces every rule; the screens show the result.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api, explain, money, newKey, type Item } from "./api";
import { Modal } from "./Modal";

interface Customer { customer_id: string; code: string; name: string; credit_limit: string }
interface Plant { plant_id: string; code: string; name: string }
interface Uom { uom_id: string; code: string }
interface Fy { fy_id: string; code: string; start_date: string; end_date: string }

const QTY = /^\d+(\.\d{1,3})?$/;
const RATE = /^\d+(\.\d{1,4})?$/;
const PCT = /^\d{1,3}(\.\d{1,2})?$/;
const AMOUNT = /^\d{1,14}(\.\d{1,2})?$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** The financial year that covers a date, so the year and the document number always agree. */
function fyFor(date: string, years: Fy[]): Fy | undefined {
  return years.find((y) => date >= y.start_date.slice(0, 10) && date <= y.end_date.slice(0, 10));
}

interface Lookups { customers: Customer[]; plants: Plant[]; uoms: Uom[]; items: Item[]; years: Fy[] }

function useLookups(): Lookups | null {
  const [data, setData] = useState<Lookups | null>(null);
  useEffect(() => {
    Promise.all([
      api<Customer[]>("GET", "/customers"),
      api<Plant[]>("GET", "/lookups/plants"),
      api<Uom[]>("GET", "/uoms"),
      api<Item[]>("GET", "/items/finished"),
      api<Fy[]>("GET", "/financial-years"),
    ])
      .then(([customers, plants, uoms, items, years]) => setData({ customers, plants, uoms, items, years }))
      .catch(() => setData(null));
  }, []);
  return data;
}

// ---------- Sales orders, with approval, short-close and invoice preview ----------

interface OrderRow { sales_order_id: string; doc_number: string; doc_date: string; status: string; total_value: string; customer_code: string }
interface OrderLine { sales_order_line_id: string; line_no: number; item_code: string; ordered_qty: string; dispatched_qty: string; invoiced_qty: string; rate: string; discount_pct: string; tax_rate_pct: string; line_value: string }
interface OrderDetail {
  sales_order_id: string; doc_number: string; doc_date: string; status: string; total_value: string;
  customer_code: string; customer_name: string; customer_po_no: string | null; delivery_state_code: string; plant_id: string;
  short_close_reason: string | null; next_step: string; lines: OrderLine[]; order_type: string;
}
interface Store { warehouse_id: string; code: string; name: string; kind: string; plant_id: string }

/** Finished-goods stores that the stock can leave from. */
function useFinishedStores(): Store[] {
  const [stores, setStores] = useState<Store[]>([]);
  useEffect(() => {
    api<Store[]>("GET", "/warehouses")
      .then((ws) => setStores(ws.filter((w) => w.kind === "FINISHED")))
      .catch(() => setStores([]));
  }, []);
  return stores;
}

interface Preview {
  place_of_supply: string; supply_type: string; taxable_value: string; cgst: string; sgst: string; igst: string;
  tax_value: string; rounding_off: string; net_value: string; rounding_mode: string;
  lines: { line_no: number; item_code: string; hsn_code: string | null; qty: string; rate: string; taxable_value: string; cgst: string; sgst: string; igst: string; line_total: string }[];
}
interface OrderDraft { item_id: string; uom_id: string; qty: string; rate: string; discount_pct: string; tax_rate_pct: string }
const blankOrderLine = (uom: string): OrderDraft => ({ item_id: "", uom_id: uom, qty: "", rate: "", discount_pct: "0", tax_rate_pct: "18" });

interface ScheduleSlot { schedule_id: string; seq_no: number; due_date: string; qty: string; raised_qty: string }

/** Delivery schedule for one order line: dated slots that add up to the line quantity. Locked once production is raised. */
function ReleaseEditor({ lineId, itemCode, releasedQty }: { lineId: string; itemCode: string; releasedQty: string }) {
  const [qty, setQty] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);

  async function release(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) { setError("Release quantity must be a positive number with up to 3 decimals."); return; }
    setError(null); setNote(null); setBusy(true);
    key.current ??= newKey();
    try {
      const r = await api<{ ordered_qty: string }>("POST", `/sales-order-lines/${lineId}/releases`, { qty }, { idempotencyKey: key.current });
      setNote(`Released ${qty}. Ordered quantity is now ${r.ordered_qty}.`);
      setQty(""); key.current = null;
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card">
      <h3>Release quantity · {itemCode}</h3>
      <p className="muted">Quantity released so far: {releasedQty}. Released quantity goes to the planning queue like any other order line.</p>
      <form onSubmit={release} className="row">
        <input placeholder="Quantity to release" value={qty} onChange={(e) => setQty(e.target.value)} />
        <button disabled={busy}>{busy ? "Releasing…" : "Release"}</button>
      </form>
      {error && <p className="error">{error}</p>}
      {note && <p className="ok">{note}</p>}
    </div>
  );
}

function ScheduleEditor({ lineId, itemCode, orderedQty, editable }: { lineId: string; itemCode: string; orderedQty: string; editable: boolean }) {
  const [slots, setSlots] = useState<ScheduleSlot[] | null>(null);
  const [open, setOpen] = useState(orderedQty);
  const [rows, setRows] = useState<{ due: string; qty: string }[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const load = () =>
    api<{ slots: ScheduleSlot[]; open_qty: string }>("GET", `/sales-order-lines/${lineId}/schedule`)
      .then((r) => { setSlots(r.slots); setOpen(r.open_qty); setRows(r.slots.map((x) => ({ due: x.due_date, qty: x.qty }))); })
      .catch((e) => setError(explain(e)));
  useEffect(() => { load(); }, [lineId]);
  if (!slots) return error ? <p className="error" role="alert">{error}</p> : <p>Loading schedule…</p>;
  const locked = !editable || slots.some((x) => Number(x.raised_qty) > 0);
  const total = rows.reduce((a, r) => a + (QTY.test(r.qty) ? Number(r.qty) : 0), 0);
  const matches = Number(total.toFixed(3)) === Number(open);
  async function save() {
    setError(null); setNote(null);
    if (rows.some((r) => !r.due || !QTY.test(r.qty) || Number(r.qty) <= 0)) { setError("Every slot needs a date and a quantity above zero."); return; }
    setBusy(true);
    try {
      const r = await api<{ total: string }>("PUT", `/sales-order-lines/${lineId}/schedule`, { slots: rows.map((x) => ({ due_date: x.due, qty: x.qty })) }, { idempotencyKey: newKey() });
      setNote(`Schedule saved: ${r.total} in ${rows.length} slots.`);
      load();
    } catch (e) { setError(explain(e)); } finally { setBusy(false); }
  }
  return (
    <div className="card">
      <h3>Delivery schedule · {itemCode}</h3>
      <p className="muted">Slots must add up to {open}. Currently {total.toFixed(3)}.{!editable ? " The schedule can be set once the order is approved." : slots.some((x) => Number(x.raised_qty) > 0) ? " Production has been raised against this schedule, so it is locked." : ""}</p>
      {!editable && rows.length === 0 && <p className="muted">No delivery slots yet.</p>}
      {error && <p className="error" role="alert">{error}</p>}
      {note && <p className="muted">{note}</p>}
      <table>
        <thead><tr><th>Delivery date</th><th className="num">Quantity</th><th className="num">Production raised</th><th></th></tr></thead>
        <tbody>
          {rows.map((r, i) => (
            <tr key={i}>
              <td><input type="date" value={r.due} disabled={locked} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, due: e.target.value } : x)))} /></td>
              <td className="num"><input size={8} inputMode="decimal" value={r.qty} disabled={locked} onChange={(e) => setRows(rows.map((x, j) => (j === i ? { ...x, qty: e.target.value } : x)))} /></td>
              <td className="num">{slots[i]?.raised_qty ?? "0"}</td>
              <td>{!locked && <button type="button" className="link" onClick={() => setRows(rows.filter((_, j) => j !== i))}>Remove</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {!locked && (
        <div className="row">
          <button type="button" className="secondary" onClick={() => setRows([...rows, { due: "", qty: "" }])}>Add slot</button>
          <button type="button" onClick={save} disabled={busy || !matches || rows.length === 0}>Save schedule</button>
        </div>
      )}
    </div>
  );
}

export function SalesOrders() {
  const lookups = useLookups();
  const [rows, setRows] = useState<OrderRow[]>([]);
  const [detail, setDetail] = useState<OrderDetail | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [overrideOffer, setOverrideOffer] = useState(false);
  const [reason, setReason] = useState("");
  const [newOpen, setNewOpen] = useState(false);
  const [customer, setCustomer] = useState("");
  const [plant, setPlant] = useState("");
  const [docDate, setDocDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [custPo, setCustPo] = useState("");
  const [orderType, setOrderType] = useState<"REGULAR" | "BLANKET">("REGULAR");
  const [lines, setLines] = useState<OrderDraft[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);
  const stores = useFinishedStores();
  const [dStore, setDStore] = useState("");
  const [dDate, setDDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [dQty, setDQty] = useState<Record<string, string>>({});

  async function load() {
    try { setRows(await api<OrderRow[]>("GET", "/sales-orders")); } catch (err) { setError(explain(err)); }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!lookups) return;
    setPlant((p) => p || lookups.plants[0]?.plant_id || "");
    setLines((l) => (l.length ? l : [blankOrderLine(lookups.uoms[0]?.uom_id ?? "")]));
  }, [lookups]);

  async function open(id: string) {
    setError(null); setMessage(null); setPreview(null); setOverrideOffer(false); setReason(""); setDQty({});
    try { setDetail(await api<OrderDetail>("GET", `/sales-orders/${id}`)); } catch (err) { setError(explain(err)); }
  }

  /** Dispatch posts the challan, the stock issue and the invoice in one step. Only the lines with a quantity are sent. */
  async function dispatchNow() {
    if (!detail) return;
    const picks = detail.lines
      .filter((l) => (dQty[l.sales_order_line_id] ?? "").trim() !== "")
      .map((l) => ({ sales_order_line_id: l.sales_order_line_id, qty: (dQty[l.sales_order_line_id] ?? "").trim() }));
    if (!dStore) { setError("Choose the finished store to dispatch from."); return; }
    if (picks.length === 0) { setError("Enter a quantity on at least one line."); return; }
    if (picks.some((p) => !QTY.test(p.qty) || Number(p.qty) <= 0)) { setError("Quantities must be positive numbers with up to 3 decimals."); return; }
    setError(null); setMessage(null); setBusy(true);
    try {
      const r = await api<{ challan_number: string; invoice_number: string; net_value: string; order_status: string }>(
        "POST", `/sales-orders/${detail.sales_order_id}/dispatch`,
        { warehouse_id: dStore, doc_date: dDate, lines: picks }, { idempotencyKey: newKey() });
      setMessage(`Challan ${r.challan_number} posted. Invoice ${r.invoice_number} for ${money(r.net_value)} is posted.`);
      await open(detail.sales_order_id);
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function showPreview() {
    if (!detail) return;
    setError(null);
    try { setPreview(await api<Preview>("GET", `/sales-orders/${detail.sales_order_id}/invoice-preview`)); } catch (err) { setError(explain(err)); }
  }

  async function approve(override: boolean) {
    if (!detail) return;
    setError(null); setMessage(null); setBusy(true);
    try {
      await api("POST", `/sales-orders/${detail.sales_order_id}/approve`, { override }, { idempotencyKey: newKey() });
      setMessage(override ? "Approved with the credit limit overridden." : "Approved.");
      setOverrideOffer(false);
      await open(detail.sales_order_id);
      await load();
    } catch (err) {
      if (err instanceof ApiError && err.code === "CREDIT_LIMIT_EXCEEDED") setOverrideOffer(true);
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function shortClose() {
    if (!detail) return;
    setError(null); setMessage(null); setBusy(true);
    try {
      await api("POST", `/sales-orders/${detail.sales_order_id}/short-close`, { reason }, { idempotencyKey: newKey() });
      setMessage("Order short-closed. The reason is kept on the order.");
      await open(detail.sales_order_id);
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function create(e: FormEvent) {
    e.preventDefault();
    if (!lookups) return;
    if (!DATE.test(docDate)) { setError("Order date must be a date."); return; }
    if (!fyFor(docDate, lookups.years)) { setError(`No financial year covers ${docDate}. Add one in Masters.`); return; }
    for (const [i, l] of lines.entries()) {
      if (!l.item_id) { setError(`Line ${i + 1}: choose an item.`); return; }
      if (orderType === "BLANKET") {
        if (l.qty.trim() !== "") { setError(`Line ${i + 1}: a blanket line has no quantity yet; release quantity after approval.`); return; }
      } else if (!QTY.test(l.qty) || Number(l.qty) <= 0) { setError(`Line ${i + 1}: quantity must be a positive number with up to 3 decimals.`); return; }
      if (!RATE.test(l.rate)) { setError(`Line ${i + 1}: rate must be a number with up to 4 decimals.`); return; }
      if (!PCT.test(l.discount_pct) || !PCT.test(l.tax_rate_pct)) { setError(`Line ${i + 1}: discount and tax must be percentages.`); return; }
    }
    setError(null); setMessage(null); setBusy(true);
    key.current ??= newKey();
    try {
      const fy = fyFor(docDate, lookups.years)!;
      const r = await api<{ sales_order_id: string; doc_number: string }>("POST", "/sales-orders", {
        customer_id: customer, plant_id: plant, fy_id: fy.fy_id, doc_date: docDate, order_type: orderType,
        customer_po_no: custPo.trim() || undefined, lines,
      }, { idempotencyKey: key.current });
      key.current = null;
      setNewOpen(false);
      setCustomer(""); setCustPo(""); setLines([blankOrderLine(lookups.uoms[0]?.uom_id ?? "")]);
      setMessage(`Sales order ${r.doc_number} saved as a draft.`);
      await load();
      await open(r.sales_order_id);
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  const setLine = (i: number, patch: Partial<OrderDraft>) => setLines(lines.map((x, j) => (j === i ? { ...x, ...patch } : x)));

  return (
    <section>
      <div className="row">
        <h2>Sales orders</h2>
        <button onClick={() => setNewOpen(true)} disabled={!lookups}>New sales order</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="ok" role="status">{message}</p>}

      {rows.length === 0 ? <p className="muted">No sales orders yet.</p> : (
        <table>
          <thead><tr><th>Number</th><th>Date</th><th>Customer</th><th className="num">Total</th><th>Status</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.sales_order_id} className="clickable" onClick={() => void open(r.sales_order_id)}>
                <td>{r.doc_number}</td>
                <td>{new Date(r.doc_date).toLocaleDateString("en-IN")}</td>
                <td>{r.customer_code}</td>
                <td className="num">{money(r.total_value)}</td>
                <td>{r.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {detail && (
        <div className="card">
          <h3>{detail.doc_number} · {detail.status}</h3>
          <p className="muted">{detail.customer_code} – {detail.customer_name}{detail.customer_po_no ? ` · Customer PO ${detail.customer_po_no}` : ""}</p>
          <p className="muted">{detail.next_step}</p>
          {detail.short_close_reason && <p className="warn">Short-closed: {detail.short_close_reason}</p>}
          <table>
            <thead><tr><th>Item</th><th className="num">Ordered</th><th className="num">Dispatched</th><th className="num">Invoiced</th><th className="num">Rate</th><th className="num">Disc %</th><th className="num">GST %</th><th className="num">Value</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.line_no}>
                  <td>{l.item_code}</td><td className="num">{l.ordered_qty}</td><td className="num">{l.dispatched_qty}</td><td className="num">{l.invoiced_qty}</td>
                  <td className="num">{money(l.rate)}</td><td className="num">{l.discount_pct}</td><td className="num">{l.tax_rate_pct}</td><td className="num">{money(l.line_value)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="num"><strong>Order total (with GST): {money(detail.total_value)}</strong></p>

          {detail.order_type !== "BLANKET" && detail.status !== "CANCELLED" && detail.lines.map((l) => (
            <ScheduleEditor key={l.sales_order_line_id} lineId={l.sales_order_line_id} itemCode={l.item_code} orderedQty={l.ordered_qty}
              editable={detail.status === "APPROVED" || detail.status === "PARTIALLY_COMPLETED"} />
          ))}

          {detail.order_type === "BLANKET" && (detail.status === "APPROVED" || detail.status === "PARTIALLY_COMPLETED") && detail.lines.map((l) => (
            <ReleaseEditor key={l.sales_order_line_id} lineId={l.sales_order_line_id} itemCode={l.item_code} releasedQty={l.ordered_qty} />
          ))}

          {(detail.status === "APPROVED" || detail.status === "PARTIALLY_COMPLETED") && (
            <div className="card">
              <h3>Dispatch</h3>
              <p className="muted">Stock leaves the store, and the challan and invoice are posted together.</p>
              <div className="grid">
                <label>Finished store
                  <select value={dStore} onChange={(e) => setDStore(e.target.value)}>
                    <option value="">Choose a store</option>
                    {stores.filter((w) => w.plant_id === detail.plant_id).map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
                  </select>
                </label>
                <label>Dispatch date
                  <input type="date" value={dDate} onChange={(e) => setDDate(e.target.value)} />
                </label>
              </div>
              <table>
                <thead><tr><th>Item</th><th className="num">Open on order</th><th className="num">Dispatch now</th></tr></thead>
                <tbody>
                  {detail.lines.map((l) => {
                    const open = (Number(l.ordered_qty) - Number(l.dispatched_qty)).toFixed(3);
                    return (
                      <tr key={l.sales_order_line_id}>
                        <td>{l.item_code}</td>
                        <td className="num">{open}</td>
                        <td className="num">
                          <input
                            placeholder="0"
                            disabled={Number(open) <= 0}
                            value={dQty[l.sales_order_line_id] ?? ""}
                            onChange={(e) => setDQty({ ...dQty, [l.sales_order_line_id]: e.target.value })}
                          />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="row">
                <button disabled={busy} onClick={() => void dispatchNow()}>Dispatch and post invoice</button>
              </div>
            </div>
          )}

          <div className="row">
            {detail.status === "DRAFT" && <button disabled={busy} onClick={() => void approve(false)}>Approve</button>}
            {overrideOffer && <button className="secondary" disabled={busy} onClick={() => void approve(true)}>Approve with credit limit override</button>}
            <button className="secondary" onClick={() => void showPreview()}>Invoice preview</button>
          </div>

          {(detail.status === "APPROVED" || detail.status === "PARTIALLY_COMPLETED") && (
            <div className="row">
              <input placeholder="Reason for short-closing" value={reason} onChange={(e) => setReason(e.target.value)} />
              <button className="secondary" disabled={busy || reason.trim().length < 3} onClick={() => void shortClose()}>Short-close order</button>
            </div>
          )}

          {preview && (
            <div className="card">
              <h3>Invoice preview (not posted)</h3>
              <p className="muted">Place of supply: state {preview.place_of_supply} · {preview.supply_type === "INTRA_STATE" ? "CGST and SGST" : "IGST"} · rounding {preview.rounding_mode}</p>
              <table>
                <thead><tr><th>Item</th><th>HSN</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">IGST</th><th className="num">Total</th></tr></thead>
                <tbody>
                  {preview.lines.map((l) => (
                    <tr key={l.line_no}>
                      <td>{l.item_code}</td><td>{l.hsn_code ?? ""}</td><td className="num">{l.qty}</td><td className="num">{money(l.rate)}</td>
                      <td className="num">{money(l.taxable_value)}</td><td className="num">{money(l.cgst)}</td><td className="num">{money(l.sgst)}</td>
                      <td className="num">{money(l.igst)}</td><td className="num">{money(l.line_total)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
              <p className="num">Taxable {money(preview.taxable_value)} · CGST {money(preview.cgst)} · SGST {money(preview.sgst)} · IGST {money(preview.igst)}</p>
              <p className="num">Rounding {money(preview.rounding_off)} · <strong>Net {money(preview.net_value)}</strong></p>
              <p className="muted">The invoice posts when the goods are dispatched (Stage 3).</p>
            </div>
          )}
        </div>
      )}

      {newOpen && lookups && (
        <Modal title="New sales order" onClose={() => setNewOpen(false)}>
          <form className="grid" onSubmit={create}>
            <label>Customer
              <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
                <option value="">Choose a customer</option>
                {lookups.customers.map((c) => <option key={c.customer_id} value={c.customer_id}>{c.code} – {c.name}</option>)}
              </select>
            </label>
            <label>Plant
              <select value={plant} onChange={(e) => setPlant(e.target.value)} required>
                {lookups.plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
              </select>
            </label>
            <label>Order date
              <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} required />
              <small className="muted">Financial year: {fyFor(docDate, lookups.years)?.code ?? "none covers this date"}</small>
            </label>
            <label>Customer PO number (optional)
              <input value={custPo} onChange={(e) => setCustPo(e.target.value)} />
            </label>
            <label>Order type
              <select value={orderType} onChange={(e) => setOrderType(e.target.value as "REGULAR" | "BLANKET")}>
                <option value="REGULAR">Regular (fixed quantity)</option>
                <option value="BLANKET">Blanket (confirmed rate, quantity released later)</option>
              </select>
              <small className="muted">{orderType === "BLANKET" ? "Enter the rate now. Quantity is released from the order when needed." : "The quantity is fixed on the order."}</small>
            </label>
            <div className="full">
              <div className="row row-head"><span>Item</span><span>Qty</span><span>Rate</span><span>Disc %</span><span>GST %</span></div>
              {lines.map((l, i) => (
                <div key={i} className="row">
                  <select value={l.item_id} onChange={(e) => setLine(i, { item_id: e.target.value })} required>
                    <option value="">Item</option>
                    {lookups.items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
                  </select>
                  <input placeholder={orderType === "BLANKET" ? "Released later" : "Qty"} value={orderType === "BLANKET" ? "" : l.qty} disabled={orderType === "BLANKET"} onChange={(e) => setLine(i, { qty: e.target.value })} />
                  <input placeholder="Rate" value={l.rate} onChange={(e) => setLine(i, { rate: e.target.value })} />
                  <input placeholder="Disc %" value={l.discount_pct} onChange={(e) => setLine(i, { discount_pct: e.target.value })} />
                  <input placeholder="GST %" value={l.tax_rate_pct} onChange={(e) => setLine(i, { tax_rate_pct: e.target.value })} />
                </div>
              ))}
              <button type="button" className="secondary" onClick={() => setLines([...lines, blankOrderLine(lookups.uoms[0]?.uom_id ?? "")])}>Add line</button>
            </div>
            {error && <p className="error full" role="alert">{error}</p>}
            <div className="full actions"><button type="submit" disabled={busy || !customer}>Save as draft</button></div>
          </form>
        </Modal>
      )}
    </section>
  );
}

// ---------- Customer receipts ----------

interface ReceiptRow { sales_receipt_id: string; doc_number: string; doc_date: string; amount: string; customer_code: string; customer_name: string }

export function Receipts() {
  const lookups = useLookups();
  const [rows, setRows] = useState<ReceiptRow[]>([]);
  const [newOpen, setNewOpen] = useState(false);
  const [customer, setCustomer] = useState("");
  const [plant, setPlant] = useState("");
  const [docDate, setDocDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [amount, setAmount] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);

  async function load() {
    try { setRows(await api<ReceiptRow[]>("GET", "/sales-receipts")); } catch (err) { setError(explain(err)); }
  }
  useEffect(() => { void load(); }, []);
  useEffect(() => { if (lookups) setPlant((p) => p || lookups.plants[0]?.plant_id || ""); }, [lookups]);

  async function record(e: FormEvent) {
    e.preventDefault();
    if (!lookups) return;
    if (!DATE.test(docDate)) { setError("Receipt date must be a date."); return; }
    if (!fyFor(docDate, lookups.years)) { setError(`No financial year covers ${docDate}. Add one in Masters.`); return; }
    if (!AMOUNT.test(amount) || Number(amount) <= 0) { setError("Amount must be a positive amount with up to two decimals."); return; }
    setError(null); setMessage(null); setBusy(true);
    key.current ??= newKey();
    try {
      const fy = fyFor(docDate, lookups.years)!;
      const r = await api<{ doc_number: string }>("POST", "/sales-receipts",
        { customer_id: customer, plant_id: plant, fy_id: fy.fy_id, doc_date: docDate, amount }, { idempotencyKey: key.current });
      key.current = null;
      setNewOpen(false); setCustomer(""); setAmount("");
      setMessage(`Receipt ${r.doc_number} recorded.`);
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <div className="row">
        <h2>Customer receipts</h2>
        <button onClick={() => setNewOpen(true)} disabled={!lookups}>New receipt</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="ok" role="status">{message}</p>}
      {rows.length === 0 ? <p className="muted">No receipts yet.</p> : (
        <table>
          <thead><tr><th>Number</th><th>Date</th><th>Customer</th><th className="num">Amount</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.sales_receipt_id}>
                <td>{r.doc_number}</td>
                <td>{new Date(r.doc_date).toLocaleDateString("en-IN")}</td>
                <td>{r.customer_code} – {r.customer_name}</td>
                <td className="num">{money(r.amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {newOpen && lookups && (
        <Modal title="New customer receipt" onClose={() => setNewOpen(false)}>
          <form className="grid" onSubmit={record}>
            <label>Customer
              <select value={customer} onChange={(e) => setCustomer(e.target.value)} required>
                <option value="">Choose a customer</option>
                {lookups.customers.map((c) => <option key={c.customer_id} value={c.customer_id}>{c.code} – {c.name}</option>)}
              </select>
            </label>
            <label>Plant
              <select value={plant} onChange={(e) => setPlant(e.target.value)} required>
                {lookups.plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
              </select>
            </label>
            <label>Receipt date
              <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} required />
              <small className="muted">Financial year: {fyFor(docDate, lookups.years)?.code ?? "none covers this date"}</small>
            </label>
            <label>Amount
              <input value={amount} onChange={(e) => setAmount(e.target.value)} placeholder="0.00" />
            </label>
            <small className="full muted">Receipts are recorded against the customer. They are matched to invoices when invoices post (Stage 3).</small>
            {error && <p className="error full" role="alert">{error}</p>}
            <div className="full actions"><button type="submit" disabled={busy || !customer}>Record receipt</button></div>
          </form>
        </Modal>
      )}
    </section>
  );
}

// ---------- Outstanding per customer ----------

interface OutstandingRow { customer_id: string; code: string; name: string; credit_limit: string; invoiced: string; received: string; balance: string; is_advance: boolean }

export function Outstanding() {
  const [rows, setRows] = useState<OutstandingRow[]>([]);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<OutstandingRow[]>("GET", "/customers/outstanding")
      .then(setRows)
      .catch((err) => setError(explain(err)));
  }, []);

  return (
    <section>
      <h2>Customer outstanding</h2>
      {error && <p className="error" role="alert">{error}</p>}
      <p className="muted">Balance is posted invoices less receipts. A negative balance is an advance not yet matched to an invoice.</p>
      {rows.length === 0 ? <p className="muted">No customers yet.</p> : (
        <table>
          <thead><tr><th>Customer</th><th className="num">Credit limit</th><th className="num">Invoiced</th><th className="num">Received</th><th className="num">Balance</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.customer_id}>
                <td>{r.code} – {r.name}</td>
                <td className="num">{Number(r.credit_limit) > 0 ? money(r.credit_limit) : "No limit"}</td>
                <td className="num">{money(r.invoiced)}</td>
                <td className="num">{money(r.received)}</td>
                <td className="num">{money(r.balance)}{r.is_advance ? " (advance)" : ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}

// ---------- Invoices and sales returns ----------

interface InvRow { sales_invoice_id: string; doc_number: string; doc_date: string; status: string; net_value: string; customer_code: string; order_number: string | null }
interface InvLine { sales_invoice_line_id: string; line_no: number; item_code: string; hsn_code: string | null; qty: string; rate: string; taxable_value: string; tax_rate_pct: string; tax_value: string; cgst: string; sgst: string; igst: string; line_total: string; returned_qty: string }
interface InvDetail {
  sales_invoice_id: string; plant_id: string; doc_number: string; doc_date: string; status: string; place_of_supply: string;
  taxable_value: string; cgst: string; sgst: string; igst: string; tax_value: string; rounding_off: string; net_value: string;
  customer_code: string; customer_name: string; order_number: string | null; challan_number: string | null;
  lines: InvLine[]; returns: { sales_return_id: string; doc_number: string; doc_date: string; net_value: string }[];
}

export function Invoices() {
  const stores = useFinishedStores();
  const [rows, setRows] = useState<InvRow[]>([]);
  const [detail, setDetail] = useState<InvDetail | null>(null);
  const [rStore, setRStore] = useState("");
  const [rDate, setRDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [rQty, setRQty] = useState<Record<string, string>>({});
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function load() {
    try { setRows(await api<InvRow[]>("GET", "/sales-invoices")); } catch (err) { setError(explain(err)); }
  }
  useEffect(() => { void load(); }, []);

  async function open(id: string) {
    setError(null); setMessage(null); setRQty({});
    try { setDetail(await api<InvDetail>("GET", `/sales-invoices/${id}`)); } catch (err) { setError(explain(err)); }
  }

  /** A sales return reverses part or all of the invoice: stock comes back and a credit note is posted. */
  async function returnNow() {
    if (!detail) return;
    const picks = detail.lines
      .filter((l) => (rQty[l.sales_invoice_line_id] ?? "").trim() !== "")
      .map((l) => ({ sales_invoice_line_id: l.sales_invoice_line_id, qty: (rQty[l.sales_invoice_line_id] ?? "").trim() }));
    if (!rStore) { setError("Choose the finished store the goods go back to."); return; }
    if (picks.length === 0) { setError("Enter a quantity on at least one line."); return; }
    if (picks.some((p) => !QTY.test(p.qty) || Number(p.qty) <= 0)) { setError("Quantities must be positive numbers with up to 3 decimals."); return; }
    setError(null); setMessage(null); setBusy(true);
    try {
      const r = await api<{ doc_number: string; net_value: string }>(
        "POST", `/sales-invoices/${detail.sales_invoice_id}/returns`,
        { warehouse_id: rStore, doc_date: rDate, lines: picks }, { idempotencyKey: newKey() });
      setMessage(`Credit note ${r.doc_number} posted for ${money(r.net_value)}. The goods are back in stock.`);
      await open(detail.sales_invoice_id);
      await load();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <h2>Invoices and returns</h2>
      <p className="muted">Invoices post when goods are dispatched. A posted invoice cannot be changed; a return posts a credit note.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="ok" role="status">{message}</p>}
      {rows.length === 0 ? <p className="muted">No invoices yet.</p> : (
        <table>
          <thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th>Order</th><th className="num">Net</th><th>Status</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.sales_invoice_id} className="clickable" onClick={() => void open(r.sales_invoice_id)}>
                <td>{r.doc_number}</td>
                <td>{new Date(r.doc_date).toLocaleDateString("en-IN")}</td>
                <td>{r.customer_code}</td>
                <td>{r.order_number ?? ""}</td>
                <td className="num">{money(r.net_value)}</td>
                <td>{r.status}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      {detail && (
        <div className="card">
          <h3>{detail.doc_number} · {detail.status}</h3>
          <p className="muted">{detail.customer_code} – {detail.customer_name} · Order {detail.order_number ?? "–"} · Challan {detail.challan_number ?? "–"} · Place of supply state {detail.place_of_supply}</p>
          <table>
            <thead><tr><th>Item</th><th>HSN</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th className="num">GST %</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">IGST</th><th className="num">Total</th><th className="num">Returned</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.sales_invoice_line_id}>
                  <td>{l.item_code}</td><td>{l.hsn_code ?? ""}</td><td className="num">{l.qty}</td><td className="num">{money(l.rate)}</td>
                  <td className="num">{money(l.taxable_value)}</td><td className="num">{l.tax_rate_pct}</td>
                  <td className="num">{money(l.cgst)}</td><td className="num">{money(l.sgst)}</td><td className="num">{money(l.igst)}</td>
                  <td className="num">{money(l.line_total)}</td><td className="num">{l.returned_qty}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="num">Taxable {money(detail.taxable_value)} · CGST {money(detail.cgst)} · SGST {money(detail.sgst)} · IGST {money(detail.igst)}</p>
          <p className="num">Rounding {money(detail.rounding_off)} · <strong>Net {money(detail.net_value)}</strong></p>

          {detail.returns.length > 0 && (
            <p className="muted">Credit notes: {detail.returns.map((r) => `${r.doc_number} (${money(r.net_value)})`).join(", ")}</p>
          )}

          {detail.status === "POSTED" && (
            <div className="card">
              <h3>Sales return</h3>
              <div className="grid">
                <label>Goods go back to store
                  <select value={rStore} onChange={(e) => setRStore(e.target.value)}>
                    <option value="">Choose a store</option>
                    {stores.filter((w) => w.plant_id === detail.plant_id).map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
                  </select>
                </label>
                <label>Return date
                  <input type="date" value={rDate} onChange={(e) => setRDate(e.target.value)} />
                </label>
              </div>
              <table>
                <thead><tr><th>Item</th><th className="num">Still returnable</th><th className="num">Return qty</th></tr></thead>
                <tbody>
                  {detail.lines.map((l) => {
                    const left = (Number(l.qty) - Number(l.returned_qty)).toFixed(3);
                    return (
                      <tr key={l.sales_invoice_line_id}>
                        <td>{l.item_code}</td>
                        <td className="num">{left}</td>
                        <td className="num">
                          <input placeholder="0" disabled={Number(left) <= 0} value={rQty[l.sales_invoice_line_id] ?? ""}
                            onChange={(e) => setRQty({ ...rQty, [l.sales_invoice_line_id]: e.target.value })} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="row">
                <button disabled={busy} onClick={() => void returnNow()}>Post sales return and credit note</button>
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
