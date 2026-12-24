
## Decisions received, 18 December 2026 (23:22)
1. Item categories and alternative UOM: yes to both (fixed list; fixed conversion per item).
2. Sample orders: approval yes; production order yes.
3. Sub-contract: set on the BOM sequence only, yes.
4. Job order return: the loss is charged to that job and highlighted on the job, with valid data.
5. Approval matrix: recommended settings; no value threshold for now.
6. Purchase inward stores: yes.
7. Timing: per process, and cumulative by job. Measuring by job only gives FG timings.
8. Tally: file export of the four vouchers, yes.
9. The 5% check: against the BOM quantity.

## Built since the decisions
- **Point 13:** the customer PO number is required on every sales order (API and form). Test orders carry a test PO number.
- **Point 14 reference:** the client sent a sample SAP line grid (number, code, description, account, tax code, amount, location). It will be the model for every line-item table.

## Built on 19 Dec (overnight run, uncommitted)
- Point 3 (customer addresses): migration 061 adds main address fields on the customer and a customer_address table (bill-to and ship-to, one default of each kind per customer). Sales orders store bill_to_address_id and ship_to_address_id, checked to belong to the customer; defaults are used when none is given. Master screen "Customer addresses" and a customer lookup added. Tests: customer-addresses.test.ts (4 pass). Still to do: the address pickers on the sales order screen.
- Point 4 (item master): migration 060 and item fields; tests in item-master-fields.test.ts (3 pass). Still to do: the finished-good drawing number rule.
- API suite: 358 pass, 0 fail. Web typecheck: pass.
- Nothing committed or pushed. Migrations 060 and 061 are on the test database only, not on the live server.
- Point 3 update: the New sales order form now shows bill-to and ship-to dropdowns for the chosen customer (defaults preselected); the choice is sent with the order. Customer address list tested (5 pass).
- Point 14 (Excel-style line grids), first screen: the New sales order lines now use a shared grid (apps/web/src/LineGrid.tsx) with column headers, row numbers, item description, an amount preview, Enter to move down, "Add line" / "+5" / "+10", and a remove button per row. Web typecheck and production build pass. Still to do: use the grid on the other line-entry screens (purchase, delivery, invoice, BOM, job card) and check it in a browser on the live site.
- Point 5 (order types) update: the New sales order form offers Regular, Sample, Job order and Blanket. The API already accepted all four. Open: a sample order should go for approval and create a production order (decision 2). The automatic production order needs a BOM and route choice per item; not built yet. Job order work rules (subcontract or customer material) are not yet specified. The delivery scheduler is already in place from the earlier fix.
- Point 9 (approval matrix): the grant grid now lists only the five approvals the system enforces (stock adjustment, stock transfer, stock count, material request, production order). Purchase order, BOM, invoice, invoice return, vendor issue and credit override were not enforced by any gate and are hidden. The matrix rows are grouped by menu (Store, Production). The stored grant types are unchanged, so no migration.
- Point 11 (purchase inward by category store): migration 062 adds warehouse_id to each goods receipt line. Each line goes to the plant's store of its item class: FINISHED to the FG store, SEMI_FINISHED to the semi-FG store (WIP kind), everything else to the raw store; the receipt's own warehouse is used only if the plant has no such store. Reversals post back to each line's own store (older lines fall back to the receipt warehouse). Inward date and bill date already exist (doc_date and supplier_invoice_date). Test: receipt-category-stores.test.ts (1 pass). Still to do: the receipt screen should label its warehouse field as the fallback, and show each line's store.
- Point 12 (challan and invoice): migration 063 adds packages count, package type (BOX, CRATE, CONTROL, OTHER) and freight amount on the delivery challan and the sales invoice, and a lot number on each challan line. The dispatch accepts them (all optional). Freight is recorded as its own amount and is NOT added to the GST taxable value: the accountant must confirm the GST treatment before go-live. Tests: two new cases in stage3-dispatch-invoice-returns.test.ts (both pass). Still to do: show packing, freight and lot numbers on the printed challan and invoice.
- Point 12 print data: the delivery challan read now returns packages, package type, freight and each line's lot number. The app has no printed challan or invoice layout yet (only the data endpoint exists), so the printed document still has to be designed and built. That is the open part of point 12.
- Point 16 (process sequence and time): the sequence was already enforced by the database (a process cannot start before the previous one is done). Added: GET /job-cards/{id}/operation-times gives each process's start, finish and active minutes (paused time left out), and the job total. GET /reports/operation-averages gives the average active minutes per process across completed jobs. Tests: operation-time.test.ts (4 pass) and a check in routing-operations.test.ts. Still to do: show these on the job screen and the owner report (point 17).
- Point 17 (owner cost and time report): GET /reports/item-cost-time, one row per finished or semi-finished item over its jobs: jobs, finished quantity, material consumed value, finished goods value, cost per unit, active minutes total and per unit. Restricted to the job cost right (owner and admin). Tests: item-cost-time-report.test.ts (2 pass). Still to do: a screen for it in the owner menu.
- Point 18 (Tally export): POST /api/v1/tally/export with {from, to} returns the Tally XML file (name and content) for four voucher types only: Sales (posted sales invoices), Sales Return, Purchase (goods receipts at goods value) and Purchase Return (one voucher per return). Every voucher is checked to balance; any gap goes to Round Off. Ledger names are constants in apps/api/src/app.ts (TALLY_LEDGERS): Sales, Sales Return, Purchase, Purchase Return, Output CGST/SGST/IGST, Round Off. They must match the Tally company. Purchase does not split input GST (the receipt does not store it). Tests: tally-export.test.ts (5 pass) and a check on real posted invoices in stage3 (pass). Still to do: a screen to download the file, and a test import into a real Tally company (not done here).
- Point 19 (material against the BOM): standard = BOM quantity per unit x job quantity (decision 9). GET /job-cards/{id}/material-variance lists each process and component with standard, actual, variance % and a flag when more than 5% over. GET /reports/material-variance averages this across completed jobs per process and component, with a count of jobs over the limit. Tests: material-variance.test.ts (5 pass), a route check in routing-operations.test.ts. Still to do: show the flagged rows in red on the job screen. Note: the standard uses the planned job quantity, not good units produced; confirm with the client.
- Point 20 (material usage and loss per job): GET /job-cards/{id}/material-loss lists each component with issued, returned, consumed and loss quantity (loss = issued - returned - consumed). The loss is flagged only on a COMPLETED job, where the figures are final (decision 4). Loss value is shown only to users with the job cost right. Tested in routing-operations.test.ts (pass). Still to do: a job order report that lists the flagged loss across jobs, and red highlighting on the job screen.
- Point 8 (job card per process): the operations list already gives intended quantity (the output of the process before, or the job quantity for the first process), produced (good), rejected, scrap and in-process. Added: GET /job-cards/{id}/reject-log lists every reject or scrap by process with its quantity, reason (required by the database), operator and time. Tests in routing-operations.test.ts (pass). Still to do: the job card screen per process, and point 7 (job-order material issue and return by process).
- Point 7 (job-order material by process): the database already restricts vendor issue to sub-contract processes and needs the job running; the vendor issue, receipt and return routes existed. Added: GET /job-cards/{id}/job-order-materials lists each sub-contract process and component with issued to vendor, used, returned unused, still at vendor, and goods back from the vendor; value is shown only with the job cost right. Tests in routing-operations.test.ts and routing-subcontract.test.ts (pass). Still to do: a store screen for vendor issue and return per process, and the process-wise store view under point 6.
- Point 15 (job costing with job work): the job cost (GET /job-cards/{id}/cost) and the job cost report now show material sent to vendors for job work (job_work_material_issued) and the part still at the vendor (job_work_material_at_vendor), both behind the job cost right. These are shown beside the material cost, not added into it, because the sub-contract consumption figures are not yet confirmed against the vendor's own usage. Tests: the report runs for the owner (item-cost-time-report.test.ts). Still to do: confirm with the client whether job work consumption should be added to the material cost per finished unit.
- Point 6 (process-wise BOM): already in place. The BOM editor sets a process on each component line (apps/web/src/Boms.tsx). Releasing a job takes each material's process from its BOM line and orders the processes by their first BOM line (release_job; the routing test checks CUT before ASSEMBLY). A process is in-house or job order (sub-contract) by its operation flag, and job-order material moves through the vendor routes. Material requests appear on the store issue screen (MaterialIssue.tsx). No code change was needed for this point. Open question for the client: whether the process sequence should follow BOM line order, as built, or a separately entered number.
- Point 2 (full-screen entry screens): every entry form that uses the shared dialog now opens full screen, with a fixed dark title bar and a close button, and the form scrolls under it. Web typecheck and build pass. Not yet checked in a browser: confirm on the live site that the forms and the line grids read well at full size.
- Points 8 and 16 (job card screen): the Processes table now shows intended (passed in), produced (good), rejected, scrap, in process and active minutes per process. A "Rejects and scrap, with reasons" table lists each reject or scrap with its process, quantity, reason, operator and time. Web typecheck and build pass. Not yet checked in a browser.
- Point 17 (owner screen): "Cost and time by item" is in the Production menu. It shows, per finished or semi-finished item: jobs, finished quantity, material consumed value, finished goods value, material per unit, active minutes total and per unit. Users without the job cost right see the API's refusal message. Web typecheck and build pass. Not yet checked in a browser.
- Point 18 (Tally download): Reports > "Tally export" picks a from and to date, creates the file and downloads it. It shows the voucher count, and lists any voucher left out because it did not balance. Web typecheck and build pass. Not yet checked in a browser, and not yet imported into a real Tally company.
- Points 19 and 20 (job screen highlights): the job screen shows "Material against the BOM" (standard, actual, over-standard %), with rows more than 5% over highlighted, and "Material usage and loss" (issued, returned, consumed, loss), with the loss highlighted only on a completed job. Loss value shows only to users with the job cost right. Web typecheck and build pass. Not yet checked in a browser.
- Point 20 (job order report of losses): GET /reports/material-loss gives one row per job with issued, returned, consumed and loss quantities; a loss is flagged only on a completed job; loss value only with the job cost right. Shown as "Material loss by job" on the Job cost report screen. Tests in routing-operations.test.ts (pass). Not yet checked in a browser.
- Point 7 (job-order store screen): the jobs screen already had the vendor send, receive and return actions and the "at vendor" list for the sub-contract process. Added: "Job-order material by process" on the same screen, with sent, used, returned, at vendor and goods received for each sub-contract process. Web typecheck and build pass. Not yet checked in a browser.
- Line grid (point 14), purchase receipt screen: the items received now use the shared grid, with item, description, quantity, rate and an amount preview. The fields and the server rules are unchanged. Web typecheck and build pass. Not yet checked in a browser. Still to do: the delivery, invoice, BOM and job card line screens.
- Line grid (point 14), BOM screen: in a draft BOM the component lines use the shared grid (component, process, qty per unit, unit, scrap %, process loss %). Approved BOMs still show the read-only table. The new-BOM dialog keeps its simple lines. Web typecheck and build pass. Not yet checked in a browser.
- Point 12 (dispatch screen): the "Dispatch and post invoice" form now has boxes/crates/controls count, package type (Box, Crate, Control, Other), freight (kept out of the GST value), and a lot number per line. The server already accepted these fields. Web typecheck and build pass. Not yet checked in a browser. Printed challan and invoice are still open.
- Line grid (point 14), job card screen: reviewed; no change made. The job card records one thing per action (one process entry, one reject, one material request, one return), and the server takes one item per material request. A grid there would need a multi-line request on the server, so a batch of requests can be approved as a whole. Decision needed: build that, or keep the single-line request.
- Point 12 (printed challan): a printable delivery challan (company and plant header with GSTIN, customer, lines with HSN and lot numbers, packing and freight; no cost) opens after dispatch and has a Print button that uses the browser's print dialog. Built from the existing challan endpoint. Gaps: the challan can only be reopened from the dispatch screen in the same session (no list of past challans on the order yet), and the sales invoice printout is not done. Web typecheck and build pass. Not yet checked in a browser.

