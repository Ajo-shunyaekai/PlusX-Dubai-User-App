-- One session_id per charge on a connector, from Preparing through Finishing.
-- The app assigns ids in partnerChargerSessionId.js because this MySQL user
-- cannot CREATE TRIGGER while binary logging is on (needs log_bin_trust_function_creators).
-- Side tables hold the open charge and the per-charger counter. The trigger below
-- is the same rule, for a database user who is allowed to create it.

CREATE TABLE IF NOT EXISTS partner_charger_session_seq (
    charger_id      VARCHAR(50) NOT NULL,
    last_session_id INT UNSIGNED NOT NULL DEFAULT 0,
    PRIMARY KEY (charger_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

CREATE TABLE IF NOT EXISTS partner_charger_open_session (
    charger_id   VARCHAR(50) NOT NULL,
    connector_id TINYINT NOT NULL,
    session_id   VARCHAR(50) NOT NULL,
    status       VARCHAR(40) NOT NULL,
    PRIMARY KEY (charger_id, connector_id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;

DROP TRIGGER IF EXISTS partner_charger_session_history_set_session_id;

CREATE TRIGGER partner_charger_session_history_set_session_id
BEFORE INSERT ON partner_charger_session_history
FOR EACH ROW
BEGIN
    DECLARE prev_session VARCHAR(50) DEFAULT NULL;
    DECLARE prev_status VARCHAR(40) DEFAULT NULL;
    DECLARE next_id INT DEFAULT NULL;

    DECLARE CONTINUE HANDLER FOR NOT FOUND BEGIN END;

    IF NEW.status = 'Available' THEN
        DELETE FROM partner_charger_open_session
         WHERE charger_id = NEW.charger_id
           AND connector_id = NEW.connector_id;
    ELSEIF NEW.session_id IS NULL OR NEW.session_id = '' THEN
        IF NEW.status IN ('Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Finishing', 'Faulted') THEN
            SELECT session_id, status
              INTO prev_session, prev_status
              FROM partner_charger_open_session
             WHERE charger_id = NEW.charger_id
               AND connector_id = NEW.connector_id;

            IF prev_session IS NOT NULL
               AND prev_session <> ''
               AND prev_status IN ('Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Faulted') THEN
                SET NEW.session_id = prev_session;
                IF NEW.status = 'Finishing' THEN
                    DELETE FROM partner_charger_open_session
                     WHERE charger_id = NEW.charger_id
                       AND connector_id = NEW.connector_id;
                ELSE
                    UPDATE partner_charger_open_session
                       SET status = NEW.status
                     WHERE charger_id = NEW.charger_id
                       AND connector_id = NEW.connector_id;
                END IF;
            ELSE
                INSERT INTO partner_charger_session_seq (charger_id, last_session_id)
                VALUES (NEW.charger_id, 1)
                ON DUPLICATE KEY UPDATE last_session_id = last_session_id + 1;

                SELECT last_session_id
                  INTO next_id
                  FROM partner_charger_session_seq
                 WHERE charger_id = NEW.charger_id;

                SET NEW.session_id = next_id;

                IF NEW.status = 'Finishing' THEN
                    DELETE FROM partner_charger_open_session
                     WHERE charger_id = NEW.charger_id
                       AND connector_id = NEW.connector_id;
                ELSE
                    INSERT INTO partner_charger_open_session (charger_id, connector_id, session_id, status)
                    VALUES (NEW.charger_id, NEW.connector_id, NEW.session_id, NEW.status)
                    ON DUPLICATE KEY UPDATE session_id = NEW.session_id, status = NEW.status;
                END IF;
            END IF;
        END IF;
    END IF;
END;
