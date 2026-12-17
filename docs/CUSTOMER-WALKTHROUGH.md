# TForge walkthrough for customers: from a customer order to production and invoice

This guide shows how TForge handles one customer order from start to finish: the order comes in, the planner sees it and decides how to produce it, production runs, the store receives the goods, and the invoice is raised. It follows the same steps as the live demo company (company code `DEMO`).

## 1. The customer order arrives

The sales clerk enters the order: customer, plant, product, quantity, rate and tax. The order waits for approval. A different person approves it, so the person who enters an order cannot approve it.

Once approved, the order is visible to the production planner straight away. The planner does not have to wait for a separate request.

## 2. The planner sees every open order

In **Production orders → Plan**, the first table is **Customer orders**. For each open order line it shows:

- the order number, customer and plant;
- the product and how much is still open to deliver;
- how much is already in production for this line;
- how much is **allocated** to this line (held for this customer);
- how much finished stock is **free** in the plant.

Below it, **Products to produce** shows the planning figures per product: open customer demand, reserve wanted, available stock, in production, and what still needs to be produced.

## 3. The planner allocates stock to the order

Stock on hand can be given to a particular order. The planner enters a quantity against the order line and clicks **Allocate**.

- Allocated stock is held for that order line. Another order cannot take it.
- The planner cannot allocate more than the line's open quantity, or more than the free, unallocated stock in the plant. The screen says how much is still free.
- If the plan changes, **Release** gives allocated stock back to the free pool.

## 4. The planner decides how to produce the rest

Where the stock on hand is not enough, the planner raises a production order. The planner chooses:

- **For**: a customer order line (production against the order) or reserve stock. Customer orders come first; reserve is the next priority.
- **Quantity** and **due date**.
- **Plant**.
- **Route**: the sequence of processes for the product. The planner checks materials for the route first. A shortage shows as a warning; the order can still be raised, because machines and labour are not in the system yet.

Planned work can be split in two ways:

- **Across plants**: part of the quantity is made in one plant and part in another.
- **Across processes**: one process runs in one plant and the final finishing runs in another plant, which records the work there.

Each part of a split will get its own job card for the plant that does the work. In this release the planner records the split on the order; the separate job cards are the next stage.

## 5. Production runs on the shop floor

The shop floor works from job cards:

- materials are issued to the job card from the store;
- good output is recorded as it is made, and anything not made is recorded with a reason;
- the job card is completed, and a short close needs a reason and a remark;
- unused material goes back to the store, and the store keeper confirms the return.

Finished goods go into the finished-goods store of the plant. The owner sees the financial figures for the job (material, cost and value) in the financial report. The shop floor does not see them.

## 6. Dispatch to the customer

When the goods are ready, the sales clerk dispatches against the order line. Dispatch:

- takes finished goods from the store;
- uses the stock allocated to that order line first, and never takes stock held for another order;
- creates the delivery challan and the sales invoice together, so both always match;
- calculates tax by the customer's place of supply: CGST and SGST within the state, IGST to another state.

If the order is for more than the stock on hand, the order is partly dispatched and stays open until the rest is delivered. The open balance stays in the planner's queue.

## 7. The invoice and the customer account

The invoice is posted once. It cannot be edited afterwards; a return is recorded as a credit note against the invoice line, and the stock goes back to the store. Payments received are recorded against the customer, and the customer's balance is updated.

## 8. Short close

If the customer cancels the rest of an order, the order can be short-closed with a reason. The open quantity is cancelled, the allocation is released, and the order can no longer be dispatched.

## What you can check in the demo

| Step | Where | What you should see |
|---|---|---|
| Order approved | Sales orders | Status approved |
| Planner sees the order | Production orders → Plan → Customer orders | The line, with open quantity and free stock |
| Allocate | Same screen, type a quantity, Allocate | Allocated figure goes up; free figure stays the same |
| Dispatch respects allocation | Sales → dispatch | Only the free stock not held for others can be dispatched |
| Invoice | Sales invoices | One invoice, with tax split by place of supply |

## What is not in the demo yet

- A job card for each process in a split route (the split is planned, and the job-card split follows in the next stage).
- Transfers of semi-finished goods between plants, with the approval rules.
- Machines and labour (managed manually for now).
- Batch and serial tracking.
