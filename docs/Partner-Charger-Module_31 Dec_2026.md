# Partner Charger Module

Simple guide to how partner charging works in the PlusX user app.

This document covers:

1. What the module does
2. Who can charge
3. The full user journey
4. Payment, overstay, and the bill
5. APIs that are done
6. Work that is still pending
7. Test cases to run

Hold amount in the live code: **AED 100**.  
VAT in the live code: **5%**.

---

## 1. What this module is

Partner chargers are fixed chargers added in the admin panel.

A user can:

1. Find a station
2. Read how to start
3. Scan the QR, or enter the charger id
4. Charge the car
5. Unplug
6. Pay the real bill, if the session costs money
7. See past sessions and receipts

This is different from mobile / portable charging, and different from community scan-charge. Partner charging uses its own stations, chargers, sessions, and payment hold.

The charger does **not** turn on just because the user opens the station. The charger turns on only when start succeeds.

---

## 2. Who can use it

Any signed-up app user can use Scan and Charge on a **public** partner charger.

There are two kinds of people:

| Person | Meaning |
|---|---|
| Public user | Signed up in the app, and not a member of that station |
| Member | Added in admin as a customer for that station |

The app matches a member by rider id. If the rider is not linked yet, it matches by phone number. After login, the rider id is saved on that member row.

There are two kinds of chargers:

| Charger | Who can use it |
|---|---|
| Public charger | Any signed-up user |
| Member charger | Only a member of that station |

A charger counts as a member charger when:

- the station is a community station, or
- the charger mode is manual

A member using a public charger is treated like a public user. Member monthly limits are not applied on that public session.

---

## 3. Stations on the lists

Admin can mark a station:

**Show on Public Charging Station List** = Yes or No

| Setting | What the user sees |
|---|---|
| Yes | The station can appear on the public charging list, and on the nearby fixed charger list |
| No | The station stays off those public lists |

This switch does not decide who can charge. A hidden station can still be started by scanning its QR, if the user is allowed to use it.

A member’s assigned stations always appear in **Allocated locations**, even if the station is hidden from the public list.

Stations without latitude and longitude are left off the lists, because distance cannot be calculated.

---

## 4. Full user journey

1. User opens the fixed charger list.
2. User opens a station.
3. User taps **Start Charging**.
4. The app shows the “How to start charging” screen.
5. The app checks location, proximity, and whether the user may start. The charger is still off.
6. User scans the QR, or enters charger id and connector id.
7. User starts charging.
8. If a card hold is needed, the bank reserves AED 100 first.
9. User watches live kWh, speed, and cost.
10. Charging finishes, or the user presses stop.
11. User unplugs the cable.
12. The system makes the final bill and settles the card.
13. User sees the session in history.

The home screen also shows an active partner session, if one is running.

---

## 5. Checks before the charger turns on

The charger stays off until these pass:

1. Location is on.
2. The user is near the station. Near means about **15 minutes** of driving. If maps fail, the fallback is about **12 km**.
3. The station is active and turned on for the app.
4. The charger exists and is active.
5. The connector belongs to that charger.
6. That connector is free.
7. This user has no other open partner session.
8. The charger is online and sending meter data.
9. On a **member charger**, the member still has allocation left: sessions, kWh, time, and the valid-until date.
10. On a **public free charger**, today’s free kWh is not already used, if that daily cap is set.

If start fails after a hold was placed, the hold is cancelled at once.

---

## 6. Free and paid chargers

Each charger is saved as Free or Paid in admin.

| Charger type | Energy cost | Card hold |
|---|---|---|
| Free | AED 0. kWh is still recorded. | Only if the session can still cost money |
| Paid | kWh used × unit price | AED 100 hold before start |

A card and an AED 100 hold are required when the session can cost money:

- the charger is Paid, or
- overstay rate is above 0, or
- the station has hourly parking

A hold means the bank **reserves** AED 100. Money is taken later, after the bill is known.

| Situation | Card | Hold | What happens |
|---|---|---|---|
| Free, overstay 0, no parking fee | No | No | Charger starts |
| Paid, or overstay, or parking | Yes | AED 100 | Starts only after the hold is accepted |
| Card needed, and no card | Yes | — | App asks for a card. Charger stays off |
| Hold accepted, then charger fails | — | Hold cancelled | Nothing is charged |

If the bank needs the user to confirm the card, start returns `payment_required: 1`. After the user confirms, the app calls start again with `payment_intent_id`.

