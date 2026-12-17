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

## Stage 4: Routing and manufacturing — Part 1 done, Parts 2a, 2b and 2c built

**Part 1 (done):** operations master; each BOM line names its operation.

**Part 2a (built, awaiting client test):** at release the job's operations are sequenced from the BOM (by first BOM line). Start, pause, resume and finish per operation, one operation at a time, each only after the one before it is done. Material is issued only to the operation that owns it, and only while that operation runs. Good quantity is recorded per operation (intermediate operations on the Jobs screen; the last operation posts finished goods). Batch rule: an operation finishes only when every unit of the job has passed it. The job-level start/pause/resume/complete is refused on a routed job. Jobs with no routing keep the old flow.

**Part 2b (built, awaiting client test):**
- Rejects and scrap per operation, each with a reason code. A rejected or scrapped unit carries the material of the operations up to that one, charged from WIP at once. Rejected units go to a REJECTED store (value kept there); scrap goes to a SCRAP store as the write-off. Rejects reduce the units still to produce.
- Inspection at an operation (any operation can be inspected; operations flagged as inspection-required must be inspected before their good output is recorded). Inspected units are accepted; units that fail are recorded as rejects. Units already inspected and accepted cannot be rejected afterwards.
- Every unit that reaches an operation must be good, rejected or scrapped before the operation finishes.
- Decided: WIP stays one store per job; per-operation quantity is enough (no separate stock per operation). Recorded by Gobinath, 2026-12-14.

**Shop floor entry (built, awaiting client test, 2026-12-15):** production orders are created from an approved BOM version (plant, order date, quantity; status APPROVED, no approval step yet). Job cards are cut from a production order: quantity may not exceed what is not yet cut, and materials are copied from the BOM with required quantity = qty per unit x quantity x (1 + scrap %). The job card starts as a draft and is released from the Shop floor.

**Layout fixes (built, awaiting client test, 2026-12-15):** Goods receipt "Items received" table scrolls inside the dialog instead of running past its edge. Sales order lines have column headings (Item, Qty, Rate, Disc %, GST %). Grid children can shrink so wide content no longer pushes out of the dialog.

**Part 2c (built, awaiting client test):** sub-contract operations. Decided by Gobinath, 2026-12-15: only the material is charged to the job (no vendor processing charge), and material stays in the vendor store until it is used or returned, so the job's material at the vendor is always known.
- Vendor issue: material sent from RAW to a VENDOR store against a running sub-contract operation. It stays on the job's books.
- Vendor return: unused material back from the vendor to RAW (cannot exceed what is at the vendor).
- Vendor receipt: units come back. Their material is used up at the vendor and charged to the job; the units count as good at that operation.
- Material at vendor = issued to vendor - returned - used. Shown on the Jobs screen and in the materials list.
- A sub-contract operation cannot finish while material is still at the vendor.
- Limits: a sub-contract operation cannot be the last operation (refused at release); rejects at a sub-contract operation are not supported yet; good output there comes only from the vendor receipt.

**Limits still open:** the operation master screen does not yet show the "inspection required" or "sub-contract" flags (set in the database for now); inspection records accepted units only (no failed-unit path beyond rejects); rejects at a sub-contract operation.

**Exit:** a two-operation product runs from release to finished goods, with stock per operation and the job cost agreeing with the stock ledger.

## Stage 5: Stock control and costing — 5A built, awaiting client test

**5A (built, awaiting client test, 2026-12-15): stock adjustments and stock transfers.**
- Adjustments: plus or minus lines with a reason (Found, Count, Damaged, Expired, Lost, Other). Increases need a unit cost. Approved by a different granted user, which posts the stock at once. Write-offs are adjustments with a Damaged, Expired or Lost reason.
- Transfers: Draft, then Approved, then Dispatch (goods leave the sending store and are in transit), then Receive (goods arrive at the value they left with). Received in full only.
- Open gaps: draft cannot be edited or cancelled; a posted adjustment cannot be reversed directly; batch and serial numbers are not checked on adjustments; no approval limit by value; no partial receipt on transfers.
**5B (built, awaiting client test, 2026-12-15): physical stock count and reconciliation.**
- Count: the counted quantity per item in one store. The books are taken when the count is entered. Approval (a different granted user) posts the difference against the stock on hand at that moment. Plus lines need a unit cost, required at entry when the count is above the books.
- Reconciliation: stock on hand against the stock ledger, and value against the costing layers. Shows Clean when both agree. Run on demand ("Run check now"). The daily automatic run is not yet scheduled.
- Open: count drafts cannot be edited; batch and serial numbers are not checked on counts. The daily automatic run is parked (client decision, 2026-12-15).

