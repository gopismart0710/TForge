# TForge build plan, all stages

Prepared 14 Dec 2026. Each stage follows the same method: a short spec, the build with tests, a checkpoint with the client, then "push" to release it.

Status key: **Done** (built, tested, pushed), **In progress**, **Next**, **Planned**, **Decision** (needs a client answer before the stage starts).

## Ground rules (apply to every stage)

- **One truth per transaction.** Each transaction carries the same figures in the database, the screens, the reports, the ledgers and the print layouts. Every stage ends with a consistency test that checks this.
- **Multi-plant from the start.** Every transaction, document number, warehouse and stock balance carries its plant. Users work in the plants they are assigned to, and the API enforces it.
- **Controls at entry.** Each new control is added to the entry rules, the audit trail and the tests in the same stage.
- **Checkpoints for staff.** Each document shows its status and the next step, and waits for approval where the rules say so (see Stage 2A).
- **Screens.** Navigation is a sidebar grouped by module. New records open in a popup.
- **Releases.** Nothing is committed or pushed without the client's "push". Each release lists the server steps.

---

## Stage 0: Foundations — Done

Authentication, company and user setup, sessions, password reset with a code, the audit trail, the idempotency key on every write, the exact decimal calculation library, and the test setup (real PostgreSQL and real HTTP).

## Stage 1: Masters and numbered documents — Done, sign-off open

**Done:** plants, financial years, units, item categories, items, customers, suppliers (V0001 sequence, unique names, delete when unused), warehouses, users (bulk create, rename), roles and approval matrix, document numbering per plant and year, goods receipt with supplier document checklist, goods receipt reversal under FIFO, purchase return with receipt link, operations master (from Stage 4 part 1).

**Open before sign-off:**
- The 15 real approval roles. Mock roles are in place (DEV-ROLE-01 to 15); the client's list replaces them.
- Browser checks of masters and approval screens on the server.

## Stage 2: Sales and purchase core — Built, awaiting client test

### 2A. Approvals and entry controls (Done)
- Purchase orders: create, approve, amend (approval per the matrix).
- Checkpoint display on each document: draft, waiting approval, approved, posted, closed; with "next step" text.
- Controls: duplicate supplier invoice number refused for the same supplier; receipt and invoice dates must fall in an open financial year and not be in the future; a person cannot approve a document they created; rate change beyond the agreed threshold raises a warning and needs approval (threshold: Decision D1).

### 2B. Sales order and receipts screens (Built)
- Built: order detail, short-close with reason, invoice preview from the order, receipts list and entry, customer outstanding view. Goods receipts can be made against an approved purchase order, with open quantities checked.
- Still to come: receipts matched to invoices (Stage 3); receipts against orders.
- Sales orders: list, create, approve (credit check and override), short-close.
- Customer receipts: record against orders and invoices.
- Customer outstanding view.

### 2C. Invoice preview (Built, screen only)
- Invoice preview with GST split, place of supply by delivery address, rupee rounding. No posting yet (posting waits for Stage 3, as agreed).

**Exit:** a purchase order is approved and received, a sales order is approved and checked for credit, a receipt is recorded and the outstanding balance is right, and the invoice preview matches the order, on test data.

## Stage 3: Dispatch and invoice posting — Built, awaiting client test

- Delivery challan and packing list, linked to the sales order.
- Dispatch: stock leaves the finished store; the order balance updates.
- Invoice posting on dispatch (agreed: posting waits for dispatch). Posted invoices are locked; changes go through a credit note.
- Sales return against an invoice.
- Built: dispatch from the finished store posts the delivery challan, the stock issue and the invoice together; a dispatch never exceeds what is open on the order, and stock never goes negative; posted invoices are locked in the database; sales return against an invoice posts a credit note and puts stock back; the outstanding view deducts credit notes.
- Not yet: the printable challan and packing list (Stage 8 print layouts); e-invoice and e-way bill (decision D2, still open).
- Decision D2: e-invoice and e-way bill through the GSP tool (TGateway) in this stage, or in Stage 6.

**Exit:** order to dispatch to invoice to receipt works end to end, with stock and ledger figures agreeing.

## Stage 4: Routing and manufacturing — Part 1 done, Part 2 planned

**Part 1 (done):** operations master; each BOM line names its operation.