## Completed in the overnight build (19 Dec, morning)

- Point 12, reprints: a sales order now lists its posted challans and invoices (GET /sales-orders/{id}/dispatch-documents), each with a Print button. The invoice printout is new (company and plant header, customer, lines, tax split, total, no cost). Tests: stage3-dispatch-invoice-returns (13 pass).
- Point 5 / decision 2, sample orders: an approved sample order shows "Create production orders for sample lines". It raises one production order per line on that item's approved BOM, linked to the sales line. Lines with no approved BOM are listed and skipped. It is a button you press, not automatic on approval. Needs PRODUCTION.PLAN.
- Point 11: the receipt screen's header store is now labelled "Fallback store", with the note that each line goes to its category store.
- Point 14: grid used on sales orders, purchase receipts, BOM components and dispatch lots. The job card keeps single-line forms (decision still open; see above).

## Defaults taken (please check on the walk-through)

- Point 4, drawing number: the field exists on the item. It is not enforced; a finished item without a drawing number is still allowed. Enforcing it would block existing finished items, so I left it for your decision.
- Point 6, process sequence: follows the BOM line order, as built. A separate sequence number is not added.
- Point 12, freight: kept out of the GST taxable value. Your accountant to confirm.
- Point 15, job work cost: shown beside the material cost, not added into it.
- Point 19, 5% standard: planned job quantity, as built (not good units produced).
- Tally: ledger names as listed in the code (Sales, Sales Return, Purchase, Purchase Return, Output CGST/SGST/IGST, Round Off). To confirm with the client; not yet tested in a real Tally company.
- Job card material request: one item per request (no batch). Needs a server change if you want several items in one approval.