**5C (built, awaiting client test, 2026-12-15): job cost report.**
- Job cost report (Production > Job cost report): one row per job with finished quantity, material issued, returned, consumed and at shop floor, finished value, and material cost per finished unit. Click a job to see the cost by operation.
- Same figures as the single-job cost endpoint (checked by test). Cost by operation adds back to the job total; material not tied to an operation shows on its own row.
- Open: material cost only. Labour and machine cost need rates per operation, not yet modelled. Report has no date filter yet.

- **Negative stock exception (Stage 5, built in parts, decision: option B, admin only).**
- Part 1 (built, 2026-12-15, migration 044): requests with a reason and a source document (job card issue, job card output, stock adjustment, stock transfer), raised by a user with STOCK_NEG.REQUEST; approved or rejected only by STOCK_NEG.APPROVE (admin role); the requester cannot decide their own request; each request is decided once.
- Part 2 (built, 2026-12-15, migration 045): a shortfall posts only against an approved request for the same document, warehouse, item and exact quantity; valued at the item's average cost (last known cost if nothing is on hand; refused if no cost is known); one use per approval; the shortfall is kept as a negative cost layer so layers still agree with the balance. The old negative switch is refused.
- Part 3 (built, 2026-12-15, migration 046): stock arriving while the balance is negative settles the negative first, covered at the average cost the shortfall was issued at (client decision: option 1). The difference to purchase cost is recorded in the stock cost variance table and leaves stock value. Variance report built (Inventory → Stock adjustments and transfers → Cost variances; needs STOCK_ADJ.VIEW). Open: the variances have to be posted to the accounts in Stage 6.

**Round before go-live (2026-12-16):**
- Draft cancel for stock counts, adjustments and transfers (migration 047). Posted documents cannot be cancelled.
- Draft count editing (API): replaces the counted lines of a DRAFT count with a fresh snapshot. No screen yet; cancel and re-enter in the meantime.
- Operations master: inspection-required and sub-contract ticks now saved (were missing).
- Warehouse switch step 2: not built. Open question: with warehouses off and more than one plant, which plant do the screens use?
- Batch and serial checks on counts: not built. Tracking is a company setting only; enforcement is not built on any screen yet.
- Client walkthrough: docs/CLIENT-WALKTHROUGH.md.

**To review after the accounting journal (Stage 6) is built:** go through the stock adjustment and transfer scenarios again, and check that each posting creates the right journal entry (increase, decrease, write-off, transfer in transit, transfer received). Include the open gaps above in that review.


- Stock adjustments with approval and reason codes.
- Stock transfers between stores and between plants, with in-transit stock.
- Waste and scrap write-off with approval.
- Physical stock count with variance approval.
- Negative stock blocked everywhere (already enforced; add the report and the override rule).
- Job cost report across jobs; cost per operation; costing method change only before first movement (already enforced).
- Daily reconciliation: stock balance against stock ledger, value against quantity, with a visible report.

**Exit:** a stock count, transfer and adjustment all reconcile to the ledger, and the reconciliation report is clean.

## Stage 6: Accounts and integrations — Planned

- Review stock adjustment and transfer scenarios against the journal entries (see the note under Stage 5A).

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

## Stage 9: Multi-plant hardening — In progress (2026-12-16)

Client decisions (2026-12-16), replacing the earlier plan selector:
- Each user works in the plants assigned to them in user_role_plant. The plant comes from the login, not a dropdown.
- Management (owner and admin, holders of ADMIN.MANAGE) works in all plants.
- Inter-plant transfers go through an approval matrix (rules still to be given by the client).

