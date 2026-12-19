// Master data screen: list, create, amend and deactivate customers, suppliers, units, warehouses and items.
// One screen drives all five masters from a single description of their fields.
import { useEffect, useState } from "react";
import { api, explain, newKey } from "./api";
import { DOC_LABELS, type RuleSet } from "./documents";
import { Modal } from "./Modal";

type Field =
  | { name: string; label: string; kind: "text"; required?: boolean }
  | { name: string; label: string; kind: "int"; min?: number; max?: number }
  | { name: string; label: string; kind: "bool" }
  | { name: string; label: string; kind: "enum"; values: string[]; required?: boolean }
  | { name: string; label: string; kind: "ref"; source: string; idField: string; labelField: string; required?: boolean }
  | { name: string; label: string; kind: "date"; required?: boolean };

interface Resource {
  key: string;
  title: string;
  path: string;
  idField: string;
  /** The first field is shown in the list and used as the sort key. */
  fields: Field[];
}

const RESOURCES: Resource[] = [
  {
    key: "plants", title: "Plants", path: "plants", idField: "plant_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "name", label: "Name", kind: "text", required: true },
      { name: "address", label: "Address", kind: "text" },
      { name: "state_code", label: "State code", kind: "text", required: true },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "operations", title: "Processes", path: "operations", idField: "operation_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "name", label: "Name", kind: "text", required: true },
      { name: "inspection_required", label: "Inspection required", kind: "bool" },
      { name: "is_subcontract", label: "Sub-contract (done outside)", kind: "bool" },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "item-categories", title: "Item categories", path: "item-categories", idField: "category_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "name", label: "Name", kind: "text", required: true },
      { name: "item_class", label: "Class", kind: "enum", required: true,
        values: ["RAW", "SEMI_FINISHED", "FINISHED", "CONSUMABLE", "TOOL", "PACKING", "SERVICE", "SCRAP", "CUSTOMER_ITEM"] },
    ],
  },
  {
    key: "financial-years", title: "Financial years", path: "financial-years", idField: "fy_id",
    fields: [
      { name: "code", label: "Code (e.g. 2026-27)", kind: "text", required: true },
      { name: "start_date", label: "Start date", kind: "date", required: true },
      { name: "end_date", label: "End date", kind: "date", required: true },
    ],
  },
  {
    key: "customers", title: "Customers", path: "customers", idField: "customer_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "name", label: "Name", kind: "text", required: true },
      { name: "gstin", label: "GSTIN", kind: "text" },
      { name: "pan", label: "PAN", kind: "text" },
      { name: "state_code", label: "State code", kind: "text" },
      { name: "credit_days", label: "Credit days", kind: "int", min: 0 },
      { name: "address_line1", label: "Address line 1", kind: "text" },
      { name: "address_line2", label: "Address line 2", kind: "text" },
      { name: "city", label: "City", kind: "text" },
      { name: "pincode", label: "Pincode", kind: "text" },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "customer-addresses", title: "Customer addresses (bill-to / ship-to)", path: "customer-addresses", idField: "address_id",
    fields: [
      { name: "customer_id", label: "Customer", kind: "ref", source: "lookups/customers", idField: "customer_id", labelField: "name", required: true },
      { name: "kind", label: "Type", kind: "enum", values: ["BILL_TO", "SHIP_TO"], required: true },
      { name: "label", label: "Label", kind: "text", required: true },
      { name: "line1", label: "Address line 1", kind: "text", required: true },
      { name: "line2", label: "Address line 2", kind: "text" },
      { name: "city", label: "City", kind: "text" },
      { name: "state_code", label: "State code", kind: "text" },
      { name: "pincode", label: "Pincode", kind: "text" },
      { name: "gstin", label: "GSTIN", kind: "text" },
      { name: "is_default", label: "Default of this type", kind: "bool" },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "suppliers", title: "Suppliers", path: "suppliers", idField: "supplier_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "name", label: "Name", kind: "text", required: true },
      { name: "gstin", label: "GSTIN", kind: "text" },
      { name: "pan", label: "PAN", kind: "text" },
      { name: "state_code", label: "State code", kind: "text" },
      { name: "credit_days", label: "Credit days", kind: "int", min: 0 },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "uoms", title: "Units", path: "uoms", idField: "uom_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "decimals", label: "Decimals", kind: "int", min: 0, max: 6 },
      { name: "rounding_rule", label: "Rounding", kind: "enum", values: ["NONE", "UP", "NEAREST"] },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "warehouses", title: "Warehouses", path: "warehouses", idField: "warehouse_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "name", label: "Name", kind: "text", required: true },
      { name: "kind", label: "Kind", kind: "enum", required: true,
        values: ["RAW", "PRODUCTION", "WIP", "FINISHED", "REJECTED", "SCRAP", "VENDOR"] },
      { name: "plant_id", label: "Plant", kind: "ref", source: "lookups/plants", idField: "plant_id", labelField: "name", required: true },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
  {
    key: "items", title: "Items", path: "items", idField: "item_id",
    fields: [
      { name: "code", label: "Code", kind: "text", required: true },
      { name: "description", label: "Description", kind: "text", required: true },
      { name: "category_id", label: "Category", kind: "ref", source: "lookups/item-categories", idField: "category_id", labelField: "name", required: true },
      { name: "base_uom_id", label: "Unit", kind: "ref", source: "uoms", idField: "uom_id", labelField: "code", required: true },
      { name: "hsn_code", label: "HSN code", kind: "text" },
      { name: "tax_code", label: "Tax code", kind: "text" },
      { name: "material_type", label: "Material type (for example wire)", kind: "text" },
      { name: "material_spec", label: "Material spec (for example 20/0.18)", kind: "text" },
      { name: "drawing_no", label: "Drawing number", kind: "text" },
      { name: "customer_part_no", label: "Customer part number", kind: "text" },
      { name: "alt_uom_id", label: "Alternative unit", kind: "ref", source: "uoms", idField: "uom_id", labelField: "code" },
      { name: "base_qty_per_alt", label: "Base units per alternative unit", kind: "text" },
      { name: "inspection_required", label: "Inspection required", kind: "bool" },
      { name: "batch_tracked", label: "Batch tracked", kind: "bool" },
      { name: "serial_tracked", label: "Serial tracked", kind: "bool" },
      { name: "is_active", label: "Active", kind: "bool" },
    ],
  },
];

type Row = Record<string, unknown>;
type Form = Record<string, string | boolean>;

function toForm(res: Resource, row: Row | null): Form {
  const out: Form = {};
  for (const f of res.fields) {
    const v = row?.[f.name];
    if (f.kind === "bool") out[f.name] = row ? Boolean(v) : f.name === "is_active";
    else out[f.name] = v === null || v === undefined ? "" : String(v);
  }
  return out;
}

/** Converts form text into the request body. Empty text is left out, so the server applies its default. */
function toBody(res: Resource, form: Form): Record<string, unknown> {
  const body: Record<string, unknown> = {};
  for (const f of res.fields) {
    const v = form[f.name];
    if (f.kind === "bool") body[f.name] = v === true;
    else if (f.kind === "int") { if (v !== "") body[f.name] = Number(v); }
    else if (v !== "") body[f.name] = v;
  }
  return body;
}

export const MASTER_TABS: { key: string; title: string }[] = RESOURCES.map((r) => ({ key: r.key, title: r.title }));

// The sub-screen is chosen in the sidebar, under Masters.
export function Masters({ resKey, perms }: { resKey: string; perms?: Set<string> }) {
  const res = RESOURCES.find((r) => r.key === resKey) ?? RESOURCES[0];
  const [rows, setRows] = useState<Row[]>([]);
  const [refs, setRefs] = useState<Record<string, Row[]>>({});
  // Batch and serial flags on items are offered only where the company allows them (Admin → company tracking).
  const [tracking, setTracking] = useState<string>("BOTH");
  useEffect(() => {
    if (res.key !== "items") return;
    api<{ tracking_mode: string }>("GET", "/company").then((c) => setTracking(c.tracking_mode)).catch(() => setTracking("BOTH"));
  }, [res.key]);
  const batchAllowed = tracking === "BATCH" || tracking === "BOTH";
  const serialAllowed = tracking === "SERIAL" || tracking === "BOTH";
  const fieldAllowed = (name: string) => (name === "batch_tracked" ? batchAllowed : name === "serial_tracked" ? serialAllowed : true);
  const [editing, setEditing] = useState<string | null>(null); // record id, or "new"
  const [form, setForm] = useState<Form>(toForm(res, null));
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  // Supplier document checklist, shown on the supplier amend form.
  const [docSet, setDocSet] = useState<RuleSet | null>(null);
  const [docRequired, setDocRequired] = useState<Record<string, boolean>>({});
  const [docMessage, setDocMessage] = useState<string | null>(null);
  const [docError, setDocError] = useState<string | null>(null);

  async function loadDocRules(supplierId: string) {
    setDocError(null); setDocMessage(null);
    try {
      const set = await api<RuleSet>("GET", `/suppliers/${supplierId}/document-rules`);
      setDocSet(set);
      setDocRequired(Object.fromEntries(set.rules.filter((r) => r.is_required).map((r) => [r.doc_code, true])));
    } catch (err) {
      setDocError(explain(err));
    }
  }

  async function saveDocRules() {
    if (!docSet || !editing || editing === "new") return;
    setDocError(null); setDocMessage(null);
    try {
      await api("POST", `/suppliers/${editing}/document-rules`, {
        rules: docSet.codes.map((code) => ({ doc_code: code, is_required: !!docRequired[code] })),
      });
      setDocMessage("Required documents saved.");
      await loadDocRules(editing);
    } catch (err) {
      setDocError(explain(err));
    }
  }

  async function load() {
    setError(null);
    try {
      setRows(await api<Row[]>("GET", `/${res.path}`));
      const sources = [...new Set(res.fields.flatMap((f) => (f.kind === "ref" ? [f.source] : [])))];
      const loaded: Record<string, Row[]> = {};
      for (const s of sources) loaded[s] = await api<Row[]>("GET", `/${s}`);
      setRefs(loaded);
    } catch (err) {
      setError(explain(err));
    }
  }

  useEffect(() => {
    setEditing(null);
    setMessage(null);
    setForm(toForm(res, null));
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [resKey]);

  function startEdit(row: Row | null) {
    setError(null);
    setMessage(null);
    setDocSet(null); setDocError(null); setDocMessage(null);
    setEditing(row ? String(row[res.idField]) : "new");
    setForm(toForm(res, row));
    if (res.key === "suppliers" && row) void loadDocRules(String(row[res.idField]));
  }

  async function save() {
    setError(null);
    setMessage(null);
    try {
      const body = toBody(res, form);
      if (res.key === "items") {
        if (!batchAllowed) body.batch_tracked = false;
        if (!serialAllowed) body.serial_tracked = false;
      }
      // Automatic codes are fixed once given, so an amendment never sends the code.
      if (res.key === "suppliers" || res.key === "operations") delete body.code;
      if (editing === "new") {
        await api("POST", `/${res.path}`, body, { idempotencyKey: newKey() });
        setMessage("Saved.");
      } else {
        await api("PATCH", `/${res.path}/${editing}`, body);
        setMessage("Changes saved.");
      }
      setEditing(null);
      await load();
    } catch (err) {
      setError(explain(err));
    }
  }

  async function toggleActive(row: Row) {
    setError(null);
    setMessage(null);
    try {
      await api("PATCH", `/${res.path}/${String(row[res.idField])}`, { is_active: !row.is_active });
      setMessage(row.is_active ? "Deactivated. It can no longer be used on new records." : "Reactivated.");
      await load();
    } catch (err) {
      setError(explain(err));
    }
  }

  // Only suppliers without transactions can be deleted; the server refuses the others.
  async function removeRecord(row: Row) {
    setError(null);
    setMessage(null);
    if (!window.confirm(`Delete ${String(row.name)}? This cannot be undone.`)) return;
    try {
      await api("DELETE", `/${res.path}/${String(row[res.idField])}`);
      setMessage(`Deleted ${String(row.name)}.`);
      await load();
    } catch (err) {
      setError(explain(err));
    }
  }

  function labelFor(f: Field, value: unknown): string {
    if (f.kind !== "ref") return String(value ?? "");
    const hit = (refs[f.source] ?? []).find((r) => r[f.idField] === value);
    return hit ? String(hit[f.labelField]) : String(value ?? "");
  }

  return (
    <section>

      <div className="row">
        <h2>{res.title}</h2>
        {(resKey !== "operations" || perms?.has("OPERATION.CREATE")) && <button onClick={() => startEdit(null)}>New</button>}
      </div>

      {error && <p className="error">{error}</p>}
      {message && <p className="ok">{message}</p>}

      {editing && (
        <Modal title={editing === "new" ? `New ${res.title.toLowerCase().replace(/s$/, "")}` : "Amend"} onClose={() => setEditing(null)}>
        <form className="card" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <h3>{editing === "new" ? `New ${res.title.toLowerCase().replace(/s$/, "")}` : "Amend"}</h3>
          {res.fields.filter((f) => fieldAllowed(f.name)).map((f) => (
            <label key={f.name} className="field">
              <span>{f.label}</span>
              {(res.key === "suppliers" || res.key === "operations") && f.name === "code" ? (
                <span className="muted">{editing === "new"
                  ? (res.key === "operations" ? "Generated on save (PRC-001, PRC-002 …)" : "Generated on save (V0001, V0002 …)")
                  : String(form.code)}</span>
              ) : f.kind === "bool" ? (
                <input type="checkbox" checked={form[f.name] === true}
                  onChange={(e) => setForm({ ...form, [f.name]: e.target.checked })} />
              ) : f.kind === "enum" ? (
                <select value={String(form[f.name])} required={f.required}
                  onChange={(e) => setForm({ ...form, [f.name]: e.target.value })}>
                  <option value="">-</option>
                  {f.values.map((v) => <option key={v} value={v}>{v}</option>)}
                </select>
              ) : f.kind === "date" ? (
                <input type="date" value={String(form[f.name])} required={f.required}
                  onChange={(e) => setForm({ ...form, [f.name]: e.target.value })} />
              ) : f.kind === "ref" ? (
                <select value={String(form[f.name])} required={f.required}
                  onChange={(e) => setForm({ ...form, [f.name]: e.target.value })}>
                  <option value="">-</option>
                  {(refs[f.source] ?? []).map((r) => (
                    <option key={String(r[f.idField])} value={String(r[f.idField])}>
                      {String(r[f.labelField])}
                    </option>
                  ))}
                </select>
              ) : (
                <input type={f.kind === "int" ? "number" : "text"} value={String(form[f.name])}
                  required={"required" in f ? f.required : false}
                  min={f.kind === "int" ? f.min : undefined} max={f.kind === "int" ? f.max : undefined}
                  onChange={(e) => setForm({ ...form, [f.name]: e.target.value })} />
              )}
            </label>
          ))}
          {res.key === "suppliers" && editing !== "new" && docSet && (
            <div className="field">
              <span>Required documents from this supplier (checked when a goods receipt is posted)</span>
              <div>
                {docSet.codes.map((code) => (
                  <label key={code} style={{ display: "inline-block", marginRight: 18 }}>
                    <input type="checkbox" checked={!!docRequired[code]}
                      onChange={(e) => setDocRequired({ ...docRequired, [code]: e.target.checked })} /> {DOC_LABELS[code] ?? code}
                  </label>
                ))}
              </div>
              <div className="row">
                <button type="button" className="secondary" onClick={() => void saveDocRules()}>Save required documents</button>
              </div>
              {docError && <p className="error">{docError}</p>}
              {docMessage && <p className="ok">{docMessage}</p>}
            </div>
          )}
          <div className="row">
            <button type="submit">Save</button>
            <button type="button" className="link" onClick={() => setEditing(null)}>Cancel</button>
          </div>
        </form>
        </Modal>
      )}

      <table>
        <thead>
          <tr>
            {res.fields.filter((f) => fieldAllowed(f.name)).map((f) => <th key={f.name}>{f.label}</th>)}
            <th />
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={String(row[res.idField])} className={row.is_active === false ? "muted" : undefined}>
              {res.fields.filter((f) => fieldAllowed(f.name)).map((f) => (
                <td key={f.name}>
                  {f.kind === "bool" ? (row[f.name] ? "Yes" : "No") : labelFor(f, row[f.name])}
                </td>
              ))}
              <td>
                <button className="link" onClick={() => startEdit(row)}>Amend</button>
                {"is_active" in row && (
                  <button className="link" onClick={() => void toggleActive(row)}>
                    {row.is_active ? "Deactivate" : "Reactivate"}
                  </button>
                )}
                {res.key === "suppliers" && (
                  <button className="link" onClick={() => void removeRecord(row)}>Delete</button>
                )}
              </td>
            </tr>
          ))}
          {rows.length === 0 && (
            <tr><td colSpan={res.fields.length + 1}>No records yet.</td></tr>
          )}
        </tbody>
      </table>
    </section>
  );
}
