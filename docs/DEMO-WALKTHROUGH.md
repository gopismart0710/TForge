# TForge demo walkthrough: planning, production, store, and customer order to invoice

This uses the **DEMO** company. It is separate from the client's data, so nothing here changes the client's company.

## Before you start

**Company code for every login:** `DEMO`

| Login | Who | What they can do |
|---|---|---|
| owner | Owner | Everything, including the financial report, roles and rights, and the owner dashboard |
| production | Production planner | Plan, raise production orders, routes, cut job cards, issue material, record output, close orders |
| store | Store keeper | Confirm or decline material returned from the shop floor |
| sales | Sales clerk | Enter customer orders and dispatch them |
| approver | Approver | Approve sales orders |

Passwords were set when the demo was updated. Keep them safe, and change any you share.

**What the demo company holds**
- **Plant:** U1 (Unit 1). Every store and job runs here.
- **Stores:** RM-STORE (raw material), WIP-STORE (work in progress), FG-STORE (finished goods).
- **Raw materials:** STL-ROD steel rod 16 mm (200 in stock) and BRG-6204 bearing 6204 (60 in stock).
- **Finished products:** HV-100 hydraulic valve (20 in stock, reserve wanted 30) and GB-20 gear box (20 in stock).
- **Bill of materials (approved):** HV-100 = 2 steel rods + 1 bearing per valve.
- **Processes:** Machining (MCH) and Assembly (ASM). Masters → **Processes** lists them.
- **Route R1 for HV-100:** step 1 Machining in U1 uses 2 steel rods per valve. Step 2 Assembly in U1 uses 1 bearing per valve and makes HV-100.
- **Customers:** Coimbatore Auto Parts (same state, so CGST and SGST) and Bengaluru Motors (other state, so IGST).

## How production is organised now

- **Production → Production orders** has four tabs:
  - **Plan:** every finished product with what customers want, the reserve wanted, what is free, what is in production, and how much to produce. From here the planner raises an order.
  - **By plant:** live orders (approved, not yet closed) for each plant. Open one to drill down.
  - **All orders:** every order, with its source (customer order or reserve stock) and due date.
  - **Routes:** the steps each product goes through.
- **New production order** sits in the header of this screen, so it is always visible for a planner.
- Opening an order shows its tabs: **Job cards**, **Material issue**, **Recorded production**, **Material return**, and **Financial report** (owner and users with the right).
- **Production → Routed processes** is the older screen for jobs that have processes. It is kept for those jobs.

## Part A: Production

### Step P1: Log in as the production planner
Company code `DEMO`, username `production`.

### Step P2: Look at the processes and the route
1. **Masters → Processes**: Machining and Assembly are listed.
2. **Production → Production orders → Routes**: R1 for HV-100 is listed as active. Click **View**. It shows step 1 Machining in U1 with 2 steel rods per valve, and step 2 Assembly in U1 with 1 bearing per valve, making HV-100.

You can also click **New route** to see how a route is built: product, route code and name, then each step with its process, plant, optional output, and materials with quantity per unit.

### Step P3: Plan the order
1. **Production orders → Plan**. For HV-100 you see:
   - customer orders still to deliver: 0;
   - reserve wanted: **30**. Type 30 and click **Save**;
   - available: **20**;
   - in production: **0**;
   - to produce: 30 + 0 − 20 − 0 = **10**.
2. Click **Raise order** on the HV-100 line. The form opens with quantity 10.
3. Choose **For: Reserve stock**, plant **U1**, and a due date a few weeks ahead.
4. Choose **Route: R1**, then click **Check materials for this route**.
   - Step 1 needs 20 steel rods. Step 2 needs 10 bearings. Both are shown as available, with live orders in U1 (none yet).
   - If anything were short, it would show as a warning. The order can still be raised.
5. Click **Create production order**.

The order appears under **By plant** as live, and under **All orders** with its route and due date.

### Step P4: Cut the job card, release it and start it
1. Open the order. The **Job cards** tab opens.
2. Quantity to cut is 10. Click **Cut job card**.
3. Click **Release**, then **Start**.

The materials for the job are copied from the bill of materials: 20 steel rods and 10 bearings.

### Step P5: Issue material to the shop floor
1. Open the **Material issue** tab.
2. Issue **20 × STL-ROD** from RM-STORE to WIP-STORE.
3. Issue **10 × BRG-6204** from RM-STORE to WIP-STORE.

RM-STORE goes down: rods 200 → 180, bearings 60 → 50.

### Step P6: Record production (9 good, one short)
1. Open the **Recorded production** tab.
2. Output: **Good**. Quantity: **9**. Remark: `one valve short, bearing fitting`.
3. WIP store: WIP-STORE. Finished goods store: FG-STORE.
4. Click **Record production**. The line appears in the list with its remark.
5. Try to record 2 more. It is refused, because only 1 is still to produce on this job card.

FG-STORE for HV-100 goes from 20 to **29**.

### Step P7: Complete the job card
Back on **Job cards**, click **Complete**.

### Step P8: Close the order short
1. Click **Close order** at the top of the order.
2. Reason: **Short material**. Remark: `one valve short, bearing fitting`.
3. Click **Close order**.

The order closes at **9 of 10**. The material still at the shop floor (2 steel rods and 1 bearing) becomes a return request. Nothing moves until the store confirms it.

Closing is refused if a job card is not complete, or if the reason or remark is missing.

