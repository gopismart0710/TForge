import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, money, newKey, type InspectionRow, type Item, type PostRejectsResult, type Warehouse } from "./api";
import { Modal } from "./Modal";

const TYPES = ["INCOMING", "IN_PROCESS", "FINAL", "VENDOR", "CUSTOMER_RETURN"] as const;
const QTY = /^\d+(\.\d{1,3})?$/;

export function Inspections() {
  const [newOpen, setNewOpen] = useState(false);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);

  const [raw, setRaw] = useState("");
  const [itemId, setItemId] = useState("");
  const [type, setType] = useState<(typeof TYPES)[number]>("INCOMING");
  const [inspected, setInspected] = useState("");
  const [accepted, setAccepted] = useState("");
  const [rejected, setRejected] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const createKey = useRef<string | null>(null);

  const [created, setCreated] = useState<InspectionRow | null>(null);
  const [rejectStore, setRejectStore] = useState("");
  const [posted, setPosted] = useState<PostRejectsResult | null>(null);
  const [postError, setPostError] = useState<string | null>(null);
  const postKey = useRef<string | null>(null);

  useEffect(() => {
    Promise.all([api<Warehouse[]>("GET", "/warehouses"), api<Item[]>("GET", "/items")])
      .then(([w, i]) => {
        setWarehouses(w);
        setItems(i);
      })
      .catch((err) => setLoadError(explain(err)));
  }, []);

  const rawStores = warehouses.filter((w) => w.kind === "RAW");
  const rejectStores = warehouses.filter((w) => w.kind === "REJECTED");
  const rawChosen = rawStores.find((w) => w.warehouse_id === raw);
  const rejectChoices = created ? rejectStores.filter((w) => w.plant_id === created.plant_id) : [];

  // Shown beside the form; the server makes the final check (R7).
  const balanceMessage =
    QTY.test(inspected) && QTY.test(accepted) && QTY.test(rejected) && Number(accepted) + Number(rejected) !== Number(inspected)
      ? "Accepted plus rejected must equal inspected."
      : null;

  async function submitInspection(e: FormEvent) {
    e.preventDefault();
    if (!rawChosen) return;
    setFormError(null);
    setPosted(null);
    setPostError(null);
    setBusy(true);
    createKey.current ??= newKey();
    try {
      const row = await api<InspectionRow>(
        "POST",
        "/inspections",
        {
          plant_id: rawChosen.plant_id,
          item_id: itemId,
          inspection_type: type,
          inspected_qty: inspected,
          accepted_qty: accepted,
          rejected_qty: rejected,
        },
        { idempotencyKey: createKey.current },
      );
      createKey.current = null;
      setCreated(row);
      setRejectStore(rejectStores.find((w) => w.plant_id === row.plant_id)?.warehouse_id ?? "");
      postKey.current = null;
    } catch (err) {
      setFormError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  async function postRejects() {
    if (!created || !rawChosen) return;
    setPostError(null);
    setBusy(true);
    postKey.current ??= newKey();
    try {
      const r = await api<PostRejectsResult>(
        "POST",
        `/inspections/${created.inspection_id}/post-rejects`,
        { raw_warehouse_id: rawChosen.warehouse_id, reject_warehouse_id: rejectStore },
        { idempotencyKey: postKey.current },
      );
      postKey.current = null;
      setPosted(r);
    } catch (err) {
      setPostError(explain(err));
    } finally {
      setBusy(false);
    }
  }

  function startNew() {
    setCreated(null);
    setPosted(null);
    setPostError(null);
    setInspected("");
    setAccepted("");
    setRejected("");
    setFormError(null);
  }

  if (loadError) return <p className="error">{loadError}</p>;

  return (
    <section>
      <button onClick={() => setNewOpen(true)}>New inspection</button>
      {newOpen && (
        <Modal title="Record an inspection" onClose={() => setNewOpen(false)}>
          <form className="card grid" onSubmit={submitInspection}>
        <label>Store (raw material)
          <select value={raw} onChange={(e) => setRaw(e.target.value)} required>
            <option value="">Choose a store</option>
            {rawStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
          </select>
        </label>
        <label>Item
          <select value={itemId} onChange={(e) => setItemId(e.target.value)} required>
            <option value="">Choose an item</option>
            {items.map((i) => <option key={i.item_id} value={i.item_id}>{i.code} – {i.description}</option>)}
          </select>
        </label>
        <label>Inspection type
          <select value={type} onChange={(e) => setType(e.target.value as (typeof TYPES)[number])}>
            {TYPES.map((t) => <option key={t} value={t}>{t}</option>)}
          </select>
        </label>
        <label>Inspected qty
          <input inputMode="decimal" value={inspected} onChange={(e) => setInspected(e.target.value)} required />
        </label>
        <label>Accepted qty
          <input inputMode="decimal" value={accepted} onChange={(e) => setAccepted(e.target.value)} required />
        </label>
        <label>Rejected qty
          <input inputMode="decimal" value={rejected} onChange={(e) => setRejected(e.target.value)} required />
        </label>
        {balanceMessage && <p className="warn full">{balanceMessage}</p>}
        {formError && <p className="error full" role="alert">{formError}</p>}
        <div className="full actions">
          <button type="submit" disabled={busy || !!balanceMessage}>{busy ? "Saving…" : "Save inspection"}</button>
        </div>
      </form>
        </Modal>
      )}

      {created && (
        <div className="card">
          <h3>Post the rejected goods</h3>
          <p>
            Saved: {created.inspected_qty} inspected, {created.accepted_qty} accepted, {created.rejected_qty} rejected.
            Posting moves the rejected quantity into the rejected store at the same value.
          </p>
          {posted ? (
            <p className="ok" role="status">
              Posted. Rejected value moved: {money(posted.rejected_value)}.
              <button className="link" onClick={startNew}>Record another inspection</button>
            </p>
          ) : (
            <div className="grid">
              <label>Rejected store
                <select value={rejectStore} onChange={(e) => setRejectStore(e.target.value)}>
                  <option value="">Choose a store</option>
                  {rejectChoices.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} – {w.name}</option>)}
                </select>
              </label>
              {postError && <p className="error full" role="alert">{postError}</p>}
              <div className="full actions">
                <button onClick={postRejects} disabled={busy || !rejectStore || Number(created.rejected_qty) === 0}>
                  {busy ? "Posting…" : "Post rejects"}
                </button>
              </div>
            </div>
          )}
        </div>
      )}
      {!created && rawChosen && <p className="muted">Store: {rawChosen.name}</p>}
      {created && <p className="muted"><button className="link" onClick={startNew}>Start a new inspection</button></p>}
    </section>
  );
}
