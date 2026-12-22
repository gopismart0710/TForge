// Bills of material: create, amend a draft, approve, and open a new revision of an approved BOM.
// The server enforces every rule; this screen only shows what the server returns.
import { useEffect, useState } from "react";
import { api, explain } from "./api";
import { Modal } from "./Modal";
import { LineGrid } from "./LineGrid";

interface BomRow { bom_id: string; parent_code: string; latest_revision: number | string; approved_revision: number | string | null }
interface Version { bom_version_id: string; revision: number; status: string; approved_at: string | null }
interface Line {
  component_item_id: string; qty_per_unit: string; uom_id: string;
  scrap_pct: string | number; process_loss_pct: string | number; reserve_at_release?: boolean; operation_id?: string | null;
  is_subcontract?: boolean;
}
interface Operation { operation_id: string; code: string; name: string; is_active?: boolean }
interface VersionDetail { bom_version_id: string; bom_id: string; revision: number; status: string; parent_item_id: string; components: Line[] }
interface Item { item_id: string; code: string; description: string; is_active?: boolean }
interface Uom { uom_id: string; code: string }

const blankLine = (uom: string): Line => ({ component_item_id: "", qty_per_unit: "1", uom_id: uom, scrap_pct: 0, process_loss_pct: 0, is_subcontract: false });

/** Point 4 (BOM): the second segment of a BOM. Each process in order, in-house or job order, moved up and down.
 * The lines of a process move together; a process's choice applies to all of its lines. */
