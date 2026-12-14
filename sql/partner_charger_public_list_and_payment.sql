-- User-app columns for the public station list, overstay, and card hold.
-- show_on_public_list stays 0 until the admin panel sets it to 1.
-- Safe to re-run only when the column is not already there.

ALTER TABLE partner_charging_stations
    ADD COLUMN show_on_public_list TINYINT(1) NOT NULL DEFAULT 0;

ALTER TABLE partner_charger_charging_session
    MODIFY COLUMN customer_id VARCHAR(50) NULL DEFAULT NULL;

ALTER TABLE partner_charger_charging_session
    ADD COLUMN charging_finished_at DATETIME NULL DEFAULT NULL,
    ADD COLUMN overstay_minutes INT UNSIGNED NOT NULL DEFAULT 0,
    ADD COLUMN overstay_amount DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
    ADD COLUMN payment_method_id VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN payment_intent_id VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN extra_payment_intent_id VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN stripe_customer_id VARCHAR(255) NULL DEFAULT NULL,
    ADD COLUMN hold_amount DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
    ADD COLUMN captured_amount DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
    ADD COLUMN amount_due DECIMAL(12,4) NOT NULL DEFAULT 0.0000,
    ADD COLUMN payment_status VARCHAR(20) NOT NULL DEFAULT 'none';
