// Production orders: one order holds its job cards, material issues, recorded production, material returns
// and (for owners and users with REPORT.FINANCIAL) its financial report. Live orders are grouped by plant.
import { Fragment, useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, newKey, type Warehouse } from "./api";
import { Modal } from "./Modal";
import { RoutesTab, RouteCheckPanel, type RouteRow } from "./Routes";

const QTY = /^\d+(\.\d{1,3})?$/;

interface LiveOrder { production_order_id: string; doc_number: string; doc_date: string; status: string; item_code: string; planned_qty: string; produced_qty: string }
interface PlantLive { plant_id: string; plant_code: string; plant_name: string; live_count: number; orders: LiveOrder[] }
interface OrderRow extends LiveOrder { item_description: string; plant_id: string; unplanned_qty: string; source_type: "SALES" | "RESERVE"; due_date: string | null; sales_order_no: string | null; customer_name: string | null }
interface OpenLine { sales_order_line_id: string; sales_order_no: string; customer: string; open_qty: string }
interface PlanRow {
  item_id: string; item_code: string; item_description: string; open_so_qty: string; reserve_target: string;
  available_qty: string; in_production_qty: string; to_produce_qty: string; open_lines: OpenLine[] | null;
}
interface BomHead { bom_id: string; parent_code: string; approved_revision: number | null }
interface BomVersion { bom_version_id: string; revision: number; status: string }
interface PlantOpt { plant_id: string; code: string; name: string }

interface Detail {
  order: {
    production_order_id: string; doc_number: string; doc_date: string; status: string; plant_id: string;
    plant_code: string; plant_name: string; item_code: string; item_description: string;
    planned_qty: string; produced_qty: string; close_reason: string | null; close_remark: string | null; closed_at: string | null;
  };
  job_cards: { job_card_id: string; doc_number: string; status: string; qty: string; pending_qty: string }[];
  materials: {
    job_card_id: string; job_doc: string; job_card_material_id: string; component_item_id: string; item_code: string;
    item_description: string; required_qty: string; issued_qty: string; returned_qty: string; consumed_qty: string; at_shop_floor: string;
  }[];
  recorded: {
    production_entry_id: string; entry_type: string; qty: string; reason_code: string | null; remark: string | null;
    entered_at: string; job_doc: string; operator: string | null;
  }[];
  returns: {
    return_request_id: string; job_card_id: string; job_doc: string; status: string; created_at: string;
    decided_at: string | null; decision_remark: string | null; lines: { item_code: string; item_description: string; qty: string }[];
  }[];
}

type DetailTab = "jobs" | "issue" | "recorded" | "returns" | "financial";
type Run = (fn: () => Promise<unknown>, ok: string) => Promise<void>;

export function ProductionOrders({ perms }: { perms: Set<string> }) {
  const [openId, setOpenId] = useState<string | null>(null);
  const [tab, setTab] = useState<"plan" | "plants" | "orders" | "routes">("plan");
  const [creating, setCreating] = useState(false);
  const [reloadKey, setReloadKey] = useState(0);
  if (openId) return <OrderDetail orderId={openId} perms={perms} onBack={() => setOpenId(null)} />;
  return (
    <>
      <div className="section-head">
        <h3>Production orders</h3>
        {perms.has("PRODUCTION.PLAN") && <button type="button" onClick={() => setCreating(true)}>New production order</button>}
      </div>
      <div className="tabs-row" role="tablist">
        <button type="button" role="tab" className={tab === "plan" ? "tab active" : "tab"} onClick={() => setTab("plan")}>Plan</button>
        <button type="button" role="tab" className={tab === "plants" ? "tab active" : "tab"} onClick={() => setTab("plants")}>By plant</button>
        <button type="button" role="tab" className={tab === "orders" ? "tab active" : "tab"} onClick={() => setTab("orders")}>All orders</button>
        <button type="button" role="tab" className={tab === "routes" ? "tab active" : "tab"} onClick={() => setTab("routes")}>Routes</button>
      </div>
      {tab === "plan" && <PlanTab perms={perms} onOrderRaised={() => setTab("orders")} />}
      {tab === "plants" && <LiveByPlant onOpen={setOpenId} />}
      {tab === "orders" && <AllOrders perms={perms} onOpen={setOpenId} reloadKey={reloadKey} />}
      {tab === "routes" && <RoutesTab perms={perms} />}
      {creating && <NewOrderModal onClose={() => setCreating(false)} onDone={() => { setCreating(false); setReloadKey((k) => k + 1); }} />}
    </>
  );
}

// Plan: per product, what customers want, the reserve wanted, what is available and in production, and what
// still has to be produced. A planner raises the order from here, against a customer order line or for reserve.
type QueueRow = {
  sales_order_line_id: string; sales_order_no: string; order_date: string; customer: string; plant_code: string;
  item_code: string; item_description: string; ordered_qty: string; dispatched_qty: string; allocated_qty: string;
  open_qty: string; in_production_qty: string; free_stock_qty: string; allocated_in_plant_qty: string;
  slots: QueueSlot[];
};
type QueueSlot = { schedule_id: string; seq_no: number; due_date: string; qty: string; raised_qty: string };

