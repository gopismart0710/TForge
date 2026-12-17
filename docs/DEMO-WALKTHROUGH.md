# Demo walkthrough: production order, then customer order to sales invoice

This uses the **DEMO** company. It is separate from the client's company, so nothing here changes the client's data.

## Before you start

The demo has five logins. They were printed once when the demo was created. Keep them somewhere safe.

| Role | Username | What the user can do |
|---|---|---|
| Owner | owner | Everything, including the financial report and the owner dashboard |
| Production planner | production | Create production orders, cut and release job cards, issue material, record output, close orders |
| Store keeper | store | Confirm or decline material returned from the shop floor |
| Sales clerk | sales | Create orders and dispatch them |
| Approver | approver | Approve sales orders |

Company code for every login: **DEMO**.

The demo company has:
- one plant, **U1 (Unit 1)**;
- a raw material store (RM-STORE), a work in progress store (WIP-STORE) and a finished goods store (FG-STORE);
- raw materials: **STL-ROD Steel rod 16 mm** (200 at 80 each) and **BRG-6204 Bearing 6204** (60 at 150 each);
- one approved bill of materials: **HV-100 Hydraulic valve** = 2 steel rods + 1 bearing per valve;
- two finished products: **HV-100** (opening stock 20 at 1,200 each) and **GB-20 Gear box** (opening stock 20 at 2,500 each);
- two customers: **Coimbatore Auto Parts** (same state as the plant, so CGST and SGST) and **Bengaluru Motors** (another state, so IGST).

## How production is organised

Everything in production belongs to a **production order**. Open one and you find its job cards, material issues, recorded production, material returns and (for owners and users given the right) its financial report.

- **Production → Production orders → By plant** lists the live orders in each plant. Live means approved and not yet closed. Click **Open** to drill down.
- **All orders** lists every order, including closed ones.
- **Routed operations** is the older screen for jobs that have operations. Use it only for routed jobs.

## Part A: Production

### Step P1: Log in as the production planner

1. Open the TForge web address.
2. Company code: `DEMO`. Username: `production`. Password: the one you were given.

### Step P2: Look at the bill of materials

1. Open **Production → BOMs**.
2. Find **HV-100**. It has an approved revision: 2 steel rods and 1 bearing per valve.

### Step P3: Plan, then raise the production order

1. Open **Production → Production orders → Plan**. Each finished product is listed with:
   - **Customer orders (open):** what customers have ordered and not yet had delivered (none in this demo at this point);
   - **Reserve wanted:** the stock the company wants to keep in finished goods. Type **30** for HV-100 and click **Save**;
   - **Available:** finished goods in stock (20 for HV-100);
   - **In production:** quantity still to make on live orders (none yet);
   - **To produce:** the amount to make, which is 30 + 0 − 20 − 0 = **10**.
2. Click **Raise order** on the HV-100 line. The form opens with the quantity filled in (10).
3. Choose **For: Reserve stock**, plant **U1**, and a **Due date** a few weeks ahead.
4. Click **Create production order**. The order appears under **By plant** as live, and under **All orders** with its due date and "Reserve stock" as its source.

A customer order is handled the same way: on the Plan tab, choose the customer's order line from the **For** list (it shows the sales order number and customer), so the production order and its finished valves are tied to that customer.
### Step P4: Cut the job card, release it and start it

1. Open the order (**By plant → Open**). The **Job cards** tab opens.
2. Quantity to cut is 10. Click **Cut job card**.
3. Click **Release**, then **Start**. The job is running.

The materials are copied from the bill of materials: 20 steel rods and 10 bearings.

### Step P5: Issue the materials to the shop floor

1. On the order, open the **Material issue** tab.
2. Issue **20 × STL-ROD** from RM-STORE to WIP-STORE.
3. Issue **10 × BRG-6204** from RM-STORE to WIP-STORE.

The raw store goes down: rods 200 → 180, bearings 60 → 50. The tab shows what was issued, consumed and is still at the shop floor.

### Step P6: Record production (9 good, one short)

1. Open the **Recorded production** tab.
2. Output: **Good**. Quantity: **9**. Remark: `one valve short, bearing fitting`.
3. WIP store: WIP-STORE. Finished goods store: FG-STORE.
4. Click **Record production**. The line appears in the list with the remark.
5. Try to record 2 more. It is refused, because only 1 is still to produce on this job card.

Finished goods for HV-100 go from 20 to **29**.

### Step P7: Complete the job card

1. Back on the **Job cards** tab, click **Complete**.

### Step P8: Close the order short

1. Click **Close order** at the top of the order.
2. Reason: **Short material**. Remark: `one valve short, bearing fitting`.
3. Click **Close order**.

The order closes at **9 of 10**. The material still at the shop floor (2 steel rods and 1 bearing) goes to the store as a return request. Nothing moves until the store confirms it.

If you try to close before completing the job card, or without a reason and remark, the close is refused.

### Step P9: The store confirms the return

1. Log out. Log in as `store`, with company code `DEMO`.
2. Open **Production → Production orders → All orders**, and open the order.
3. Open the **Material return** tab. Choose the raw store RM-STORE and the WIP store WIP-STORE.
4. Click **Confirm return**. The material goes back to RM-STORE: 2 steel rods and 1 bearing. The raw store goes back to rods 182 and bearings 51.

