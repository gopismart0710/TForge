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
  is_subcontract?: boolean; rmc_rate?: string | number; freight_amount?: string | number;
  /** The name pasted from Excel, kept until a material is chosen for the row. */
  pasted_name?: string;
}
type CostKey = "inventory" | "wastage" | "overhead" | "transport" | "profit";
type CostMode = "PCT" | "AMT";
interface Costing { inventory_pct: string; wastage_pct: string; overhead_pct: string; transport_pct: string; profit_pct: string;
  inventory_mode: CostMode; wastage_mode: CostMode; overhead_mode: CostMode; transport_mode: CostMode; profit_mode: CostMode }
interface Operation { operation_id: string; code: string; name: string; is_active?: boolean }
interface VersionDetail { bom_version_id: string; bom_id: string; revision: number; status: string; parent_item_id: string; components: Line[];
  processes?: { charge_per_unit: string; code?: string; name?: string }[];
  inventory_pct?: string; wastage_pct?: string; overhead_pct?: string; transport_pct?: string; profit_pct?: string;
  inventory_mode?: CostMode; wastage_mode?: CostMode; overhead_mode?: CostMode; transport_mode?: CostMode; profit_mode?: CostMode }
const DEFAULT_COSTING: Costing = { inventory_pct: "1.25", wastage_pct: "1", overhead_pct: "1", transport_pct: "1", profit_pct: "3",
  inventory_mode: "PCT", wastage_mode: "PCT", overhead_mode: "PCT", transport_mode: "PCT", profit_mode: "PCT" };
interface Item { item_id: string; code: string; description: string; is_active?: boolean }
interface Uom { uom_id: string; code: string }

