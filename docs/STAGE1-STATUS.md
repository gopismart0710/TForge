# TForge Stage 1 - Status

Stage 1 scope (from the Stage 0 plan): foundation, authentication, company and financial-year management, masters, common UI, document numbering, audit log.

## Completed in this build (verified by tests)

| Area | What exists | Verified by |
|---|---|---|
| Database schema | 34 tables, keys, constraints, triggers (migration 001) | Applied to PostgreSQL 16 without errors |
| Document numbering | `next_doc_number()`: FY-scoped, row-locked sequence | 3 sequential numbers; 20 concurrent callers get 20 distinct numbers |
| Duplicate document numbers (R5) | Unique key per company, plant, FY and number | Duplicate insert refused |
| Stock posting engine | `post_stock_movement()`: one ledger row and one balance update in the caller's transaction | Receipt and issue; reserved stock excluded |
| Shortage check (R2) | Issue above available stock refused with `R2_STOCK_SHORT` | Refused; balance unchanged |
| Duplicate posting (R4) | One movement per posting key (constraint fixed during testing) | Second post with same key refused |
| Atomic posting (R15) | Failed step rolls back the whole posting | No partial ledger rows left |
| Audit trail (R12) | Trigger on 13 masters and document tables writes who, when, what changed (before and after), and the reason, in the same transaction (migration 003) | 5 tests: create, update with reason, delete, missing user recorded as empty, audit trail itself locked |
| Sign-in and sessions | Scrypt password hashes; random tokens stored only as SHA-256 hashes; logout ends the session; deactivated users cannot sign in; same error for wrong password and unknown user (migration 004) | 14 API tests, including session end on logout and hash-only storage |
| Permission checks | `user_has_permission()`: role, company and active-user checks; every denial written to the audit log | Denied create logged and no data changed; user without roles refused |
| REST API (v1) | Sign-in, sign-out, current user. Master data list and create for customers, suppliers, units of measure, warehouses and items, from one shared path with validation, permissions and audit | Allowed, denied, duplicate (409), invalid (400), cross-company reference (400) and invalid JSON tested over HTTP |
| Idempotent creates (R4 at API level) | Idempotency-Key claimed in the same transaction as the create; repeats return the same answer; a different request with the same key gets 422; simultaneous requests create one record; a failed create releases its key (migration 005) | 5 tests, including 5 simultaneous requests with one key creating one record |
| Append-only ledger (C8) | UPDATE and DELETE on stock ledger, production entries and audit log refused | Refused |
| Reconciliation (C7) | `reconcile_stock()` finds any balance changed outside posting | Detects a deliberate 5-unit tamper |
| Inspection identity (R7) | Accepted + rejected = inspected | Legacy case 10,000 + 5,000 = 15,000 passes; mismatch refused |
| Closed financial year (R14) | Inserts into closed year refused | Refused |
| Approved BOM immutability (R11) | Approved version and its components locked | Update, delete and insert refused |
| Stored invoice totals | Line and header identities enforced | Mismatched line total refused |
| Money and quantity arithmetic | Exact decimal library; no floating point (C2) | 14 tests, including legacy figures: 672 invoice, 1,770 order, 2,500 lamp holders, 70 m sleeve |
| Rounding and UOM | Paise or rupee policy; UOM rounding (none, up, nearest) | Tests for half-up on both signs, round-up, rupee round-off |

## Test results

- Calculation library: 14 of 14 pass.
- Database consistency: 15 of 15 pass.
- Run with `npm test`.

- Calculation library: 14 of 14. Database and audit consistency: 20 of 20. API, sign-in and masters: 25 of 25. Total 59 of 59.

## Defects found during Stage 1 testing

1. Duplicate posting protection was weaker than designed. The unique key included an optional source-line column, which allows repeats when that column is empty. Fixed: the posting key is now unique on its own.

## Added in the latest build

- Deployment kit for the test server (tforge.trustline.solutions): `Dockerfile`, `docker-compose.yml` (database and app; joins the shared `trustline_default` network so Caddy can reach `tforge-app:3000`), `.env.example`, and `docs/DEPLOY-TEST-SERVER.md` with copy-paste steps. The API now serves the built web app (`WEB_DIR`), so one container serves the screens and the API. `scripts/create-company.ts` creates the first company, plant, year and admin user on a fresh server. Tested locally: web serving, path safety, login, and the bootstrap script on a fresh database. NOT tested: the container build (Docker daemon not available in the workspace) and the real server.

- Item categories: `/item-categories` (list, create, amend; class RAW, SEMI_FINISHED, FINISHED, CONSUMABLE, TOOL, PACKING, SERVICE or SCRAP) and a screen on the Masters tab. Migration 021 adds the permissions. Tests in `masters.test.ts`. NOT yet checked in a browser.