### Step P9: The store keeper confirms the return
1. Log out. Log in as `store`.
2. **Production orders → All orders**, then open the order.
3. Open the **Material return** tab. Choose RM-STORE and WIP-STORE.
4. Click **Confirm return**. RM-STORE goes back to rods 182 and bearings 51.

The store keeper can **Decline** a return with a reason. The material then stays at the shop floor until it is dealt with.

### Step P10: The owner checks the financial report
1. Log in as `owner`.
2. Open the order, then the **Financial report** tab.
3. Material issued **3,100**, returned **310**, consumed **2,790** (9 valves × (2 rods × 80 + 1 bearing × 150)), still at the shop floor **0**.
4. Material cost per good unit **310.00**. Labour and overhead are not included yet.

Only users whose role has the financial report right see this tab. The owner sets that under **Admin → Roles and rights**.

### Step P11: The job cost report
**Production → Job cost report** shows the material cost of each job. Select a job to see the cost by process. A job cut from the Production orders screen has no process split yet, so its cost shows under "Not tied to a process". Process split comes when job cards are cut per step (see the last section).

## Part B: Customer order to sales invoice

### Step B1: Log in as the sales clerk
Company code `DEMO`, username `sales`.

### Step B2: Enter the customer order
1. **Sales → Sales orders → New sales order**.
2. Customer **CUST-CBE – Coimbatore Auto Parts**. Plant **U1**. Today's order date.
3. Customer PO number, for example `PO-CBE-001`.
4. First line: item **HV-100**, quantity **5**, rate **1500**, discount **0**, GST **18**.
5. Click **Save as draft**.

The total is 5 × 1,500 = 7,500, plus 18% GST of 1,350, so **8,850**.

### Step B3: Approve the order
Log in as `approver`. Open the order and click **Approve**. The clerk who made the order cannot approve it.

### Step B3a: The planner allocates stock to the order
1. Log out, log in as **production** (planner).
2. **Production orders → Plan**. The top table, **Customer orders**, lists the open line of the approved order: order number, customer, plant, product, open quantity, in production, allocated (0), and free in the plant.
3. Type the quantity to hold for this order (for example 5) and click **Allocate**. The allocated figure now shows 5. No other order can take that stock.
4. If you try to allocate more than the free, unallocated stock, the screen shows how much is still free.
5. Log in as **sales** again for Step B5. Dispatch uses only the stock allocated to this line plus stock not held for others.

### Step B4: Preview the invoice (optional)
Click **Invoice preview**. It shows place of supply 33 (Tamil Nadu), CGST 675 and SGST 675 on a taxable value of 7,500. Nothing is posted.

### Step B5: Dispatch and post the invoice
1. Log in as `sales`. Open the order and find the **Dispatch** section.
2. Choose the finished goods store **FG-STORE**, keep today's date, and set the quantity to dispatch to 5.
3. Click **Dispatch and post invoice**.

One click posts the delivery challan, takes the stock out of FG-STORE, and creates the invoice, for example `SI/2026-27/0001`, for 8,850.00. The order status becomes **Completed**.

### Step B6: Check the invoice
**Sales → Invoices and returns** shows the invoice with the order number, customer and net value 8,850.00. HV-100 in FG-STORE goes from 29 to **24**.

### Step B7: Order for the other-state customer (IGST)
Repeat B2 to B5 for **CUST-BLR – Bengaluru Motors**, item **GB-20**, quantity **2**, rate **2500**, GST **18**. Taxable 5,000, IGST 900, net **5,900**. The invoice shows IGST only.

### Step B8: Owner dashboard on the phone
On the phone, open the TForge address in Chrome with `/?screen=owner` added to the end. Use **Install app** or **Add to Home screen**, then open the TForge icon and log in as `owner`. It shows Unit 1's live work and jobs by status, with quantities only and no money.

## Checks at the end

| Check | Expected |
|---|---|
| Plan tab, HV-100 | Reserve 30, available 20, to produce 10 |
| Route R1 check for 10 valves | Steel rods needed 20, bearings needed 10, no shortage |
| Order raised against reserve, route R1, due date set | Listed as live for U1 |
| Issue 20 rods and 10 bearings | RM-STORE 180 rods and 50 bearings |
| Record 9 good with remark | FG-STORE HV-100 = 29; 2 more refused |
| Close before the job is complete | Refused |
| Close short without reason or remark | Refused |
| Order closed short | Closed at 9 of 10, one return request for 2 rods and 1 bearing |
| Store confirms the return | RM-STORE 182 rods and 51 bearings |
| Owner's financial report | Issued 3,100, returned 310, consumed 2,790, per good unit 310.00 |
| Production planner's financial report | Not shown |
| Order CBE, 5 × 1,500 at 18% | Taxable 7,500, tax 1,350, net 8,850 |
| Invoice CBE | CGST 675 and SGST 675 |
| FG HV-100 after the sale of 5 | 24 |
| Order BLR, 2 × 2,500 at 18% | Taxable 5,000, IGST 900, net 5,900 |
| Owner dashboard | Unit 1 shown, no money figures |

## What is not in the demo yet

These are planned, and the demo will show them once built:
- **A job card for each process.** Today one job card covers the whole order, and the route is checked but not yet used to create job cards.
- **Moving a semi-finished item between plants.** A process in another plant will send its output by a transfer, which follows the approval matrix.
- **Machines and labour.** These are planned manually for now.
- **An intermediate item for Machining.** Machining's output currently stays as the product itself. A real route would name the machined part.