**Part 2:**
- Job cards run operation by operation: start, pause, resume per operation.
- Material issues and returns tied to the operation in progress (no issue beyond the BOM for the operation without approval).
- WIP stock held per operation, so the shop floor sees what is at each step.
- Production output per operation: produced, rejected, scrap, with the rejection reason.
- Process inspection at an operation, with the result recorded before the job moves on.
- Sub-contract: vendor issue, vendor receipt, vendor issue return, against the operation.

**Exit:** a two-operation product runs from release to finished goods, with stock per operation and the job cost agreeing with the stock ledger.

## Stage 5: Stock control and costing — Planned

- Stock adjustments with approval and reason codes.
- Stock transfers between stores and between plants, with in-transit stock.
- Waste and scrap write-off with approval.
- Physical stock count with variance approval.
- Negative stock blocked everywhere (already enforced; add the report and the override rule).
- Job cost report across jobs; cost per operation; costing method change only before first movement (already enforced).
- Daily reconciliation: stock balance against stock ledger, value against quantity, with a visible report.

**Exit:** a stock count, transfer and adjustment all reconcile to the ledger, and the reconciliation report is clean.

## Stage 6: Accounts and integrations — Planned

- Ledger postings from purchase, sales, stock and payments; a trial balance that agrees with stock value.
- Bank and cheques: receipts, payments, cheque register.
- Tally export or push. Planned as middleware first; the client's Tally version to be confirmed.
- E-invoice and e-way bill, if not done in Stage 3 (Decision D2).
- Decision D3: SAP or other ERP links, if the client needs them.

**Exit:** every sales, purchase and stock entry reaches the ledger once, and the trial balance agrees with the stock report.

## Stage 7: HR and payroll — Planned, scope decision

- Employees, shifts, attendance, leave and on-duty requests with approval.
- Pay periods, pay calculation with earnings and deductions, pay slips.
- Decision D4: build inside TForge, or keep as a separate module that shares the employee master.

**Exit:** one month's payroll runs from attendance and agrees with the approved pay register.

## Stage 8: Reports and print layouts — Planned

- Reports: stock ledger, stock valuation, job cost, sales register, purchase register, outstanding, GST summary.
- Print layouts: purchase order, goods receipt, delivery challan, invoice, receipt.
- Every report and print uses the same figures as the screen. A test compares each report with the ledger.

**Exit:** every report total matches the ledger on the test data, and each print matches its document.

## Stage 9: Multi-plant hardening — Planned

- Plant selector in the sidebar; every screen works in the chosen plant.
- Lists and document numbers filtered by plant; a user sees only assigned plants, enforced in the API.
- Inter-plant transfer (from Stage 5) with both plants' ledgers agreeing.
- Per-plant rates, approvals and reports.

**Exit:** two plants run side by side on the test company without any figure crossing between them unless it is a transfer.

## Stage 10: Data migration and go-live — Planned

- Legacy data (SQL Server, unit U1 database): masters, opening stock, open orders, open purchase orders, balances. Loaded with a reconciliation report against the legacy figures.
- Parallel run for one month or one cycle, with the differences listed and explained.
- Training by role, with the checkpoint guide for each role.
- Server: move from the current Linux server to the client's SQL Server, if the client requires it (Decision D5). Backups, restore test, monitoring.
- Go-live sign-off by the client.

**Exit:** the parallel run closes with no unexplained differences, and the client signs off.

---

## Cross-cutting controls and efficiency (rolled through stages 2 to 9)

- **Controls:** duplicate checks, date windows, rate-change warnings, maker-checker, reversal limits, negative-stock block, audit view for each document. Each is listed in the test file for its stage.
- **Efficiency:** remembered defaults (last supplier, store, date), keyboard entry, "my pending work" home screen per user.
- **Checkpoints:** status and next step on every document; approvals shown on the document, not only in a separate list.

## Decisions needed from the client

| Code | Question | Needed before |
|---|---|---|
| D1 | Rate-change warning threshold (for example 10% over last rate), or record only | Stage 2A |
| D2 | E-invoice and e-way bill: Stage 3 or Stage 6 | Stage 3 |
| D3 | Links to SAP or other ERPs, if any | Stage 6 |
| D4 | HR and payroll: inside TForge or separate module | Stage 7 |
| D5 | Final server: current Linux server or client SQL Server | Stage 10 |
| D6 | The 15 real approval roles | Stage 1 sign-off |
| D7 | Operations per plant, or company-wide (currently company-wide) | Stage 4 part 2 |
| D8 | Show unbuilt sidebar groups as "coming soon", or hide them | Stage 2 |
