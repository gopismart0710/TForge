# Overnight build log: stages 4, 5, 8, 9 (started 2026-12-17, 20:52 IST)

Instruction from Gobinath: build in the order stage 4, 5, 8, 9 without waiting for a go-ahead. Record every critical decision with options and a recommendation. Nothing is pushed until he says "push". Live server untouched until he confirms.

## Stage 4: Routing and manufacturing (part 2)

| Item | Status | Note |
|---|---|---|
| Operation flags "inspection required" and "sub-contract" shown on the Processes screen | Already done | Columns exist (migration 038) and the Processes form shows both checkboxes. Plan note was out of date. |
| Failed-unit path for inspection | Already works (two steps) | Inspection records the accepted units; the failed units are then recorded as rejects on the same operation, with their material value to the reject store. Covered by routing-rejects-inspection tests. Not one screen step yet. |
| Rejects at a sub-contract operation (SUBCONTRACT_REJECT) | Decision made, not built | Refused by the database today. See decision D-C. |
| Operations per plant or company-wide (D7) | Decision needed | See decisions below |
| One job card per route step | Stage 9 item | Not in stage 4 |

## Stage 5: Stock control and costing
- Negative stock exception (admin only): already built in parts 1 to 3 (migrations 044 to 046): requests, admin approval, posting at average cost, settlement when stock arrives. Plan note was out of date.
- Batch and serial checks on counts: needs a design decision first (tracking is a company setting only; no item flags, no lot balances). Not started; see decisions.
- Warehouse switch step 2: open question below; not started until answered.

## Stage 8: Reports and print
- Printable delivery challan and packing list: API built (GET /delivery-challans/{id}, DISPATCH.VIEW, no cost or value in the output), tested (apps/api/test/delivery-challan-print.test.ts, 4 tests). Print screen and packing-list layout still to build.
- Core reports: stock, sales, purchase, production, job cost by plant: to build.

## Stage 9: Multi-plant hardening
- Stop raising production orders above open customer quantity (planner override with reason): to build.
- Reserve targets in the audit log: to build.
- "Raise order" button on a customer line: to build.
- Semi-finished transfer between plants through the approval matrix: to build (rule decided, not built).

## Decisions I have made (critical, for tomorrow's review)

D-A. Over-raise rule (stage 9): block raising production above the open customer quantity unless the planner gives a reason. Recommended because the planner's choice is already visible in the Plan tab. Alternative: warning only, as with material shortages.

D-B. Stage 4 failed-unit path: already built as inspect-then-reject (see table). Failed units go to the reject store with their material value and never reach finished goods. Recommended: keep as is; a single-screen inspect-and-reject step is a later convenience. Alternative: scrap immediately.

D-C. Sub-contract rejects (stage 4): the existing path is that units come back from the vendor first (vendor receipt), then the rejects are recorded in-house with the normal reject step. Option A: allow rejects directly at the vendor, consuming the sub-contract material there and moving the rejected units to a plant reject store, mirroring the vendor receipt. Option B: keep the current path (receipt, then in-house reject). Recommended: B now, because it needs no new stock or cost logic and no new tests on live stock. Revisit A if vendors often return rejects without a receipt. Not built.

## Decisions for Gobinath tomorrow

- Stage 5 warehouse switch: with warehouses off and more than one plant, which plant do the screens use? Options: the user's default plant, or ask every time. Recommend: ask every time.
- D7 operations per plant or company-wide. Recommend: company-wide now, per-plant later.
- D8 unbuilt sidebar groups: show as "coming soon" or hide. Recommend: hide until built.

## Progress log

- Pass at 23:30 IST: Stage 4 failed-unit path confirmed built (inspect, then reject). Stage 4 remaining: rejects at sub-contract operations (SUBCONTRACT_REJECT). Stage 5 negative-stock exception confirmed built. Nothing committed; no live changes.
- Next: Stage 4 sub-contract rejects, then Stage 8 challan and packing list, then Stage 9. Batch and serial checks and the warehouse switch wait for Gobinath's answers.
- Pass at 01:30 IST: sub-contract rejects reviewed. Recorded D-C (keep the in-house path, do not build vendor-side rejects overnight). Stage 4 is complete apart from D-C. Next: Stage 8, challan and packing list, then Stage 9.
- Pass at 03:30 IST: Stage 8 challan API built and tested. Full suite: 16 calc, 60 db, 316 api; web typecheck passes. Test database was stopped and restarted (pg_ctl, port 5433). Next: print screen for the challan and packing list, then core reports, then Stage 9.

## Final status for the morning review (pass at 06:00 IST, 18 Dec)

| Stage | Status |
|---|---|
| 4 Routing, part 2 | Complete except D-C (sub-contract rejects, decision: keep the in-house path). |
| 5 Stock and costing | Negative-stock exception built. Batch/serial checks and warehouse switch step 2 wait for decisions below. |
| 8 Reports and print | Challan API built and tested. Print screen, packing list, core reports not built. |
| 9 Multi-plant | Not started in this run: over-raise stop (D-A), reserve audit log, raise-order button on a customer line, transfers via approval matrix. |

Test state at 06:00: 16 calc, 60 db, 316 api pass; web typecheck passes. Nothing committed or pushed; live server untouched.

## Decisions to review (options and recommendation)

