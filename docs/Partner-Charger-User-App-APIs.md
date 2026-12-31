# Partner Charger Module — User App APIs (curl)

Testing server: `https://plusx.shunyaekai.com/api`

Logged-in calls need `Authorization` (app API key), `accesstoken` (rider token), and `rider_id`.

---

## 0. Login

### Send OTP

**Screen:** Login  
**What it does:** Sends an OTP to the mobile number.

```
curl --location 'https://plusx.shunyaekai.com/api/create-otp' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'Content-Type: application/json' \
--data '{
  "mobile": "508509508",
  "country_code": "+971"
}'
```

### Verify OTP

**Screen:** Login  
**What it does:** Checks the OTP and returns `rider_id`, `rider_email`, and `access_token`.

```
curl --location 'https://plusx.shunyaekai.com/api/verify-otp' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'Content-Type: application/json' \
--data '{
  "mobile": "508509508",
  "country_code": "+971",
  "otp": "2404",
  "fcm_token": "test-fcm"
}'
```

### Password login

**Screen:** Login  
**What it does:** Logs in with mobile and password. Returns the same rider token used by the other APIs.

```
curl --location 'https://plusx.shunyaekai.com/api/rider-login' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'Content-Type: application/json' \
--data '{
  "mobile": "5XXXXXXXX",
  "password": "YOUR_PASSWORD",
  "country_code": "+971",
  "fcm_token": "test-fcm"
}'
```

---

## 1. Home — Screen 0

**Screen:** Home  
**What it does:** Loads home data. If a partner session is running, `partnerChargingData` is filled so the app can open live charging.

```
curl --location 'https://plusx.shunyaekai.com/api/rider-home?rider_id=<rider_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

---

## 2. PlusX Public Chargers list — Screen 1

**Screen:** PlusX Public Chargers list  
**What it does:** Loads Allocated Locations and Nearby Stations. `filter` can be `all`, `free`, `paid`, or `allocated`.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-public-chargers?rider_id=<rider_id>&latitude=25.069439&longitude=55.140909&search_text=&filter=all' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** PlusX Public Chargers list, search box  
**What it does:** Same list, filtered by station name.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-public-chargers?rider_id=<rider_id>&latitude=25.069439&longitude=55.140909&search_text=Hatta&filter=all' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** PlusX Public Chargers list, Allocated Location chip  
**What it does:** Returns only the stations assigned to this member.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-public-chargers?rider_id=<rider_id>&latitude=25.069439&longitude=55.140909&filter=allocated' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

---

## 3. Location Details — Screens 2a, 2a+, 2b

**Screen:** Location Details (Paid, card row, Free)  
**What it does:** Loads station info, chargers, price, overstay, parking, hold note, and whether Start Charging is disabled.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-public-charger-detail?rider_id=<rider_id>&station_id=<station_id>&latitude=25.069439&longitude=55.140909' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Location Details, card row (screen 2a+)  
**What it does:** Lists saved cards. Use `paymentMethodId` later when starting a paid or fee session.

```
curl --location 'https://plusx.shunyaekai.com/api/list-card' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "rider_email": "<rider_email>"
}'
```

---

## 4. Start Charging checks — Screens 3a and 3b

**Screen:** After **Start Charging** on Location Details. Shows screen 3a if too far, screen 3b if location is off.  
**What it does:** Checks location, proximity, and access. The charger stays off. On success, `ready_to_scan` is 1.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-public-charger-prepare' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "station_id": "<station_id>",
  "latitude": "25.069439",
  "longitude": "55.140909"
}'
```

---

## 5. How to start charging — Screen 3c

**Screen:** Information — How to start charging  
**What it does:** Loads the heading and 4 start steps. Hold amount is filled as AED 100.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-public-charger-start-info?rider_id=<rider_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

---

## 6. Add Payment Card — Screen 4

**Screen:** Add Payment Card  
**What it does:** Creates a Stripe setup so the app can save a card. Needed when the session can cost money.

```
curl --location 'https://plusx.shunyaekai.com/api/add-card' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "rider_email": "<rider_email>",
  "rider_name": "<rider_name>"
}'
```

**Screen:** Add Payment Card, after the card is saved  
**What it does:** Reloads the saved card list so start can use the new `paymentMethodId`.

```
curl --location 'https://plusx.shunyaekai.com/api/list-card' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "rider_email": "<rider_email>"
}'
```

---

## 7. Scan QR and start — Screen 5

**Screen:** Scan Charger QR, or enter charger id  
**What it does:** Starts a free charger that needs no card. Returns `booking_id`.

```
curl --location 'https://plusx.shunyaekai.com/api/start-partner-charge' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "charger_id": "<charger_id>",
  "connector_id": "1",
  "latitude": "25.069439",
  "longitude": "55.140909"
}'
```

**Screen:** Scan Charger QR, paid / overstay / parking session  
**What it does:** Places the AED 100 hold on the saved card, then starts the charger.

