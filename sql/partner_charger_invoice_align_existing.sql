-- Align existing partner_charger_invoice (per-session style) with monthly admin invoices.
-- Safe to run on DBs that pre-date billing_month; skip statements that error if column already exists.

ALTER TABLE partner_charger_invoice
    ADD COLUMN billing_month VARCHAR(40) NULL COMMENT 'e.g. December - 2026' AFTER station_name;

ALTER TABLE partner_charger_invoice
    ADD COLUMN mobile_number VARCHAR(20) NULL AFTER customer_email;

ALTER TABLE partner_charger_invoice
    ADD COLUMN customer_address TEXT NULL AFTER customer_email;

ALTER TABLE partner_charger_invoice
    ADD COLUMN no_of_session INT UNSIGNED NOT NULL DEFAULT 0 AFTER billing_month;

ALTER TABLE partner_charger_invoice
    ADD COLUMN kwh_allocation_per_month DECIMAL(10, 3) NOT NULL DEFAULT 0.000 AFTER total_consumption;

ALTER TABLE partner_charger_invoice
    ADD COLUMN per_kwh_charge DECIMAL(10, 4) NOT NULL DEFAULT 0.0000 AFTER kwh_allocation_per_month;

ALTER TABLE partner_charger_invoice
    ADD COLUMN energy_price_total DECIMAL(12, 4) NOT NULL DEFAULT 0.0000 AFTER per_kwh_charge;

ALTER TABLE partner_charger_invoice
    MODIFY COLUMN booking_id VARCHAR(50) NULL DEFAULT NULL;

ALTER TABLE partner_charger_invoice
    MODIFY COLUMN rider_id VARCHAR(50) NULL DEFAULT NULL;

ALTER TABLE partner_charger_charging_session
    ADD COLUMN source_session_id VARCHAR(50) NULL DEFAULT NULL AFTER booking_id;