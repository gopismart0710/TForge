// Bills of material: create, amend a draft, approve, and open a new revision of an approved BOM.
// The server enforces every rule; this screen only shows what the server returns.
import { useEffect, useId, useState } from "react";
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

/** Searchable picker: type to filter, pick from the list. Stores the id of the chosen option. */
function SearchSelect({ options, value, onChange, label, placeholder }: {
  options: { id: string; label: string }[]; value: string; onChange: (id: string) => void; label: string; placeholder?: string;
}) {
  const listId = useId();
  const [text, setText] = useState(options.find((o) => o.id === value)?.label ?? "");
  useEffect(() => { setText(options.find((o) => o.id === value)?.label ?? ""); }, [value]); // eslint-disable-line react-hooks/exhaustive-deps
  return (
    <>
      <input list={listId} aria-label={label} placeholder={placeholder ?? "Type to search"} value={text}
        onChange={(e) => {
          const v = e.target.value;
          setText(v);
          const hit = options.find((o) => o.label === v);
          if (hit) onChange(hit.id); else if (v.trim() === "") onChange("");
        }} />
      <datalist id={listId}>{options.map((o) => <option key={o.id} value={o.label} />)}</datalist>
    </>
  );
}

/** The BOM in two segments: the process sequence, and under each process its materials (entered in that order).
 * The process's in-house or job-order choice applies to all of its materials. Each process appears once per BOM. */
function ProcessSequence({ lines, setLines, operations, editable, componentItems, uoms, itemLabel }: {
  lines: Line[]; setLines: (l: Line[]) => void; operations: Operation[]; editable: boolean;
  componentItems: Item[]; uoms: Uom[]; itemLabel: (id: string) => string;
}) {
  // Processes in order: a block per process, with the line indexes of its materials.
  const blocks: { op: string; idx: number[] }[] = [];
  lines.forEach((l, i) => {
    const key = l.operation_id ?? "";
    const hit = blocks.find((b) => b.op === key);
    if (hit) hit.idx.push(i); else blocks.push({ op: key, idx: [i] });
  });
  const [pick, setPick] = useState("");
  const [pickKey, setPickKey] = useState(0);
  const procName = (op: string) => {
    if (op === "") return "No process";
    const o = operations.find((x) => x.operation_id === op);
    return o ? `${o.code} ${o.name}` : "Process";
  };
  const rowsOf = (b: { idx: number[] }) => b.idx.map((i) => lines[i]);
  // Rebuild the lines in sequence order, replacing the rows of one process.
  const setBlock = (k: number, rows: Line[]) => setLines(blocks.flatMap((bl, j) => (j === k ? rows : rowsOf(bl))));
  const setMode = (k: number, sub: boolean) =>
    setLines(lines.map((l) => ((l.operation_id ?? "") === blocks[k].op ? { ...l, is_subcontract: sub } : l)));
  const removeBlock = (k: number) => setLines(lines.filter((_, i) => !blocks[k].idx.includes(i)));
  const addProcess = () => {
    if (!pick) return;
    setLines([...lines, { ...blankLine(uoms[0]?.uom_id ?? ""), operation_id: pick, is_subcontract: false }]);
    setPick("");
    setPickKey((x) => x + 1);
  };
  const inSequence = new Set(blocks.map((b) => b.op));
  const available = operations.filter((o) => !inSequence.has(o.operation_id)).map((o) => ({ id: o.operation_id, label: `${o.code} ${o.name}` }));
  const componentOptions = componentItems.map((it) => ({ id: it.item_id, label: it.code }));

  return (
    <div className="card">
      <h3>Process sequence and materials</h3>
      <p className="muted">Material moves through the processes in this order. Enter the materials of the first process, then the next. Each process is in-house, or a job order (sent to a vendor).</p>
      {blocks.length === 0 && <p className="muted">No process yet. Add the first process.</p>}
      {blocks.map((b, k) => {
        const sub = !!lines[b.idx[0]]?.is_subcontract;
        return (
          <div key={`${b.op}-${k}`} className="card" style={{ marginBottom: 10 }}>
            <div className="row">
              <strong>Step {k + 1}: {procName(b.op)}</strong>
              {editable && b.op !== "" ? (
                <select value={sub ? "JOB" : "IN"} onChange={(e) => setMode(k, e.target.value === "JOB")} aria-label="Process mode">
                  <option value="IN">In-house</option>
                  <option value="JOB">Job order (vendor)</option>
                </select>
              ) : <span>{sub ? "Job order (vendor)" : "In-house"}</span>}
              {editable && <button type="button" className="link" onClick={() => removeBlock(k)}>Remove process</button>}
            </div>
            {editable ? (
              <LineGrid<Line>
                rows={rowsOf(b)}
                setRows={(rows) => setBlock(k, rows)}
                blank={() => ({ ...blankLine(uoms[0]?.uom_id ?? ""), operation_id: b.op || null, is_subcontract: sub })}
                addLabel="Add material"
                addCount={[1, 5, 10]}
                cols={[
                  { key: "comp", head: "Material", width: "1.6fr", cell: (l, set) => (
                    <SearchSelect options={componentOptions} value={l.component_item_id} label="Material"
                      onChange={(id) => set({ component_item_id: id })} />) },
                  { key: "desc", head: "Item description", width: "1.6fr", cell: (l) => (
                    <span>{componentItems.find((it) => it.item_id === l.component_item_id)?.description ?? ""}</span>) },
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
                <thead><tr><th>Material</th><th>Item description</th><th>Qty per unit</th><th>Unit</th><th>Scrap %</th><th>Process loss %</th></tr></thead>
                <tbody>
                  {rowsOf(b).map((l, i) => (
                    <tr key={i}>
                      <td>{itemLabel(l.component_item_id)}</td>
                      <td>{componentItems.find((it) => it.item_id === l.component_item_id)?.description ?? ""}</td>
                      <td>{l.qty_per_unit}</td>
                      <td>{uoms.find((u) => u.uom_id === l.uom_id)?.code ?? ""}</td>
                      <td>{String(l.scrap_pct)}</td><td>{String(l.process_loss_pct)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        );
      })}
      {editable && (
        <div className="row">
          <SearchSelect key={pickKey} options={available} value={pick} label="Process to add" placeholder="Type a process code or name"
            onChange={(id) => setPick(id)} />
          <button type="button" onClick={addProcess} disabled={!pick}>Add process</button>
        </div>
      )}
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
          <ProcessSequence lines={lines} setLines={setLines} operations={operations} editable={editable}
            componentItems={componentItems.filter((it) => it.item_id !== detail.parent_item_id)} uoms={uoms} itemLabel={itemName} />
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
            {finishedItems.filter((it) => !boms.some((b) => b.parent_code === it.code)).map((it) => <option key={it.item_id} value={it.item_id}>{it.code} {it.description}</option>)}
          </select></label>
        <ProcessSequence lines={lines} setLines={setLines} operations={operations} editable
          componentItems={componentItems.filter((it) => it.item_id !== parent)} uoms={uoms}
          itemLabel={(id) => componentItems.find((it) => it.item_id === id)?.code ?? ""} />
        <div className="row">
          <button type="submit" disabled={!parent || lines.length === 0}>Create BOM</button>
        </div>
        {error && <p className="error" role="alert">{error}</p>}
      </form>
        </Modal>
      )}

      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}
    </section>
  );
}
