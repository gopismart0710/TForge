// Sales screens (Stage 2B and 2C): orders with approval, short-close and invoice preview; customer receipts;
// and the outstanding position per customer. The server enforces every rule; the screens show the result.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api, explain, money, newKey, type Item } from "./api";
import { LineGrid } from "./LineGrid";
import { ChallanPrint } from "./ChallanPrint";
import { InvoicePrint } from "./InvoicePrint";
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

interface CustAddress { address_id: string; customer_id: string; kind: "BILL_TO" | "SHIP_TO"; label: string; line1: string; city: string | null; is_default: boolean; is_active: boolean }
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
interface OrderDraft { item_id: string; uom_id: string; qty: string; rate: string; discount_pct: string; tax_rate_pct: string; schedule?: { due: string; qty: string }[] }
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
  const [orderType, setOrderType] = useState<"REGULAR" | "BLANKET" | "SAMPLE" | "JOB">("REGULAR");
  const [addresses, setAddresses] = useState<CustAddress[]>([]);
  const [billTo, setBillTo] = useState("");
  const [shipTo, setShipTo] = useState("");
  const [lines, setLines] = useState<OrderDraft[]>([]);
  const [schedOpen, setSchedOpen] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);
  const stores = useFinishedStores();
  const [dStore, setDStore] = useState("");
  const [dDate, setDDate] = useState(new Date().toLocaleDateString("en-CA"));
  const [dQty, setDQty] = useState<Record<string, string>>({});
  // Point 12: packing, freight and lot numbers sent with the dispatch.
  const [dPackages, setDPackages] = useState("");
  const [dPackageType, setDPackageType] = useState("");
  // Freight and packing are service items in the item master, charged at their current standard rate.
  const [dFreightItem, setDFreightItem] = useState("");
  const [dPackingItem, setDPackingItem] = useState("");
  const [serviceItems, setServiceItems] = useState<{ item_id: string; code: string; description: string; standard_rate: string | null }[]>([]);
  const [dLots, setDLots] = useState<Record<string, string>>({});
  const [printChallanId, setPrintChallanId] = useState<string | null>(null);
  const [showChallan, setShowChallan] = useState(false);
  // Point 12: reprint any challan or invoice already posted on the open order.
  const [docs, setDocs] = useState<{ challans: { id: string; doc_number: string; doc_date: string }[]; invoices: { id: string; doc_number: string; doc_date: string; status: string }[] } | null>(null);
  const [printInvoiceId, setPrintInvoiceId] = useState<string | null>(null);

  async function load() {
    try { setRows(await api<OrderRow[]>("GET", "/sales-orders")); } catch (err) { setError(explain(err)); }
  }
  useEffect(() => {
    void api<typeof serviceItems>("GET", "/service-items").then(setServiceItems).catch(() => setServiceItems([]));
  }, []);
  useEffect(() => { void load(); }, []);
  useEffect(() => {
    if (!lookups) return;
    setPlant((p) => p || lookups.plants[0]?.plant_id || "");
    setLines((l) => (l.length ? l : [blankOrderLine(lookups.uoms[0]?.uom_id ?? "")]));
  }, [lookups]);

  async function open(id: string) {
    setError(null); setMessage(null); setPreview(null); setOverrideOffer(false); setReason(""); setDQty({}); setDLots({}); setDPackages(""); setDPackageType(""); setDFreightItem(""); setDPackingItem("");
    try { setDetail(await api<OrderDetail>("GET", `/sales-orders/${id}`)); } catch (err) { setError(explain(err)); }
    try { setDocs(await api("GET", `/sales-orders/${id}/dispatch-documents`)); } catch { setDocs(null); }
  }

  /** Point 5 / decision 2: a sample order raises one production order per line, on the approved BOM of that item.
   * Lines whose item has no approved BOM are listed and skipped. Needs PRODUCTION.PLAN. */
  const [sampleMsg, setSampleMsg] = useState<string | null>(null);
  async function createSampleOrders() {
    if (!detail) return;
    setSampleMsg(null); setBusy(true);
    try {
      const boms = await api<{ bom_id: string; parent_code: string }[]>("GET", "/boms");
      const raised: string[] = []; const skipped: string[] = [];
      for (const l of detail.lines) {
        const bom = boms.find((b) => b.parent_code === l.item_code);
        if (!bom) { skipped.push(`${l.item_code} (no BOM)`); continue; }
        const versions = await api<{ bom_version_id: string; status: string; revision: number }[]>("GET", `/boms/${bom.bom_id}/versions`);
        const approved = versions.filter((v) => v.status === "APPROVED").sort((a, b) => b.revision - a.revision)[0];
        if (!approved) { skipped.push(`${l.item_code} (no approved BOM)`); continue; }
        const po = await api<{ doc_number: string }>("POST", "/production-orders",
          { bom_version_id: approved.bom_version_id, plant_id: detail.plant_id, qty: l.ordered_qty,
            doc_date: new Date().toLocaleDateString("en-CA"), sales_order_line_id: l.sales_order_line_id },
          { idempotencyKey: newKey() });
        raised.push(po.doc_number);
      }
      setSampleMsg(`${raised.length} production order(s) raised${raised.length ? `: ${raised.join(", ")}` : ""}.${skipped.length ? ` Skipped: ${skipped.join("; ")}.` : ""}`);
    } catch (err) {
      setSampleMsg(explain(err));
    } finally {
      setBusy(false);
    }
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
      const r = await api<{ delivery_challan_id: string; challan_number: string; invoice_number: string; net_value: string; order_status: string }>(
        "POST", `/sales-orders/${detail.sales_order_id}/dispatch`,
        { warehouse_id: dStore, doc_date: dDate,
          lines: picks.map((p) => ({ ...p, lot_no: (dLots[p.sales_order_line_id] ?? "").trim() || null })),
          packages_count: dPackages.trim() === "" ? null : Number(dPackages),
          package_type: dPackageType || null,
          freight_item_id: dFreightItem || null,
          packing_item_id: dPackingItem || null },
        { idempotencyKey: newKey() });
      setMessage(`Challan ${r.challan_number} posted. Invoice ${r.invoice_number} for ${money(r.net_value)} is posted.`);
      setPrintChallanId(r.delivery_challan_id);
      setShowChallan(true);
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

  // Point 3: the customer's bill-to and ship-to addresses; the defaults are preselected.
  useEffect(() => {
    setBillTo(""); setShipTo(""); setAddresses([]);
    if (!customer) return;
    let live = true;
    api<CustAddress[]>("GET", "/customer-addresses").then((rows) => {
      if (!live) return;
      const mine = rows.filter((a) => a.customer_id === customer && a.is_active);
      setAddresses(mine);
      setBillTo(mine.find((a) => a.kind === "BILL_TO" && a.is_default)?.address_id ?? "");
      setShipTo(mine.find((a) => a.kind === "SHIP_TO" && a.is_default)?.address_id ?? "");
    }).catch(() => { if (live) setAddresses([]); });
    return () => { live = false; };
  }, [customer]);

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
        customer_po_no: custPo.trim() || undefined,
        bill_to_address_id: billTo || undefined, ship_to_address_id: shipTo || undefined,
        lines: lines.map((l) => ({ ...l, schedule: l.schedule && l.schedule.length > 0 ? l.schedule.map((x) => ({ due_date: x.due, qty: x.qty })) : undefined })),
      }, { idempotencyKey: key.current });
      key.current = null;
      setNewOpen(false);
      setCustomer(""); setCustPo(""); setBillTo(""); setShipTo(""); setLines([blankOrderLine(lookups.uoms[0]?.uom_id ?? "")]);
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
      {showChallan && printChallanId && <ChallanPrint challanId={printChallanId} onClose={() => setShowChallan(false)} />}
      {printInvoiceId && <InvoicePrint invoiceId={printInvoiceId} onClose={() => setPrintInvoiceId(null)} />}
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

          {detail.order_type === "SAMPLE" && detail.status === "APPROVED" && (
            <div className="card">
              <h3>Sample order: production</h3>
              <p className="muted">Raises one production order per line on the item's approved BOM. Needs production planning rights.</p>
              <button disabled={busy} onClick={() => void createSampleOrders()}>Create production orders for sample lines</button>
              {sampleMsg && <p className="ok">{sampleMsg}</p>}
            </div>
          )}

          {docs && (docs.challans.length > 0 || docs.invoices.length > 0) && (
            <div className="card">
              <h3>Posted challans and invoices</h3>
              <table>
                <thead><tr><th>Type</th><th>Number</th><th>Date</th><th></th></tr></thead>
                <tbody>
                  {docs.challans.map((c) => (
                    <tr key={c.id}><td>Challan</td><td>{c.doc_number}</td><td>{c.doc_date}</td>
                      <td><button className="secondary" onClick={() => { setPrintChallanId(c.id); setShowChallan(true); }}>Print</button></td></tr>
                  ))}
                  {docs.invoices.map((i) => (
                    <tr key={i.id}><td>Invoice</td><td>{i.doc_number}</td><td>{i.doc_date}</td>
                      <td><button className="secondary" onClick={() => setPrintInvoiceId(i.id)}>Print</button></td></tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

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
                <thead><tr><th>Item</th><th className="num">Open on order</th><th className="num">Dispatch now</th><th>Lot no</th></tr></thead>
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
                        <td>
                          <input aria-label="Lot no" maxLength={40} placeholder="Optional" value={dLots[l.sales_order_line_id] ?? ""}
                            onChange={(e) => setDLots({ ...dLots, [l.sales_order_line_id]: e.target.value })} />
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
              <div className="row">
                <label>Boxes / crates / controls
                  <input inputMode="numeric" placeholder="0" value={dPackages} onChange={(e) => setDPackages(e.target.value)} />
                </label>
                <label>Package type
                  <select value={dPackageType} onChange={(e) => setDPackageType(e.target.value)}>
                    <option value="">-</option>
                    <option value="BOX">Box</option>
                    <option value="CRATE">Crate</option>
                    <option value="CONTROL">Control</option>
                    <option value="OTHER">Other</option>
                  </select>
                </label>
                <label>Freight service item (not in GST value)
                  <select value={dFreightItem} onChange={(e) => setDFreightItem(e.target.value)}>
                    <option value="">No freight</option>
                    {serviceItems.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.standard_rate ? `at ${it.standard_rate}` : "(no rate set)"}</option>)}
                  </select>
                </label>
                <label>Packing service item
                  <select value={dPackingItem} onChange={(e) => setDPackingItem(e.target.value)}>
                    <option value="">No packing charge</option>
                    {serviceItems.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.standard_rate ? `at ${it.standard_rate} each` : "(no rate set)"}</option>)}
                  </select>
                </label>
              </div>
              <div className="row">
                <button disabled={busy} onClick={() => void dispatchNow()}>Dispatch and post invoice</button>
                {printChallanId && <button className="secondary" onClick={() => setShowChallan(true)}>Print challan</button>}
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
            {customer && (
              <>
                <label>Bill-to address
                  <select value={billTo} onChange={(e) => setBillTo(e.target.value)}>
                    <option value="">{addresses.some((a) => a.kind === "BILL_TO") ? "Choose" : "No bill-to address on file"}</option>
                    {addresses.filter((a) => a.kind === "BILL_TO").map((a) => <option key={a.address_id} value={a.address_id}>{a.label} – {a.line1}{a.city ? `, ${a.city}` : ""}</option>)}
                  </select>
                </label>
                <label>Ship-to address
                  <select value={shipTo} onChange={(e) => setShipTo(e.target.value)}>
                    <option value="">{addresses.some((a) => a.kind === "SHIP_TO") ? "Choose" : "No ship-to address on file"}</option>
                    {addresses.filter((a) => a.kind === "SHIP_TO").map((a) => <option key={a.address_id} value={a.address_id}>{a.label} – {a.line1}{a.city ? `, ${a.city}` : ""}</option>)}
                  </select>
                </label>
              </>
            )}
            <label>Plant
              <select value={plant} onChange={(e) => setPlant(e.target.value)} required>
                {lookups.plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} – {p.name}</option>)}
              </select>
            </label>
            <label>Order date
              <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} required />
              <small className="muted">Financial year: {fyFor(docDate, lookups.years)?.code ?? "none covers this date"}</small>
            </label>
            <label>Customer PO number
              <input value={custPo} onChange={(e) => setCustPo(e.target.value)} required />
            </label>
            <label>Order type
              <select value={orderType} onChange={(e) => setOrderType(e.target.value as "REGULAR" | "BLANKET" | "SAMPLE" | "JOB")}>
                <option value="REGULAR">Regular (fixed quantity)</option>
                <option value="SAMPLE">Sample (fixed quantity, for approval before production)</option>
                <option value="JOB">Job order (fixed quantity, work done for the customer's material)</option>
                <option value="BLANKET">Blanket (confirmed rate, quantity released later)</option>
              </select>
              <small className="muted">{orderType === "BLANKET" ? "Enter the rate now. Quantity is released from the order when needed." : "The quantity is fixed on the order."}</small>
            </label>
            <div className="full">
              <LineGrid<OrderDraft>
                rows={lines}
                setRows={setLines}
                blank={() => blankOrderLine(lookups.uoms[0]?.uom_id ?? "")}
                addLabel="Add line"
                addCount={[1, 5, 10]}
                cols={[
                  { key: "item", head: "Item", width: "1.4fr", cell: (l, set) => (
                    <select value={l.item_id} onChange={(e) => set({ item_id: e.target.value })} required aria-label="Item">
                      <option value="">Choose item</option>
                      {lookups.items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
                    </select>) },
                  { key: "desc", head: "Description", width: "2fr", readOnly: true, cell: (l) => (
                    <span style={{ fontSize: 13, padding: "6px 8px", display: "block" }}>{lookups.items.find((it) => it.item_id === l.item_id)?.description ?? ""}</span>) },
                  { key: "qty", head: "Qty", width: "0.8fr", cell: (l, set) => (
                    <input aria-label="Qty" placeholder={orderType === "BLANKET" ? "Released later" : "Qty"} value={orderType === "BLANKET" ? "" : l.qty} disabled={orderType === "BLANKET"} onChange={(e) => set({ qty: e.target.value })} />) },
                  { key: "sched", head: "Delivery schedule", width: "1fr", readOnly: true, cell: (l) => {
                    const i = lines.indexOf(l);
                    const n = l.schedule?.length ?? 0;
                    return <button type="button" className="secondary" onClick={() => setSchedOpen(i)} disabled={orderType === "BLANKET"}>
                      {n > 0 ? `${n} slot${n > 1 ? "s" : ""}` : "Set schedule"}</button>; } },
                  { key: "rate", head: "Rate", width: "0.8fr", cell: (l, set) => (
                    <input aria-label="Rate" placeholder="Rate" value={l.rate} onChange={(e) => set({ rate: e.target.value })} />) },
                  { key: "disc", head: "Disc %", width: "0.6fr", cell: (l, set) => (
                    <input aria-label="Disc %" value={l.discount_pct} onChange={(e) => set({ discount_pct: e.target.value })} />) },
                  { key: "gst", head: "GST %", width: "0.6fr", cell: (l, set) => (
                    <input aria-label="GST %" value={l.tax_rate_pct} onChange={(e) => set({ tax_rate_pct: e.target.value })} />) },
                  { key: "amt", head: "Amount (preview)", width: "1fr", readOnly: true, cell: (l) => {
                    const q = Number(l.qty), r = Number(l.rate), d = Number(l.discount_pct) || 0;
                    const ok = Number.isFinite(q) && Number.isFinite(r) && l.qty.trim() !== "" && l.rate.trim() !== "";
                    return <span>{ok ? (q * r * (1 - d / 100)).toFixed(2) : ""}</span>; } },
                ]}
              />
              {(() => {
                let sub = 0, tax = 0;
                for (const l of lines) {
                  const q = Number(l.qty), r = Number(l.rate), d = Number(l.discount_pct) || 0, g = Number(l.tax_rate_pct) || 0;
                  if (!Number.isFinite(q) || !Number.isFinite(r) || l.qty.trim() === "" || l.rate.trim() === "") continue;
                  const taxable = q * r * (1 - d / 100);
                  sub += taxable; tax += taxable * g / 100;
                }
                return (
                  <table className="totals-grid" style={{ width: "auto", marginLeft: "auto", marginTop: 8 }}>
                    <tbody>
                      <tr><td>Subtotal</td><td className="num">{sub.toFixed(2)}</td></tr>
                      <tr><td>GST (split as CGST+SGST or IGST at invoice)</td><td className="num">{tax.toFixed(2)}</td></tr>
                      <tr><td><strong>Total</strong></td><td className="num"><strong>{(sub + tax).toFixed(2)}</strong></td></tr>
                    </tbody>
                  </table>
                );
              })()}
              {schedOpen !== null && lines[schedOpen] && (() => {
                const l = lines[schedOpen];
                const slots = l.schedule ?? [];
                const total = slots.reduce((t, x) => t + (Number(x.qty) || 0), 0);
                const want = Number(l.qty) || 0;
                const setSlots = (next: { due: string; qty: string }[]) =>
                  setLines(lines.map((x, j) => (j === schedOpen ? { ...x, schedule: next } : x)));
                return (
                  <div className="card" style={{ marginTop: 10 }}>
                    <h3>Delivery schedule for line {schedOpen + 1}</h3>
                    <p className="muted">Give the dates and quantities the customer will take. The slots must add up to the line quantity ({want || 0}) and go forward in date. Currently {total}.</p>
                    <table className="sched">
                      <thead><tr><th>#</th><th>Due date</th><th className="num">Qty</th><th /></tr></thead>
                      <tbody>
                        {slots.map((x, k) => (
                          <tr key={k}>
                            <td>{k + 1}</td>
                            <td><input type="date" aria-label="Due date" value={x.due} onChange={(e) => setSlots(slots.map((y, m) => (m === k ? { ...y, due: e.target.value } : y)))} /></td>
                            <td className="num"><input aria-label="Slot qty" inputMode="decimal" value={x.qty} onChange={(e) => setSlots(slots.map((y, m) => (m === k ? { ...y, qty: e.target.value } : y)))} /></td>
                            <td><button type="button" className="link" onClick={() => setSlots(slots.filter((_, m) => m !== k))}>Remove</button></td>
                          </tr>
                        ))}
                        {slots.length === 0 && <tr><td colSpan={4}>No slots yet. A line with no slots is delivered as one order.</td></tr>}
                      </tbody>
                    </table>
                    <div className="row">
                      <button type="button" className="secondary" onClick={() => setSlots([...slots, { due: "", qty: "" }])}>Add slot</button>
                      <button type="button" onClick={() => setSchedOpen(null)} disabled={slots.length > 0 && Math.abs(total - want) > 0.0005}>Done</button>
                      {slots.length > 0 && Math.abs(total - want) > 0.0005 && <span className="error">Slots add up to {total}, not {want}.</span>}
                    </div>
                  </div>
                );
              })()}
              <p className="muted" style={{ fontSize: 12 }}>Subtotal, GST and total are a preview. The saved order computes the final totals, and the invoice shows the CGST, SGST or IGST split.</p>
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

const PKG: Record<string, string> = { BOX: "box", CRATE: "crate", CONTROL: "control", OTHER: "pkg" };
const PKG_LONG: Record<string, string> = { BOX: "box", CRATE: "crate", CONTROL: "control", OTHER: "package" };
interface InvRow { sales_invoice_id: string; doc_number: string; doc_date: string; status: string; net_value: string; customer_code: string; order_number: string | null; packages_count: number | null; package_type: string | null; freight_amount: string }
interface InvLine { sales_invoice_line_id: string; line_no: number; item_code: string; hsn_code: string | null; lot_no: string | null; qty: string; rate: string; taxable_value: string; tax_rate_pct: string; tax_value: string; cgst: string; sgst: string; igst: string; line_total: string; returned_qty: string }
interface InvDetail {
  sales_invoice_id: string; plant_id: string; doc_number: string; doc_date: string; status: string; place_of_supply: string;
  packages_count: number | null; package_type: string | null; freight_amount: string; packing_amount: string;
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
  const [printInvId, setPrintInvId] = useState<string | null>(null);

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
      {printInvId && <InvoicePrint invoiceId={printInvId} onClose={() => setPrintInvId(null)} />}
      <h2>Invoices and returns</h2>
      <p className="muted">Invoices post when goods are dispatched. A posted invoice cannot be changed; a return posts a credit note.</p>
      {error && <p className="error" role="alert">{error}</p>}
      {message && <p className="ok" role="status">{message}</p>}
      {rows.length === 0 ? <p className="muted">No invoices yet.</p> : (
        <table>
          <thead><tr><th>Invoice</th><th>Date</th><th>Customer</th><th>Order</th><th>Packing</th><th className="num">Freight</th><th className="num">Net</th><th>Status</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.sales_invoice_id} className="clickable" onClick={() => void open(r.sales_invoice_id)}>
                <td>{r.doc_number}</td>
                <td>{new Date(r.doc_date).toLocaleDateString("en-IN")}</td>
                <td>{r.customer_code}</td>
                <td>{r.order_number ?? ""}</td>
                <td>{r.packages_count ? `${r.packages_count} ${PKG[r.package_type ?? "OTHER"] ?? "pkg"}` : ""}</td>
                <td className="num">{Number(r.freight_amount) > 0 ? money(r.freight_amount) : ""}</td>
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
            <thead><tr><th>Item</th><th>HSN</th><th>Lot no</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th className="num">GST %</th><th className="num">CGST</th><th className="num">SGST</th><th className="num">IGST</th><th className="num">Total</th><th className="num">Returned</th></tr></thead>
            <tbody>
              {detail.lines.map((l) => (
                <tr key={l.sales_invoice_line_id}>
                  <td>{l.item_code}</td><td>{l.hsn_code ?? ""}</td><td>{l.lot_no ?? ""}</td><td className="num">{l.qty}</td><td className="num">{money(l.rate)}</td>
                  <td className="num">{money(l.taxable_value)}</td><td className="num">{l.tax_rate_pct}</td>
                  <td className="num">{money(l.cgst)}</td><td className="num">{money(l.sgst)}</td><td className="num">{money(l.igst)}</td>
                  <td className="num">{money(l.line_total)}</td><td className="num">{l.returned_qty}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="num">Taxable {money(detail.taxable_value)} · CGST {money(detail.cgst)} · SGST {money(detail.sgst)} · IGST {money(detail.igst)}</p>
          <p className="num">Rounding {money(detail.rounding_off)} · <strong>Net {money(detail.net_value)}</strong></p>
          <p className="muted">Packing: {detail.packages_count ? `${detail.packages_count} ${PKG_LONG[detail.package_type ?? "OTHER"] ?? "package"}${detail.packages_count > 1 ? "s" : ""}` : "not recorded"} · Packing charge {Number(detail.packing_amount) > 0 ? money(detail.packing_amount) : "nil"} · Freight {Number(detail.freight_amount) > 0 ? money(detail.freight_amount) : "nil"}</p>
          <div className="row">
            <button type="button" className="secondary" onClick={() => setPrintInvId(detail.sales_invoice_id)}>Print invoice</button>
          </div>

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