```
curl --location 'https://plusx.shunyaekai.com/api/start-partner-charge' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "charger_id": "<charger_id>",
  "connector_id": "1",
  "latitude": "25.069439",
  "longitude": "55.140909",
  "payment_method_id": "<paymentMethodId>"
}'
```

**Screen:** Scan Charger QR, after the user confirms the hold  
**What it does:** Starts charging after Stripe returns `payment_required: 1` and the user confirms the hold.

```
curl --location 'https://plusx.shunyaekai.com/api/start-partner-charge' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "charger_id": "<charger_id>",
  "connector_id": "1",
  "latitude": "25.069439",
  "longitude": "55.140909",
  "payment_method_id": "<paymentMethodId>",
  "payment_intent_id": "<payment_intent_id>"
}'
```

---

## 8. Live charging — Screens 6a and 6b

**Screen:** Live Charging (Paid, screen 6a) and Live Free Charging (screen 6b). Poll every 30–60 seconds.  
**What it does:** Returns live kW, kWh, minutes, cost or time left, and hold left.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-detail?rider_id=<rider_id>&booking_id=<booking_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Live Charging, **Stop Charging** button  
**What it does:** Stops energy. If the cable is still in, the bill stays open until unplug.

```
curl --location 'https://plusx.shunyaekai.com/api/stop-partner-charge' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "booking_id": "<booking_id>"
}'
```

---

## 9. Charging complete — Screen 7

**Screen:** Charging complete / unplug. Keep polling until status is `C`.  
**What it does:** Shows frozen kWh, move-your-vehicle state, and overstay while the cable is still in.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-detail?rider_id=<rider_id>&booking_id=<booking_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

---

## 10. Session Summary — Screen 8

**Screen:** Session Summary  
**What it does:** Returns the closed receipt: energy, overstay, parking, VAT, paid, due, and hold released.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-detail?rider_id=<rider_id>&booking_id=<booking_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

---

## 11. Fixed Charging Sessions — Screens 9 and 10

**Screen:** Bookings → Fixed Charging Sessions  
**What it does:** Loads completed sessions, totals, and Paid / Free / Community tags. `filter` can be `all`, `paid`, `free`, or `community`.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-charging-sessions?rider_id=<rider_id>&filter=all&page_no=1' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Fixed Charging Sessions, Paid chip  
**What it does:** Same list, paid sessions only.

```
curl --location 'https://plusx.shunyaekai.com/api/fixed-charging-sessions?rider_id=<rider_id>&filter=paid&page_no=1' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Session Summary, opened from a past session row  
**What it does:** Loads that completed session receipt.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-detail?rider_id=<rider_id>&booking_id=<booking_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

---

## 12. Other partner charger APIs

**Screen:** Optional, after login or Allocated Locations  
**What it does:** Loads member profile: assigned chargers, vehicles, and monthly limits. Public users get `is_partner_customer: 0`.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-profile?rider_id=<rider_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Older partner history, if that screen is still used  
**What it does:** Loads completed partner sessions. Prefer Fixed Charging Sessions for screen 10.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-history?rider_id=<rider_id>&page_no=1' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Home → Public Charging list  
**What it does:** Loads public stations. Partner stations with Show on list = Yes come first. This list does not start a charger.

```
curl --location 'https://plusx.shunyaekai.com/api/charging-station-list?rider_id=<rider_id>&latitude=25.069439&longitude=55.140909&page_no=1' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Home → Public Charging map / nearest list  
**What it does:** Loads nearest stations, including partner stations shown on the public list.

```
curl --location 'https://plusx.shunyaekai.com/api/nearest-charging-station-list?rider_id=<rider_id>&latitude=25.069439&longitude=55.140909' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Public Charging station detail  
**What it does:** Opens a public station. If the id is a partner station the user may see, it returns partner station detail.

```
curl --location 'https://plusx.shunyaekai.com/api/charging-station-detail?rider_id=<rider_id>&station_id=<station_id>&latitude=25.069439&longitude=55.140909' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Partner monthly invoice list, if the app still shows it  
**What it does:** Loads monthly partner invoices created from admin.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-invoice-list?rider_id=<rider_id>&page_no=1' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** Partner monthly invoice detail  
**What it does:** Loads one invoice and that month’s sessions.

```
curl --location 'https://plusx.shunyaekai.com/api/partner-charge-invoice-detail?rider_id=<rider_id>&invoice_id=<invoice_id>' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>'
```

**Screen:** After the user pays a monthly invoice  
**What it does:** Marks a pending partner invoice as paid.

```
curl --location 'https://plusx.shunyaekai.com/api/create-partner-charge-invoice' \
--header 'Authorization: <API_AUTH_KEY>' \
--header 'accesstoken: <access_token>' \
--header 'Content-Type: application/json' \
--data '{
  "rider_id": "<rider_id>",
  "invoice_id": "<invoice_id>",
  "session_id": "<stripe_checkout_session_id>"
}'
```