- Browser smoke check (Chrome, Playwright): all six screens open and show their content; a customer can be created through the Masters form; financial years list. Found and fixed: the dropdown lists shadowed the plant list (moved under `/lookups/`); a favicon 404 (added an icon link). NOT yet checked: amend and deactivate on screen, the BOM create and approve flow on screen, numbering save on screen, and the shop floor flow with real stock.

- BOM endpoints: `POST /boms` (create, revision 1 as a draft), `POST /boms/{id}/revisions` (new draft; refused while a draft is open), `PATCH /bom-versions/{id}/components` (amend a draft only), `GET /boms`, `GET /bom-versions/{id}`. Components are checked for active items and units in the company, positive quantities, and no self-reference. Approval (migration 017) applies to these versions. Migration 020 audits component changes. Tests in `bom.test.ts`. `GET /boms/{id}/versions` lists the revisions.
- BOM screen on the web (BOMs tab): list, create, amend a draft, approve, open a new revision. Typecheck and build pass. NOT yet checked in a browser.

- Migration 019: company and numbering administration. `GET` and `PATCH /company` (the code is not editable); `GET` and `POST /document-sequences` (POST sets the prefix and next number for a plant, year and document type). A next number can never go backwards (NUMBER_RESET). Each change is audited. The costing-method lock now carries a code (COSTING_LOCKED). Tests in `admin.test.ts`.
- Admin screen on the web (Company and Numbering). NOT yet checked in a browser.
- Note: every number issued updates its sequence, so each issued number also writes an audit row. This is intended under R12 but adds volume; review it when the load is known.

- Plant and financial-year screens on the Masters tab. Dates are returned as YYYY-MM-DD text. NOT yet checked in a browser.

- Idempotency-Key is mandatory on every write (POST and PATCH). A write without it gets 400 IDEMPOTENCY_KEY_REQUIRED. Login and logout are the only exceptions. The web client sends a key on every write: screens pass their own key so a retry is safe, and any other write gets a fresh key. Test in `api.test.ts`.

- Plants and financial years: API endpoints `/plants` and `/financial-years` (list, create, amend; plants can be deactivated). Migration 018 adds the permissions. Dates must be YYYY-MM-DD and the end must follow the start. Tests in `masters.test.ts`.
- Nightly reconciliation: `scripts/reconcile.ts` (`npm run reconcile`). Passes on a clean database built from all migrations. It flags the test database, because the test suites deliberately tamper with stock to prove the checks catch it. Scheduling on the server is still to do.

- Migration 017: role-based approval. `BOM.APPROVE` permission and `POST /api/v1/bom-versions/{id}/approve`. Rules: the approver must hold the permission in their own company; the creator cannot approve their own version (SAME_USER_APPROVAL); only a DRAFT can be approved (BOM_NOT_DRAFT). An approved version is frozen, except that it can be retired (INACTIVE). Tests in `apps/api/test/approval.test.ts`.
- Permissions seeded for approval of purchase orders, invoices, invoice returns and vendor material issues (`PO.APPROVE`, `INVOICE.APPROVE`, `INVOICE_RETURN.APPROVE`, `VENDOR_ISSUE.APPROVE`). These documents are not built yet, so nothing is gated by them yet.
- Master data screen (web, `apps/web/src/Masters.tsx`): one screen for customers, suppliers, units, warehouses and items, with list, create, amend and activate or deactivate. Dropdowns use the new read-only lists `GET /plants` and `GET /item-categories`. Typecheck and build pass. NOT yet checked in a browser. Clearing a text field on amend is not possible yet: an empty value is treated as not sent.

- Migration 016 and `is_active` on units and warehouses (customers, suppliers, items already had it). Deactivate with `PATCH` and `{"is_active": false}`. A deactivated master is refused in new references from the API and in warehouse checks on shop and purchase routes. Test in `masters.test.ts`.
- Open: stock posting in the database does not yet check whether a warehouse is active. A deactivated warehouse can still receive stock if a caller posts to it directly.

- Migration 014: audit trail for BOM versions, with the company looked up through the BOM header. Test: `db/tests/bom_audit.test.ts`.
- Migration 015: edit permissions for suppliers, units, warehouses and items (customers already had one).
- `PATCH /api/v1/{masters}/{id}`: amends only the fields sent; requires `<MASTER>.EDIT`; refuses an empty change (400) and a record from another company (404). Audited with the old values. Tests in `apps/api/test/masters.test.ts`.

## Not yet built (Stage 1 remaining)

- Company, plant, FY and numbering administration screens
- Master data screens (list, create, edit) for customers, suppliers, units, warehouses and items
- Role administration screens and seed roles for the 15 Stage 0 roles
- React shell: navigation, tables, forms, status indicators
- Deployment to the Trustline test server
- Nightly reconciliation job (the function exists; scheduling is not yet built)

