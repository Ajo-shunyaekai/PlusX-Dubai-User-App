# Partner Scan and Charge — Requirements

This document describes what to build for the partner charger module. It covers the public charging station list, Scan and Charge for every signed-up user, payment, and overstay.

No app flag changes are required in `controller/api/RiderController.js`. The app shows Scan and Charge to every signed-up user from the frontend.

The public station list and Scan and Charge are separate.

- The list only displays stations.
- Scan and Charge is how a user starts a charger, by scanning a QR or by entering a charger id and connector id.

---

## 1. Public charging station list

Stations added in the partner charger module in the admin panel can appear at the top of the Public Charging Stations list in the app.

### 1.1 Admin switch

On add station and edit station, add:

**Show on Public Charging Station List** — Yes / No

| Value | What the user sees |
|---|---|
| Yes | The station is included on the Public Charging Stations list. |
| No | The station is left off that list. |

This switch does not decide who can charge. A station set to No can still be started from Scan and Charge if the user scans its QR or enters its charger id.

The station must have latitude and longitude. Distance cannot be calculated without them.

Example:

- Marina Hub = Yes
- Office Basement = No

Marina Hub appears on the list. Office Basement does not. Both can still be started from Scan and Charge.

### 1.2 Order of the list

The list has two groups, in this order:

1. Partner stations where **Show on Public Charging Station List** is Yes, nearest to the user first.
2. The existing public stations, nearest to the user first.

Example. The user is in Dubai Marina.

| Station | Show on list | Distance | Place on the list |
|---|---|---|---|
| Office Basement | No | 0.4 km | Not on the list |
| Marina Hub | Yes | 1.2 km | 1st |
| JBR Partner | Yes | 3.5 km | 2nd |
| DEWA Public A | Existing public station | 0.8 km | 3rd |

Office Basement is the closest station, and it stays off the list because the switch is No. Marina Hub stays above the existing public stations.

Each row should say whether it is a partner station or an existing public station, so the detail screen opens the correct record. Search uses the same order: matching partner stations first (nearest first), then matching public stations.

---

## 2. Scan and Charge is open to every signed-up user

Every person who signs up in the app can see Scan and Charge. This is not limited to customers added from the partner charger module in the admin panel.

The screen is the same for everyone:

1. Scan the QR, or enter the charger id and connector id.
2. Press start.

Ahmed, added as a customer in the admin panel, and Sara, who only signed up in the app, both use this screen.

Do not add or change flags in `RiderController.js`. The frontend shows the option to all users.

---

## 3. Checks before start

### 3.1 Checks for every user

These apply to Ahmed and to Sara:

- The charger exists and is active.
- The connector id belongs to that charger.
- That connector is not already in use.
- This user does not already have a running session.

### 3.2 Checks that stay for admin-added customers

If the user was added as a customer in the admin panel, keep the checks that already exist. Do not remove them.

- Monthly allocated sessions.
- Monthly allocated kWh.
- Monthly allocated charging time.
- The charger must be one assigned to that customer.
- One running session at a time, and the connector must be free.

Example. Ahmed is allowed 10 sessions, 100 kWh, and 600 minutes this month.

| Already used | Result |
|---|---|
| 10 sessions | He cannot start another session. |
| 100 kWh | He cannot start. |
| 600 minutes | He cannot start. |
| Inside all three limits, and the charger is assigned to him | He can start. |

Sara is not in the admin customer list. She does not have monthly session, kWh, or time limits. She can start an active charger from its QR or from its charger id and connector id.

The allocated time for an admin customer is still a limit. When his used minutes for the month reach the allocated minutes, the next start is blocked. Those minutes are not priced with a customer per-minute fee.

---

## 4. Hide the customer extra-charge field

On add customer and edit customer in the admin panel, hide:

**Extra Charge/Min Over Allocated Time (AED)**

That field is not used to add money. If Ahmed charges for 40 minutes, those minutes are not priced from that field.

Overstay money comes only from the charger, as described in section 6.

---

## 5. Free and Paid chargers

Each charger is already saved as Free or Paid when it is added or edited in the admin panel.

| Charger type | Charging amount | Card hold for energy |
|---|---|---|
| Free | AED 0. kWh is not billed. | No AED 50 hold. |
| Paid | kWh used × unit price | Hold AED 50 before the charger starts. |

Examples:

- Free charger, 20 kWh used. Charging amount = AED 0.
- Paid charger, AED 2 per kWh, 16 kWh used. Charging amount = AED 32.

---

## 6. Overstay

### 6.1 Where the rate is set

On add charger and edit charger, the admin enters:

- Overstay charge per minute
- Overstay time (the free minutes after charging status becomes Finished)

Copy both values onto the session when it starts, so a later edit in the admin panel does not change a session that is already running.

If the overstay charge per minute is 0 or empty, the overstay amount is AED 0.

### 6.2 When the charge starts

Overstay is separate from the charging amount.