## Test status at this point

- API: 388 tests pass, 0 fail (test database).
- Web: typecheck and build pass. No screen has been checked in a browser yet.
- Nothing committed or pushed. Migrations 060 to 063 are on the test database only. The live server has migrations 057 to 059 only.

## Finishing pass (19 Dec, after the push of d7507f2)

- Point 2: the main screen area now uses the full width of the window (it was capped at 980 px). Dialogs were already full screen.
- Point 4: a finished-goods item must have a drawing number, enforced on create and on any change to the item (tests: item-master-fields, 4 pass). Raw and other items are not affected.
- Point 13: the sales order form shows a subtotal, GST and total as a preview. The saved order and the invoice remain the source of the final figures, and the invoice shows the CGST/SGST/IGST split.
- Point 14: the job card's material request is a line grid. One request can carry several items; each line becomes its own request in one save, and a batch with any refused line saves nothing (tests: material-requests, 14 pass).
- Point 7: job-order material issue, return and the per-process table were already built; the sub-contract tests pass.

Still open:
- Point 6: moving the sub-contract flag from the process master to the BOM line is not done. It changes how about 20 database functions post stock and job cost, so it needs a design decision first (see the note in the last reply).

Test status: API 390 pass, 0 fail. Web typecheck and build pass.
Nothing new is committed or pushed since d7507f2. The live server is unchanged.