## Stage 1 exit gate (not yet met)

"Create and amend a master and a numbered document with a complete audit trail, with consistency tests passing." The posting engine and its tests are in place. The API, the screens and the audit trigger are still to do.

## Open questions used as assumptions

- Q11 approval roles: not yet modelled as data; permissions table exists, no seed roles yet.
- Q17 financial year: block on closed year is enforced; document-date-within-open-year check is not yet added to the insert path.
- Q18 numbering: prefix per document type per plant per FY, using the default prefix when none is set.

## Decision D1: inspection valuation (confirmed 2026-12-11)

- Inspection values goods on the received quantity. Accepted goods stay in the raw store; rejected goods move to the rejected store at the same value, so total value does not change at inspection.
- Rejected value is reversed only when goods are returned to the supplier (purchase return, migration 006).
- Scrap and rework routes are not built yet; they will be decided with the return screen (open question Q21).
- Debit notes and GST input-tax-credit reversal are deferred to the GST stage, as instructed.

## Valuation (migration 006)

- stock_balance and stock_ledger now carry value. Issues leave at weighted average; issuing the whole balance clears its value exactly.
- post_inspection_rejects and post_purchase_return post through the same stock function, so balance value and ledger value cannot drift; reconcile_value detects any drift.
- Tests: 10 valuation tests (worked example from MIC-17/0671, partial and full return, rounding, repeat-posting refusal, cross-company supplier refusal, value reconciliation, audit). Total suite at that point: 59 of 59 (calc 14, db and audit 30, API 25 plus masters).
- Open: costing method. valuation_method defaults to FIFO in company settings, but this build issues at weighted average. FIFO needs lot tracking; to be decided before costing is used for pricing or tax reports.

## Purchase API (migration 007)

- POST /api/v1/inspections (INSPECTION.CREATE): records an inspection; R7 enforced by the table.
- POST /api/v1/inspections/{id}/post-rejects (INSPECTION.POST): moves rejects to the rejected store. Refuses a second posting (409 ALREADY_POSTED), a store of the wrong kind, and a store in another plant.
- POST /api/v1/purchase-returns (PURCHASE_RETURN.CREATE): returns rejected goods at the stored value; refuses more than is in stock (400 R2_STOCK_SHORT).
- GET /api/v1/purchase-returns (PURCHASE_RETURN.VIEW).
- Writes share one idempotency helper (createRecord uses it too).
- Found and fixed: a purchase return read its own row in the same statement, which cannot see it; the row is now read in a second statement.
- Tests: 12 purchase API tests; suite 81 of 81 (calc 14, db, audit and valuation 30, API including masters and purchase 37).
- Not built yet: the purchase screens (React, needs the build step), supplier debit notes and GST, scrap and rework.

## Purchase screens (React, apps/web)

