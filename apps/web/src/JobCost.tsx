// Job cost report (Stage 5C). Read-only: one row per job, and a drill-down to cost per operation.
import { Fragment, useEffect, useState } from "react";
import { api, explain } from "./api";

interface JobCostRow {
  job_card_id: string; doc_number: string; production_order: string; item_code: string; item_description: string;
  job_qty: string; status: string; finished_qty: string; material_issued: string; material_returned: string;
  material_consumed: string; material_at_shop_floor: string; finished_goods_value: string; material_cost_per_finished_unit: string | null;
}
interface OpCostRow {
  operation_code: string | null; operation_name: string | null;
  material_issued: string; material_returned: string; material_consumed: string; material_at_shop_floor: string;
}
interface OpCost { job_card_id: string; operations: OpCostRow[]; total: { material_issued: string; material_returned: string; material_consumed: string; material_at_shop_floor: string } }

export function JobCost() {
  const [rows, setRows] = useState<JobCostRow[] | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [ops, setOps] = useState<OpCost | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Point 20: material loss by job. A loss is highlighted only on a completed job.
  const [losses, setLosses] = useState<{ job_card_id: string; doc_number: string; item_code: string; status: string; issued_qty: string; returned_qty: string; consumed_qty: string; loss_qty: string; loss_value?: string; flagged: boolean }[] | null>(null);

  useEffect(() => {
    api<JobCostRow[]>("GET", "/job-cost-report").then(setRows).catch((e) => setError(explain(e)));
    api<typeof losses>("GET", "/reports/material-loss").then(setLosses).catch(() => setLosses(null));
  }, []);

  async function toggle(jobId: string) {
    if (open === jobId) { setOpen(null); setOps(null); return; }
    setOpen(jobId);
    setOps(null);
    try { setOps(await api<OpCost>("GET", `/job-cards/${jobId}/operation-costs`)); }
    catch (e) { setError(explain(e)); }
  }

  // Material cost is shown only to users with the Job cost right (Owner and Admin). Others get the job list.
  const costVisible = rows !== null && rows.length > 0 && "material_issued" in rows[0];

  return (
    <section>
      <div className="page-head">
        <h2>Job cost report</h2>
        <p className="muted">{costVisible ? "Click a job number to see its material cost by process." : "Jobs and quantities. Material cost is shown to Owner and Admin only."}</p>
      </div>
      {error && <p className="error">{error}</p>}
      {!rows && !error && <p className="muted">Loading…</p>}
      {rows && rows.length === 0 && <p className="muted">No job cards yet.</p>}
      {rows && rows.length > 0 && (
        <div className="table-scroll">
          <table>
            <thead>
              <tr>
                <th>Job</th><th>Production order</th><th>Item</th><th>Status</th><th className="num">Job qty</th><th className="num">Finished</th>
                {costVisible && (<>
                  <th className="num">Material issued</th><th className="num">Returned</th>
                  <th className="num">Consumed</th><th className="num">At shop floor</th><th className="num">Finished value</th><th className="num">Material per unit</th>
                </>)}
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <Fragment key={r.job_card_id}>
                  <tr>
                    <td>{costVisible ? <button type="button" className="link" onClick={() => toggle(r.job_card_id)}>{r.doc_number}</button> : r.doc_number}</td>
                    <td>{r.production_order}</td><td>{r.item_code}</td><td>{r.status}</td>
                    <td className="num">{r.job_qty}</td><td className="num">{r.finished_qty}</td>
                    {costVisible && (<>
                      <td className="num">{r.material_issued}</td><td className="num">{r.material_returned}</td>
                      <td className="num">{r.material_consumed}</td><td className="num">{r.material_at_shop_floor}</td>
                      <td className="num">{r.finished_goods_value}</td><td className="num">{r.material_cost_per_finished_unit ?? "—"}</td>
                    </>)}
                  </tr>
                  {costVisible && open === r.job_card_id && (
                    <tr>
                      <td colSpan={12}>
                        {!ops && <p className="muted">Loading processes…</p>}
                        {ops && (
                          <table>
                            <thead>
                              <tr><th>Process</th><th className="num">Issued</th><th className="num">Returned</th><th className="num">Consumed</th><th className="num">At shop floor</th></tr>
                            </thead>
                            <tbody>
                              {ops.operations.map((o, i) => (
                                <tr key={i}>
                                  <td>{o.operation_code ? `${o.operation_code} ${o.operation_name ?? ""}` : "Not tied to an operation"}</td>
                                  <td className="num">{o.material_issued}</td><td className="num">{o.material_returned}</td>
                                  <td className="num">{o.material_consumed}</td><td className="num">{o.material_at_shop_floor}</td>
                                </tr>
                              ))}
                              <tr>
                                <td><strong>Total</strong></td>
                                <td className="num">{ops.total.material_issued}</td><td className="num">{ops.total.material_returned}</td>
                                <td className="num">{ops.total.material_consumed}</td><td className="num">{ops.total.material_at_shop_floor}</td>
                              </tr>
                            </tbody>
                          </table>
                        )}
                      </td>
                    </tr>
                  )}
                </Fragment>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {losses && losses.length > 0 && (
        <div className="card">
          <h3>Material loss by job</h3>
          <p className="muted">A loss is highlighted only on a completed job, where the figures are final.</p>
          <div className="table-scroll">
            <table>
              <thead><tr><th>Job</th><th>Item</th><th>Status</th><th className="num">Issued</th><th className="num">Returned</th><th className="num">Consumed</th><th className="num">Loss</th>{losses.some((l) => l.loss_value !== undefined) && <th className="num">Loss value (₹)</th>}</tr></thead>
              <tbody>
                {losses.map((l) => (
                  <tr key={l.job_card_id} style={l.flagged ? { background: "#fde8e8", fontWeight: 600 } : undefined}>
                    <td>{l.doc_number}</td><td>{l.item_code}</td><td>{l.status}</td>
                    <td className="num">{l.issued_qty}</td><td className="num">{l.returned_qty}</td><td className="num">{l.consumed_qty}</td>
                    <td className="num">{l.loss_qty}</td>
                    {losses.some((x) => x.loss_value !== undefined) && <td className="num">{l.loss_value ?? "—"}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