If the user never confirms, the unused hold is cancelled after 4 minutes.

---

## 7. While the car is charging

Session status is `S`.

- Free charger: energy cost stays AED 0.
- Paid charger: energy cost = kWh × unit price.

Overstay stays AED 0 while the car is still charging.

### Free charger auto-stop

A free session stops when any of these is reached:

- charger time limit
- charger kW limit (the code stops when energy used reaches this number)
- station free-session minutes, if the charger has no time limit
- station daily free kWh, if that is set

At 80% of a free time, kW, or daily kWh limit, the user gets a warning.

### Paid charger auto-stop

Paid charging keeps going until:

- the user presses stop
- the charger reports Finished
- paid energy cost reaches the AED 100 hold
- the charger goes offline

Time limit and kW limit do **not** stop a paid session.

### Member charger extra stop

On a member charger only, the session can also stop when monthly kWh or monthly time allocation is used up.

---

## 8. After charging finishes

Charging can finish because:

- the user pressed stop
- the charger reported Finished
- a free limit was reached
- the hold was reached
- a member allocation was reached

Then:

1. kWh is frozen. Energy cost is locked.
2. If the cable is still in, session status becomes `O`.
3. The overstay clock starts at Finished.

The bill stays open until the cable is unplugged.

### Overstay

Overstay is extra money for leaving the cable in after charging is done.

The charger has:

- overstay charge per minute
- overstay time (free minutes after Finished)

These values are copied onto the session at start. A later admin edit does not change a running session.

If the rate is 0, overstay is AED 0.

Example: free time is **10 minutes**, rate is **AED 1 per minute**, Finished at 2:00.

| What the user does | Overstay |
|---|---|
| Unplugs at 2:08 | AED 0 |
| Unplugs at 2:10 | AED 0 |
| Unplugs at 2:25 | 15 minutes × AED 1 = AED 15 |

If the user presses stop while the cable is still in, energy stops first. Overstay can still start after the free minutes.

### Parking

If the station charges parking by the hour, parking is counted for the whole time the cable stays in, from start to unplug.

---

## 9. Final bill

**Final bill = energy + overstay + parking + 5% VAT**

| Case | Energy | Overstay | Parking | VAT | Total |
|---|---|---|---|---|---|
| Free, unplugged in time, no parking | 0 | 0 | 0 | 0 | AED 0 |
| Free, 15 overstay minutes at AED 1 | 0 | 15 | 0 | 0.75 | AED 15.75 |
| Paid, 16 kWh at AED 2, unplugged in time | 32 | 0 | 0 | 1.60 | AED 33.60 |
| Paid, AED 32 energy + AED 15 overstay | 32 | 15 | 0 | 2.35 | AED 49.35 |
| Paid, AED 32 energy, 60 min parking at AED 10/hour | 32 | 0 | 10 | 2.10 | AED 44.10 |

A member on a member charger is billed the same way. Allocation only decides whether they can charge.

---

## 10. Payment after unplug

The real bill is settled against the AED 100 hold.

| Final bill | What happens |
|---|---|
| AED 0 | Hold is cancelled. Nothing is charged |
| AED 40 | AED 40 is taken. AED 60 is released |
| AED 100 | Full hold is taken |
| AED 130 | AED 100 from the hold, then AED 30 extra from the same card |
| Extra AED 30 fails | Session stays complete. AED 100 stays taken. AED 30 is shown as due |
| Hold capture itself fails | Full bill is marked due. Extra charge is not tried |

If money was already taken and the bill is later corrected, a real refund is needed. Unused hold money is only released by the bank. That release is not a refund.

Stripe has a minimum card amount of AED 2. If the bill is below AED 2 and money must be taken, the card step can take AED 2.

---

## 11. Offline and failed start

- If the charger sends no meter data for 5 minutes during charging, the session closes.
- The user is billed only for kWh already delivered.
- Overstay and parking are not added on an offline close.
- If start is refused, the hold is cancelled and the charger stays off.
- Session status `F` means the charge failed. The detail screen shows the admin help text.

---

## 12. Session status meanings

| Status | Meaning |
|---|---|
| `S` | Charging is running |
| `O` | Charging is finished. Cable may still be in. Overstay clock can run |
| `C` | Session is closed. Bill is saved |
| `F` | Session failed |

Payment status on a closed session:

