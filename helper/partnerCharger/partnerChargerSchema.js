import db from '../../config/db.js';

let ready = null;

const columnExists = async (table, column) => {
    const [rows] = await db.execute(
        `SELECT IS_NULLABLE AS nullable
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?
         LIMIT 1`,
        [table, column]
    );
    return rows[0] || null;
};

const addColumn = async (table, column, definition) => {
    const existing = await columnExists(table, column);
    if (existing) return;
    try {
        await db.execute(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    } catch (err) {
        if (err?.code !== 'ER_DUP_FIELDNAME') throw err;
    }
};

/**
 * Columns the user app reads and writes.
 * show_on_public_list is set from the admin panel later. Default is hidden.
 */
export const ensurePartnerChargeSchema = () => {
    if (!ready) {
        ready = applySchema().catch((err) => {
            ready = null;
            throw err;
        });
    }
    return ready;
};

const applySchema = async () => {
    await addColumn(
        'partner_charging_stations',
        'show_on_public_list',
        'TINYINT(1) NOT NULL DEFAULT 0'
    );

    const customerId = await columnExists('partner_charger_charging_session', 'customer_id');
    if (customerId && customerId.nullable === 'NO') {
        await db.execute(
            `ALTER TABLE partner_charger_charging_session
             MODIFY COLUMN customer_id VARCHAR(50) NULL DEFAULT NULL`
        );
    }

    const sessionColumns = {
        charging_finished_at    : 'DATETIME NULL DEFAULT NULL',
        overstay_minutes        : 'INT UNSIGNED NOT NULL DEFAULT 0',
        overstay_amount         : 'DECIMAL(12,4) NOT NULL DEFAULT 0.0000',
        payment_method_id       : 'VARCHAR(255) NULL DEFAULT NULL',
        payment_intent_id       : 'VARCHAR(255) NULL DEFAULT NULL',
        extra_payment_intent_id : 'VARCHAR(255) NULL DEFAULT NULL',
        stripe_customer_id      : 'VARCHAR(255) NULL DEFAULT NULL',
        hold_amount             : 'DECIMAL(12,4) NOT NULL DEFAULT 0.0000',
        captured_amount         : 'DECIMAL(12,4) NOT NULL DEFAULT 0.0000',
        amount_due              : 'DECIMAL(12,4) NOT NULL DEFAULT 0.0000',
        payment_status          : "VARCHAR(20) NOT NULL DEFAULT 'none'",
    };

    for (const [column, definition] of Object.entries(sessionColumns)) {
        await addColumn('partner_charger_charging_session', column, definition);
    }

    const stationColumns = {
        description           : 'TEXT NULL',
        amenities             : 'VARCHAR(500) NULL DEFAULT NULL',
        operator_name         : "VARCHAR(150) NULL DEFAULT NULL",
        parking_type          : "VARCHAR(20) NOT NULL DEFAULT 'none'",
        parking_rate          : 'DECIMAL(10,2) NOT NULL DEFAULT 0.00',
        network_type          : "VARCHAR(20) NOT NULL DEFAULT 'public'",
        free_session_minutes  : 'INT UNSIGNED NOT NULL DEFAULT 0',
        free_daily_kwh        : 'DECIMAL(10,3) NOT NULL DEFAULT 0.000',
        app_enabled           : 'TINYINT(1) NOT NULL DEFAULT 1',
    };
    for (const [column, definition] of Object.entries(stationColumns)) {
        await addColumn('partner_charging_stations', column, definition);
    }

    await addColumn(
        'partner_chargers',
        'time_limit',
        'DECIMAL(10, 2) NULL DEFAULT NULL'
    );
    await addColumn(
        'partner_chargers',
        'kw_limit',
        'DECIMAL(10, 3) NULL DEFAULT NULL'
    );

    await addColumn('partner_charger_customers', 'allocation_valid_until', 'DATE NULL DEFAULT NULL');
    await addColumn('partner_charger_customers', 'whatsapp_sent', 'TINYINT(1) NOT NULL DEFAULT 0');
    await addColumn('partner_charger_customers', 'whatsapp_campaign_id', 'VARCHAR(64) NULL DEFAULT NULL');

    const billColumns = {
        parking_amount    : 'DECIMAL(12,4) NOT NULL DEFAULT 0.0000',
        vat_amount        : 'DECIMAL(12,4) NOT NULL DEFAULT 0.0000',
        peak_kw           : 'DECIMAL(10,3) NOT NULL DEFAULT 0.000',
        access_tag        : 'VARCHAR(20) NULL DEFAULT NULL',
        ended_by          : 'VARCHAR(40) NULL DEFAULT NULL',
        session_code      : 'VARCHAR(40) NULL DEFAULT NULL',
        limit_notified    : 'TINYINT(1) NOT NULL DEFAULT 0',
        overstay_notified : 'TINYINT(1) NOT NULL DEFAULT 0',
    };
    for (const [column, definition] of Object.entries(billColumns)) {
        await addColumn('partner_charger_charging_session', column, definition);
    }
};