// Customer orders as the planner sees them: what is open, what is allocated to each order, and what is still free.
function OrderQueue({ perms }: { perms: Set<string> }) {
  const [rows, setRows] = useState<QueueRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [qty, setQty] = useState<Record<string, string>>({});
  const [slotRaise, setSlotRaise] = useState<{ line: QueueRow; slot: QueueSlot } | null>(null);
  const canPlan = perms.has("PRODUCTION.PLAN");
  const load = () => api<{ queue: QueueRow[] }>("GET", "/order-planning").then((r) => setRows(r.queue)).catch((e) => setError(explain(e)));
  useEffect(() => { load(); }, []);
  async function change(line: string, action: "allocate" | "release") {
    const value = qty[line] ?? "";
    if (!QTY.test(value) || Number(value) <= 0) { setError("Enter a quantity greater than zero."); return; }
    setError(null);
    try {
      await api("POST", `/sales-order-lines/${line}/${action}`, { qty: value }, { idempotencyKey: newKey() });
      setQty((q) => ({ ...q, [line]: "" }));
      load();
    } catch (e) { setError(explain(e)); }
  }
  if (error && !rows) return <p className="error" role="alert">{error}</p>;
  if (!rows) return <p>Loading…</p>;
  if (rows.length === 0) return <p className="muted">No open customer orders.</p>;
  return (
    <>
      <h3>Customer orders</h3>
      {error && <p className="error" role="alert">{error}</p>}
      <table>
        <thead>
          <tr><th>Order</th><th>Customer</th><th>Plant</th><th>Product</th><th>Open</th><th>In production</th><th>Allocated</th><th>Free in plant</th><th>Allocate / release</th></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <Fragment key={r.sales_order_line_id}>
            <tr>
              <td>{r.sales_order_no}</td>
              <td>{r.customer}</td>
              <td>{r.plant_code}</td>
              <td>{r.item_code}</td>
              <td>{r.open_qty}</td>
              <td>{r.in_production_qty}</td>
              <td><strong>{r.allocated_qty}</strong></td>
              <td>{r.free_stock_qty}</td>
              <td>
                {canPlan ? (
                  <span>
                    <input size={6} inputMode="decimal" aria-label={`Quantity for ${r.sales_order_no}`} value={qty[r.sales_order_line_id] ?? ""}
                      onChange={(e) => setQty((q) => ({ ...q, [r.sales_order_line_id]: e.target.value }))} />{" "}
                    <button type="button" className="link" onClick={() => change(r.sales_order_line_id, "allocate")}>Allocate</button>{" "}
                    {Number(r.allocated_qty) > 0 && <button type="button" className="link" onClick={() => change(r.sales_order_line_id, "release")}>Release</button>}
                  </span>
                ) : "—"}
              </td>
            </tr>
            {r.slots.length > 0 && (
              <tr>
                <td colSpan={9} className="muted">
                  Delivery schedule: {r.slots.map((sl) => {
                    const left = Number(sl.qty) - Number(sl.raised_qty);
                    return (
                      <span key={sl.schedule_id} style={{ marginRight: 16 }}>
                        Slot {sl.seq_no} due {sl.due_date}: {sl.qty}, raised {sl.raised_qty}{" "}
                        {canPlan && left > 0 && <button type="button" className="link" onClick={() => setSlotRaise({ line: r, slot: sl })}>Raise for this slot</button>}
                      </span>
                    );
                  })}
                </td>
              </tr>
            )}
            </Fragment>
          ))}
        </tbody>
      </table>
      {slotRaise && (
        <NewOrderModal
          prefill={{
            item_id: "", item_code: slotRaise.line.item_code, item_description: slotRaise.line.item_description,
            open_so_qty: slotRaise.line.open_qty, reserve_target: "0", available_qty: "0",
            in_production_qty: slotRaise.line.in_production_qty, to_produce_qty: slotRaise.line.open_qty,
            open_lines: [{ sales_order_line_id: slotRaise.line.sales_order_line_id, sales_order_no: slotRaise.line.sales_order_no, customer: slotRaise.line.customer, open_qty: slotRaise.line.open_qty }],
          }}
          presetSlot={{ line_id: slotRaise.line.sales_order_line_id, schedule_id: slotRaise.slot.schedule_id }}
          onClose={() => setSlotRaise(null)}
          onDone={() => { setSlotRaise(null); load(); }}
        />
      )}
      <p className="muted">Allocated stock is held for that order line; other orders cannot take it. Use Raise order below to produce against an order line or for reserve.</p>
    </>
  );
}