## Point 6: job order at BOM level (19 Dec, after the decision)

- The job-order (sub-contract) choice is now on each BOM line, so one process can be in-house in one BOM and a job order in another.
- Every line of one process in one BOM must agree; a mixed setting is refused.
- At release the job copies each process's choice from its BOM. The job's own choice is what stock and job cost use.
- The old checkbox on the process master is removed from the screen. The database column stays, unused.
- Migration 064 (not yet on the live server): adds the flag to BOM lines and to job processes, copies today's process-master choice across so existing jobs keep their behaviour, and redefines the nine routing functions to use the job's choice.
- Tests: bom (new point 6 test), routing-subcontract (BOM-level flag and job-level copy). API 392 pass, 0 fail.

Status: all 20 client points are built. Open for the client or your decision: the drawing-number rule is checked on finished items only; freight GST; Tally ledger names; 5% standard basis; sample-order production is a button, not automatic.
Nothing new is committed or pushed since d7507f2. Migration 064 must be applied to the live server before the new code is deployed.

## Round of 22 Dec (client check of the listed points; uncommitted)
- Point 1 (bill-to and ship-to inside the customer menu): the separate Customer addresses menu is removed. The customer form lists the customer's bill-to and ship-to addresses and adds or deactivates them there.
- Point 2 (item menu): the item form is split into tabs (Item; Tax and HSN; Material and drawing; Alternative unit; Inspection and tracking) in a horizontal strip, so nothing is crowded. Material type and material spec are optional. Drawing number shows only for finished-goods categories and is required for them. Category class names read as Raw material, Consumables, Semi-finished goods, Finished goods, Scrap, Packing materials, Tools, Customer item, Service.
- Point 3 (sales order schedule): the order form has a "Delivery schedule" column per line. Slots (due date and qty) must go forward in date and add up to the line quantity; the order is refused otherwise. Slots are saved with the order. Test: sales-order-schedule.test.ts (4 pass).
- Point 4 (BOM): each BOM shows a process sequence panel. Each process is in-house or job order, and the choice applies to every line of that process. Process blocks can be moved up or down. The store screen refreshes every 20 seconds and has a Refresh button, so material requests show there without a reload.
- Point 6 (sales documents): the invoice list shows packing and freight. The invoice detail shows lot numbers per line, packing and freight, and a Print invoice button. The printed invoice shows packing, freight and lot numbers. The challan list route (GET /delivery-challans) is added on the server.
- Point 5 (approval matrix): not changed in this round. Open: rename Store to Inventory, and decide whether Sales orders need an approval section.
- Tests: full API suite 396 pass, 0 fail. Web typecheck and build pass.