| Status | Meaning |
|---|---|
| `none` | No card was needed |
| `hold` | AED 100 is reserved |
| `card_saved` | Card saved, no hold |
| `captured` | Money taken successfully |
| `partial` | Some money taken. Some still due |
| `due` | Bill unpaid, or unpaid part remaining |
| `waived` | Nothing to charge. Hold cancelled if one existed |

---

## 13. Background jobs

These run on the server. The app does not call them.

| Job | How often | What it does |
|---|---|---|
| Partner check | Every 1 minute | Marks charging as finished, enforces limits, closes the bill after unplug, closes offline sessions |
| Partner reminder | Every 30 minutes | Reminds the user that charging is running, or asks them to unplug |

---

## 14. APIs that are done

Base path: `/api`

These calls need the usual app headers: `Authorization` and `accesstoken`. `rider_id` must match the logged-in user.

### A. Find a station

| Method | API | What it does |
|---|---|---|
| GET | `/fixed-public-chargers` | Fixed charger list. Returns allocated locations for a member, plus nearby stations. Search and filter: `all`, `free`, `paid`, `allocated` |
| GET | `/fixed-public-charger-detail` | Station details: chargers, prices, overstay, parking, hours, allocation, hold note, start disabled reason |
| GET | `/charging-station-list` | Public charging station list. Partner stations with Show on list = Yes come first, then the existing public stations |
| GET | `/nearest-charging-station-list` | Nearest stations. Partner stations with Show on list = Yes are included |
| GET | `/charging-station-detail` | Station detail. If the id is not an old public station, it opens the partner station when the user is allowed to see it |

### B. Start charging

| Method | API | What it does |
|---|---|---|
| GET | `/fixed-public-charger-start-info` | “How to start charging” steps for the information screen. `{hold_amount}` is filled with AED 100 |
| POST | `/fixed-public-charger-prepare` | Checks location, proximity, and access. Charger stays off. Returns whether a card or hold is needed, and `ready_to_scan: 1` |
| GET | `/partner-charge-profile` | Member profile: assigned chargers, vehicles, monthly limits and usage. Public user gets `is_partner_customer: 0` |
| POST | `/start-partner-charge` | Starts the charger. Needs `rider_id`, `charger_id`, `connector_id`, location. May also need `payment_method_id` or `payment_intent_id` |

### C. Live session, stop, and history

| Method | API | What it does |
|---|---|---|
| GET | `/partner-charge-detail` | Live session or closed receipt: kWh, speed, energy, overstay, parking, hold left, paid, due |
| POST | `/stop-partner-charge` | Stops energy. If the cable is still in, the bill stays open until unplug |
| GET | `/partner-charge-history` | Completed partner sessions |
| GET | `/fixed-charging-sessions` | Bookings → Fixed Charging Sessions. Totals plus completed sessions. Filter: `all`, `paid`, `free`, `community` |
| GET | `/rider-home` | Home data includes `partnerChargingData` for the active session |

### D. Monthly invoices

Monthly invoices are created from the admin panel. The app can list them and mark them paid.

| Method | API | What it does |
|---|---|---|
| GET | `/partner-charge-invoice-list` | List of monthly partner invoices |
| GET | `/partner-charge-invoice-detail` | One invoice, plus that month’s sessions |
| POST | `/create-partner-charge-invoice` | Marks a pending invoice as paid after Stripe checkout |

### E. Cards used by this flow

These card APIs already exist. Partner start uses them.

| Method | API | What it does |
|---|---|---|
| POST | `/add-card` | Save a card |
| POST | `/list-card` | List saved cards. Start can use `paymentMethodId` from here |

---

## 15. Work that is still pending

These items are not finished, or they are described in the payment notes and have no API yet.

### Pending in this user-app backend

| Item | Why it is pending |
|---|---|
| Restore nearby stations on `GET /fixed-public-chargers` | `nearby_stations` is temporarily returned as an empty list for frontend testing. Allocated locations still work |
| Pay leftover due amount | If settlement leaves `amount_due`, the receipt shows the due amount, but there is no API for the user to pay that leftover later |
| Retry a failed extra charge | If the amount above AED 100 fails, the session is saved as partial or due. There is no retry API |
| Refund a captured session | The payment notes describe admin refunds. This user app has no refund API for partner sessions |
| Seed “How to start charging” content on every database | The API is done. The steps must exist in `response_content`. SQL is in `sql/fixed_public_charger_start_info.sql` |

### Pending outside this repo, or on the app side

