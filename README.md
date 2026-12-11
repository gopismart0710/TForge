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

3. Install and test (Node.js 22 or newer):

   npm install
   npm test

## Layout

- db/migrations: SQL, applied in order (001 core schema, 002 posting functions, 003 audit trail, 004 sessions and permissions, 005 masters and idempotency, 006 valuation, 007 purchase permissions)
- db/tests: database consistency tests
- packages/calc: money, quantity, tax, rounding and requirement calculations
- docs/STAGE1-STATUS.md: what is built, what is tested, and what is still open

## Run the API

   DATABASE_URL=postgresql://postgres@localhost:5433/tforge_test npm run start:api

Sign in: POST /api/v1/auth/login with company, username, password. Then send the token as `Authorization: Bearer <token>`.