function PlanTab({ perms, onOrderRaised }: { perms: Set<string>; onOrderRaised: () => void }) {
  const [rows, setRows] = useState<PlanRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [raise, setRaise] = useState<PlanRow | null>(null);
  const load = () => api<PlanRow[]>("GET", "/production-planning").then(setRows).catch((e) => setError(explain(e)));
  useEffect(() => { load(); }, []);
  const canPlan = perms.has("PRODUCTION.PLAN");
  async function saveReserve(itemId: string, value: string) {
    if (!QTY.test(value)) { setError("Reserve must be zero or a positive number with up to 3 decimals."); return; }
    setError(null);
    try {
      await api("PUT", `/production-reserve-targets/${itemId}`, { target_qty: value }, { idempotencyKey: newKey() });
      load();
    } catch (e) { setError(explain(e)); }
  }
  if (error && !rows) return <p className="error" role="alert">{error}</p>;
  if (!rows) return <p>Loading…</p>;
  if (rows.length === 0) return <p className="muted">No product has an approved bill of materials yet, so there is nothing to plan.</p>;
  return (
    <>
      <OrderQueue perms={perms} />
      <h3>Products to produce</h3>
      {error && <p className="error" role="alert">{error}</p>}
      <table>
        <thead>
          <tr><th>Product</th><th>Customer orders (open)</th><th>Reserve wanted</th><th>Available</th><th>In production</th><th>To produce</th><th /></tr>
        </thead>
        <tbody>
          {rows.map((r) => (
            <tr key={r.item_id}>
              <td>{r.item_code} <span className="muted">{r.item_description}</span></td>
              <td>{r.open_so_qty}{r.open_lines && r.open_lines.length > 0 && <span className="muted"> · {r.open_lines.map((l) => `${l.sales_order_no} ${l.open_qty}`).join(", ")}</span>}</td>
              <td>
                {canPlan ? <ReserveInput value={r.reserve_target} onSave={(v) => saveReserve(r.item_id, v)} /> : r.reserve_target}
              </td>
              <td>{r.available_qty}</td>
              <td>{r.in_production_qty}</td>
              <td><strong>{r.to_produce_qty}</strong></td>
              <td>{canPlan && Number(r.to_produce_qty) > 0 && <button type="button" className="link" onClick={() => setRaise(r)}>Raise order</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <p className="muted">To produce = customer orders still to deliver + reserve wanted − available − in production. Only products with an approved bill of materials appear here.</p>
      {raise && <NewOrderModal prefill={raise} onClose={() => setRaise(null)} onDone={() => { setRaise(null); onOrderRaised(); }} />}
    </>
  );
}

function ReserveInput({ value, onSave }: { value: string; onSave: (v: string) => void }) {
  const [v, setV] = useState(value);
  useEffect(() => setV(value), [value]);
  return (
    <span>
      <input value={v} onChange={(e) => setV(e.target.value)} inputMode="decimal" size={6} aria-label="Reserve wanted" />{" "}
      {v !== value && <button type="button" className="link" onClick={() => onSave(v)}>Save</button>}
    </span>
  );
}

function LiveByPlant({ onOpen }: { onOpen: (id: string) => void }) {
  const [plants, setPlants] = useState<PlantLive[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<PlantLive[]>("GET", "/dashboard/live-orders").then(setPlants).catch((e) => setError(explain(e)));
  }, []);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!plants) return <p>Loading…</p>;
  if (plants.length === 0) return <p className="muted">No live production orders in any plant. Live means approved and not yet closed.</p>;
  return (
    <>
      {plants.map((p) => (
        <div className="card" key={p.plant_id}>
          <div className="section-head">
            <h3>{p.plant_code} · {p.plant_name}</h3>
            <span>{p.live_count} live {p.live_count === 1 ? "order" : "orders"}</span>
          </div>
          <table>
            <thead><tr><th>Order</th><th>Date</th><th>Item</th><th>Planned</th><th>Good so far</th><th>Status</th><th /></tr></thead>
            <tbody>
              {p.orders.map((o) => (
                <tr key={o.production_order_id}>
                  <td>{o.doc_number}</td><td>{o.doc_date}</td><td>{o.item_code}</td>
                  <td>{o.planned_qty}</td><td>{o.produced_qty}</td><td>{o.status}</td>
                  <td><button type="button" className="link" onClick={() => onOpen(o.production_order_id)}>Open</button></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ))}
    </>
  );
}

function AllOrders({ perms, onOpen, reloadKey }: { perms: Set<string>; onOpen: (id: string) => void; reloadKey: number }) {
  const [rows, setRows] = useState<OrderRow[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () => api<OrderRow[]>("GET", "/production-orders").then(setRows).catch((e) => setError(explain(e)));
  async function approveOrder(id: string) {
    setError(null);
    try {
      await api("POST", `/production-orders/${id}/approve`, {}, { idempotencyKey: newKey() });
      load();
    } catch (e) { setError(explain(e)); }
  }
  useEffect(() => { load(); }, [reloadKey]);
  return (
    <>
      {error && <p className="error" role="alert">{error}</p>}
      {!rows ? <p>Loading…</p> : rows.length === 0 ? (
        <p className="muted">No production orders yet. Create one from an approved BOM, then cut job cards from it.</p>
      ) : (
        <table>
          <thead><tr><th>Order</th><th>Date</th><th>For</th><th>Due</th><th>Item</th><th>Planned</th><th>Good</th><th>Status</th><th /></tr></thead>
          <tbody>
            {rows.map((o) => (
              <tr key={o.production_order_id}>
                <td>{o.doc_number}</td><td>{o.doc_date}</td>
                <td>{o.source_type === "SALES" ? `${o.sales_order_no ?? ""}${o.customer_name ? ` · ${o.customer_name}` : ""}` : "Reserve stock"}</td>
                <td>{o.due_date ?? "–"}</td><td>{o.item_code}</td>
                <td>{o.planned_qty}</td><td>{o.produced_qty}</td><td>{o.status}</td>
                <td>
                  <button type="button" className="link" onClick={() => onOpen(o.production_order_id)}>Open</button>
                  {o.status === "SUBMITTED" && perms.has("PRODUCTION.PLAN") && (
                    <button type="button" className="link" onClick={() => approveOrder(o.production_order_id)}>Approve</button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function NewOrderModal({ prefill, presetSlot, onClose, onDone }: { prefill?: PlanRow; presetSlot?: { line_id: string; schedule_id: string }; onClose: () => void; onDone: () => void }) {
  const [boms, setBoms] = useState<BomHead[]>([]);
  const [plants, setPlants] = useState<PlantOpt[]>([]);
  const [bom, setBom] = useState("");
  const [plant, setPlant] = useState("");
  const [date, setDate] = useState(new Date().toISOString().slice(0, 10));
  const [due, setDue] = useState("");
  const [source, setSource] = useState("RESERVE");
  const [qty, setQty] = useState(prefill ? prefill.to_produce_qty : "");
  const [routes, setRoutes] = useState<RouteRow[]>([]);
  const [routeId, setRouteId] = useState("");
  const [slots, setSlots] = useState<{ schedule_id: string; due_date: string; qty: string; raised_qty: string }[]>([]);
  const [slotId, setSlotId] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Opened from a plan row, the lines are that row's. Opened from the top button, the form loads the open order lines
  // and offers those for the product of the chosen bill of materials.
  const [queueLines, setQueueLines] = useState<(OpenLine & { item_code: string })[]>([]);
  useEffect(() => {
    if (prefill) return;
    api<{ queue: QueueRow[] }>("GET", "/order-planning")
      .then((r) => setQueueLines(r.queue.map((q) => ({ sales_order_line_id: q.sales_order_line_id, sales_order_no: q.sales_order_no, customer: q.customer, open_qty: q.open_qty, item_code: q.item_code }))))
      .catch(() => setQueueLines([]));
  }, []);
  const bomCode = boms.find((b) => b.bom_id === bom)?.parent_code;
  const lines: OpenLine[] = prefill ? (prefill.open_lines ?? []) : queueLines.filter((l) => l.item_code === bomCode);
  useEffect(() => {
    // If the chosen product changes, drop an order line that is no longer offered.
    if (source !== "RESERVE" && !lines.some((l) => l.sales_order_line_id === source)) setSource("RESERVE");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [bom, queueLines]);
  useEffect(() => {
    Promise.all([api<BomHead[]>("GET", "/boms"), api<PlantOpt[]>("GET", "/lookups/plants"), api<RouteRow[]>("GET", "/routes")]).then(([b, p, rt]) => {
      const approved = b.filter((x) => x.approved_revision !== null);
      setBoms(approved);
      setRoutes(rt.filter((r) => r.is_active));
      const match = prefill ? approved.find((x) => x.parent_code === prefill.item_code) : undefined;
      setBom(match?.bom_id ?? approved[0]?.bom_id ?? "");
      setPlants(p);
      setPlant(p[0]?.plant_id ?? "");
      if (lines.length > 0) setSource(presetSlot?.line_id ?? lines[0].sales_order_line_id);
    }).catch((e) => setError(explain(e)));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  // When the order is for a customer line that has a delivery schedule, the planner raises against a slot.
  useEffect(() => {
    setSlotId("");
    if (source === "RESERVE") { setSlots([]); return; }
    api<{ slots: { schedule_id: string; due_date: string; qty: string; raised_qty: string }[] }>("GET", `/sales-order-lines/${source}/schedule`)
      .then((r) => setSlots(r.slots))
      .catch(() => setSlots([]));
  }, [source]);
  // Raised from a slot on the plan: pick that slot once its line's slots have loaded.
  const presetDone = useRef(false);
  useEffect(() => {
    if (presetSlot && !presetDone.current && slots.some((x) => x.schedule_id === presetSlot.schedule_id)) {
      presetDone.current = true;
      pickSlot(presetSlot.schedule_id);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [slots]);
  function pickSlot(id: string) {
    setSlotId(id);
    const slot = slots.find((x) => x.schedule_id === id);
    if (!slot) return;
    setDue(slot.due_date);
    setQty(String(Number(slot.qty) - Number(slot.raised_qty)));
  }
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) { setError("Quantity must be a positive number with up to 3 decimals."); return; }
    if (due && due < date) { setError("The due date cannot be before the order date."); return; }
    setBusy(true);
    try {
      const versions = await api<BomVersion[]>("GET", `/boms/${bom}/versions`);
      const approved = versions.find((v) => v.status === "APPROVED");
      if (!approved) throw new Error("This BOM has no approved version.");
      const body: Record<string, unknown> = { bom_version_id: approved.bom_version_id, plant_id: plant, doc_date: date, qty };
      if (slotId) body.schedule_id = slotId;
      else if (source !== "RESERVE") body.sales_order_line_id = source;
      if (routeId) body.route_id = routeId;
      if (due) body.due_date = due;
      await api("POST", "/production-orders", body, { idempotencyKey: newKey() });
      onDone();
    } catch (err) {
      setError(err instanceof Error && !("status" in err) ? err.message : explain(err));
    } finally {
      setBusy(false);
    }
  }
  return (
    <Modal title="New production order" onClose={onClose}>
      <form className="grid" onSubmit={submit}>
        <label>Bill of materials
          <select value={bom} onChange={(e) => setBom(e.target.value)}>
            {boms.map((b) => <option key={b.bom_id} value={b.bom_id}>{b.parent_code}</option>)}
          </select>
        </label>
        <label>Plant
          <select value={plant} onChange={(e) => setPlant(e.target.value)}>
            {plants.map((p) => <option key={p.plant_id} value={p.plant_id}>{p.code} · {p.name}</option>)}
          </select>
        </label>
        <label>Date <input type="date" value={date} onChange={(e) => setDate(e.target.value)} /></label>
        {slots.length > 0 && (
          <label>Delivery slot
            <select value={slotId} onChange={(e) => pickSlot(e.target.value)}>
              <option value="">Whole line (no slot)</option>
              {slots.map((x) => (
                <option key={x.schedule_id} value={x.schedule_id}>{x.due_date} · {x.qty} · left {Number(x.qty) - Number(x.raised_qty)}</option>
              ))}
            </select>
          </label>
        )}
        <label>For
          <select value={source} onChange={(e) => setSource(e.target.value)}>
            {lines.map((l) => <option key={l.sales_order_line_id} value={l.sales_order_line_id}>{l.sales_order_no} · {l.customer} · open {l.open_qty}</option>)}
            <option value="RESERVE">Reserve stock</option>
          </select>
        </label>
        <label>Due date <input type="date" value={due} onChange={(e) => setDue(e.target.value)} /></label>
        <label>Route
          <select value={routeId} onChange={(e) => setRouteId(e.target.value)}>
            <option value="">No route (bill of materials only)</option>
            {routes.filter((r) => r.item_code === boms.find((b) => b.bom_id === bom)?.parent_code).map((r) => (
              <option key={r.route_id} value={r.route_id}>{r.code} – {r.name}</option>
            ))}
          </select>
        </label>
        <label>Quantity <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="decimal" /></label>
        {routeId && <RouteCheckPanel routeId={routeId} qty={qty} />}
        {error && <p className="error full" role="alert">{error}</p>}
        <button type="submit" disabled={busy || !bom || !plant}>Create production order</button>
      </form>
    </Modal>
  );
}

function OrderDetail({ orderId, perms, onBack }: { orderId: string; perms: Set<string>; onBack: () => void }) {
  const [d, setD] = useState<Detail | null>(null);
  const [tab, setTab] = useState<DetailTab>("jobs");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [closing, setClosing] = useState(false);
  const reload = async () => {
    try { setD(await api<Detail>("GET", `/production-orders/${orderId}/detail`)); } catch (e) { setError(explain(e)); }
  };
  useEffect(() => { reload(); }, [orderId]);
  const run: Run = async (fn, ok) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
      setNotice(ok);
      await reload();
    } catch (e) {
      setError(explain(e));
    }
  };
  if (!d) {
    return (
      <>
        <button type="button" className="link" onClick={onBack}>← All production orders</button>
        {error ? <p className="error" role="alert">{error}</p> : <p>Loading…</p>}
      </>
    );
  }
  const open = d.order.status === "APPROVED" || d.order.status === "PARTIALLY_COMPLETED";
  const tabs: [DetailTab, string][] = [["jobs", "Job cards"], ["issue", "Material issue"], ["recorded", "Recorded production"], ["returns", "Material return"]];
  if (perms.has("REPORT.FINANCIAL")) tabs.push(["financial", "Financial report"]);
  return (
    <>
      <button type="button" className="link" onClick={onBack}>← All production orders</button>
      <div className="section-head">
        <div>
          <h3>{d.order.doc_number} · {d.order.item_code} {d.order.item_description}</h3>
          <p className="muted">{d.order.plant_code} · {d.order.doc_date} · {d.order.status} · planned {d.order.planned_qty}, good {d.order.produced_qty}</p>
          {d.order.close_reason && <p>Closed short ({d.order.close_reason}): {d.order.close_remark}</p>}
        </div>
        {open && perms.has("PRODUCTION.CLOSE") && <button type="button" onClick={() => setClosing(true)}>Close order</button>}
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {notice && <p className="ok" role="status">{notice}</p>}
      <div className="tabs-row" role="tablist">
        {tabs.map(([key, label]) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} className={tab === key ? "tab active" : "tab"} onClick={() => setTab(key)}>{label}</button>
        ))}
      </div>
      {tab === "jobs" && <JobCardsTab d={d} open={open} perms={perms} run={run} />}
      {tab === "issue" && <MaterialIssueTab d={d} open={open} perms={perms} run={run} />}
      {tab === "recorded" && <RecordedTab d={d} open={open} perms={perms} run={run} />}
      {tab === "returns" && <ReturnsTab d={d} perms={perms} run={run} />}
      {tab === "financial" && perms.has("REPORT.FINANCIAL") && <FinancialTab orderId={orderId} />}
      {closing && (
        <CloseModal d={d} onClose={() => setClosing(false)} onDone={(msg) => { setClosing(false); setNotice(msg); reload(); }} />
      )}
    </>
  );
}

function JobCardsTab({ d, open, perms, run }: { d: Detail; open: boolean; perms: Set<string>; run: Run }) {
  const planned = Number(d.order.planned_qty);
  const cut = d.job_cards.reduce((sum, j) => sum + Number(j.qty), 0);
  const unplanned = Math.max(0, planned - cut);
  const [qty, setQty] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  const cutJob = async (e: FormEvent) => {
    e.preventDefault();
    const q = qty || String(unplanned);
    if (!QTY.test(q) || Number(q) <= 0) { setFormError("Quantity must be a positive number with up to 3 decimals."); return; }
    if (Number(q) > unplanned) { setFormError(`Only ${unplanned} is left to cut on this order.`); return; }
    setFormError(null);
    await run(() => api("POST", "/job-cards", { production_order_id: d.order.production_order_id, qty: q }, { idempotencyKey: newKey() }), "Job card cut.");
    setQty("");
  };
  const entry = (jobId: string, entryType: string, label: string) =>
    run(() => api("POST", `/job-cards/${jobId}/entries`, { entry_type: entryType }, { idempotencyKey: newKey() }), `${label} recorded.`);
  return (
    <>
      {open && perms.has("PRODUCTION.PLAN") && unplanned > 0 && (
        <form className="row" onSubmit={cutJob}>
          <label>Quantity to cut <input value={qty} placeholder={String(unplanned)} onChange={(e) => setQty(e.target.value)} inputMode="decimal" /></label>
          <button type="submit">Cut job card</button>
          {formError && <p className="error full" role="alert">{formError}</p>}
        </form>
      )}
      {d.job_cards.length === 0 ? <p className="muted">No job cards yet. Cut one for this order.</p> : (
        <table>
          <thead><tr><th>Job card</th><th>Status</th><th>Qty</th><th>Still to produce</th><th /></tr></thead>
          <tbody>
            {d.job_cards.map((j) => (
              <tr key={j.job_card_id}>
                <td>{j.doc_number}</td><td>{j.status}</td><td>{j.qty}</td><td>{j.pending_qty}</td>
                <td>
                  {j.status === "DRAFT" && perms.has("PRODUCTION.ENTRY") && (
                    <button type="button" onClick={() => run(() => api("POST", `/job-cards/${j.job_card_id}/release`, {}, { idempotencyKey: newKey() }), "Job released.")}>Release</button>
                  )}
                  {j.status === "RELEASED" && perms.has("PRODUCTION.ENTRY") && (
                    <button type="button" onClick={() => entry(j.job_card_id, "START", "Start")}>Start</button>
                  )}
                  {j.status === "IN_PROGRESS" && perms.has("PRODUCTION.ENTRY") && (
                    <>
                      <button type="button" onClick={() => entry(j.job_card_id, "PAUSE", "Pause")}>Pause</button>{" "}
                      <button type="button" onClick={() => entry(j.job_card_id, "RESUME", "Resume")}>Resume</button>{" "}
                      <button type="button" onClick={() => entry(j.job_card_id, "COMPLETE", "Complete")}>Complete</button>
                    </>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function MaterialIssueTab({ d, open, perms, run }: { d: Detail; open: boolean; perms: Set<string>; run: Run }) {
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [jobId, setJobId] = useState("");
  const [itemId, setItemId] = useState("");
  const [qty, setQty] = useState("");
  const [raw, setRaw] = useState("");
  const [wip, setWip] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => {
    api<Warehouse[]>("GET", "/warehouses").then((w) => {
      const here = w.filter((x) => x.plant_id === d.order.plant_id);
      setWarehouses(here);
      setRaw(here.find((x) => x.kind === "RAW")?.warehouse_id ?? "");
      setWip(here.find((x) => x.kind === "WIP")?.warehouse_id ?? "");
    }).catch(() => setWarehouses([]));
  }, [d.order.plant_id]);
  const issuable = d.job_cards.filter((j) => j.status === "RELEASED" || j.status === "IN_PROGRESS");
  const job = jobId || issuable[0]?.job_card_id || "";
  const items = d.materials.filter((m) => m.job_card_id === job);
  const item = itemId && items.some((m) => m.component_item_id === itemId) ? itemId : items[0]?.component_item_id ?? "";
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) { setFormError("Quantity must be a positive number with up to 3 decimals."); return; }
    setFormError(null);
    await run(() => api("POST", `/job-cards/${job}/issues`, { raw_warehouse_id: raw, wip_warehouse_id: wip, item_id: item, qty }, { idempotencyKey: newKey() }), "Material issued to the shop floor.");
    setQty("");
  };
  return (
    <>
      {open && perms.has("PRODUCTION.ISSUE") && issuable.length > 0 && (
        <form className="row" onSubmit={submit}>
          <label>Job card
            <select value={job} onChange={(e) => setJobId(e.target.value)}>
              {issuable.map((j) => <option key={j.job_card_id} value={j.job_card_id}>{j.doc_number} ({j.status})</option>)}
            </select>
          </label>
          <label>Material
            <select value={item} onChange={(e) => setItemId(e.target.value)}>
              {items.map((m) => <option key={m.component_item_id} value={m.component_item_id}>{m.item_code} · {m.item_description}</option>)}
            </select>
          </label>
          <label>Quantity <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="decimal" /></label>
          <label>From raw store
            <select value={raw} onChange={(e) => setRaw(e.target.value)}>
              {warehouses.filter((w) => w.kind === "RAW").map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} · {w.name}</option>)}
            </select>
          </label>
          <label>To WIP store
            <select value={wip} onChange={(e) => setWip(e.target.value)}>
              {warehouses.filter((w) => w.kind === "WIP").map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} · {w.name}</option>)}
            </select>
          </label>
          <button type="submit">Issue to shop floor</button>
          {formError && <p className="error full" role="alert">{formError}</p>}
        </form>
      )}
      {open && issuable.length === 0 && <p className="muted">Release and start a job card before issuing material.</p>}
      {d.materials.length === 0 ? <p className="muted">No materials yet. They come from the bill of materials when a job card is cut.</p> : (
        <table>
          <thead><tr><th>Job card</th><th>Material</th><th>Required</th><th>Issued</th><th>Returned</th><th>Consumed</th><th>At shop floor</th></tr></thead>
          <tbody>
            {d.materials.map((m) => (
              <tr key={m.job_card_material_id}>
                <td>{m.job_doc}</td><td>{m.item_code} · {m.item_description}</td><td>{m.required_qty}</td>
                <td>{m.issued_qty}</td><td>{m.returned_qty}</td><td>{m.consumed_qty}</td><td>{m.at_shop_floor}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function RecordedTab({ d, open, perms, run }: { d: Detail; open: boolean; perms: Set<string>; run: Run }) {
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [jobId, setJobId] = useState("");
  const [type, setType] = useState<"PRODUCED" | "REJECTED" | "SCRAP">("PRODUCED");
  const [qty, setQty] = useState("");
  const [remark, setRemark] = useState("");
  const [wip, setWip] = useState("");
  const [fg, setFg] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => {
    api<Warehouse[]>("GET", "/warehouses").then((w) => {
      const here = w.filter((x) => x.plant_id === d.order.plant_id);
      setWarehouses(here);
      setWip(here.find((x) => x.kind === "WIP")?.warehouse_id ?? "");
      setFg(here.find((x) => x.kind === "FINISHED")?.warehouse_id ?? "");
    }).catch(() => setWarehouses([]));
  }, [d.order.plant_id]);
  const running = d.job_cards.filter((j) => j.status === "IN_PROGRESS");
  const job = running.find((j) => j.job_card_id === jobId) ? jobId : running[0]?.job_card_id ?? "";
  const pending = Number(running.find((j) => j.job_card_id === job)?.pending_qty ?? 0);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!QTY.test(qty) || Number(qty) <= 0) { setFormError("Quantity must be a positive number with up to 3 decimals."); return; }
    if (Number(qty) > pending) { setFormError(`Only ${pending} is still to produce on this job card.`); return; }
    setFormError(null);
    const body: Record<string, unknown> = { output_type: type, qty, remark: remark.trim() };
    if (type === "PRODUCED") { body.wip_warehouse_id = wip; body.fg_warehouse_id = fg; }
    await run(() => api("POST", `/job-cards/${job}/outputs`, body, { idempotencyKey: newKey() }), "Production recorded.");
    setQty("");
    setRemark("");
  };
  return (
    <>
      {open && perms.has("PRODUCTION.PRODUCE") && running.length > 0 && (
        <form className="row" onSubmit={submit}>
          <label>Job card
            <select value={job} onChange={(e) => setJobId(e.target.value)}>
              {running.map((j) => <option key={j.job_card_id} value={j.job_card_id}>{j.doc_number} · {j.pending_qty} to produce</option>)}
            </select>
          </label>
          <label>Output
            <select value={type} onChange={(e) => setType(e.target.value as typeof type)}>
              <option value="PRODUCED">Good</option>
              <option value="REJECTED">Rejected</option>
              <option value="SCRAP">Scrap</option>
            </select>
          </label>
          <label>Quantity <input value={qty} onChange={(e) => setQty(e.target.value)} inputMode="decimal" /></label>
          <label>Remark <input value={remark} onChange={(e) => setRemark(e.target.value)} placeholder="Why less than planned, or what was rejected" /></label>
          {type === "PRODUCED" && (
            <>
              <label>WIP store
                <select value={wip} onChange={(e) => setWip(e.target.value)}>
                  {warehouses.filter((w) => w.kind === "WIP").map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} · {w.name}</option>)}
                </select>
              </label>
              <label>Finished goods store
                <select value={fg} onChange={(e) => setFg(e.target.value)}>
                  {warehouses.filter((w) => w.kind === "FINISHED").map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} · {w.name}</option>)}
                </select>
              </label>
            </>
          )}
          <button type="submit">Record production</button>
          {formError && <p className="error full" role="alert">{formError}</p>}
        </form>
      )}
      {open && running.length === 0 && <p className="muted">Start a job card before recording production.</p>}
      {d.recorded.length === 0 ? <p className="muted">Nothing recorded yet for this order.</p> : (
        <table>
          <thead><tr><th>When</th><th>Job card</th><th>Output</th><th>Qty</th><th>Reason</th><th>Remark</th><th>By</th></tr></thead>
          <tbody>
            {d.recorded.map((r) => (
              <tr key={r.production_entry_id}>
                <td>{r.entered_at.slice(0, 16).replace("T", " ")}</td><td>{r.job_doc}</td>
                <td>{r.entry_type === "PRODUCED" ? "Good" : r.entry_type === "REJECTED" ? "Rejected" : "Scrap"}</td>
                <td>{r.qty}</td><td>{r.reason_code ?? ""}</td><td>{r.remark ?? ""}</td><td>{r.operator ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </>
  );
}

function ReturnsTab({ d, perms, run }: { d: Detail; perms: Set<string>; run: Run }) {
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [raw, setRaw] = useState("");
  const [wip, setWip] = useState("");
  const [declining, setDeclining] = useState<string | null>(null);
  const [declineRemark, setDeclineRemark] = useState("");
  const [formError, setFormError] = useState<string | null>(null);
  useEffect(() => {
    api<Warehouse[]>("GET", "/warehouses").then((w) => {
      const here = w.filter((x) => x.plant_id === d.order.plant_id);
      setWarehouses(here);
      setRaw(here.find((x) => x.kind === "RAW")?.warehouse_id ?? "");
      setWip(here.find((x) => x.kind === "WIP")?.warehouse_id ?? "");
    }).catch(() => setWarehouses([]));
  }, [d.order.plant_id]);
  const canConfirm = perms.has("STORE.CONFIRM");
  if (d.returns.length === 0) {
    return <p className="muted">No material to return. A return request appears here when an order is closed with material still at the shop floor.</p>;
  }
  return (
    <>
      {canConfirm && d.returns.some((r) => r.status === "PENDING") && (
        <div className="row">
          <label>From the shop floor into raw store
            <select value={raw} onChange={(e) => setRaw(e.target.value)}>
              {warehouses.filter((w) => w.kind === "RAW").map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} · {w.name}</option>)}
            </select>
          </label>
          <label>Shop floor WIP store
            <select value={wip} onChange={(e) => setWip(e.target.value)}>
              {warehouses.filter((w) => w.kind === "WIP").map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code} · {w.name}</option>)}
            </select>
          </label>
          {formError && <p className="error full" role="alert">{formError}</p>}
        </div>
      )}
      <table>
        <thead><tr><th>Job card</th><th>Material to return</th><th>Status</th><th>Decision</th><th /></tr></thead>
        <tbody>
          {d.returns.map((r) => (
            <tr key={r.return_request_id}>
              <td>{r.job_doc}</td>
              <td>{r.lines.map((l) => `${l.qty} × ${l.item_code}`).join(", ")}</td>
              <td>{r.status}</td>
              <td>{r.decision_remark ?? (r.decided_at ? `decided ${r.decided_at.slice(0, 10)}` : "")}</td>
              <td>
                {canConfirm && r.status === "PENDING" && (
                  declining === r.return_request_id ? (
                    <>
                      <input value={declineRemark} placeholder="Reason for declining" onChange={(e) => setDeclineRemark(e.target.value)} />{" "}
                      <button type="button" onClick={() => run(() => api("POST", `/material-return-requests/${r.return_request_id}/reject`, { remark: declineRemark }, { idempotencyKey: newKey() }), "Return declined.")}>Decline</button>
                    </>
                  ) : (
                    <>
                      <button type="button" onClick={() => {
                        if (!raw || !wip) { setFormError("Choose the raw store and the WIP store first."); return; }
                        setFormError(null);
                        run(() => api("POST", `/material-return-requests/${r.return_request_id}/confirm`, { raw_warehouse_id: raw, wip_warehouse_id: wip }, { idempotencyKey: newKey() }), "Material returned to the store.");
                      }}>Confirm return</button>{" "}
                      <button type="button" className="link" onClick={() => setDeclining(r.return_request_id)}>Decline</button>
                    </>
                  )
                )}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function FinancialTab({ orderId }: { orderId: string }) {
  const [data, setData] = useState<{ order: Record<string, string | null>; jobs: Record<string, string>[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    api<{ order: Record<string, string | null>; jobs: Record<string, string>[] }>("GET", `/production-orders/${orderId}/financial`)
      .then(setData).catch((e) => setError(explain(e)));
  }, [orderId]);
  if (error) return <p className="error" role="alert">{error}</p>;
  if (!data) return <p>Loading…</p>;
  const o = data.order;
  const money = (v: string | null | undefined) => (v === null || v === undefined ? "—" : Number(v).toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 }));
  return (
    <>
      <table>
        <tbody>
          <tr><td>Good units</td><td>{o.good_qty}</td></tr>
          <tr><td>Rejected units</td><td>{o.rejected_qty}</td></tr>
          <tr><td>Scrap units</td><td>{o.scrap_qty}</td></tr>
          <tr><td>Material issued</td><td>{money(o.material_issued)}</td></tr>
          <tr><td>Material returned</td><td>{money(o.material_returned)}</td></tr>
          <tr><td>Material consumed</td><td>{money(o.material_consumed)}</td></tr>
          <tr><td>Material still at the shop floor</td><td>{money(o.material_at_shop_floor)}</td></tr>
          <tr><td>Finished goods value</td><td>{money(o.finished_goods_value)}</td></tr>
          <tr><td>Material cost per good unit</td><td>{money(o.material_cost_per_good_unit)}</td></tr>
        </tbody>
      </table>
      <p className="muted">Material cost only. Labour and overhead are not included yet.</p>
      <table>
        <thead><tr><th>Job card</th><th>Status</th><th>Issued</th><th>Consumed</th><th>Finished goods</th></tr></thead>
        <tbody>
          {data.jobs.map((j) => (
            <tr key={j.doc_number}>
              <td>{j.doc_number}</td><td>{j.status}</td><td>{money(j.material_issued)}</td><td>{money(j.material_consumed)}</td><td>{money(j.finished_goods_value)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </>
  );
}

function CloseModal({ d, onClose, onDone }: { d: Detail; onClose: () => void; onDone: (msg: string) => void }) {
  const [reasons, setReasons] = useState<{ code: string; label: string; is_active: boolean }[]>([]);
  const [reason, setReason] = useState("");
  const [remark, setRemark] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    api<{ code: string; label: string; is_active: boolean }[]>("GET", "/remark-reasons")
      .then((r) => { const active = r.filter((x) => x.is_active); setReasons(active); setReason(active[0]?.code ?? ""); })
      .catch((e) => setError(explain(e)));
  }, []);
  const good = Number(d.order.produced_qty);
  const planned = Number(d.order.planned_qty);
  const short = good < planned;
  const notDone = d.job_cards.filter((j) => j.status !== "COMPLETED");
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const body = short ? { reason_code: reason, remark: remark.trim() } : {};
      const r = await api<{ status: string; material_return_requests: number }>("POST", `/production-orders/${d.order.production_order_id}/close`, body, { idempotencyKey: newKey() });
      const parts = [r.status === "CLOSED" ? `Order closed short at ${good} of ${planned}.` : "Order completed."];
      if (r.material_return_requests > 0) parts.push(`${r.material_return_requests} material return request${r.material_return_requests === 1 ? "" : "s"} sent to the store to confirm.`);
      onDone(parts.join(" "));
    } catch (err) {
      setError(explain(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Modal title="Close production order" onClose={onClose}>
      <form className="grid" onSubmit={submit}>
        <p>Good so far: <strong>{good}</strong> of <strong>{planned}</strong>.</p>
        {notDone.length > 0 && <p className="error full">Complete these job cards first: {notDone.map((j) => j.doc_number).join(", ")}.</p>}
        {short ? (
          <>
            <p className="full">The order is short by {planned - good}. Choose a reason and write a remark. Material still at the shop floor will go to the store as a return request for confirmation.</p>
            <label>Reason
              <select value={reason} onChange={(e) => setReason(e.target.value)}>
                {reasons.map((r) => <option key={r.code} value={r.code}>{r.label}</option>)}
              </select>
            </label>
            <label className="full">Remark <input value={remark} onChange={(e) => setRemark(e.target.value)} /></label>
          </>
        ) : (
          <p className="full">Every unit is good. Closing completes the order and sends any material left at the shop floor to the store as a return request.</p>
        )}
        {error && <p className="error full" role="alert">{error}</p>}
        <button type="submit" disabled={busy || notDone.length > 0 || (short && (!reason || !remark.trim()))}>Close order</button>
      </form>
    </Modal>
  );
}
