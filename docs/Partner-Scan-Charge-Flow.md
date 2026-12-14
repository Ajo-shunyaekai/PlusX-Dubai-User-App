# Partner Scan and Charge — API flow

The public station list only shows stations. Scan and Charge is the path that starts the charger and takes payment.

```mermaid
flowchart TD
    A[User opens the app] --> B[Public station list]
    A --> C[Scan and Charge]

    B --> B1["GET /charging-station-list"]
    B1 --> B2[Partner stations with Show on list = Yes, nearest first]
    B2 --> B3[Then the existing public stations, nearest first]
    B3 --> B4["GET /charging-station-detail"]

    C --> C1[Scan QR or enter charger id and connector id]
    C1 --> C2["POST /start-partner-charge"]

    C2 --> D{Who is the user?}
    D -->|Admin-added customer| D1[Assigned charger, monthly sessions, monthly kWh, monthly time]
    D -->|Any other signed-up user| D2[Charger is active and the connector is free]
    D1 --> E{Charger type}
    D2 --> E

    E -->|Free and overstay rate is 0| F[No card. Start the charger]
    E -->|Free and overstay rate is above 0| G{Saved card?}
    G -->|No| G1["card_required = 1. Use POST /add-card then POST /list-card"]
    G1 --> G2[Call start again with payment_method_id]
    G -->|Yes| F
    E -->|Paid| H{AED 50 hold authorised?}
    H -->|Not yet| H1["payment_required = 1. Same payment sheet as /payment-intent"]
    H1 --> H2[User confirms the card]
    H2 --> H3[Call start again with payment_intent_id]
    H -->|Yes, or saved card is authorised| F

    F --> I[Charger status Charging. Session status S]
    I --> J["GET /partner-charge-detail shows live kWh"]
    J --> K{Charger reports Finishing}
    K --> L[charging_finished_at is saved. Session status O. kWh is frozen]
    L --> M{Cable still plugged after the free minutes?}
    M -->|Unplugged inside the free minutes| N[overstay_amount = 0]
    M -->|Still plugged| O[Overstay minutes start. Rate comes from the charger]
    N --> P[Charger reports Available]
    O --> P
    P --> Q[Final amount = charging amount + overstay amount]
    Q --> R{Final amount against the AED 50 hold}
    R -->|AED 0| R1[Cancel the hold]
    R -->|AED 1 to 50| R2[Capture that amount. Release the rest]
    R -->|Above AED 50| R3[Capture AED 50. Charge the extra with createAutoDebit]
    R1 --> S[Session status C. Receipt on the session]
    R2 --> S
    R3 --> S
    S --> T["GET /partner-charge-history"]
```

## 1. Public list

`GET /charging-station-list` and `GET /nearest-charging-station-list` return partner stations with **Show on Public Charging Station List** set to Yes, nearest first, then the normal public stations. `GET /charging-station-detail` opens the station the user taps. This list does not start a charger.

## 2. Start

`POST /start-partner-charge` takes `rider_id`, `charger_id`, and `connector_id`.

An admin-added customer must still pass the existing checks: the charger is assigned to them, and they are inside the monthly session, kWh, and time limits. Any other signed-up user skips those limits. The connector must be free either way.

## 3. Card, only when the charger can cost money

| Charger | What start returns | Next call |
|---|---|---|
| Free, overstay rate 0 | Charger starts. No card. | None |
| Free, overstay rate above 0, no card | `card_required: 1` | `POST /add-card`, then `POST /list-card`, then start with `payment_method_id` |
| Paid, hold not confirmed | `payment_required: 1` and the payment-sheet keys | User confirms AED 50, then start with `payment_intent_id` |
| Paid, hold already authorised | Charger starts | None |

The AED 50 is only reserved. It is not taken yet. If the charger refuses to start, that hold is cancelled.

## 4. While charging

Session status is `S`. `GET /partner-charge-detail` shows live kWh. The charging amount is kWh times the unit price. On a Free charger that amount stays 0.

## 5. Charging finishes, cable still in

The charger writes `Finishing` into `partner_charger_session_history`. The minute job copies that time into `charging_finished_at` and sets the session to `O`. kWh is frozen.

Overstay uses the charger fields saved on the session at start: `overstay_starts_in` and `overstay_charge_per_min`. If the free time is 10 minutes, the charge begins 10 minutes after Finished. `POST /stop-partner-charge` stops the energy, then waits for the cable to be unplugged before the bill is closed.

## 6. Cable unplugged

The charger writes `Available`. The bill is charging amount plus overstay amount.

- AED 0: the hold is cancelled.
- AED 32: AED 32 is taken from the hold and AED 18 is released.
- AED 73: AED 50 is taken from the hold, and the extra AED 23 is charged from the same card.

The session becomes `C`. `GET /partner-charge-history` and `GET /partner-charge-detail` return the receipt: kWh, charging amount, overstay minutes, overstay amount, amount taken, and any amount still due.