- Sign-in, Inspections (record an inspection, then post rejects to the rejected store), and Purchase returns (record a return, list of returns with values).
- Every save sends an idempotency key, so a double-click or a retry cannot create two records.
- Money and quantities are shown as the server returns them; the browser does no arithmetic on values.
- Checked: typecheck passes; build passes; the full purchase flow (inspection, post rejects, return, list) runs through the web proxy with the MIC-17/0671 figures (8,750 moved to rejects; 3,500 reversed on a 2,000 return).
- Found and fixed while testing: zero accepted or rejected quantities were refused. An inspection with no rejects is valid and is now accepted.
- Inspection source document is optional until goods-receipt documents exist; the server marks the record MANUAL.
- Not yet checked: the screens have not been viewed in a browser; the layout and wording still need a look on screen.
- Not built: supplier debit notes and GST, scrap and rework, role-based hiding of menu items (the screens rely on the API's permission checks, so a user without access sees an error, not a hidden screen).
- Sample company seed script is for development only (scripts/seed-sample.ts).

## Costing method (migration 008)

- Set per company: FIFO or WEIGHTED_AVG (company.valuation_method). New companies default to FIFO.
- FIFO: each receipt becomes a stock layer. Issues consume the oldest layers first and carry their value; a layer used up gives exactly its remaining value, so no paise are lost.
- Weighted average: issues leave at the running average of the balance.
- The method cannot change once the company has stock movements (enforced by the database).
- reconcile_layers detects any layer that no longer agrees with its balance.
- Tests: 7 costing tests. Suite: calc 14, db, audit, valuation and costing 37, API 38.
- Not built: a settings screen to choose the method (it is set in the database for now); per-item costing if you want it per item rather than per company.

## Decisions (2026-12-11)

- D2: costing is per company (FIFO or weighted average), not per item. Confirmed by the customer.
- D3: material issued to the shop floor is tied to the job card whose process is in progress. An issue is allowed only when the job card is IN_PROGRESS and its last production entry is START or RESUME (not PAUSE). Issues are not capped at the BOM requirement (a 500 m coil can be issued for a 400 m requirement); the outstanding balance is returned after the job (migration 010). Stock moves raw store to WIP store at the same value, and the value is recorded on the job material line (issued_value), which gives the job's material cost.

## Shop-floor issue (migration 009)

- POST /api/v1/job-cards/{id}/issues (PRODUCTION.ISSUE): refusals PROCESS_NOT_RUNNING, JOB_NOT_IN_PROGRESS, ITEM_NOT_IN_BOM, OVER_ISSUE, R2_STOCK_SHORT, each with its own code.
- Tests: 7 database tests and 3 API tests. Suite: calc 14, database 44, API 41 = 99 of 99.
- Open question: "process in progress" is modelled on the job card (started, not paused). Routing operations (named steps such as cutting or crimping, each with its own issues) are not built yet; they belong to Stage 4. If the customer needs issues per operation, the routing must come first.
- Not built: returns from the shop floor (unused material back to raw), production entries from the screens, job release and start screens, and the job material cost report.

## Shop-floor returns (migration 010)

- Issues are no longer capped at the BOM requirement. Outstanding material on a job line = issued - returned - consumed.
- POST /api/v1/job-cards/{id}/returns (PRODUCTION.RETURN): returns unused material WIP to RAW at the value WIP carries it at. Allowed while the job is in progress or completed; refused for cancelled jobs; cannot exceed what is outstanding on that line.
- Tests: 47 database, 42 API; suite 103 of 103.
- Open question: ITEM_NOT_IN_BOM still refuses items that are not on the BOM (for example tape or consumables). Confirm whether these should be allowed onto a job with a separate line.
- Open point on value: the job's cost uses the store's costing at issue and return. If two jobs share an item in the same WIP store, one job's cost can differ from the other's share. Tell me if you want job-level costing instead.

## Decisions confirmed (2026-12-11, later)

- D4: items not on the job's BOM are refused at shop issue (no separate non-BOM line). Stays as built.
- D5: job cost uses store costing (FIFO or weighted average, per company) at issue and return. No job-level costing. Stays as built.

## Shop floor: job status and screen (migration 011)

- Job status: RELEASED -> IN_PROGRESS (START) -> PAUSE/RESUME -> COMPLETED (COMPLETE). Each change is a production entry.
- Endpoints: GET /api/v1/job-cards, GET /api/v1/job-cards/{id}/materials (required, issued, returned, at shop floor, value), POST /api/v1/job-cards/{id}/entries (PRODUCTION.ENTRY).
- Screen: Shop floor tab: choose a job, start, pause, resume, complete; issue and return material with the job's balances.
- Tests: 5 database job-status tests and 3 API job tests. Suite: calc 14, database 52, API 46 = 112 of 112.
- Found and fixed: sample stock posted before migration 008 had no costing layers, so issues from it carried zero value. Rule: stock must be posted after migrations are applied. The sample was rebuilt and the seed now checks that layers reconcile.
- Not built: job release (DRAFT to RELEASED) screen, production quantity entry (produced, rejected, scrap), consumption of material by production, and the material cost report.

## Release, production output and job cost (migrations 012 and 013)

- Release: DRAFT -> RELEASED (POST /api/v1/job-cards/{id}/release). A job needs at least one material line.
- Production output (POST /api/v1/job-cards/{id}/outputs, PRODUCTION.PRODUCE):
  - PRODUCED: charges each BOM line (qty per unit x produced qty) from the job's shop-floor balance at the store's cost, and receives the finished goods at that same value. Refused when the shop floor holds too little of any material (MATERIAL_SHORT_AT_SHOP, nothing posted) or when the quantity exceeds what is pending (OVER_PRODUCED).
  - REJECTED and SCRAP: recorded as production entries only; no stock moves yet.
- Job cost (GET /api/v1/job-cards/{id}/cost): material issued, returned, consumed, still at shop floor, and finished goods value. Material only; no labour or overhead.
- Fixed: the running check looked at the latest entry of any type, so a REJECTED or SCRAP entry would have stopped the process. Now only START, PAUSE, RESUME and COMPLETE count (migration 013).
- Fixed: migration 013 was first built from an older copy of the shop-issue function, which reinstated the BOM cap. Caught by a test and rebuilt from the latest function.
- Tests: 7 database output and release tests; 2 API output tests. Suite: calc 14, database 59, API 48 = 121 of 121.
- Not built: scrap and rejected stock movements (where rejected finished goods go, and whether scrap is written off), labour and overhead in the job cost, the job cost report across jobs, and per-operation routing (Stage 4).
