// Point 17: owner report of cost and time per finished or semi-finished item. Read-only.
import { useEffect, useState } from "react";
import { api, explain } from "./api";

interface Row {
  item_code: string; item_description: string; item_class: string; jobs: number; finished_qty: string;
  material_consumed_value: string; finished_goods_value: string; material_cost_per_unit: string | null;
  active_minutes_total: string; active_minutes_per_unit: string | null;
}

export function ItemCostTime() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Row[]>("GET", "/reports/item-cost-time").then(setRows).catch((e) => setError(explain(e)));
  }, []);

  return (
    <section>
      <div className="page-head">
        <h2>Cost and time by item</h2>
        <p className="muted">Finished and semi-finished items, over all their jobs. Owner and Admin only. Time leaves out paused time.</p>
      </div>
      {error && <p className="error">{error}</p>}
      {!rows && !error && <p className="muted">Loading…</p>}
      {rows && rows.length === 0 && <p className="muted">No completed or running jobs yet for finished or semi-finished items.</p>}
      {rows && rows.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Item</th><th>Description</th><th>Class</th><th className="num">Jobs</th><th className="num">Finished qty</th>
                <th className="num">Material consumed (₹)</th><th className="num">Finished value (₹)</th><th className="num">Material per unit (₹)</th>
                <th className="num">Active minutes</th><th className="num">Minutes per unit</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.item_code}>
                  <td>{r.item_code}</td><td>{r.item_description}</td><td>{r.item_class === "SEMI_FINISHED" ? "Semi-finished" : "Finished"}</td>
                  <td className="num">{r.jobs}</td><td className="num">{r.finished_qty}</td>
                  <td className="num">{r.material_consumed_value}</td><td className="num">{r.finished_goods_value}</td>
                  <td className="num">{r.material_cost_per_unit ?? "—"}</td>
                  <td className="num">{r.active_minutes_total}</td><td className="num">{r.active_minutes_per_unit ?? "—"}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </section>
  );
}
