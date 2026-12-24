# Test Cavalry with a receipt and a statement

Open a fresh copy of [chat-demo.html](chat-demo.html) in Cavalry. All names, references and balances are fictional. The workbook contains 36 transactions from September through November 2026. On November 30, Cash holds ₱8,400, Checking holds ₱92,435, GCash holds ₱10,000 and Demo Card owes ₱0.

Use each block below as a separate upload or paste it into a separate message. Ask the chat to record each document in the demo workbook. For the statement, ask it to check both the arithmetic and the ledger balance.

## 1. Coffee receipt

```text
DEMO COFFEE
2026-12-03
Receipt DEMO-COFFEE-01
1 flat white                         PHP 180.00
Paid with GCash                      PHP 180.00
Category                             Dining
```

Expect one purchase and a GCash balance of ₱9,820.

## 2. GCash statement

```text
GCash demo statement in PHP
Period 2026-12-01 through 2026-12-07
Opening balance 10,000.00

Date        Description      Reference        Category   Debit    Credit
2026-12-03  Demo Coffee      DEMO-COFFEE-01   Dining     180.00
2026-12-05  Demo Market      DEMO-MARKET-01   Groceries  620.00
2026-12-07  Demo Freelance   DEMO-WORK-01     Freelance          2,500.00

Closing balance 11,700.00
```

Expect Cavalry to skip the coffee already recorded, add the two remaining entries and confirm a ₱11,700 closing balance. There should be 39 transactions in total. Repeating the statement should leave that count unchanged.

To test recovery, undo only the statement import. The coffee should remain and GCash should return to ₱9,820. Undoing the original receipt should then restore ₱10,000.