const blankLine = (uom: string): Line => ({ component_item_id: "", qty_per_unit: "1.000", uom_id: uom, scrap_pct: 0, process_loss_pct: 0, is_subcontract: false, rmc_rate: "", freight_amount: "" });
/** Shows a quantity or rate with 3 decimals. A zero rate or freight shows blank, so no default zero is left in the column. */
const fmt3 = (v: unknown) => Number(v).toFixed(3);
const fmt3Blank = (v: unknown) => (Number(v) === 0 ? "" : fmt3(v));
const THREE_DP = /^\d*(\.\d{0,3})?$/;
const num = (v: unknown) => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const money = (n: number) => n.toLocaleString("en-IN", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
/** BOM rate of one line, as on the costing sheet: qty x raw material rate, plus inward freight. */
const lineBomRate = (l: Line) => num(l.qty_per_unit) * num(l.rmc_rate) + num(l.freight_amount);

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
  // The cell the cursor was last in: process block, row within that process, and column.
  const [target, setTarget] = useState<{ k: number; row: number; col: string } | null>(null);
  const [pasteOpen, setPasteOpen] = useState(false);
  const [pasteText, setPasteText] = useState("");
  const [pasteErr, setPasteErr] = useState<string | null>(null);
  const decimal = /^\d+(\.\d{1,3})?$/;
  const COLUMN_OF: Record<string, string> = { "Material": "material", "Qty per unit": "qty", "Unit": "unit", "RMC rate": "rmc", "Inward freight": "freight" };
  const HEADERS = ["ITEM", "MATERIAL", "CODE", "QTY", "UOM", "UNIT", "RMC RATE", "RMC", "FREIGHT", "INWARD FREIGHT"];
  const onCellFocus = (k: number) => (e: React.FocusEvent<HTMLDivElement>) => {
    const el = e.target as HTMLElement;
    const col = COLUMN_OF[el.getAttribute("aria-label") ?? ""];
    const rowEl = el.closest("[data-grid-row]") as HTMLElement | null;
    if (!col || !rowEl || !rowEl.parentElement) return;
    const rowIdx = Array.from(rowEl.parentElement.querySelectorAll(":scope > [data-grid-row]")).indexOf(rowEl);
    if (rowIdx < 0) return;
    setTarget({ k, row: rowIdx, col });
    setPasteErr(null);
  };
  const applyPaste = () => {
    if (!target) { setPasteErr("Click the cell where the paste should start, then paste."); return; }
    const idxs = blocks[target.k]?.idx ?? [];
    const values = pasteText.replace(/\r?\n$/, "").split(/\r?\n/).map((v) => (v.split("\t")[0] ?? "").trim());
    const body = values.length > 0 && HEADERS.includes(values[0].toUpperCase()) ? values.slice(1) : values;
    if (body.length === 0) { setPasteErr("Paste the column first."); return; }
    const below = idxs.length - target.row;
    if (body.length > below) {
      setPasteErr(`Nothing pasted. The copied list has ${body.length} rows, but only ${below} rows are below the cursor in this process.`);
      return;
    }
    const next = lines.map((l) => ({ ...l }));
    const bad: string[] = [];
    body.forEach((v, i) => {
      const row = next[idxs[target.row + i]];
      const where = `row ${target.row + i + 1} (${v || "blank"})`;
      if (target.col === "material") {
        if (/^\d+(\.\d+)?$/.test(v)) { bad.push(`${where} is a number, not a material`); return; }
        const it = v === "" ? undefined : componentItems.find((x) => x.code.trim().toUpperCase() === v.toUpperCase());
        row.component_item_id = it ? it.item_id : "";
        row.pasted_name = v === "" || it ? undefined : v;
      } else if (target.col === "unit") {
        const u = uoms.find((x) => x.code.toUpperCase() === v.toUpperCase());
        if (!u) bad.push(`${where} is not a unit`); else row.uom_id = u.uom_id;
      } else if (target.col === "qty") {
        if (!decimal.test(v) || Number(v) <= 0) bad.push(`${where} is not a quantity`); else row.qty_per_unit = Number(v).toFixed(3);
      } else {
        const field = target.col === "rmc" ? "rmc_rate" : "freight_amount";
        if (v !== "" && !decimal.test(v)) bad.push(`${where} is not a number`);
        else row[field] = v === "" ? "" : Number(v).toFixed(3);
      }
    });
    if (bad.length) { setPasteErr(`Nothing pasted. Check these values: ${bad.join("; ")}.`); return; }
    setLines(next);
    setPasteText("");
    setPasteErr(null);
    setPasteOpen(false);
  };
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
      {editable && (
        <div className="card">
          {!pasteOpen ? (
            <button type="button" onClick={() => setPasteOpen(true)}>Paste</button>
          ) : (
            <>
              <label className="field"><span>Paste a column from Excel. It fills down from the cell you clicked{target ? ` (${target.col === "material" ? "Material" : target.col === "qty" ? "Qty" : target.col === "unit" ? "Unit" : target.col === "rmc" ? "RMC rate" : "Inward freight"}, row ${target.row + 1})` : ""}</span>
                <textarea rows={4} value={pasteText} onChange={(e) => setPasteText(e.target.value)} style={{ width: "16em" }} autoFocus /></label>
              <div className="row">
                <button type="button" onClick={applyPaste} disabled={!pasteText.trim()}>Paste</button>
                <button type="button" onClick={() => { setPasteOpen(false); setPasteText(""); setPasteErr(null); }}>Cancel</button>
              </div>
              {pasteErr && <p className="error" role="alert">{pasteErr}</p>}
            </>
          )}
        </div>
      )}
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
              <div onFocusCapture={onCellFocus(k)}>
              <LineGrid<Line>
                rows={rowsOf(b)}
                setRows={(rows) => setBlock(k, rows)}
                blank={() => ({ ...blankLine(uoms[0]?.uom_id ?? ""), operation_id: b.op || null, is_subcontract: sub })}
                addLabel="Add material"
                addCount={[1, 5, 10]}
                cols={[
                  { key: "comp", head: "Material", width: "0.8fr", cell: (l, set) => (
                    <SearchSelect options={componentOptions} value={l.component_item_id} label="Material"
                      onChange={(id) => set({ component_item_id: id })} />) },
                  { key: "desc", head: "Item description", width: "2.4fr", cell: (l) => (
                    <span>{componentItems.find((it) => it.item_id === l.component_item_id)?.description ?? l.pasted_name ?? ""}</span>) },
                  { key: "qty", head: "Qty per unit", width: "0.9fr", cell: (l, set) => (
                    <input aria-label="Qty per unit" inputMode="decimal" value={l.qty_per_unit} onChange={(e) => { if (THREE_DP.test(e.target.value)) set({ qty_per_unit: e.target.value }); }} />) },
                  { key: "uom", head: "Unit", width: "0.7fr", cell: (l, set) => (
                    <select value={l.uom_id} onChange={(e) => set({ uom_id: e.target.value })} aria-label="Unit">
                      {uoms.map((u) => <option key={u.uom_id} value={u.uom_id}>{u.code}</option>)}
                    </select>) },
                  { key: "rmc", head: "RMC rate", width: "0.8fr", cell: (l, set) => (
                    <input aria-label="RMC rate" inputMode="decimal" value={String(l.rmc_rate ?? "")} onChange={(e) => { if (THREE_DP.test(e.target.value)) set({ rmc_rate: e.target.value }); }} />) },
                  { key: "freight", head: "Inward freight", width: "0.8fr", cell: (l, set) => (
                    <input aria-label="Inward freight" inputMode="decimal" value={String(l.freight_amount ?? "")} onChange={(e) => { if (THREE_DP.test(e.target.value)) set({ freight_amount: e.target.value }); }} />) },
                  { key: "bomrate", head: "BOM rate", width: "0.8fr", cell: (l) => <span>{money(lineBomRate(l))}</span> },
                ]}
              />
              </div>
            ) : (
              <table>
                <thead><tr><th>Material</th><th>Item description</th><th>Qty per unit</th><th>Unit</th><th>RMC rate</th><th>Inward freight</th><th>BOM rate</th></tr></thead>
                <tbody>
                  {rowsOf(b).map((l, i) => (
                    <tr key={i}>
                      <td>{itemLabel(l.component_item_id)}</td>
                      <td>{componentItems.find((it) => it.item_id === l.component_item_id)?.description ?? ""}</td>
                      <td>{l.qty_per_unit}</td>
                      <td>{uoms.find((u) => u.uom_id === l.uom_id)?.code ?? ""}</td>
                      <td>{fmt3Blank(l.rmc_rate)}</td>
                      <td>{fmt3Blank(l.freight_amount)}</td>
                      <td>{money(lineBomRate(l))}</td>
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

/** The costing of a BOM as on the HLW80A sheet. Each item is a percentage or a fixed amount (Rs), chosen per item. */
function CostSummary({ lines, processes, costing, setCosting, editable }: {
  lines: Line[]; processes: { charge_per_unit: string; code?: string; name?: string }[];
  costing: Costing; setCosting: (c: Costing) => void; editable: boolean;
}) {
  const rawMaterial = lines.reduce((a, l) => a + num(l.qty_per_unit) * num(l.rmc_rate), 0);
  const freight = lines.reduce((a, l) => a + num(l.freight_amount), 0);
  const totalRaw = rawMaterial + freight; // sum of the BOM rates
  const amountOf = (k: CostKey, base: number) =>
    costing[`${k}_mode`] === "AMT" ? num(costing[`${k}_pct`]) : base * num(costing[`${k}_pct`]) / 100;
  const inventory = amountOf("inventory", totalRaw);
  const wastage = amountOf("wastage", totalRaw);
  const total = totalRaw + inventory + wastage;
  const processCost = processes.reduce((a, p) => a + num(p.charge_per_unit), 0);
  const overheads = amountOf("overhead", total);
  const transport = amountOf("transport", totalRaw);
  const profit = amountOf("profit", total);
  const costPerAssy = total + processCost + overheads + transport + profit;
  // Typed values: digits only, at most 4 digits in all, one decimal point.
  const setValue = (k: CostKey, v: string) => {
    if (!/^\d*\.?\d*$/.test(v) || v.replace(".", "").length > 4) return;
    setCosting({ ...costing, [`${k}_pct`]: v });
  };
  const setMode = (k: CostKey, m: CostMode) => setCosting({ ...costing, [`${k}_mode`]: m });
  const costRow = (label: string, k: CostKey, amount: number) => (
    <tr key={k}>
      <td>{label}</td>
      <td>{editable ? (
        <span className="row" style={{ gap: 4 }}>
          <input aria-label={label + " value"} type="text" inputMode="decimal" maxLength={6} value={costing[`${k}_pct`]}
            onChange={(e) => setValue(k, e.target.value)} style={{ width: "5em" }} />
          <select aria-label={label + " type"} value={costing[`${k}_mode`]} onChange={(e) => setMode(k, e.target.value as CostMode)}>
            <option value="PCT">%</option>
            <option value="AMT">Rs</option>
          </select>
        </span>
      ) : (costing[`${k}_mode`] === "AMT" ? `Rs ${costing[`${k}_pct`]}` : `${costing[`${k}_pct`]}%`)}</td>
      <td style={{ textAlign: "right" }}>{money(amount)}</td>
    </tr>
  );
  return (
    <div className="card">
      <h3>Costing per assembly</h3>
      <table>
        <thead><tr><th>Item</th><th>Value</th><th style={{ textAlign: "right" }}>Rs</th></tr></thead>
        <tbody>
          <tr><td>Raw material cost</td><td /><td style={{ textAlign: "right" }}>{money(rawMaterial)}</td></tr>
          <tr><td>Inward freight</td><td /><td style={{ textAlign: "right" }}>{money(freight)}</td></tr>
          <tr><td><b>Total raw material cost</b></td><td /><td style={{ textAlign: "right" }}><b>{money(totalRaw)}</b></td></tr>
          {costRow("Inventory", "inventory", inventory)}
          {costRow("Wastage", "wastage", wastage)}
          <tr><td>Total</td><td /><td style={{ textAlign: "right" }}>{money(total)}</td></tr>
          {processes.map((p, i) => (
            <tr key={"proc" + i}><td>Process cost: {p.code ?? ""} {p.name ?? ""}</td><td /><td style={{ textAlign: "right" }}>{money(num(p.charge_per_unit))}</td></tr>
          ))}
          {processes.length === 0 && <tr><td>Process cost</td><td /><td style={{ textAlign: "right" }}>{money(0)}</td></tr>}
          {costRow("Overheads", "overhead", overheads)}
          {costRow("Transport", "transport", transport)}
          {costRow("Profit", "profit", profit)}
          <tr><td><b>Cost per assembly</b></td><td /><td style={{ textAlign: "right" }}><b>{money(costPerAssy)}</b></td></tr>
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
  const [costing, setCosting] = useState<Costing>(DEFAULT_COSTING);
  const [processes, setProcesses] = useState<{ charge_per_unit: string; code?: string; name?: string }[]>([]);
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
      setLines(d.components.map((c) => ({ ...c, qty_per_unit: fmt3(c.qty_per_unit), rmc_rate: fmt3Blank(c.rmc_rate), freight_amount: fmt3Blank(c.freight_amount) })));
      setCosting({ inventory_pct: d.inventory_pct ?? "1.25", wastage_pct: d.wastage_pct ?? "1", overhead_pct: d.overhead_pct ?? "1", transport_pct: d.transport_pct ?? "1", profit_pct: d.profit_pct ?? "3",
        inventory_mode: d.inventory_mode ?? "PCT", wastage_mode: d.wastage_mode ?? "PCT", overhead_mode: d.overhead_mode ?? "PCT", transport_mode: d.transport_mode ?? "PCT", profit_mode: d.profit_mode ?? "PCT" });
      setProcesses(d.processes ?? []);
    } catch (err) { setError(explain(err)); }
  }

  async function createBom(e: React.FormEvent) {
    e.preventDefault();
    setError(null); setMessage(null);
    try {
      const created = await api<VersionDetail>("POST", "/boms", {
        parent_item_id: parent,
        costing,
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
        costing,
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
      const d = await api<VersionDetail>("POST", `/boms/${detail.bom_id}/revisions`, { components: lines, costing });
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
          <CostSummary lines={lines} processes={processes} costing={costing} setCosting={setCosting} editable={editable} />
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
        <CostSummary lines={lines} processes={[]} costing={costing} setCosting={setCosting} editable />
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