The store keeper can **Decline** a return with a reason instead. The material then stays at the shop floor until it is handled.

### Step P10: The owner checks the financial report

1. Log out. Log in as `owner`.
2. Open the order and the **Financial report** tab.
3. Material issued **3,100**, returned **310**, consumed **2,790** (9 valves × (2 rods × 80 + 1 bearing × 150)), still at the shop floor **0**.
4. Material cost per good unit **310.00**. Labour and overhead are not included yet.

Only users whose role has the financial report right see this tab. The owner sets that under **Admin → Roles and rights**.

## Part B: Customer order to sales invoice

### Step 1: Log in as the sales clerk

1. Company code: `DEMO`. Username: `sales`. Password: the one you were given.

### Step 2: Enter the customer order

1. Open **Sales → Sales orders**.
2. Click **New sales order**.
3. Choose the customer **CUST-CBE – Coimbatore Auto Parts**.
4. Choose the plant **U1**.
5. Keep today's order date.
6. Type a customer PO number, for example `PO-CBE-001`.
7. On the first line, choose the item **HV-100**, Qty **5**, Rate **1500**, Disc % **0**, GST % **18**.
8. Click **Save as draft**.

The order total shows with GST: 5 × 1,500 = 7,500, plus 18% = 1,350, so **8,850**. The order is created as a draft.

### Step 3: Approve the order

1. Log out. Log in as `approver`, with the same company code.
2. Open **Sales → Sales orders**, and open the order from step 2.
3. Click **Approve**.

The order status changes from Draft to Approved. Only an approved order can be dispatched. The clerk who made the order cannot approve it, but the approver is a different user.

### Step 4: Preview the invoice (optional, changes nothing)

1. Still on the order, click **Invoice preview**.
2. The preview shows place of supply 33 (Tamil Nadu), with **CGST and SGST**, and the taxable value 7,500, CGST 675, SGST 675.

Nothing is posted by the preview. Use it to check the figures before dispatch.

### Step 5: Dispatch and post the invoice

1. Log out. Log in as `sales`.
2. Open the order and find the **Dispatch** section.
3. Choose the **Finished store** (FG-STORE).
4. Keep today's dispatch date.
5. In the dispatch table, the quantity to dispatch now is 5. Only lines with a quantity are sent.
6. Click **Dispatch and post invoice**.

One click does three things:
- posts the delivery challan (the goods leave the store);
- takes the stock out of the finished goods store;
- creates the sales invoice.

The message shows the challan number and the invoice number, for example `SI/2026-27/0001`, for 8,850.00. The order status changes to **Completed**.

### Step 6: Check the invoice

1. Open **Sales → Invoices and returns**.
2. The invoice appears with the order number, the customer and the net value 8,850.00.
3. The finished goods stock goes down automatically: HV-100 goes from 29 to **24**. A stock report screen to show this is still to be built.

### Step 7: Same order for the other-state customer (IGST)

Repeat steps 2 to 5 with:
- customer **CUST-BLR – Bengaluru Motors**;
- item **GB-20**, Qty **2**, Rate **2500**, GST **18**.

Taxable 5,000, IGST 900, net **5,900**. The invoice shows **IGST**, and no CGST or SGST.

### Step 8: Owner dashboard on the phone (PWA)

1. On the phone, open the TForge web address in Chrome, and add `/?screen=owner` to the end of it.
2. Chrome menu → **Install app** (or **Add to Home screen**).
3. Open the new TForge icon and log in as `owner`.

The dashboard shows, for Unit 1: the operations running now, and the jobs by status, with quantities planned and made. It refreshes every minute. It shows quantities only, not money.

## Checks you should see at the end

| Check | Expected |
|---|---|
| Production order for 10 HV-100 under By plant while live | Listed as live for U1 |
| Job card cut for 10, released and started | Status In progress |
| Materials issued | 20 steel rods and 10 bearings moved to WIP |
| Output recorded | 9 good valves into FG-STORE, with the remark |
| Recording 2 more | Refused: only 1 still to produce |
| Closing before the job is complete | Refused |
| Closing short without a reason or remark | Refused |
| Order closed short | Closed at 9 of 10, one return request for 2 rods and 1 bearing |
| Store confirms the return | Rods 182 and bearings 51 in RM-STORE |
| Owner's financial report | Issued 3,100, returned 310, consumed 2,790, cost per good unit 310.00 |
| Production planner's financial report | Not shown |
| HV-100 in the finished goods store | 29 after production (20 + 9), 24 after the sale of 5 |
| Order CBE, 5 × 1,500 at 18% | Taxable 7,500, tax 1,350, net 8,850 |
| Invoice CBE | CGST 675 and SGST 675 |
| Order BLR, 2 × 2,500 at 18% | Taxable 5,000, IGST 900, net 5,900 |
| Invoice BLR | IGST 900; no CGST or SGST |
| Owner dashboard | Unit 1 shown, no money figures |

The automated tests (`apps/api/test/demo-walkthrough.test.ts` and `apps/api/test/production-hierarchy.test.ts`) run these steps and check the numbers above. The screen labels in this guide come from the program code; a quick click-through on the demo server should confirm them.