1. Over-raise rule (D-A): block above open customer quantity unless the planner gives a reason (recommended) or warning only.
2. Failed units (D-B): keep inspect-then-reject, which is already built (recommended).
3. Sub-contract rejects (D-C): keep the in-house path (recommended) or allow rejects at the vendor (needs stock and cost logic).
4. Warehouse switch: which plant the screens use with warehouses off: ask every time (recommended) or a default plant.
5. Operations per plant or company-wide (D7): company-wide now (recommended), per-plant later.
6. Unbuilt sidebar groups (D8): hide until built (recommended) or show as "coming soon".
7. Batch and serial checks on counts: needs a design first: item-level flags and lot balances (recommended) or company-wide only.

## Walkthrough outline for tomorrow

1. Sign in as each role (production, store, sales, approver, owner) and show what each sees.
2. Customer order: enter, approve by a different user, see it on Plan → Customer orders.
3. Planner allocates stock to the order; show the free and allocated figures.
4. Route check: show the warning and the three sourcing paths (purchase order, customer material, job work), noting the last two are not built.
5. Raise the production order (customer line or reserve); cut job cards.
6. Shop floor: material issue, production entry, job card completion, short close, return and store confirmation.
7. Owner's financial report and job cost.
8. Dispatch against the allocated line; open the delivery challan (API only; print screen to come).
9. Invoice, tax split, payment and customer balance.
10. Walk the open items list (decisions 1 to 7).

## Answers received (18 Dec, 06:32 IST)

- Warehouse switch (Stage 5): users are tagged to a plant. The database already has this (user_role_plant: each user gets a role per plant), and the company is the legal entity. Decision: with warehouses off, screens use the user's tagged plant. A user tagged to several plants picks one plant on the screen. Not built yet.
- Operations (D7): company-wide.
- Unbuilt sidebar groups (D8): show as "coming soon".

## Answers received (18 Dec, 06:40 IST)

- D-A over-raise: go with recommendation (block above open customer quantity unless the planner gives a reason).
- D-B failed units: go with recommendation (keep inspect-then-reject).
- D-C sub-contract rejects: go with recommendation (keep the in-house path).
- Warehouse switch: user's tagged plant (see the previous answer).
- D7 operations: company-wide.
- D8 sidebar: coming soon.
- Batch and serial: hold. Open question from Gobinath: is batch or serial needed in production at all? Note for review: batch is usually needed for raw material and finished goods in regulated or lot-traced businesses (food, chemicals, pharma, auto parts); serial is usually needed only where each finished unit must be traced. Recommend: decide per customer before building; no build yet.

## Changes requested by Gobinath (18 Dec, 06:40 IST) - not built

C1. One job card per production order, with several processes. Current design: job cards per process step. Impact: the job card holds the process lines in order, with material issue and production entry per process. Replaces the per-step job card plan in stage 9. Recommend: one job card with process lines, sequence enforced.

C2. Delivery schedule on a customer order. Example: 15,000 units with a delivery of 2,500 units on each date. Impact: schedule lines (date and quantity) under each order line; the planner raises production orders from the schedule (one per slot, or grouped). Recommend: schedule lines with due dates; the planner chooses grouping; each slot is still allocated to the order line.

C3. Blanket or open orders with confirmed rate but quantity not yet confirmed. Quantity is released when needed and moves to production, like reserve stock. Impact: new order type with a rate contract; release creates an order line and then a production order. Recommend: a blanket order type with release quantities, each release allocated like a normal line.

Impact: C1, C2 and C3 are new work. They touch stage 9 and the customer order screens, so they will take more than one overnight pass. Ask Gobinath to set the priority: which of C1 to C3 comes first.

## Build progress on changes C1 to C3 (18 Dec, 07:xx IST)

- C1, one job card with several processes: already how the system works. A job card is cut from a production order (one card per cut), and when it is released its process lines are created in sequence from the BOM's process tags. No code change needed. Gap for a decision: a job card belongs to one plant, so a process split across two plants cannot sit on one card. Options: (a) one card per plant for split routes (recommended), (b) one card carries the finishing plant only. Not built.
- C2, delivery schedule: built. Migration 054 (sales_order_schedule; production_order.schedule_id). API: GET and PUT /sales-order-lines/{id}/schedule; POST /production-orders accepts schedule_id, caps the quantity to what is left on the slot and takes the due date from the slot. Replacing a schedule is refused once production is raised against it. Tests: apps/api/test/delivery-schedule.test.ts (5 tests). Not yet built: the schedule editor and slot picker on the screens.
- C3, blanket orders with confirmed rate: built. Migration 055 (order type BLANKET; a line may start at zero quantity; sales_order_release table). API: POST and GET /sales-order-lines/{id}/releases. Blanket lines take the rate at order entry, with no quantity; each release adds to the line once the order is approved, and the line then follows the normal path (planning queue, allocation, production, dispatch, invoice). Regular orders cannot be released. Web: order type choice on New order; release form on blanket order detail. Tests: apps/api/test/blanket-orders.test.ts (5 pass).
- Decision to review on C3: a release does not check the customer's credit limit again or re-confirm the rate. Recommendation: keep as built for now and add a credit check at release in stage 9.
- Test state: 16 calc, 60 db, 326 api pass; web typecheck passes. Nothing committed or pushed. Migrations 054 and 055 are applied to the test database only, not to the live server.
