-- IoT inserts omit created_at. Without a default, MySQL stored 0000-00-00 00:00:00.
-- New rows now get the database clock (UTC) at insert time.
-- Applied on plusx-node.

ALTER TABLE partner_charger_data_history
    MODIFY created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP;

ALTER TABLE partner_charger_session_history
    MODIFY created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP;