| Item | Why it is pending |
|---|---|
| Admin switch: Show on Public Charging Station List | The user app reads `show_on_public_list`. Admin still needs to set Yes / No on add and edit station. Default is hidden |
| Admin: hide Extra Charge/Min Over Allocated Time | Old customer extra-charge field should not be used for the new bill |
| Admin monthly invoice create | The app can list and pay invoices. Creating the monthly invoice is admin work |
| App screens | Backend APIs exist. The app still needs to show list, start-info, prepare, payment sheet, live session, overstay, and receipt |
| Frontend testing of nearby list | After nearby stations are restored, test that public partner stations appear nearest first |

Older notes still disagree with the live code in two places:

- Some notes say the hold is AED 50. Live code uses **AED 100**.
- Some notes say a free charger with overstay needs a card but no hold. Live code places the **AED 100 hold** whenever a card is required.

---

## 16. Test cases

Use a real nearby station, a charger that is sending meter data, and test cards.

Write the admin values before each paid, overstay, or limit test.

Start the API so the 1-minute job can freeze kWh, close the bill, and settle the card.

### A. Station list and access

| ID | Who | Setup | Do this | Should happen |
|---|---|---|---|---|
| A01 | Public user | Station active, location on | Open fixed charger list | Allocated locations and nearby stations load. After nearby is restored, stations are nearest first |
| A02 | Public user | Location off | Open list or start | App asks to turn on location |
| A03 | Public user | Station turned off | Open detail and try start | Start is disabled. Message says the location is off |
| A04 | Public user | Community station | Open detail | Message says this charger is for members only |
| A05 | Public user | Community or manual charger | Scan and start | Start is blocked |
| A06 | Member of that station | Community or manual charger, allocation left | Scan and start | Start is allowed |
| A07 | Member | Same member, public charger | Start | Allowed. Member allocation is not checked |
| A08 | Member | Allocation used up on member charger | Start | Blocked. Message says free sessions are used |
| A09 | Member | Valid-until date is in the past | Start member charger | Blocked. Message says free sessions have expired |
| A10 | Public user | Free public station, daily kWh already used | Start | Blocked. Message says free kWh for today is used |
| A11 | Any user | Search by station name | Search on the list | Matching stations appear |
| A12 | Any user | Filter free / paid / allocated | Change filter | List shows only that group |
| A13 | Public user | Station Show on list = No | Open public charging list | Station is not on that list |
| A14 | Member | Assigned station Show on list = No | Open fixed charger list | Station still appears in allocated locations |
| A15 | Any user | Station Show on list = Yes | Open public charging list | Partner station appears before the old public stations |

### B. Start screens and start checks

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| B01 | Start-info content saved | Open how to start after Start Charging | Heading and 4 steps appear. Hold amount shows AED 100 |
| B02 | Valid station, nearby, location on | Call prepare | `ready_to_scan: 1`. Charger stays off |
| B03 | Valid charger, plugged in, nearby | Start | Charging starts. Booking id like `PC001` is returned |
| B04 | User more than 15 minutes away | Prepare or start | Blocked. Proximity error, with station location |
| B05 | Wrong charger id | Start | Charger Id not valid |
| B06 | Connector id higher than connector count | Start | Invalid connector |
| B07 | Connector already in use | Second user starts same connector | Connector is already occupied |
| B08 | Same user already charging | Start another charger | Blocked. End the current session first |
| B09 | Charger not sending meter data | Start | Offline message. Charger does not start |
| B10 | Cable not plugged in | Start | Charger refuses. Message says plug in the vehicle |
| B11 | Charger hardware offline | Start | Offline message and support contact, if admin saved it |
| B12 | Paid charger with no unit price | Start | Blocked. Pricing is not configured |
| B13 | Member charger, allocation left | Start | Session saved as Community |
| B14 | Public free charger | Start | Session saved as Free |
| B15 | Public paid charger | Start after hold | Session saved as Paid |
| B16 | Prepare, then scan later | Prepare, then start | Prepare only says ready to scan. Charger turns on at start |