- While the status is Charging, count energy only. Overstay is AED 0.
- When the status becomes Finished and the cable is still plugged in, charging has stopped. Freeze the kWh. That time is the start of the overstay clock.
- The overstay rate is applied only after the overstay time has passed.
- It keeps running until the cable is unplugged.

The charger reports Finished while the plug is still in. It reports unplugged when the cable is removed.

If the overstay time is 10 minutes, overstay charges start 10 minutes after the charging status becomes Finished.

Example. Overstay time is 10 minutes. Overstay charge is AED 1 per minute. Status becomes Finished at 2:00. The cable stays plugged in.

| Time | What is charged |
|---|---|
| 2:00, status becomes Finished | Overstay clock starts. Charging amount is already frozen. |
| 2:00 to 2:10 | No overstay charge |
| 2:10 | Overstay charging begins |
| Unplugged at 2:08 | AED 0 overstay |
| Unplugged at 2:10 | AED 0 overstay |
| Unplugged at 2:25 | 15 minutes, from 2:10 to 2:25, so AED 15 |

### 6.3 Do not close the bill when status becomes Finished

- Status Finished and the cable is still plugged in: keep the session open, freeze the kWh, and run the overstay clock.
- Cable unplugged: stop the overstay clock and save the final bill.
- User presses stop in the app while the cable is still in: stop the energy, then keep counting overstay until the cable is unplugged.

### 6.4 Final amount

Final amount = charging amount + overstay amount.

| Charger | Energy | Overstay | Final amount |
|---|---|---|---|
| Free, unplugged within the 10 free minutes | AED 0 | AED 0 | AED 0 |
| Free, 15 billable minutes at AED 1 | AED 0 | AED 15 | AED 15 |
| Paid, 16 kWh at AED 2, unplugged inside the free window | AED 32 | AED 0 | AED 32 |
| Paid, AED 32 energy, plus 15 overstay minutes at AED 1 | AED 32 | AED 15 | AED 47 |

On a Free charger the energy part stays AED 0. Overstay is still added when the charger has a rate above 0 and the cable stays in past the overstay time.

---

## 7. Card, AED 50 hold, and settlement

The app already has saved cards through Stripe. This flow adds a hold, then settlement of the real amount.

### 7.1 Before the charger starts

| Situation | What happens |
|---|---|
| Paid charger | A saved card is required. Place a hold of AED 50. Start the charger only after the bank accepts the hold. |
| Free charger, overstay rate is 0 | No card. No hold. |
| Free charger, overstay rate is above 0 | A saved card is required, because the car may stay plugged in. Do not place the AED 50 energy hold. At the end, charge only the overstay amount. |

If the user has no card and one is required, show add-card and leave the charger off.

Example. Paid charger, no card saved. The user sees “Add your card to start charging.” The charger stays off until the AED 50 hold succeeds.

Example. Free charger, overstay rate 0. The user presses start. There is no card screen and no money is taken.

If the charger refuses to start after a hold was placed, cancel the AED 50 hold immediately.

### 7.2 When the cable is unplugged

Settle the final amount (charging amount + overstay amount).

| Final amount | What happens |
|---|---|
| AED 0 | Cancel the hold if one was placed. Charge nothing. |
| AED 32 | Take AED 32 from the AED 50 hold. The bank releases AED 18. |
| AED 50 | Take the full AED 50. |
| AED 73 | Take the full AED 50 from the hold, then take the extra AED 23 from the same card. |

Example. Paid session, energy AED 40, overstay AED 25. Final amount = AED 65. AED 50 comes from the hold and AED 15 is taken from the same card.

If the extra charge fails, keep the session completed. Show the unpaid part as due. The AED 50 already taken stays taken.

Example. Final bill AED 73, and the extra AED 23 is declined. The receipt shows paid AED 50 and due AED 23.

### 7.3 Receipt

Save one receipt per session with:

- rider
- station and charger
- booking id
- kWh
- charging amount
- overstay minutes
- overstay amount
- amount taken from the card
- payment status

A Free session with no overstay is a zero receipt.

Admin-added customers keep their existing monthly limits. The receipt for a session still follows the charger: Free or Paid, plus overstay from the charger.

---

## 8. Work in this order

1. Admin: **Show on Public Charging Station List** on add station and edit station. Store latitude and longitude. The switch only affects the list.
2. Public list API: Yes partner stations first, nearest first, then the existing public stations.
3. Leave `RiderController.js` unchanged. The app shows Scan and Charge to every signed-up user.
4. Start from a QR or from charger id + connector id.
5. For admin-added customers, keep the existing checks: monthly sessions, monthly kWh, monthly allocated time, and assigned charger.
6. Hide **Extra Charge/Min Over Allocated Time (AED)** on add customer and edit customer. Do not use it to calculate money.
7. Free charger: charging amount stays AED 0, with no energy hold.
8. Paid charger: require a card, place an AED 50 hold, then start.
9. When status is Finished and the cable is still plugged in, start the overstay clock. If overstay time is 10 minutes, apply the charger’s per-minute rate from 10 minutes after Finished until the cable is unplugged.
10. On unplug, bill = charging amount + overstay, then settle or release the card.
