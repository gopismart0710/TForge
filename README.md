# TForge

Manufacturing ERP. Stage 1 foundation: database engine and consistency tests.

## Run the tests (copy and paste, in order)

1. Start a PostgreSQL 16 server on port 5433 (or change the port in the commands below).
2. Create the test database and apply all migrations:

   psql -h localhost -p 5433 -U postgres -c "CREATE DATABASE tforge_test;"
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/001_core.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/002_functions.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/003_audit.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/004_auth.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/005_masters.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/006_valuation.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/007_purchase_permissions.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/008_costing.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/009_shop_issue.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/010_shop_return.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/011_job_entries.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/012_production_output.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/013_running_state.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/014_bom_audit.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/015_master_edit.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/016_master_active.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/017_approvals.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/018_plant_fy_permissions.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/019_admin.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/020_bom_components_audit.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/021_item_category_permissions.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/022_password_reset.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/023_reset_requests.sql

3. Install and test (Node.js 22 or newer):

   npm install
   npm test

## Layout

- db/migrations: SQL, applied in order (001 core schema, 002 posting functions, 003 audit trail, 004 sessions and permissions, 005 masters and idempotency, 006 valuation, 007 purchase permissions, 008 costing)
- db/tests: database consistency tests
- packages/calc: money, quantity, tax, rounding and requirement calculations
- docs/STAGE1-STATUS.md: what is built, what is tested, and what is still open

## Run the API

   DATABASE_URL=postgresql://postgres@localhost:5433/tforge_test npm run start:api

Sign in: POST /api/v1/auth/login with company, username, password. Then send the token as `Authorization: Bearer <token>`.

## Run the screens (Stage 1, purchase side)

Use three terminal windows. Each command goes in its own window, in the project folder.

1. Start the database (port 5433) and make sure migrations 001 to 023 are applied (see above).
2. Window 1, start the API:

   DATABASE_URL=postgresql://postgres@localhost:5433/tforge_test PORT=3000 npm run start:api

3. Window 2, start the screens:

   npm run dev:web

4. Open http://localhost:5173 in a browser.

To create a sample company for trying the screens (development only, clearly marked as test data):

   DATABASE_URL=postgresql://postgres@localhost:5433/tforge_test node --experimental-strip-types scripts/seed-sample.ts

Then add the sample released job for the shop-floor screen:

   DATABASE_URL=postgresql://postgres@localhost:5433/tforge_test node --experimental-strip-types scripts/seed-sample-job.ts

Sign in with company code SAMPLE-CO, user name "sample", password "sample-pass-123".

Note: the sample company must be created by seed-sample.ts after all migrations are applied. Stock posted before migration 008 has no costing layers, so a sample built before 008 must be rebuilt.

To check the screens compile: npm run typecheck:web. To build them: npm run build:web.

## Nightly reconciliation

Checks that stock quantities, stock values and costing layers agree with the stock ledger, for every company.

    DATABASE_URL=postgresql://postgres@localhost:5433/tforge_test npm run reconcile

Exit code 0 means all checks passed. Exit code 1 means differences were found. Schedule it once a day on the server (for example with cron), and alert on exit code 1. Do not expect a clean result on the test database: the test suites deliberately tamper with stock to prove the checks catch it.