## Round of 22 Dec, second part (uncommitted)
- Point 4 (freight and packing): not typed per dispatch any more. Freight and packing are SERVICE items in the item master with a standard rate (new item field, migration 065). The dispatch form picks a freight item and a packing item; the amounts use their current rates (packing = rate x boxes/crates/controls). The challan and invoice store freight, packing and the item used. Packing and freight stay outside the invoice net value as before; the accountant decides the GST treatment (question 4).
- Items list: the master table scrolls sideways instead of squeezing 12 columns into one row (client point 2).
- Point 5 (approval matrix): Store renamed to Inventory. No Sales section, per decision. Sample-order production orders go through the existing Production order approval (PRODUCTION_ORDER), so no new section was added. Please confirm this is what "OM approval" meant.
- Tests: API 398 pass, 0 fail (new: service-item dispatch tests, sales order schedule tests). Database tests 60 pass.
- Migration 065 is applied to the test database only. It must be applied to the live server with a backup before go-live.

## Production plan: delivery schedule (22 Dec, uncommitted)
- The Customer orders table on the Production plan lists each order line's schedule slots (slot number, due date, quantity, already raised) under the line.
- "Raise for this slot" opens New production order with the order line and that slot already chosen; quantity is the slot's quantity less what is already raised.
- Tests: API 399 pass, 0 fail. Web typecheck and build pass.
- Open from the same screen: order number format (SO/26-27/001) and the "(same state)" text in the customer name, which is a customer master data edit.

## Document numbers and demo customer name (22 Dec, uncommitted)
- Migration 066: every document number uses the short financial year, for example SO/26-27/0001 (was SO/2026-27/0001). The counter stays 4 digits. Existing numbers are not changed.
- The demo seed customer is named "Coimbatore Auto Parts" (the "(same state)" text is removed from the seed). A live customer with that text must be renamed in Masters → Customers.
- Tests updated for the short format. API 399 pass, 0 fail. Database tests 60 pass.
- Migration 066 is applied to the test database only; the live server needs it with a backup first.
- New production order form (22 Dec): opened from the top button, the For list now loads the open customer order lines for the chosen bill of materials' product.
- Job screen (22 Dec): a job with several job-order processes (set on the BOM) shows a process picker in the vendor section; each process sends and receives its own material. The process master carries no sub-contract flag; the flag is on the BOM line only.
- BOM (22 Dec): a bill of materials can only be created for a finished-goods parent item (client point 4). Tests updated to use finished-goods parents. API 400 pass, DB 60 pass.
- BOM screen (22 Dec): the New BOM form has two segments (process-wise materials, then process sequence with in-house or job order per process). An item that already has a BOM is not offered as a new parent, and the create error says to add a revision instead. API 400 pass, DB tests unchanged.

## Job output: remark required for rejected and scrap

- Recording a REJECTED or SCRAP quantity on a job now needs a remark (why it was short, and whether it goes to scrap or is returned to material). The server refuses an empty remark with 400 VALIDATION. The job screen shows a required remark field for these two outcomes.
