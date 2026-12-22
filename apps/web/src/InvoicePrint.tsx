// Printable sales invoice (point 12): company and plant header, customer, lines, tax split and total.
// Prints through the browser's print dialog. Shows no cost figures.
import { useEffect, useState } from "react";
import { api, explain, money } from "./api";
import { Modal } from "./Modal";

interface InvLine { line_no: number; item_code: string; lot_no: string | null; hsn_code: string | null; qty: string; rate: string; taxable_value: string; tax_rate_pct: string; cgst: string; sgst: string; igst: string; line_total: string }
interface Invoice {
  doc_number: string; doc_date: string; status: string; place_of_supply: string | null;
  taxable_value: string; cgst: string; sgst: string; igst: string; tax_value: string; rounding_off: string; net_value: string;
  customer_name: string; customer_gstin: string | null; order_number: string | null; challan_number: string | null;
  company_name: string; company_gstin: string | null; plant_name: string; plant_address: string | null;
  packages_count: number | null; package_type: string | null; freight_amount: string; packing_amount: string;
  lines: InvLine[];
}

const PACKAGE_LABEL: Record<string, string> = { BOX: "Box", CRATE: "Crate", CONTROL: "Control", OTHER: "Package" };

export function InvoicePrint({ invoiceId, onClose }: { invoiceId: string; onClose: () => void }) {
  const [v, setV] = useState<Invoice | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Invoice>("GET", `/sales-invoices/${invoiceId}`).then(setV).catch((err) => setError(explain(err)));
  }, [invoiceId]);

  return (
    <Modal title="Sales invoice" onClose={onClose}>
      <div className="no-print row" style={{ padding: 8 }}>
        <button type="button" onClick={() => window.print()} disabled={!v}>Print</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {v && (
        <div className="print-sheet">
          <div className="print-head">
            <div>
              <strong>{v.company_name}</strong>
              {v.company_gstin && <div>GSTIN {v.company_gstin}</div>}
              <div>{v.plant_name}</div>
              {v.plant_address && <div>{v.plant_address}</div>}
            </div>
            <div style={{ textAlign: "right" }}>
              <h2 style={{ margin: 0 }}>Tax invoice</h2>
              <div>No. {v.doc_number}</div>
              <div>Date {v.doc_date}</div>
              {v.order_number && <div>Sales order {v.order_number}</div>}
              {v.challan_number && <div>Challan {v.challan_number}</div>}
            </div>
          </div>
          <div className="print-block">
            <strong>Bill to</strong>
            <div>{v.customer_name}</div>
            {v.customer_gstin && <div>GSTIN {v.customer_gstin}</div>}
            {v.place_of_supply && <div>Place of supply {v.place_of_supply}</div>}
          </div>
          <table className="print-table">
            <thead>
              <tr><th>#</th><th>Item</th><th>HSN</th><th>Lot no</th><th className="num">Qty</th><th className="num">Rate</th><th className="num">Taxable</th><th className="num">GST %</th><th className="num">Tax</th><th className="num">Total</th></tr>
            </thead>
            <tbody>
              {v.lines.map((l) => (
                <tr key={l.line_no}>
                  <td>{l.line_no}</td><td>{l.item_code}</td><td>{l.hsn_code ?? ""}</td><td>{l.lot_no ?? ""}</td><td className="num">{l.qty}</td>
                  <td className="num">{money(l.rate)}</td><td className="num">{money(l.taxable_value)}</td><td className="num">{l.tax_rate_pct}</td>
                  <td className="num">{money(String(Number(l.cgst) + Number(l.sgst) + Number(l.igst)))}</td><td className="num">{money(l.line_total)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <div className="print-foot">
            <div>
              <div>Packing: {v.packages_count ? `${v.packages_count} ${PACKAGE_LABEL[v.package_type ?? "OTHER"] ?? "Package"}${v.packages_count > 1 ? "s" : ""}` : "Not recorded"}</div>
              <div>Packing charge: {Number(v.packing_amount) > 0 ? money(v.packing_amount) : "Nil"}</div>
              <div>Freight: {Number(v.freight_amount) > 0 ? money(v.freight_amount) : "Nil"}</div>
              <div>Taxable value: {money(v.taxable_value)}</div>
              {Number(v.cgst) > 0 && <div>CGST: {money(v.cgst)}</div>}
              {Number(v.sgst) > 0 && <div>SGST: {money(v.sgst)}</div>}
              {Number(v.igst) > 0 && <div>IGST: {money(v.igst)}</div>}
              {Number(v.rounding_off) !== 0 && <div>Round off: {money(v.rounding_off)}</div>}
            </div>
            <div style={{ textAlign: "right" }}><strong>Total: {money(v.net_value)}</strong></div>
          </div>
        </div>
      )}
    </Modal>
  );
}
