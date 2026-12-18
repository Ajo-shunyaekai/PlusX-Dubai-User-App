# Partner Charger — Payment User Flow

Simple guide to how card payment works for partner Scan and Charge.

Hold amount used today: **AED 100**.

---

## 1. When does the user need a card?

1. **Paid charger** — card is required. An AED 100 hold is placed before charging starts.
2. **Free charger with overstay charges** — card is required (in case the car stays plugged in too long). Hold rules follow the start flow.
3. **Free charger with no overstay charge** — no card. No money is involved.

If a card is required and the user has none, the app asks them to add a card. The charger does not start until that is done.

---

## 2. Before charging starts (the hold)

1. User taps start on a charger that can cost money.
2. The app places an **AED 100 hold** on the card.
3. A hold means the bank **reserves** AED 100. Money is not taken yet.
4. Charging starts **only after** the bank accepts the hold.
5. If the user must confirm the card on screen, they do that, then start again.
6. If the charger fails to start after the hold is placed, the hold is **cancelled** at once. Nothing is charged.

---

## 3. While the user is charging

1. The hold stays on the card.
2. No final payment is taken yet.
3. The app tracks energy used (and later overstay / parking if they apply).

---

## 4. When charging ends and the cable is unplugged

The final bill is calculated, then payment is settled.

**Final bill = energy + overstay + parking (if any) + VAT**

What happens next depends on the bill amount:

### A. Bill is AED 0

1. The AED 100 hold is cancelled.
2. Nothing is charged.
3. Session is marked complete.

### B. Bill is less than or equal to AED 100

1. Only the real bill is taken from the hold.
2. Example: bill AED 40 → AED 40 is taken, AED 60 is released.
3. Example: bill AED 100 → full hold is taken.
4. Session is marked complete and paid.

### C. Bill is more than AED 100

1. Full AED 100 is taken from the hold.
2. The **extra** amount is charged from the **same card**.
3. Example: bill AED 130 → AED 100 from hold + AED 30 extra charge.
4. If both succeed, session is marked complete and paid.

---

## 5. If the extra charge fails

Example: bill AED 130. Hold of AED 100 succeeds. Extra AED 30 is declined by the bank.

1. The session is still marked **complete**.
2. AED 100 already taken **stays taken**.
3. AED 30 is shown as **still due**.
4. The user gets a notification that part of the bill is unpaid.
5. Receipt shows: paid AED 100, due AED 30.

Common reasons the extra charge fails:

- Not enough money on the card
- Card expired or blocked
- Bank asks the customer to approve the payment (cannot be done silently)

---

## 6. If the hold capture itself fails

This is rarer. The system tries to take money from the hold and that step fails.

1. The full bill is marked as **due**.
2. The extra charge is **not** attempted at that moment.
3. The hold must be **cancelled or captured** before charging the user again.
4. If that is not done, there is a risk of charging the user twice later.

Safe rule:

- Never leave a live hold on a session that is still unpaid.
- Either take what is needed from the hold, or cancel the hold, then collect the due amount separately.

---

## 7. Collecting unpaid (due) amounts later

When part or all of the bill is due:

1. Ask the user to pay the due amount in the app (best when the bank needs confirmation).
2. Or retry the saved card once, only for temporary declines.
3. Or collect manually through support, then mark the session as paid.

Do not keep retrying silently again and again.

---

## 8. Refunds

### Hold release is not a refund

If the bill is less than AED 100, unused hold money is simply released by the bank. No refund process is needed, because that money was never taken.

### Real refund (money already taken)

Use this when money was already captured and must be returned (wrong reading, goodwill, waived overstay, etc.).

1. Admin opens the completed session in the admin panel.
2. Admin enters the refund amount (full or partial) and a reason.
3. Admin confirms.
4. The system refunds through Stripe to the same card.
5. Refund order:
   - First from the hold payment
   - Then from the extra payment (if any)
6. Session is updated with refunded amount and status.
7. User is notified that the refund was processed.

Rules:

- Refund only up to the amount already captured.
- Do not refund more than once beyond what was paid.
- Keep a record of who refunded, how much, and why.

---

## 9. What the user sees on the receipt

For each session the receipt should show:

1. Station / charger
2. Booking id
3. Energy used (kWh)
4. Energy amount
5. Overstay minutes and amount (if any)
6. Total bill
7. Amount paid
8. Amount still due (if any)
9. Payment status (for example: paid, partial, due, refunded)

---

## 10. Short end-to-end example

1. User starts a paid charger.
2. Bank places AED 100 hold.
3. User charges and unplugs.
4. Final bill is AED 130.
5. System takes AED 100 from the hold.
6. System charges AED 30 extra from the same card.
7. If AED 30 succeeds → paid in full.
8. If AED 30 fails → paid AED 100, due AED 30, session still complete.
9. Later, if needed, admin can refund a captured amount from the admin panel.

---

## 11. Status meanings (simple)

| Status | Meaning |
|---|---|
| Hold | AED 100 reserved. Charging can start. |
| Captured / Paid | Money taken successfully for the bill. |
| Partial | Some money taken. Some still due. |
| Due | Bill unpaid (or unpaid part remaining). |
| Waived | Nothing to charge. Hold cancelled if one existed. |
| Refunded / Partial refund | Money returned to the user after capture. |
