// Supplier document types, shared by the supplier master (where the checklist is set) and the inward screen.
export const DOC_CODES = [
  "INVOICE", "EWAY_BILL", "DELIVERY_CHALLAN", "TEST_CERTIFICATE",
  "MILL_CERTIFICATE", "COUNTRY_OF_ORIGIN", "PACKING_LIST", "OTHER",
];

export const DOC_LABELS: Record<string, string> = {
  INVOICE: "Supplier invoice",
  EWAY_BILL: "E-way bill",
  DELIVERY_CHALLAN: "Delivery challan",
  TEST_CERTIFICATE: "Test certificate",
  MILL_CERTIFICATE: "Mill certificate",
  COUNTRY_OF_ORIGIN: "Country of origin",
  PACKING_LIST: "Packing list",
  OTHER: "Other",
};

export interface RuleSet { supplier_id: string; codes: string[]; rules: { doc_code: string; is_required: boolean }[] }
