// Owner dashboard (Stage 7 step 4): production status per plant. Read only; refreshes every minute.
import { useEffect, useState } from "react";
import { api, explain } from "./api";

interface StatusCount { jobs: number; planned_qty: string; produced_qty: string }
interface PlantStatus {
  plant_id: string;
  code: string;
  name: string;
  jobs_by_status: Record<string, StatusCount>;
  operations_running: number;
  negative_stock_requests_pending: number;
}
interface Dashboard { generated_at: string; plants: PlantStatus[] }

const STATUS_ORDER = ["RELEASED", "IN_PROGRESS", "COMPLETED", "DRAFT"];
const STATUS_LABEL: Record<string, string> = { DRAFT: "Draft", RELEASED: "Released", IN_PROGRESS: "In progress", COMPLETED: "Completed" };

function pct(planned: string, produced: string): number {
  const p = Number(planned);
  if (!p) return 0;
  return Math.min(100, Math.round((Number(produced) / p) * 100));
}

export function OwnerDashboard() {
  const [data, setData] = useState<Dashboard | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    const load = () =>
      api<Dashboard>("GET", "/dashboard/production")
        .then((d) => { if (alive) { setData(d); setError(null); } })
        .catch((e) => { if (alive) setError(explain(e)); });
    load();
    const timer = setInterval(load, 60_000);
    return () => { alive = false; clearInterval(timer); };
  }, []);

  if (error) return <div className="card"><p className="error">{error}</p></div>;
  if (!data) return <p className="muted">Loading production status…</p>;

  return (
    <div>
      <h2>Production status</h2>
      <p className="muted">Updated {new Date(data.generated_at).toLocaleTimeString()} · refreshes every minute</p>
      <div style={{ display: "grid", gap: 16, gridTemplateColumns: "repeat(auto-fit, minmax(280px, 1fr))" }}>
        {data.plants.map((p) => {
          const rows = STATUS_ORDER.filter((s) => p.jobs_by_status[s]);
          const planned = rows.reduce((t, s) => t + Number(p.jobs_by_status[s].planned_qty), 0);
          const produced = rows.reduce((t, s) => t + Number(p.jobs_by_status[s].produced_qty), 0);
          return (
            <div key={p.plant_id} className="card">
              <h3 style={{ marginTop: 0 }}>{p.code} · {p.name}</h3>
              <p>
                <strong>{p.operations_running}</strong> operation(s) running now
                {p.negative_stock_requests_pending > 0 && (
                  <> · <span className="error">{p.negative_stock_requests_pending} negative stock request(s) waiting</span></>
                )}
              </p>
              {rows.length === 0 && <p className="muted">No open job cards.</p>}
              {rows.map((s) => (
                <div key={s} style={{ marginBottom: 8 }}>
                  <div>{STATUS_LABEL[s]}: {p.jobs_by_status[s].jobs} job(s), {p.jobs_by_status[s].produced_qty} of {p.jobs_by_status[s].planned_qty} made</div>
                </div>
              ))}
              {planned > 0 && (
                <div>
                  <div className="muted">Overall: {produced} of {planned} ({pct(String(planned), String(produced))}%)</div>
                  <div style={{ background: "#e5e7eb", borderRadius: 4, height: 8, marginTop: 4 }}>
                    <div style={{ background: "#00C8F5", width: `${pct(String(planned), String(produced))}%`, height: 8, borderRadius: 4 }} />
                  </div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
