# Demo walkthrough: production, then customer order to sales invoice

This uses the **DEMO** company. It is separate from the client's company, so nothing here changes the client's data.

## Before you start

The demo has four logins. They were printed once when the demo was created. Keep them somewhere safe.

| Role | Username | What the user can do |
|---|---|---|
| Owner | owner | Everything, including the production dashboard |
| Production planner | production | Create production orders, cut and release job cards, issue material, record output |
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

## Part A: Production

### Step P1: Log in as the production planner

1. Open the TForge web address.
2. Company code: `DEMO`. Username: `production`. Password: the one you were given.

### Step P2: Look at the bill of materials

1. Open **Production** → **BOMs**.
2. Find **HV-100**. It has an approved revision. This says what one valve needs: 2 steel rods and 1 bearing.

### Step P3: Create a production order for 10 valves

1. Open **Production** → **Shop floor**.
2. Click **New production order**.
3. Choose the bill of materials for **HV-100**, the plant **U1**, Qty **10**, and today's date.
4. Click **Create production order**.

### Step P4: Cut the job card and release it

1. On the production order, click **Cut job card**. Quantity 10 is taken from the order.
2. The materials are copied from the bill of materials, with the scrap allowance added: 20 steel rods and 10 bearings.
3. Click **Release job**. The job card is released to the shop floor.
4. Start the job (the **Start** button). It is now running.

### Step P5: Issue the materials to the shop floor

1. Issue **20 × STL-ROD** from RM-STORE to WIP-STORE.
2. Issue **10 × BRG-6204** from RM-STORE to WIP-STORE.

Material leaves the raw store and is charged to the job at its stock cost. The raw store goes down: rods 200 → 180, bearings 60 → 50.

### Step P6: Record the production output

1. Record **10 good** valves (Produced) into the finished goods store, FG-STORE.
2. Finished goods for HV-100 go from 20 to **30**.

### Step P7: Check the job cost

1. Open **Production** → **Job cost report**.
2. The cost of the job is **3,100**: 20 rods at 80 (1,600) plus 10 bearings at 150 (1,500).

## Part B: Customer order to sales invoice

### Step 1: Log in as the sales clerk

1. Company code: `DEMO`. Username: `sales`. Password: the one you were given.

### Step 2: Enter the customer order

1. Open **Sales** → **Sales orders**.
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
2. Open **Sales** → **Sales orders**, and open the order from step 2.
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

1. Open **Sales** → **Invoices and returns**.
2. The invoice appears with the order number, the customer and the net value 8,850.00.
3. The finished goods stock goes down automatically: HV-100 goes from 30 to **25**. A stock report screen to show this is still to be built.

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
| Production order for 10 HV-100 | Job card cut for 10, released and started |
| Materials issued | 20 steel rods and 10 bearings moved to WIP |
| Output recorded | 10 valves into FG-STORE |
| Job cost | 3,100 (20 × 80 + 10 × 150) |
| Order CBE, 5 × 1,500 at 18% | Taxable 7,500, tax 1,350, net 8,850 |
| Invoice CBE | CGST 675 and SGST 675 |
| HV-100 left in the finished goods store | 25 (20 opening + 10 made − 5 sold) |
| Order BLR, 2 × 2,500 at 18% | Taxable 5,000, IGST 900, net 5,900 |
| Invoice BLR | IGST 900; no CGST or SGST |
| Owner dashboard | Unit 1 shown, no money figures |

The automated test (`apps/api/test/demo-walkthrough.test.ts`) runs these API steps and checks every number above. The screen labels in this guide come from the program code; a quick click-through on the demo server should confirm them.