Built this round (local, not committed):
- Step 1, plant access: the API refuses any write whose plant, store or document belongs to another plant (403 PLANT_NOT_ALLOWED). Checked in the request dispatcher, so it covers every write route. Management is exempt. Tests: apps/api/test/plant-access.test.ts.
- Step 1 fix: document numbers were not unique across plants (two plants could both issue ADJ/2026-27/0001). Migration 048 adds the plant code as a prefix once a company has more than one active plant. Test DB only so far; not applied to the live server.
- Step 2, inter-plant transfer: create and approve and dispatch are checked against the sending plant; receive is checked against the receiving plant. The transfer screen limits the sending store to the user's plant.
- Inward screen: no plant dropdown. Stores are limited to the user's plant (all for management), and a single store is picked automatically. GET /auth/me now returns the user's plants.
- Step 4, owner dashboard: GET /dashboard/production (management only, read only) and an Owner menu screen. Installable as a PWA: manifest, service worker (shell only, no data cached), icons, and start page /?screen=owner.

Round 2 (2026-12-16, client answers applied):
- Plant access confirmed: one plant per user; only owner and admin see all plants. Document numbers in multi-plant companies use the plant code, e.g. U1-ADJ/2026-27/0001 (the client's plant codes are U1, U2 and so on).
- Read side: lists keep only the user's plant's transactions; a document by id from another plant is refused. Masters, stores and plant names stay shared, so the transfer screen can show the receiving plant's stores.
- Approval matrix by section (migration 049, Admin tab "Approval matrix"): for stock adjustments, stock transfers (approve step) and stock counts (approval). Each section has on/off, a threshold in rupees (document value at or above it needs signatures), and 1 or 2 different approvers. Approvers must hold the section's grant; the maker cannot sign. Partial signatures show "approver 1 of 2". Purchase orders, BOMs and invoices keep their existing approval. Receiving a transfer stays a single confirmation.
- Owner dashboard: quantities only, no money values; owner only.
- Draft stock count can be edited (PUT) from the Counts screen; book quantities are refreshed from stock on save.

Round 3 (2026-12-17, production order hierarchy; local, not committed):
- Migration 050: finance report permission (REPORT.FINANCIAL), store confirm permission (STORE.CONFIRM), close permission (PRODUCTION.CLOSE); close fields on the production order; remark reasons per company (Admin tab "Short-output reasons"); remark per recorded output (its own table, because production_entry is append-only); material return requests and lines.
- Hierarchy: GET /production-orders/{id}/detail returns the job cards, materials, recorded production and returns of one order. The Production screen opens an order and shows tabs: Job cards, Material issue, Recorded production, Material return, and Financial report (only with REPORT.FINANCIAL).
- Live orders: GET /dashboard/live-orders groups approved, not yet closed orders by plant (plant access applies). The "By plant" tab drills down to an order.
- Quantity rules: output is refused above what is still pending on the job card, so good, rejected and scrap together cannot exceed the job quantity (existing rule, now shown in the screen). A short order (good below planned) needs a reason and a remark on close.
- Close: POST /production-orders/{id}/close needs every job card completed. Material still at the shop floor becomes a return request, one per job card. The store confirms it (POST /material-return-requests/{id}/confirm, STORE.CONFIRM), which posts the return to the raw store; or declines it with a reason.
- Admin: "Roles and rights" tab (role by role, owner locked; the signed-in user's own admin right cannot be removed). /auth/me returns the user's permission codes, so screens show only what the user may do.
- Old "Shop floor" screen replaced by Production orders. The old screen remains as "Routed operations" for jobs with operations.
- Demo: new store keeper login; the walkthrough guide and test follow the new flow (9 of 10, short close, store confirmation, owner's financial report). Live DEMO company was seeded before this round: it needs migration 050 and a fresh demo (node scripts/seed-demo.ts DEMO2) to get the store login.
- Tests: apps/api/test/production-hierarchy.test.ts (11 tests); demo walkthrough updated. Full suite: 16 calc, 60 db, 295 api, all passing.

Round 4 (2026-12-17, production planning; local, not committed):
- Migration 051: each production order is against a customer order line (SALES) or for reserve stock (RESERVE); optional due date; per-product reserve target (production_reserve_target). A SALES order must point at an open line of an approved sales order for the same product.
- GET /production-planning: per finished product with an approved BOM: open customer order quantity, reserve wanted, available finished goods (on hand minus reserved), in production, and to produce = max(0, open orders + reserve − available − in production). Plant users see only their plants. Open order lines are listed for raising an order.
- PUT /production-reserve-targets/{item} (PRODUCTION.PLAN) sets the reserve. POST /production-orders accepts sales_order_line_id and due_date; the order list shows the source, sales order, customer and due date.
- Screens: Production orders → Plan tab (set reserve, raise order); order form has For (customer line or reserve stock) and Due date.
- Planner chooses the plant for each order. One order is one plant.
- Tests: apps/api/test/production-order-planning.test.ts (5 tests). Full suite passing: 16 calc, 60 db, 300 api.
- Not yet built: the planner does not stop raising more than the open order quantity (the planner may choose); reserve targets are not in the audit log; the demo company on the live server needs migration 051 and a fresh demo.

Round 5 (2026-12-17, routes per product, stage 1 of the process plan; local, not committed):
- Decisions: the planner picks the route on each order; a shortage is a warning, not a block; machines and labour are not in the system (manual for now).
- Migration 052: route_header (per product, several routes allowed), route_step (ordered: process, plant, optional output item), route_step_input (materials per step, unit taken from the material). production_order.route_id.
- API: GET /routes, GET /routes/{id}, POST /routes (BOM.CREATE), PUT /routes/{id}/active (BOM.EDIT), GET /routes/{id}/check/{qty} (PRODUCTION.VIEW): per step, needed vs free raw material in that step's plant (free = on hand minus reserved minus still to issue on live jobs), and live orders in that plant. POST /production-orders accepts route_id (must be for the same product and switched on).
- Screens: Production orders → Routes tab (list, view, switch on/off, new route with steps and materials). The order form has a Route choice and "Check materials for this route".
- Tests: apps/api/test/routes.test.ts (5 tests). Full suite: 16 calc, 60 db, 305 api.
- Not yet built (later stages): one job card per step; semi-finished output moving to the next plant by transfer; a step waiting for its input; costs by step; machines and labour.

Round 6 (2026-12-17, order-first planning, stage 2; local, not committed):
- Decisions: the planner allocates free finished stock to a customer order line (yes). The planner decides the sequence. Work is split across plants by availability: either quantity across two plants, or the process across two plants with final finishing in one plant (one job card per step; the job-card split is stage 3).
- Migration 053: sales_order_line.allocated_qty (>= 0). Allocation is not checked by a DB constraint, so short close and dispatch keep working.
- API: GET /order-planning (PRODUCTION.VIEW): open customer lines with ordered, dispatched, allocated, in production, free in plant, and reserve products with free unallocated stock. POST /sales-order-lines/{id}/allocate and /release (PRODUCTION.PLAN): allocation cannot exceed the line's open quantity or the plant's unallocated free finished stock.
- Dispatch: a line can take only the free finished stock not held for other lines in that plant (refused with BUSINESS_RULE "held for other orders"). A larger dispatch than the store still gives R2_STOCK_SHORT. Short close releases the line's allocation. Dispatch reduces the allocation.
- Screens: Production orders → Plan tab shows Customer orders first (allocate / release per line), then Products to produce (reserve and raise order as before).
- Tests: apps/api/test/order-allocation.test.ts (7 tests). Full suite: 16 calc, 60 db, 312 api. Web typecheck and build pass.
- Not yet built: per-step job cards (stage 3); semi-finished transfer between plants through the approval matrix; a "Raise order" button directly on a customer line (today the planner picks the line in the order form).

Still open in this stage:
- Batch and serial tracking is NOT built. The company setting exists, but items have no tracking flags and stock is not kept by batch or serial. Needs its own design: lot balances, allocation on every issue path (job issue, dispatch, transfer, adjustment), and serial status. Proposed as the next step after the matrix is tested on the live server.
- Approval matrix for purchase orders, BOMs and invoices (thresholds by value) is not yet configurable here.
- Per-plant rates and reports.
- Migrations 047, 048, 049 (and 053 for order allocation) are on the test database only. Apply to the live server at the next push, after a backup.

**Exit:** two plants run side by side on the test company without any figure crossing between them unless it is a transfer.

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

## Client decisions taken (2026-12-15)

- Negative stock exception: admin role only (to be built in Stage 5).
- Daily automatic reconciliation: parked for now.
- Stage 6 integrations: Tally Prime only. No SAP or other ERP link (2026-12-15).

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
