// Goods receipt (inward): supplier document checklist, then the receipt itself. Posting stock happens on save.
import { LineGrid } from "./LineGrid";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { ApiError, api, explain, money, newKey, type Item, type Supplier, type Warehouse } from "./api";
import { DOC_LABELS, type RuleSet } from "./documents";
import { Modal } from "./Modal";

interface Fy { fy_id: string; code: string; start_date: string; end_date: string }
interface PoOption { purchase_order_id: string; doc_number: string; status: string; supplier_id: string }
interface PoLineFill { item_id: string; qty: string; rate: string; received_qty: string }
interface ReceiptRow { goods_receipt_id: string; doc_number: string; doc_date: string; total_value: string; supplier_code: string; supplier_invoice_no: string | null }
interface Saved { goods_receipt_id: string; doc_number: string; total_value: string }
interface Line { item_id: string; qty: string; unit_rate: string }
interface Plant { plant_id: string; code: string; name: string }

const QTY = /^\d+(\.\d{1,3})?$/;
const RATE = /^\d{1,12}(\.\d{1,4})?$/;
const emptyLine = (): Line => ({ item_id: "", qty: "", unit_rate: "" });

export function Inward() {
  const [newOpen, setNewOpen] = useState(false);
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [stores, setStores] = useState<Warehouse[]>([]);
  const [plants, setPlants] = useState<Plant[]>([]);
  // The plants this user works in, from the login; null means all plants (management). undefined until loaded.
  const [myPlants, setMyPlants] = useState<string[] | null | undefined>(undefined);
  const [items, setItems] = useState<Item[]>([]);
  const [years, setYears] = useState<Fy[]>([]);
  const [receipts, setReceipts] = useState<ReceiptRow[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  // The checklist itself is set on the supplier master; here it only applies to the receipt.
  const [ruleSet, setRuleSet] = useState<RuleSet | null>(null);
  const [required, setRequired] = useState<Record<string, boolean>>({});

  // Receipt form
  const [supplier, setSupplier] = useState("");
  const [store, setStore] = useState("");
  // Stores the user may receive into: their own plant's raw material stores (all plants for management).
  const storeChoices = myPlants === undefined ? [] : stores.filter((w) => myPlants === null || myPlants.includes(w.plant_id));
  const plantCode = (id: string) => plants.find((p) => p.plant_id === id)?.code ?? "";
  const [docDate, setDocDate] = useState(new Date().toISOString().slice(0, 10));
  const [invoiceNo, setInvoiceNo] = useState("");
  const [invoiceDate, setInvoiceDate] = useState("");
  const [ticked, setTicked] = useState<Record<string, boolean>>({});
  const [lines, setLines] = useState<Line[]>([emptyLine()]);
  const [orders, setOrders] = useState<PoOption[]>([]);
  const [poId, setPoId] = useState("");
  const [error, setError] = useState<string | null>(null);
  // A rate that moved too far needs the person to confirm it before the receipt posts.
  const [rateAlert, setRateAlert] = useState<string | null>(null);
  const [rateConfirmed, setRateConfirmed] = useState(false);
  const [saved, setSaved] = useState<Saved | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);
  const [reversal, setReversal] = useState<string | null>(null);
  const [reverseError, setReverseError] = useState<string | null>(null);

  // Reverses a receipt whose goods are all still in stock. The reversal is a new numbered document; the receipt stays as it was.
  async function reverse(r: ReceiptRow) {
    setReversal(null); setReverseError(null);
    const today = new Date().toLocaleDateString("en-CA");
    try {
      const res = await api<{ doc_number: string; total_value: string }>("POST", `/goods-receipts/${r.goods_receipt_id}/reverse`, { doc_date: today });
      setReversal(`Receipt ${r.doc_number} reversed by ${res.doc_number}: value ${money(res.total_value)} taken out of stock.`);
      await loadReceipts();
    } catch (err) {
      setReverseError(explain(err));
    }
  }

  async function loadReceipts() {
    setReceipts(await api<ReceiptRow[]>("GET", "/goods-receipts"));
  }

  useEffect(() => {
    Promise.all([
      api<Supplier[]>("GET", "/suppliers"),
      api<Warehouse[]>("GET", "/warehouses"),
      api<Item[]>("GET", "/items"),
      api<Fy[]>("GET", "/financial-years"),
      api<ReceiptRow[]>("GET", "/goods-receipts"),
      api<Plant[]>("GET", "/lookups/plants"),
      api<{ plants: string[] | null }>("GET", "/auth/me"),
    ])
      .then(([s, w, i, y, r, p, me]) => {
        setSuppliers(s);
        setStores(w.filter((x) => x.kind === "RAW"));
        setItems(i);
        setYears(y);
        setReceipts(r);
        setPlants(p);
        setMyPlants(me.plants);
        // A user with one raw material store (their plant's) is set to it; the screen never asks for a plant.
        const mine = w.filter((x) => x.kind === "RAW" && (me.plants === null || me.plants.includes(x.plant_id)));
        if (mine.length === 1) setStore(mine[0].warehouse_id);
      })
      .catch((err) => setLoadError(explain(err)));
  }, []);

  // The checklist for the receipt follows the supplier chosen on the form.
  useEffect(() => {
    if (!supplier) { setTicked({}); return; }
    api<RuleSet>("GET", `/suppliers/${supplier}/document-rules`)
      .then((set) => {
        setRuleSet(set);
        setRequired(Object.fromEntries(set.rules.filter((r) => r.is_required).map((r) => [r.doc_code, true])));
      })
      .catch(() => { setRuleSet(null); setRequired({}); });
    setTicked({});
  }, [supplier]);

  // Approved purchase orders, refreshed after each receipt so a fully received order drops out of the list.
  useEffect(() => {
    api<PoOption[]>("GET", "/purchase-orders")
      .then((rows) => setOrders(rows.filter((r) => r.status === "APPROVED")))
      .catch(() => setOrders([]));
  }, [saved]);

  // Choosing an order fills the lines with what is still open on it. The server still checks every quantity.
  async function pickOrder(id: string) {
    setPoId(id);
    if (!id) { setLines([emptyLine()]); return; }
    try {
      const po = await api<{ lines: PoLineFill[] }>("GET", `/purchase-orders/${id}`);
      const open = po.lines.filter((l) => Number(l.qty) - Number(l.received_qty) > 0);
      setLines(open.length
        ? open.map((l) => ({ item_id: l.item_id, qty: String(Number(l.qty) - Number(l.received_qty)), unit_rate: l.rate }))
        : [emptyLine()]);
    } catch (err) {
      setError(explain(err));
    }
  }

  function updateLine(i: number, patch: Partial<Line>) {
    setLines(lines.map((l, idx) => (idx === i ? { ...l, ...patch } : l)));
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    const missing = Object.keys(required).filter((code) => required[code] && !ticked[code]);
    if (missing.length) {
      setError(`Not received yet: ${missing.map((c) => DOC_LABELS[c] ?? c).join(", ")}. Tick them when they arrive.`);
      return;
    }
    for (const [i, l] of lines.entries()) {
      if (!l.item_id) { setError(`Line ${i + 1}: choose an item.`); return; }
      if (!QTY.test(l.qty) || Number(l.qty) <= 0) { setError(`Line ${i + 1}: quantity must be a positive number with up to 3 decimals.`); return; }
      if (!RATE.test(l.unit_rate)) { setError(`Line ${i + 1}: rate must be a number with up to 4 decimals.`); return; }
    }
    setError(null);
    setSaved(null);
    setBusy(true);
    key.current ??= newKey();
    try {
      const r = await api<Saved>(
        "POST",
        "/goods-receipts",
        {
          supplier_id: supplier,
          warehouse_id: store,
          doc_date: docDate,
          supplier_invoice_no: invoiceNo,
          supplier_invoice_date: invoiceDate || undefined,
          documents: Object.keys(ticked).filter((c) => ticked[c]),
          lines,
          rate_alert_acknowledged: rateConfirmed,
          purchase_order_id: poId || undefined,
        },
        { idempotencyKey: key.current },
      );
      key.current = null;
      setSaved(r);
      setLines([emptyLine()]);
      setPoId("");
      setInvoiceNo(""); setInvoiceDate(""); setTicked({});
      setRateAlert(null); setRateConfirmed(false);
      await loadReceipts();
    } catch (err) {
      if (err instanceof ApiError && err.code === "RATE_ALERT") {
        setRateAlert(explain(err));
        setRateConfirmed(false);
      } else {
        setError(explain(err));
      }
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <p className="error">{loadError}</p>;

  return (
    <section>
      <button onClick={() => setNewOpen(true)}>New goods receipt</button>
      {newOpen && (
        <Modal title="New goods receipt" onClose={() => setNewOpen(false)}>
          <form className="card grid" onSubmit={submit}>
        <label>Supplier
          <select value={supplier} onChange={(e) => { setSupplier(e.target.value); setPoId(""); }} required>
            <option value="">Choose a supplier</option>
            {suppliers.map((s) => <option key={s.supplier_id} value={s.supplier_id}>{s.code} – {s.name}</option>)}
          </select>
        </label>
        <label>Against purchase order (optional)
          <select value={poId} onChange={(e) => void pickOrder(e.target.value)} disabled={!supplier}>
            <option value="">No purchase order</option>
            {orders.filter((o) => o.supplier_id === supplier).map((o) => <option key={o.purchase_order_id} value={o.purchase_order_id}>{o.doc_number}</option>)}
          </select>
          <small className="muted">Only approved orders from this supplier. Lines fill with what is still open.</small>
        </label>
        <label>Fallback store
          <select value={store} onChange={(e) => setStore(e.target.value)} required>
            <option value="">Choose a store</option>
            {storeChoices.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{plantCode(w.plant_id)} · {w.code} – {w.name}</option>)}
          </select>
          <small className="muted">Each line goes to its item's category store: raw material, semi-finished or finished. This store is used only when a line has no category store. Management sees every plant's stores.</small>
        </label>
        <label>Receipt date
          <input type="date" value={docDate} onChange={(e) => setDocDate(e.target.value)} required />
          <small className="muted">Financial year: {years.find((y) => docDate >= y.start_date.slice(0, 10) && docDate <= y.end_date.slice(0, 10))?.code ?? "none covers this date"}</small>
        </label>
        <label>Supplier invoice no
          <input value={invoiceNo} onChange={(e) => setInvoiceNo(e.target.value)} />
        </label>
        <label>Supplier invoice date
          <input type="date" value={invoiceDate} onChange={(e) => setInvoiceDate(e.target.value)} />
        </label>

        <div className="full">
          <strong>Documents received</strong>
          {supplier && !ruleSet && <p className="muted">This supplier has no checklist yet. Nothing is required.</p>}
          {ruleSet && Object.keys(required).some((c) => required[c]) && (
            <p className="muted">Required from this supplier: {Object.keys(required).filter((c) => required[c]).map((c) => DOC_LABELS[c] ?? c).join(", ")}</p>
          )}
          {supplier && ruleSet && ruleSet.codes.map((code) => (
            <label key={code} style={{ display: "inline-block", marginRight: 18 }}>
              <input type="checkbox" checked={!!ticked[code]} onChange={(e) => setTicked({ ...ticked, [code]: e.target.checked })} />
              {" "}{DOC_LABELS[code] ?? code}{required[code] ? " *" : ""}
            </label>
          ))}
        </div>

        <div className="full">
          <strong>Items received</strong>
          <LineGrid<Line>
            rows={lines}
            setRows={setLines}
            blank={emptyLine}
            addLabel="Add line"
            addCount={[1, 5, 10]}
            cols={[
              { key: "item", head: "Item", width: "1.4fr", cell: (l, set) => (
                <select value={l.item_id} onChange={(e) => set({ item_id: e.target.value })} aria-label="Item">
                  <option value="">Choose an item</option>
                  {items.map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
                </select>) },
              { key: "desc", head: "Description", width: "2fr", readOnly: true, cell: (l) => (
                <span style={{ fontSize: 13, padding: "6px 8px", display: "block" }}>{items.find((it) => it.item_id === l.item_id)?.description ?? ""}</span>) },
              { key: "qty", head: "Qty received", width: "0.9fr", cell: (l, set) => (
                <input aria-label="Qty received" inputMode="decimal" value={l.qty} onChange={(e) => set({ qty: e.target.value })} />) },
              { key: "rate", head: "Rate", width: "0.9fr", cell: (l, set) => (
                <input aria-label="Rate" inputMode="decimal" value={l.unit_rate} onChange={(e) => set({ unit_rate: e.target.value })} />) },
              { key: "amt", head: "Amount (preview)", width: "1fr", readOnly: true, cell: (l) => {
                const q = Number(l.qty), r = Number(l.unit_rate);
                const ok = l.qty.trim() !== "" && l.unit_rate.trim() !== "" && Number.isFinite(q) && Number.isFinite(r);
                return <span>{ok ? (q * r).toFixed(2) : ""}</span>; } },
            ]}
          />
          <p className="muted" style={{ fontSize: 12 }}>The receipt value is calculated when it is saved.</p>
        </div>

        {error && <p className="error full" role="alert">{error}</p>}
        {rateAlert && (
          <div className="full warn-box" role="alert">
            <p className="warn">{rateAlert}</p>
            <label><input type="checkbox" checked={rateConfirmed} onChange={(e) => setRateConfirmed(e.target.checked)} /> I have checked the changed rate(s) and confirm them</label>
          </div>
        )}
        {saved && (
          <p className="ok full" role="status">
            Receipt {saved.doc_number} posted: value {money(saved.total_value)} taken into stock.
          </p>
        )}
        <div className="full actions">
          <button type="submit" disabled={busy}>{busy ? "Posting…" : "Post receipt"}</button>
        </div>
      </form>
        </Modal>
      )}

      <h2>Receipts</h2>
      {reversal && <p className="ok" role="status">{reversal}</p>}
      {reverseError && <p className="error" role="alert">{reverseError}</p>}
      {receipts.length === 0 ? (
        <p className="muted">No receipts yet.</p>
      ) : (
        <table>
          <thead><tr><th>Number</th><th>Date</th><th>Supplier</th><th>Supplier invoice</th><th className="num">Value</th><th /></tr></thead>
          <tbody>
            {receipts.map((r) => (
              <tr key={r.goods_receipt_id}>
                <td>{r.doc_number}</td>
                <td>{new Date(r.doc_date).toLocaleDateString("en-IN")}</td>
                <td>{r.supplier_code}</td>
                <td>{r.supplier_invoice_no ?? ""}</td>
                <td className="num">{money(r.total_value)}</td>
                <td><button type="button" className="link" onClick={() => void reverse(r)}>Reverse</button></td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
