// Printable delivery challan (point 12): company and plant header, customer, lines with lot numbers,
// packing and freight. Shows quantities and parties only, never cost. Printing uses the browser's print dialog.
import { useEffect, useState } from "react";
import { api, explain, money } from "./api";
import { Modal } from "./Modal";

interface ChallanLine { line_no: number; item_code: string; item_description: string; hsn_code: string | null; uom: string; qty: string; lot_no: string | null }
interface Challan {
  doc_number: string; doc_date: string; sales_order_no: string;
  packages_count: number | null; package_type: string | null; freight_amount: string;
  company_name: string; company_gstin: string | null;
  plant_name: string; plant_address: string | null; plant_code: string;
  customer_name: string; customer_gstin: string | null; customer_state: string | null;
  lines: ChallanLine[];
}

const PACKAGE_LABEL: Record<string, string> = { BOX: "Box", CRATE: "Crate", CONTROL: "Control", OTHER: "Package" };

export function ChallanPrint({ challanId, onClose }: { challanId: string; onClose: () => void }) {
  const [c, setC] = useState<Challan | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api<Challan>("GET", `/delivery-challans/${challanId}`)
      .then(setC)
      .catch((err) => setError(explain(err)));
  }, [challanId]);

  return (
    <Modal title="Delivery challan" onClose={onClose}>
      <div className="no-print row" style={{ padding: 8 }}>
        <button type="button" onClick={() => window.print()} disabled={!c}>Print</button>
      </div>
      {error && <p className="error" role="alert">{error}</p>}
      {c && (
        <div className="print-sheet">
          <div className="print-head">
            <div>
              <strong>{c.company_name}</strong>
              {c.company_gstin && <div>GSTIN {c.company_gstin}</div>}
              <div>{c.plant_name} ({c.plant_code})</div>
              {c.plant_address && <div>{c.plant_address}</div>}
            </div>
            <div style={{ textAlign: "right" }}>
              <h2 style={{ margin: 0 }}>Delivery challan</h2>
              <div>No. {c.doc_number}</div>
              <div>Date {c.doc_date}</div>
              <div>Sales order {c.sales_order_no}</div>
            </div>
          </div>

          <div className="print-block">
            <strong>Deliver to</strong>
            <div>{c.customer_name}</div>
            {c.customer_gstin && <div>GSTIN {c.customer_gstin}</div>}
          </div>

          <table className="print-table">
            <thead>
              <tr><th>#</th><th>Item</th><th>Description</th><th>HSN</th><th>Lot no</th><th className="num">Qty</th><th>Unit</th></tr>
            </thead>
            <tbody>
              {c.lines.map((l) => (
                <tr key={l.line_no}>
                  <td>{l.line_no}</td><td>{l.item_code}</td><td>{l.item_description}</td><td>{l.hsn_code ?? ""}</td>
                  <td>{l.lot_no ?? ""}</td><td className="num">{l.qty}</td><td>{l.uom}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="print-foot">
            <div>
              Packing: {c.packages_count ? `${c.packages_count} ${PACKAGE_LABEL[c.package_type ?? "OTHER"] ?? "Package"}${c.packages_count > 1 ? "s" : ""}` : "Not recorded"}
            </div>
            <div>Freight: {Number(c.freight_amount) > 0 ? money(c.freight_amount) : "Nil"}</div>
          </div>
          <p className="muted" style={{ fontSize: 11 }}>Goods are sent for delivery under this challan. Invoice is issued separately.</p>
        </div>
      )}
    </Modal>
  );
}