### C. Card and hold before start

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| C01 | Free, overstay 0, parking none | Start with no card | Starts. No hold |
| C02 | Paid charger, saved card works silently | Start with saved card | AED 100 hold accepted. Charging starts |
| C03 | Paid charger, bank asks for confirmation | Start | `payment_required: 1`. User confirms, then start again |
| C04 | Paid charger, no card | Start | App asks to add a card. Charger stays off |
| C05 | Free charger, overstay above 0 | Start | Card and AED 100 hold required |
| C06 | Free charger, hourly parking | Start | Card and AED 100 hold required |
| C07 | Hold accepted, then charger refuses start | Start | Hold cancelled. Nothing charged |
| C08 | User confirms hold, then waits more than 4 minutes | Start again with old payment | Hold may already be cancelled. Start fails cleanly |
| C09 | Reuse a payment already used for a session | Start | Blocked. Payment already used |
| C10 | Payment intent belongs to another user | Start | Blocked. Payment does not belong to you |
| C11 | Card declined or expired | Start | Payment could not be authorised. Charger stays off |
| C12 | Free charger with no fee | Confirm no payment screen | User never sees a hold |

### D. Live charging

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| D01 | Session running | Open charge detail every 30–60 sec | kWh, speed, and time go up |
| D02 | Free charger | Watch cost | Energy amount stays AED 0 |
| D03 | Paid, AED 2 per kWh, 5 kWh used | Watch cost | Energy amount about AED 10 |
| D04 | Any running session | Check home screen | Active partner session is shown |
| D05 | Free limit at 80% | Keep charging | Warning: free limit nearly reached |
| D06 | Paid session | Watch free time and kW fields | Time left and kWh left stay empty. Paid session is not on those caps |

### E. Auto-stop

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| E01 | Free charger, time limit 10 min | Charge past 10 min | Charging stops. Ended by Limit reached |
| E02 | Free charger, kW limit 5, no time limit | Charge until 5 kWh | Charging stops |
| E03 | Free charger, time limit empty, station free minutes 20 | Charge past 20 min | Charging stops |
| E04 | Free public charger, daily cap almost used | Charge until today’s kWh is used | Charging stops |
| E05 | Paid charger with time limit and kW limit set | Charge past those numbers | Charging continues |
| E06 | Paid charger, high kWh use | Energy cost reaches AED 100 | Charging stops. Ended by Hold reached |
| E07 | Member charger, monthly kWh almost used | Keep charging | Session stops when monthly kWh is used |
| E08 | Member charger, monthly time almost used | Keep charging | Session stops when monthly time is used |
| E09 | Member on a public charger | Charge past member allocation | Public session continues. Allocation is unused |
| E10 | Free session stopped by a limit, cable still in | Wait | Status becomes `O`. Overstay clock can start |

### F. Stop, finish, overstay, parking

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| F01 | Charging | Press stop, then unplug | Energy freezes. After unplug, session becomes `C` |
| F02 | Charging | Press stop, leave cable in | Status `O`. Bill stays open |
| F03 | Charger reports Finished, cable still in | Wait | kWh frozen. User gets charging-complete notice |
| F04 | Overstay starts in 10 min, rate AED 1 | Unplug at 8 min after Finished | Overstay AED 0 |
| F05 | Same | Unplug at 10 min | Overstay AED 0 |
| F06 | Same | Unplug at 25 min | Overstay 15 min, AED 15 |
| F07 | Overstay rate 0 | Leave cable in past the free minutes | Overstay AED 0 |
| F08 | While still charging | Watch overstay | Overstay stays 0 until Finished |
| F09 | Admin changes overstay after start | Finish the running session | Session uses the rate saved at start |
| F10 | Hourly parking AED 10, cable in 60 min | Unplug | Parking AED 10 |
| F11 | Parking free or none | Unplug | Parking AED 0 |
| F12 | Status `O` | Wait for the 30-minute reminder | User is asked to unplug |
| F13 | Overstay just started | Wait for the minute job | User gets overstay-started notice |
| F14 | User stop refused by charger | Press stop | App says charger refused stop. Session stays open |
| F15 | Stop a booking that is not running | Press stop | No charging activity was recorded |

### G. Bill amounts

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| G01 | Free, no overstay, no parking | Complete session | Total AED 0 |
| G02 | Free, overstay AED 15 | Complete session | Subtotal 15, VAT 0.75, total 15.75 |
| G03 | Paid, 16 kWh at AED 2 | Complete session | Energy 32, VAT 1.60, total 33.60 |
| G04 | Paid 32 + overstay 15 | Complete session | Subtotal 47, VAT 2.35, total 49.35 |
| G05 | Paid 32 + parking 10 | Complete session | Subtotal 42, VAT 2.10, total 44.10 |
| G06 | Paid 32 + overstay 15 + parking 10 | Complete session | Subtotal 57, VAT 2.85, total 59.85 |
| G07 | Member charger, free | Member finishes | Billed as free, plus overstay and parking if any |
| G08 | Member charger, paid | Member finishes | Billed by kWh, plus overstay and parking if any |
| G09 | Member uses public paid charger | Finish | Billed like a public paid session |
| G10 | Completed session | Open receipt | Shows kWh, energy, overstay, parking, VAT, paid, due, hold released |

