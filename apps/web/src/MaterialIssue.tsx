// Store issue: stores issue approved material requests from the shop floor. Issuing is a store job, not a planner job.
import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, explain, newKey, type Warehouse } from "./api";
import { Modal } from "./Modal";

interface RequestRow {
  request_id: string;
  doc_number: string;
  status: string;
  qty: string;
  issued_qty: string;
  outstanding_qty: string;
  job_card_id: string;
  job_doc: string;
  production_order: string | null;
  item_id: string;
  item_code: string;
  item_description: string;
  plant_code: string;
  requested_on: string;
}

const QTY = /^\d+(\.\d{1,3})?$/;

export function MaterialIssue() {
  const [rows, setRows] = useState<RequestRow[]>([]);
  const [warehouses, setWarehouses] = useState<Warehouse[]>([]);
  const [show, setShow] = useState<"approved" | "all">("approved");
  const [active, setActive] = useState<RequestRow | null>(null);
  const [raw, setRaw] = useState("");
  const [wip, setWip] = useState("");
  const [qty, setQty] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState<{ kind: "ok" | "error"; text: string } | null>(null);
  const key = useRef<string | null>(null);

  async function load() {
    setRows(await api<RequestRow[]>("GET", "/material-requests"));
  }

  // Point 6: material requests raised on the shop floor appear here by themselves (checked every 20 seconds, and on demand).
  useEffect(() => {
    const tick = () => { load().catch(() => undefined); };
    const timer = window.setInterval(tick, 20000);
    return () => window.clearInterval(timer);
  }, []);

  useEffect(() => {
    load().catch((err) => setMessage({ kind: "error", text: explain(err) }));
    api<Warehouse[]>("GET", "/warehouses").then((w) => {
      setWarehouses(w);
      setRaw(w.find((x) => x.kind === "RAW")?.warehouse_id ?? "");
      setWip(w.find((x) => x.kind === "WIP")?.warehouse_id ?? "");
    }).catch(() => undefined);
  }, []);

  const rawStores = warehouses.filter((w) => w.kind === "RAW");
  const wipStores = warehouses.filter((w) => w.kind === "WIP");
  const visible = rows.filter((r) => show === "all" || r.status === "APPROVED");

  function open(r: RequestRow) {
    setActive(r);
    setQty(r.outstanding_qty);
    key.current = null;
    setMessage(null);
  }

  async function issue(e: FormEvent) {
    e.preventDefault();
    if (!active) return;
    if (!QTY.test(qty) || Number(qty) <= 0) {
      setMessage({ kind: "error", text: "Quantity must be a positive number with up to 3 decimals." });
      return;
    }
    setBusy(true);
    setMessage(null);
    key.current ??= newKey();
    try {
      const r = await api<{ issued_value: string }>("POST", `/material-requests/${active.request_id}/issue`,
        { raw_warehouse_id: raw, wip_warehouse_id: wip, qty }, { idempotencyKey: key.current });
      key.current = null;
      setMessage({ kind: "ok", text: `Issued ${qty} of ${active.item_code} for ${active.job_doc}. Value ${r.issued_value}.` });
      setActive(null);
      await load();
    } catch (err) {
      setMessage({ kind: "error", text: explain(err) });
    } finally {
      setBusy(false);
    }
  }

  return (
    <section>
      <div className="row">
        <h2>Material issue to shop floor</h2>
        <button type="button" className="secondary" onClick={() => void load().catch((err) => setMessage({ kind: "error", text: explain(err) }))}>Refresh</button>
      </div>
      <p className="muted">Approved material requests from the shop floor. Issue the approved quantity from stores; the job is charged when the material is issued.</p>
      {message && <p className={message.kind === "ok" ? "ok full" : "error full"} role={message.kind === "error" ? "alert" : "status"}>{message.text}</p>}

      <div className="grid">
        <button className={show === "approved" ? undefined : "secondary"} onClick={() => setShow("approved")}>To issue</button>
        <button className={show === "all" ? undefined : "secondary"} onClick={() => setShow("all")}>All requests</button>
      </div>

      <table>
        <thead>
          <tr><th>Request</th><th>Job</th><th>Production order</th><th>Item</th><th className="num">Asked</th><th className="num">Issued</th><th className="num">To issue</th><th>Status</th><th>Requested</th><th></th></tr>
        </thead>
        <tbody>
          {visible.length === 0 && <tr><td colSpan={10} className="muted">Nothing waiting to be issued.</td></tr>}
          {visible.map((r) => (
            <tr key={r.request_id}>
              <td>{r.doc_number}</td>
              <td>{r.job_doc}</td>
              <td>{r.production_order ?? ""}</td>
              <td>{r.item_code} – {r.item_description}</td>
              <td className="num">{r.qty}</td>
              <td className="num">{r.issued_qty}</td>
              <td className="num">{r.outstanding_qty}</td>
              <td>{r.status}</td>
              <td>{r.requested_on}</td>
              <td>{r.status === "APPROVED" && <button onClick={() => open(r)}>Issue</button>}</td>
            </tr>
          ))}
        </tbody>
      </table>

      {active && (
        <Modal title="Issue material" onClose={() => setActive(null)}>
          <form className="card grid" onSubmit={issue}>
            <h3 className="full">Issue {active.item_code} for {active.job_doc}</h3>
            <p className="muted full">Request {active.doc_number}: approved {active.qty}, issued {active.issued_qty}, {active.outstanding_qty} to go.</p>
            <label>Quantity to issue
              <input inputMode="decimal" value={qty} onChange={(e) => setQty(e.target.value)} required />
            </label>
            <label>From store
              <select value={raw} onChange={(e) => setRaw(e.target.value)}>
                {rawStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
              </select>
            </label>
            <label>To shop floor (WIP)
              <select value={wip} onChange={(e) => setWip(e.target.value)}>
                {wipStores.map((w) => <option key={w.warehouse_id} value={w.warehouse_id}>{w.code}</option>)}
              </select>
            </label>
            <div className="full actions"><button type="submit" disabled={busy}>Issue</button></div>
          </form>
        </Modal>
      )}
    </section>
  );
}