function ProcessSequence({ lines, setLines, operations, editable }: {
  lines: Line[]; setLines: (l: Line[]) => void; operations: Operation[]; editable: boolean;
}) {
  // Processes in the order they first appear in the lines, with the line indexes of each.
  const blocks: { op: string | null; idx: number[] }[] = [];
  lines.forEach((l, i) => {
    const key = l.operation_id ?? null;
    const hit = blocks.find((b) => b.op === key);
    if (hit) hit.idx.push(i); else blocks.push({ op: key, idx: [i] });
  });
  const nameOf = (op: string | null) => {
    if (op === null) return "No process (material not tied to a process)";
    const o = operations.find((x) => x.operation_id === op);
    return o ? `${o.code} ${o.name}` : "Process";
  };
  const flatten = (bs: { op: string | null; idx: number[] }[]) => bs.flatMap((b) => b.idx.map((i) => lines[i]));
  function move(k: number, dir: -1 | 1) {
    const j = k + dir;
    if (j < 0 || j >= blocks.length) return;
    const next = [...blocks];
    [next[k], next[j]] = [next[j], next[k]];
    setLines(flatten(next));
  }
  function setMode(op: string | null, sub: boolean) {
    setLines(lines.map((l) => ((l.operation_id ?? null) === op ? { ...l, is_subcontract: sub } : l)));
  }
  if (lines.length === 0) return null;
  return (
    <div className="card">
      <h3>Process sequence</h3>
      <p className="muted">Material moves through the processes in this order. Each process is in-house, or a job order (sent to a vendor).</p>
      <table>
        <thead><tr><th>#</th><th>Process</th><th>Lines</th><th>In-house or job order</th>{editable && <th />}</tr></thead>
        <tbody>
          {blocks.map((b, k) => {
            const sub = !!lines[b.idx[0]]?.is_subcontract;
            return (
              <tr key={String(b.op)}>
                <td>{k + 1}</td>
                <td>{nameOf(b.op)}</td>
                <td>{b.idx.length}</td>
                <td>
                  {editable && b.op !== null ? (
                    <select value={sub ? "JOB" : "IN"} onChange={(e) => setMode(b.op, e.target.value === "JOB")} aria-label="Process mode">
                      <option value="IN">In-house</option>
                      <option value="JOB">Job order (vendor)</option>
                    </select>
                  ) : (b.op === null ? "" : sub ? "Job order (vendor)" : "In-house")}
                </td>
                {editable && (
                  <td>
                    <button type="button" className="link" onClick={() => move(k, -1)} disabled={k === 0}>Up</button>
                    <button type="button" className="link" onClick={() => move(k, 1)} disabled={k === blocks.length - 1}>Down</button>
                  </td>
                )}
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

export function Boms() {
  const [newOpen, setNewOpen] = useState(false);
  const [boms, setBoms] = useState<BomRow[]>([]);
  const [items, setItems] = useState<Item[]>([]);
  const [finishedItems, setFinishedItems] = useState<Item[]>([]);
  const [componentItems, setComponentItems] = useState<Item[]>([]);
  const [uoms, setUoms] = useState<Uom[]>([]);
  const [operations, setOperations] = useState<Operation[]>([]);
  const [bomId, setBomId] = useState<string | null>(null);
  const [versions, setVersions] = useState<Version[]>([]);
  const [detail, setDetail] = useState<VersionDetail | null>(null);
  const [lines, setLines] = useState<Line[]>([]);
  const [parent, setParent] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);

  async function loadLists() {
    try {
      setBoms(await api<BomRow[]>("GET", "/boms"));
      setItems(await api<Item[]>("GET", "/items"));
      setFinishedItems(await api<Item[]>("GET", "/items/finished"));
      setComponentItems(await api<Item[]>("GET", "/items/components"));
      setUoms(await api<Uom[]>("GET", "/uoms"));
      setOperations((await api<Operation[]>("GET", "/operations")).filter((o) => o.is_active !== false));
    } catch (err) { setError(explain(err)); }
  }
  useEffect(() => { void loadLists(); }, []);

  async function openBom(id: string) {
    setError(null); setMessage(null); setDetail(null); setBomId(id);
    try {
      const vs = await api<Version[]>("GET", `/boms/${id}/versions`);
      setVersions(vs);
      if (vs[0]) await openVersion(vs[0].bom_version_id);
    } catch (err) { setError(explain(err)); }
  }

  async function openVersion(id: string) {
    setError(null); setMessage(null);
    try {
      const d = await api<VersionDetail>("GET", `/bom-versions/${id}`);
      setDetail(d);
      setLines(d.components.map((c) => ({ ...c, qty_per_unit: String(c.qty_per_unit) })));
    } catch (err) { setError(explain(err)); }
  }

  async function createBom(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setMessage(null);
    try {
      const created = await api<VersionDetail>("POST", "/boms", {
        parent_item_id: parent,
        components: lines.map((l) => ({ ...l, qty_per_unit: l.qty_per_unit, scrap_pct: Number(l.scrap_pct), process_loss_pct: Number(l.process_loss_pct) })),
      });
      setMessage("BOM created as a draft.");
      setParent(""); setLines([]);
      await loadLists();
      await openBom(created.bom_id);
    } catch (err) { setError(explain(err)); }
  }

  async function saveDraft() {
    if (!detail) return;
    setError(null); setMessage(null);
    try {
      await api("PATCH", `/bom-versions/${detail.bom_version_id}/components`, {
        components: lines.map((l) => ({ ...l, scrap_pct: Number(l.scrap_pct), process_loss_pct: Number(l.process_loss_pct) })),
      });
      setMessage("Draft saved.");
      await openVersion(detail.bom_version_id);
    } catch (err) { setError(explain(err)); }
  }

  async function approve() {
    if (!detail) return;
    setError(null); setMessage(null);
    try {
      await api("POST", `/bom-versions/${detail.bom_version_id}/approve`, {});
      setMessage(`Revision ${detail.revision} approved.`);
      await openBom(detail.bom_id);
      await loadLists();
    } catch (err) { setError(explain(err)); }
  }

  async function newRevision() {
    if (!detail) return;
    setError(null); setMessage(null);
    try {
      const d = await api<VersionDetail>("POST", `/boms/${detail.bom_id}/revisions`, { components: lines });
      setMessage(`Revision ${d.revision} opened as a draft.`);
      await openBom(detail.bom_id);
      await loadLists();
    } catch (err) { setError(explain(err)); }
  }

  const itemName = (id: string) => items.find((i) => i.item_id === id)?.code ?? id;
  const editable = detail?.status === "DRAFT";

  return (
    <section>
      <h2>Bills of material</h2>
      <table>
        <thead><tr><th>Item</th><th>Latest revision</th><th>Approved revision</th></tr></thead>
        <tbody>
          {boms.map((b) => (
            <tr key={b.bom_id} className={bomId === b.bom_id ? "active" : undefined}>
              <td><button className="link" onClick={() => void openBom(b.bom_id)}>{b.parent_code}</button></td>
              <td>{String(b.latest_revision)}</td>
              <td>{b.approved_revision ?? "none yet"}</td>
            </tr>
          ))}
          {boms.length === 0 && <tr><td colSpan={3}>No BOMs yet.</td></tr>}
        </tbody>
      </table>

      {bomId && versions.length > 0 && (
        <p>
          Revisions:{" "}
          {versions.map((v) => (
            <button key={v.bom_version_id} className={detail?.bom_version_id === v.bom_version_id ? "tab active" : "tab"}
              onClick={() => void openVersion(v.bom_version_id)}>
              {v.revision} ({v.status.toLowerCase()})
            </button>
          ))}
        </p>
      )}

      {detail && (
        <div className="card">
          <h3>Revision {detail.revision}: {detail.status}</h3>
          <ProcessSequence lines={lines} setLines={setLines} operations={operations} editable={editable} />
          {editable ? (
            <LineGrid<Line>
              rows={lines}
              setRows={setLines}
              blank={() => blankLine(uoms[0]?.uom_id ?? "")}
              addLabel="Add line"
              addCount={[1, 5, 10]}
              cols={[
                { key: "comp", head: "Component", width: "1.4fr", cell: (l, set) => (
                  <select value={l.component_item_id} onChange={(e) => set({ component_item_id: e.target.value })} aria-label="Component">
                    <option value="">-</option>
                    {componentItems.filter((it) => it.item_id !== detail.parent_item_id).map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
                  </select>) },
                { key: "proc", head: "Process", width: "1.2fr", cell: (l, set) => (
                  <select value={l.operation_id ?? ""} onChange={(e) => set({ operation_id: e.target.value || null })} aria-label="Process">
                    <option value="">None</option>
                    {operations.map((o) => <option key={o.operation_id} value={o.operation_id}>{o.code} {o.name}</option>)}
                  </select>) },
                { key: "jo", head: "Job order (sent out)", width: "0.8fr", cell: (l, set) => (
                  <input type="checkbox" aria-label="Job order" checked={!!l.is_subcontract} onChange={(e) => set({ is_subcontract: e.target.checked })} />) },
                { key: "qty", head: "Qty per unit", width: "0.9fr", cell: (l, set) => (
                  <input aria-label="Qty per unit" inputMode="decimal" value={l.qty_per_unit} onChange={(e) => set({ qty_per_unit: e.target.value })} />) },
                { key: "uom", head: "Unit", width: "0.7fr", cell: (l, set) => (
                  <select value={l.uom_id} onChange={(e) => set({ uom_id: e.target.value })} aria-label="Unit">
                    {uoms.map((u) => <option key={u.uom_id} value={u.uom_id}>{u.code}</option>)}
                  </select>) },
                { key: "scrap", head: "Scrap %", width: "0.7fr", cell: (l, set) => (
                  <input aria-label="Scrap %" type="number" min={0} value={String(l.scrap_pct)} onChange={(e) => set({ scrap_pct: e.target.value })} />) },
                { key: "loss", head: "Process loss %", width: "0.8fr", cell: (l, set) => (
                  <input aria-label="Process loss %" type="number" min={0} value={String(l.process_loss_pct)} onChange={(e) => set({ process_loss_pct: e.target.value })} />) },
              ]}
            />
          ) : (
          <table>
            <thead><tr><th>Component</th><th>Process</th><th>Job order</th><th>Qty per unit</th><th>Unit</th><th>Scrap %</th><th>Process loss %</th></tr></thead>
            <tbody>
              {lines.map((l, i) => (
                <tr key={i}>
                  <td>{editable ? (
                    <select value={l.component_item_id} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, component_item_id: e.target.value } : x))}>
                      <option value="">-</option>
                      {componentItems.filter((it) => it.item_id !== detail.parent_item_id).map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
                    </select>) : itemName(l.component_item_id)}</td>
                  <td>{editable ? (
                    <select value={l.operation_id ?? ""} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, operation_id: e.target.value || null } : x))}>
                      <option value="">None</option>
                      {operations.map((o) => <option key={o.operation_id} value={o.operation_id}>{o.code} {o.name}</option>)}
                    </select>) : (operations.find((o) => o.operation_id === l.operation_id)?.code ?? "")}</td>
                  <td>{l.is_subcontract ? "Job order" : "In-house"}</td>
                  <td>{editable ? <input value={l.qty_per_unit} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, qty_per_unit: e.target.value } : x))} /> : l.qty_per_unit}</td>
                  <td>{editable ? (
                    <select value={l.uom_id} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, uom_id: e.target.value } : x))}>
                      {uoms.map((u) => <option key={u.uom_id} value={u.uom_id}>{u.code}</option>)}
                    </select>) : (uoms.find((u) => u.uom_id === l.uom_id)?.code ?? "")}</td>
                  <td>{editable ? <input type="number" min={0} value={String(l.scrap_pct)} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, scrap_pct: e.target.value } : x))} /> : String(l.scrap_pct)}</td>
                  <td>{editable ? <input type="number" min={0} value={String(l.process_loss_pct)} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, process_loss_pct: e.target.value } : x))} /> : String(l.process_loss_pct)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          )}
          <div className="row">
            {editable && <button onClick={() => void saveDraft()}>Save draft</button>}
            {editable && <button onClick={() => void approve()}>Approve</button>}
            {detail.status === "APPROVED" && <button onClick={() => void newRevision()}>Open new revision</button>}
          </div>
        </div>
      )}

      <button onClick={() => setNewOpen(true)}>New BOM</button>
      {newOpen && (
        <Modal title="New BOM" onClose={() => setNewOpen(false)}>
          <form className="card" onSubmit={createBom}>
        <h3>New BOM</h3>
        <label className="field"><span>Parent item</span>
          <select value={parent} required onChange={(e) => setParent(e.target.value)}>
            <option value="">-</option>
            {finishedItems.map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.description}</option>)}
          </select></label>
        {lines.map((l, i) => (
          <div key={i} className="row">
            <select value={l.component_item_id} required onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, component_item_id: e.target.value } : x))}>
              <option value="">Component</option>
              {componentItems.filter((it) => it.item_id !== parent).map((it) => <option key={it.item_id} value={it.item_id}>{it.code}</option>)}
            </select>
            <select value={l.operation_id ?? ""} onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, operation_id: e.target.value || null } : x))}>
              <option value="">No process</option>
              {operations.map((o) => <option key={o.operation_id} value={o.operation_id}>{o.code} {o.name}</option>)}
            </select>
            <input value={l.qty_per_unit} required onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, qty_per_unit: e.target.value } : x))} />
            <select value={l.uom_id} required onChange={(e) => setLines(lines.map((x, j) => j === i ? { ...x, uom_id: e.target.value } : x))}>
              {uoms.map((u) => <option key={u.uom_id} value={u.uom_id}>{u.code}</option>)}
            </select>
          </div>
        ))}
        <div className="row">
          <button type="button" onClick={() => setLines([...lines, blankLine(uoms[0]?.uom_id ?? "")])}>Add line</button>
          <button type="submit" disabled={!parent || lines.length === 0}>Create BOM</button>
        </div>
      </form>
        </Modal>
      )}

      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}
    </section>
  );
}
