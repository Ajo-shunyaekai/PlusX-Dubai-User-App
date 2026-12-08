import db from '../../config/db.js';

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

const nextSessionId = async (conn, charger_id) => {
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
