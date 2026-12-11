# TForge

Manufacturing ERP. Stage 1 foundation: database engine and consistency tests.

## Run the tests (copy and paste, in order)

1. Start a PostgreSQL 16 server on port 5433 (or change the port in the commands below).
2. Create the test database and apply both migrations:

   psql -h localhost -p 5433 -U postgres -c "CREATE DATABASE tforge_test;"
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/001_core.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/002_functions.sql
   psql -h localhost -p 5433 -U postgres -d tforge_test -v ON_ERROR_STOP=1 -f db/migrations/003_audit.sql

3. Install and test (Node.js 22 or newer):

   npm install
   npm test

## Layout

- db/migrations: SQL, applied in order (001 core schema, 002 posting functions, 003 audit trail)
- db/tests: database consistency tests
- packages/calc: money, quantity, tax, rounding and requirement calculations
- docs/STAGE1-STATUS.md: what is built, what is tested, and what is still open
