import db from '../../config/db.js';
import logger from '../../logger.js';

const CHARGE_STATUSES = new Set(['Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Faulted', 'Finishing']);
const OPEN_STATUSES = new Set(['Preparing', 'Charging', 'SuspendedEV', 'SuspendedEVSE', 'Faulted']);

const ensureTables = async () => {
    await db.query(`
        CREATE TABLE IF NOT EXISTS partner_charger_session_seq (
            charger_id      VARCHAR(50) NOT NULL,
            last_session_id INT UNSIGNED NOT NULL DEFAULT 0,
            PRIMARY KEY (charger_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS partner_charger_open_session (
            charger_id   VARCHAR(50) NOT NULL,
            connector_id TINYINT NOT NULL,
            session_id   VARCHAR(50) NOT NULL,
            status       VARCHAR(40) NOT NULL,
            PRIMARY KEY (charger_id, connector_id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
    await db.query(`
        CREATE TABLE IF NOT EXISTS partner_charger_session_cursor (
            id              TINYINT NOT NULL,
            last_history_id BIGINT UNSIGNED NOT NULL DEFAULT 0,
            PRIMARY KEY (id)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);
};

const clearOpen = async (conn, charger_id, connector_id) => {
    await conn.query(
        `DELETE FROM partner_charger_open_session WHERE charger_id = ? AND connector_id = ?`,
        [charger_id, connector_id]
    );
};

const saveOpen = async (conn, charger_id, connector_id, session_id, status) => {
    await conn.query(
        `INSERT INTO partner_charger_open_session (charger_id, connector_id, session_id, status)
         VALUES (?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE session_id = VALUES(session_id), status = VALUES(status)`,
        [charger_id, connector_id, String(session_id), status]
    );
};

const syncSessionSeq = async (conn, charger_id) => {
    const [rows] = await conn.query(
        `SELECT GREATEST(
            COALESCE((SELECT MAX(CAST(session_id AS UNSIGNED))
                      FROM partner_charger_session_history
                      WHERE charger_id = ? AND session_id REGEXP '^[0-9]+$'), 0),
            COALESCE((SELECT MAX(CAST(source_session_id AS UNSIGNED))
                      FROM partner_charger_charging_session
                      WHERE charger_id = ? AND source_session_id REGEXP '^[0-9]+$'), 0)
         ) AS max_id`,
        [charger_id, charger_id]
    );
    const maxId = Number(rows[0]?.max_id || 0);
    await conn.query(
        `INSERT INTO partner_charger_session_seq (charger_id, last_session_id)
         VALUES (?, ?)
         ON DUPLICATE KEY UPDATE last_session_id = GREATEST(last_session_id, VALUES(last_session_id))`,
        [charger_id, maxId]
    );
};

const nextSessionId = async (conn, charger_id) => {
    await syncSessionSeq(conn, charger_id);
    await conn.query(
        `INSERT INTO partner_charger_session_seq (charger_id, last_session_id)
         VALUES (?, 1)
         ON DUPLICATE KEY UPDATE last_session_id = LAST_INSERT_ID(last_session_id + 1)`,
        [charger_id]
    );
    const [rows] = await conn.query('SELECT LAST_INSERT_ID() AS session_id');
    return String(rows[0].session_id);
};

const loadOpen = async (conn, charger_id, connector_id) => {
    const [rows] = await conn.query(
        `SELECT session_id, status
         FROM partner_charger_open_session
         WHERE charger_id = ? AND connector_id = ?`,
        [charger_id, connector_id]
    );
    return rows[0] || null;
};

const applyHistoryRow = async (conn, row) => {
    const status = row.status;
    const hasSession = row.session_id !== null && row.session_id !== '';

    if (status === 'Available') {
        await clearOpen(conn, row.charger_id, row.connector_id);
        return;
    }

    if (!CHARGE_STATUSES.has(status)) return;

    if (hasSession) {
        if (status === 'Finishing') await clearOpen(conn, row.charger_id, row.connector_id);
        else await saveOpen(conn, row.charger_id, row.connector_id, row.session_id, status);
        return;
    }

    const open = await loadOpen(conn, row.charger_id, row.connector_id);
    const reuse = open?.session_id && OPEN_STATUSES.has(open.status);
    const session_id = reuse ? String(open.session_id) : await nextSessionId(conn, row.charger_id);

    await conn.query(
        `UPDATE partner_charger_session_history
         SET session_id = ?
         WHERE id = ? AND (session_id IS NULL OR session_id = '')`,
        [session_id, row.id]
    );

    if (status === 'Finishing') await clearOpen(conn, row.charger_id, row.connector_id);
    else await saveOpen(conn, row.charger_id, row.connector_id, session_id, status);
};

/**
 * Fills a blank session_id on new partner_charger_session_history rows.
 * One id is shared from Preparing through Finishing on the same connector.
 * The database user cannot create the matching trigger while binary logging is on.
 */
export const assignPartnerSessionIds = async () => {
    await ensureTables();
    const conn = await db.getConnection();
    try {
        const [lockRows] = await conn.query(
            `SELECT GET_LOCK('partner_charge_session_id', 0) AS locked`
        );
        if (Number(lockRows[0]?.locked) !== 1) return;

        try {
            await conn.beginTransaction();
            const [cursorRows] = await conn.query(
                `SELECT last_history_id FROM partner_charger_session_cursor WHERE id = 1 FOR UPDATE`
            );
            if (!cursorRows.length) {
                await conn.query(
                    `INSERT INTO partner_charger_session_cursor (id, last_history_id) VALUES (1, 0)`
                );
            }
            let lastId = Number(cursorRows[0]?.last_history_id || 0);
            const [rows] = await conn.query(
                `SELECT id, charger_id, connector_id, session_id, status
                 FROM partner_charger_session_history
                 WHERE id > ?
                 ORDER BY id ASC
                 LIMIT 200`,
                [lastId]
            );

            const chargerIds = [...new Set(rows.map((row) => row.charger_id))];
            for (const charger_id of chargerIds) {
                await syncSessionSeq(conn, charger_id);
            }

            for (const row of rows) {
                await applyHistoryRow(conn, row);
                lastId = Number(row.id);
            }

            if (rows.length) {
                await conn.query(
                    `UPDATE partner_charger_session_cursor SET last_history_id = ? WHERE id = 1`,
                    [lastId]
                );
            }
            await conn.commit();
        } catch (err) {
            await conn.rollback();
            throw err;
        } finally {
            await conn.query(`SELECT RELEASE_LOCK('partner_charge_session_id')`);
        }
    } finally {
        conn.release();
    }
};

/**
 * Session id on partner_charger_session_history for this booking.
 * Uses the history rows around the booking, not an older unused session.
 * If that id is already stored on another booking, the new history rows are
 * given the next free id so the unique booking link can be saved.
 */
export const sessionIdForBooking = async (charger_id, connector_id, booking_id) => {
    const conn = await db.getConnection();
    try {
        const [lockRows] = await conn.query(
            `SELECT GET_LOCK('partner_charge_session_id', 3) AS locked`
        );
        if (Number(lockRows[0]?.locked) !== 1) return null;

        try {
            const [rows] = await conn.query(
                `SELECT h.session_id
                 FROM partner_charger_session_history h
                 INNER JOIN partner_charger_charging_session b ON b.booking_id = ?
                 WHERE h.charger_id = ? AND h.connector_id = ?
                   AND b.charger_id = h.charger_id AND b.connector_id = h.connector_id
                   AND h.session_id <> ''
                   AND h.created_at > '1970-01-01 00:00:00'
                   AND h.created_at >= DATE_SUB(b.created_at, INTERVAL 15 MINUTE)
                   AND NOT (
                        h.created_at < b.created_at
                        AND LOWER(h.status) IN ('finishing', 'available', 'completed')
                   )
                 ORDER BY h.id DESC
                 LIMIT 1`,
                [booking_id, charger_id, connector_id]
            );
            const sessionId = rows[0]?.session_id ? String(rows[0].session_id) : '';
            if (!sessionId) return null;

            const [taken] = await conn.query(
                `SELECT booking_id FROM partner_charger_charging_session
                 WHERE charger_id = ? AND source_session_id = ? AND booking_id <> ?
                 LIMIT 1`,
                [charger_id, sessionId, booking_id]
            );
            if (!taken.length) return sessionId;

            const fresh = await nextSessionId(conn, charger_id);
            const [updated] = await conn.query(
                `UPDATE partner_charger_session_history h
                 INNER JOIN partner_charger_charging_session b ON b.booking_id = ?
                 SET h.session_id = ?
                 WHERE h.charger_id = ? AND h.connector_id = ? AND h.session_id = ?
                   AND b.charger_id = h.charger_id AND b.connector_id = h.connector_id
                   AND h.created_at > '1970-01-01 00:00:00'
                   AND h.created_at >= DATE_SUB(b.created_at, INTERVAL 15 MINUTE)`,
                [booking_id, fresh, charger_id, connector_id, sessionId]
            );
            await conn.query(
                `UPDATE partner_charger_open_session
                 SET session_id = ?
                 WHERE charger_id = ? AND connector_id = ? AND session_id = ?`,
                [fresh, charger_id, connector_id, sessionId]
            );
            logger.error(
                `[partner-session-id] charger_id=${charger_id} connector_id=${connector_id} booking_id=${booking_id} | history session ${sessionId} is already used by ${taken[0].booking_id}; assigned ${fresh} to ${updated?.affectedRows || 0} history rows`
            );
            return fresh;
        } finally {
            await conn.query(`SELECT RELEASE_LOCK('partner_charge_session_id')`);
        }
    } finally {
        conn.release();
    }
};
