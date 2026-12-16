# TForge walkthrough: one run through the process

Purpose: run the whole process once, on the test company, and note any change you want. Each step says what to do, what you should see, and what to check.

Not in this walkthrough yet: accounts and the trial balance (on hold, as agreed), HR and payroll, GST and other reports, and the daily automatic reconciliation (parked).

Before you start: sign in to the test company. Use the Admin screen only to look, not to change settings during the walkthrough.

## 1. Company set-up (Utilities → Admin)

1. Open **Company profile**. Check name, GSTIN, state and rounding.
2. Open **Stock and costing**. Check the valuation method and the tracking setting (none, batch, serial or both).
3. Check the **Warehouses** setting. When it is off, the store menu disappears and each plant gets seven default stores (RAW, PRODUCTION, WIP, FINISHED, REJECTED, SCRAP, VENDOR).
4. Open **Numbering**. Check the document prefixes. Process codes run PRC-001, PRC-002 and so on, per company.
5. Open **Users and access**. Check that each person has only the rights they need. Approvals are set per user here.

Check: every change you make here is saved, and the numbers shown afterwards are the same as the ones you typed.

## 2. Masters (Masters menu)

1. **Items:** add one raw material and one finished good. Check the categories (RM, SFG, FG and so on).
2. **Operations:** open an operation. Check that the code is generated (PRC-...), and that the **Inspection required** and **Sub-contract** ticks are there.
3. **Suppliers and customers:** add one of each.

Check: the item list shows batch and serial columns only if the company setting allows them.

## 3. Purchase

1. **Purchase orders:** raise an order for the raw material. Approve it.
2. **Inward (goods receipt):** receive part of the order against it. Check the supplier document checklist.
3. Receive the rest later, against the same order.

Check: the order shows how much has been received. Stock on the store goes up by exactly the received quantity.

4. **Purchase returns:** return a few units from the receipt.

Check: stock goes down by the returned quantity, and the order's received quantity drops by the same amount.

5. **Inspections:** inspect part of a receipt, and reject a few units.

Check: accepted units stay in the raw store, rejected units move to the REJECTED store, and the value is kept there.

## 4. Stock control (Inventory → Stock adjustments and transfers)

**Adjustments:**
1. Raise a stock adjustment to increase stock, with a unit cost.
2. Raise another to write off damaged units (enter a negative quantity, reason DAMAGED).
3. Cancel one draft before approval, and check nothing is posted.
4. Approve the other. Check it needs a different person to approve it.

**Transfers:**
5. Raise a transfer from one store to another. Approve, dispatch, then receive it.

Check: at dispatch the stock leaves the first store and is in transit. At receipt it arrives in the second store. Both show the same value that left.

**Counts:**
6. Start a count of one store. Enter counted quantities, one below the books and one above.
7. Cancel the count if you want to test that, or approve it with a different person. Approval posts the differences.

Check: the difference against the books matches the quantities you entered.

**Reconciliation:**
8. Open the **Reconciliation** tab and press **Run check now**.

Check: it says Clean. If it doesn't, write down the item and store it lists.

## 5. Negative stock (exception)

1. Ask for an issue larger than the stock on hand, with no approval. The system refuses it. Check the message.
2. Raise a negative stock request for that document, with a reason.
3. Ask an admin to approve it. The requester cannot approve their own request.
4. Repeat the issue. It goes through, valued at the item's average cost.

Check: the stock goes negative by the approved amount. When stock arrives later, it covers the negative first.

**Cost variances:** open **Stock adjustments and transfers → Cost variances**. Each receipt that covered a negative shows the cover, the purchase value and the variance.

## 6. Production (Production menu)

1. **BOMs:** create a bill of materials for the finished good, with its components and operations. Approve it.
2. **Shop floor:** raise a production order against the BOM. Release it. This creates a job card.
3. Issue material to the job card. Check it can only be issued to the operation that uses it.
4. Start the first operation, enter good quantity, and finish it. Then the next one.
5. Record a rejected unit with a reason. Record scrap with a reason.
6. For an operation that needs inspection, inspect it before its output is recorded.
7. For a sub-contract operation, send material to the vendor store. Check it stays on the job's books until it returns.
8. Record the finished output on the last operation.

Check: material at the shop floor plus what was consumed plus what was returned equals what was issued.

**Job cost report:** open **Production → Job cost report**. Each job shows finished quantity, material issued, returned, consumed, at shop floor, finished value and material per unit. Click a job to see the cost by operation.

Check: the operation rows add up to the job total.

## 7. Sales

1. **Sales orders:** raise an order for the finished good. Check the credit limit warning.
2. Dispatch against the order. Stock leaves the finished store.
3. **Invoices and returns:** raise the invoice from the dispatch. Check the figures match the order.
4. **Receipts:** record the customer's payment against the invoice.
5. **Outstanding:** check the invoice shows as paid or part-paid.

Check: order to dispatch to invoice to receipt uses the same quantities and values all the way through.

## 8. Final check

1. Run **Reconciliation** again. It should be Clean.
2. Compare one finished job's cost on the job cost report with its cost on the stock side.
3. Note anything that surprised you, and anything you want changed.

## What to write back

For each step, write: the step number, what you expected, what happened, and the exact message if there was one. Send the list in one message. Changes you want are fixed in the same round, so the next walkthrough starts from a clean run.
