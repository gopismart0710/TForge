import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, money, newKey, type Item, type PurchaseReturn, type Supplier, type Warehouse } from "./api";

const QTY = /^\d+(\.\d{1,3})?$/;

export function PurchaseReturns() {
  const [suppliers, setSuppliers] = useState<Supplier[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [stores, setStores] = useState<Warehouse[]>([]);
  const [returns, setReturns] = useState<PurchaseReturn[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [supplier, setSupplier] = useState("");
  const [item, setItem] = useState("");
  const [store, setStore] = useState("");
  const [qty, setQty] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState<PurchaseReturn | null>(null);
  const [busy, setBusy] = useState(false);
  const key = useRef<string | null>(null);

  async function loadReturns() {
    setReturns(await api<PurchaseReturn[]>("GET", "/purchase-returns"));
  }

  useEffect(() => {
    Promise.all([
      api<Supplier[]>("GET", "/suppliers"),
      api<Item[]>("GET", "/items"),
      api<Warehouse[]>("GET", "/warehouses"),
      api<PurchaseReturn[]>("GET", "/purchase-returns"),
    ])
      .then(([s, i, w, r]) => {
        setSuppliers(s);
        setItems(i);
        setStores(w.filter((x) => x.kind === "REJECTED"));
        setReturns(r);
      })
      .catch((err) => setLoadError(explain(err)));
  }, []);

  const names = {
    supplier: (id: string) => suppliers.find((s) => s.supplier_id === id)?.name ?? id,
    item: (id: string) => items.find((i) => i.item_id === id)?.code ?? id,
    store: (id: string) => stores.find((w) => w.warehouse_id === id)?.code ?? id,
  };

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) {
      setError("Quantity must be a positive number with up to 3 decimals.");
      return;
    }
    setError(null);
    setSaved(null);
    setBusy(true);
    key.current ??= newKey();
    try {
      const r = await api<PurchaseReturn>(
        "POST",
        "/purchase-returns",
        { supplier_id: supplier, warehouse_id: store, item_id: item, qty },
        { idempotencyKey: key.current },
      );
      key.current = null;
      setSaved(r);
      setQty("");
      await loadReturns();
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  if (loadError) return <p className="error">{loadError}</p>;

  return (
    <section>
      <h2>Return rejected goods to supplier</h2>
      <form className="card grid" onSubmit={submit}>
        <label>Supplier
          <select value={supplier} onChange={(e) => setSupplier(e.target.value)} required>
            <option value="">Choose a supplier</option>
            {suppliers.map((s) => <option key={s.supplier_id} value={s.supplier_id}>{s.code} – {s.name}</option>)}
          </select>
        </label>
        <label>Item
          <select value={item} onChange={(e) => setItem(e.target.value)} required>
            <option value="">Choose an item</option>
            {items.map((i) => <option key={i.item_id} value={i.item_id}>{i.code} – {i.description}</option>)}
          </select>
        </label>
        <label>Rejected store
          <select value={store} onChange={(e) => setStore(e.target.value)} required>
            <option value="">Choose a store</option>
            {stores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
          </select>
        </label>
        <label>Quantity to return
          <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} required />
        </label>
        {error && <p className="error full" role="alert">{error}</p>}
        {saved && (
          <p className="ok full" role="status">
            Return saved: {saved.qty} returned, value {money(saved.value_amount)} reversed.
          </p>
        )}
        <div className="full actions">
          <button type="submit" disabled={busy}>{busy ? "Saving…" : "Save return"}</button>
        </div>
      </form>

      <h2>Returns</h2>
      {returns.length === 0 ? (
        <p className="muted">No returns yet.</p>
      ) : (
        <table>
          <thead>
            <tr><th>Date</th><th>Supplier</th><th>Item</th><th>Store</th><th className="num">Qty</th><th className="num">Value</th></tr>
          </thead>
          <tbody>
            {returns.map((r) => (
              <tr key={r.purchase_return_id}>
                <td>{new Date(r.returned_at).toLocaleDateString("en-IN")}</td>
                <td>{names.supplier(r.supplier_id)}</td>
                <td>{names.item(r.item_id)}</td>
                <td>{names.store(r.warehouse_id)}</td>
                <td className="num">{r.qty}</td>
                <td className="num">{money(r.value_amount)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </section>
  );
}