### H. Payment after unplug

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| H01 | Bill AED 0, hold was placed | Unplug | Hold cancelled. Status waived |
| H02 | Bill AED 40, hold AED 100 | Unplug | AED 40 taken. AED 60 released. Status captured |
| H03 | Bill AED 100 | Unplug | Full hold taken |
| H04 | Bill AED 130 | Unplug | AED 100 from hold, AED 30 extra from same card |
| H05 | Bill AED 130, extra charge declined | Unplug | Session complete. Paid 100. Due 30. Status partial |
| H06 | Hold capture fails | Unplug | Full bill due. Extra charge not tried |
| H07 | Free session, no hold, bill AED 0 | Unplug | Nothing charged |
| H08 | Bill under AED 2, and money must be taken | Unplug | Card step may take the AED 2 minimum. Check receipt vs bill |
| H09 | Extra due later | Open receipt | Amount due is visible |
| H10 | Paid session | Check card after start | AED 100 reserved, not yet taken |
| H11 | Bill less than hold | Check card after unplug | Only the bill is taken. Rest is released |

### I. Offline, failure, history, invoices

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| I01 | Charging, meter stops for 5+ minutes | Wait for minute job | Session closes. Billed only for delivered kWh |
| I02 | Offline close on a paid charger with overstay | Check bill | Overstay AED 0. Parking AED 0 |
| I03 | Offline close with a hold | Check card | Hold settled for the energy bill only |
| I04 | Failed session status `F` | Open detail | Help text: possible reasons and what to do |
| I05 | Completed sessions exist | Open history | Only completed sessions. Paid, due, and status shown |
| I06 | Member customer | Open partner profile | Chargers, vehicles, and monthly usage shown |
| I07 | Public user | Open partner profile | `is_partner_customer` is 0 |
| I08 | Monthly invoice exists | Open invoice list and detail | Invoice and that month’s sessions shown |
| I09 | Unpaid invoice | Pay invoice | Invoice becomes paid |
| I10 | Session still `S` or `O` | Open history | Running session is absent from completed history |
| I11 | Two connectors on one charger | Charge connector 1 | Connector 2 stays free |
| I12 | Completed sessions | Open fixed charging sessions | Totals and session list appear. Filters paid / free / community work |

### J. Security and bad input

| ID | Setup | Do this | Should happen |
|---|---|---|---|
| J01 | No login / no auth header | Call any partner API | Access denied |
| J02 | User B tries to stop User A’s session | Press stop | Blocked or error shown |
| J03 | User B opens User A’s booking detail | Open detail | No charging activity, or access blocked |
| J04 | Missing `rider_id` | Call list, start, or stop | Validation error |
| J05 | Double tap Start quickly | Start twice | Only one charging session |

### K. Happy-path runs to do first

Run these five end-to-end first:

1. **Free public, no fee:** start, charge, unplug in time, bill AED 0, no card.
2. **Free public with overstay:** hold AED 100, finish, wait past 10 minutes, unplug, pay overstay + VAT.
3. **Paid public:** hold AED 100, use some kWh, unplug in time, pay energy + VAT, rest of hold released.
4. **Member charger:** member with allocation starts, charges, and is billed by the charger type. Member with no allocation is blocked.
5. **Bill above AED 100:** paid session plus overstay or parking pushes the total over AED 100. Confirm AED 100 capture and the extra charge.

---

## 17. Short status of the module

| Area | Status |
|---|---|
| Station list, detail, start info, prepare | Done |
| Start, live detail, stop, history, fixed session list | Done |
| Card hold, overstay, parking, VAT, settlement | Done |
| Offline close, free limits, member allocation stops | Done |
| Public station list including partner stations | Done |
| Nearby stations on the fixed charger list | Pending restore after frontend testing |
| Pay leftover due amount | Pending |
| Refund a session | Pending |
| Admin public-list switch and monthly invoice create | Admin side |
| App screens using these APIs | App side |
| Full test pass of the cases above | To be tested |
