# TForge Stage 2: Sales and procurement (plan for sign-off)

Status: DRAFT for approval. No Stage 2 code is written until this plan is approved.

## Decisions confirmed

| Question | Decision |
|---|---|
| Q1 Inspection value | Accepted quantity is valued (confirmed 2026-12-11, D1). |
| Q14 Credit limit override | Permission in the approval matrix. Assigned per user for now (User 1, User 2). |
| Q16 Rounding | Invoice total rounded to the whole rupee. The difference is a separate round-off line. Line amounts stay at two decimals. |
| Q23 Excise | Not applicable under GST. Removed from Stage 2. VAT-era records are history only (migration stage, Q10). |
| Place of supply | Delivery address decides CGST and SGST (same state) or IGST (different state). |
| Approvals | Approval matrix. Every approval type is assigned to users now, and to roles later, when the full role list (Q11) is available. |

## Approval matrix

- A matrix screen where the admin assigns each approval type to users (roles later).
- Approval types: purchase order, BOM create and update, invoice, invoice return (e-invoice and e-way purpose), vendor material issue, customer credit override.
- Rule: the person who created a document cannot approve it (already enforced for BOMs).
- Every grant and change is written to the audit log.
- Starting set: User 1 and User 2. Each approval type must have at least one approver before the document can be approved.

## Scope

1. **Approval matrix**: data table, admin screen, permission checks on every approval.
2. **Purchase return screen**: uses the API already built (refuses returns above stock on hand).
3. **Invoices**: stored line totals; header equals sum of lines plus GST plus round-off.
4. **GST lines**: HSN code on each item; CGST and SGST or IGST by place of supply (delivery address).
5. **Rounding**: invoice total to the rupee, with a round-off line; the same function is used for purchase orders and print.
6. **Supplier terms**: payment days and required documents as structured fields; checklist at inward.
7. **Customer credit limit**: checked at order approval; override only by approvers in the matrix; override is audited.
8. **Print layout**: invoice print and summary panel; responsive layout.

## Tests

- Unit tests for GST split by place of supply, rounding, and line-total arithmetic.
- Consistency tests: the same invoice gives the same totals in the screen, the API, the ledger and the print.
- Approval tests: creator cannot approve; non-approver refused; every grant audited.
- Credit-limit tests: order refused over limit; override needs an approver; override audited.

## Not in Stage 2

- Debit notes and GST input-tax-credit reversal (GST stage, as instructed).
- Manufacturing rules (Stage 4).
- Role-based approval rights (after the role list is provided).

## Stage 1 gate

Tests pass. Open: the role list (Q11) and browser checks on the masters and approval screens. Stage 1 closes when both are done.
