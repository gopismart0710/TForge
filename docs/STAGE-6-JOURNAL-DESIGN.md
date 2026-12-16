# Stage 6: Accounting journal design (draft, 2026-12-15)

Status: design only. No code yet. Needs the client answers at the end before building.

## What exists today

- Stock is posted in one place: `post_stock_movement`. Every movement has a value (`stock_ledger.value_amount`).
- Cost layers (`stock_layer`), negative shortfall layers, and settlement variances (`stock_cost_variance`) are all kept.
- There are no ledger accounts, no journal entries, and no trial balance yet.

## Principle

Every stock value movement creates exactly one journal entry, in the same database transaction as the stock posting. The entry amount is the stock movement value. If the posting fails, neither the stock nor the journal is written. This is how stock value and the books stay identical.

## Proposed tables

- `account`: company, code, name, type (ASSET, LIABILITY, INCOME, EXPENSE), Tally Prime ledger name.
- `account_rule`: which account is debited and credited for each stock event (see the map below), per company.
- `journal_entry`: company, plant, date, financial year, document number, source document type and id, status (POSTED or REVERSED).
- `journal_line`: entry, account, debit, credit, narration. Each entry must balance; enforced in the database.
- `tally_export`: batches of entries sent to Tally Prime, with the Tally voucher reference returned.

## Posting map (proposed, to confirm)

| Stock event | Debit | Credit |
|---|---|---|
| Purchase receipt (RECEIPT_RM) | Inventory: raw material | Goods received, not invoiced (clearing) |
| Issue to job card (TRANSFER_OUT, JOB_CARD_ISSUE) | Work in progress | Inventory: raw material |
| Output to finished goods (RECEIPT_FG) | Inventory: finished goods | Work in progress |
| Scrap write-off (RECEIPT_SCRAP) | Scrap loss | Work in progress |
| Stock adjustment out (ADJ_OUT, e.g. damage) | Stock adjustment loss | Inventory |
| Stock adjustment in (ADJ_IN) | Inventory | Stock adjustment gain |
| Stock count variance | Stock adjustment loss or gain | Inventory (or the reverse) |
| Transfer out and in, same company | In-transit account, then inventory | Inventory, then in-transit |
| Settlement variance (part 3) | Stock cost variance account | Inventory |

## Open points for you (client decisions)

1. **Chart of accounts:** do you want the Tally Prime ledger names used as they are, or a standard TForge chart that maps to Tally?
2. **Purchase clearing:** should a goods receipt post to "goods received, not invoiced" and then clear on the bill, or post straight to creditors?
3. **Labour and overheads in WIP:** not in the system yet. Do you want them added to work in progress, or left out for now?
4. **Scrap:** write off to a scrap loss account, or keep it at zero value?
5. **Settlement variance (part 3):** should it go to the profit and loss account as a stock cost variance, or to a separate account you review each month?
6. **Period locking:** once a month is closed, should postings into it be refused?
7. **Tally Prime export:** one voucher per day, or one voucher per document? Should Tally's voucher numbers be stored back in TForge?

## Build order (after answers)

- 6A: chart of accounts and posting rules, with tests that every rule balances.
- 6B: journal entries created inside each stock posting, with a test that the journal and stock value agree for every movement type.
- 6C: trial balance, checked against stock value on the same date.
- 6D: Tally Prime export file, tested on a sample file before it goes to a live Tally Prime.
