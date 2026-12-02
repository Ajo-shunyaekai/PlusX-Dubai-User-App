import db from '../../config/db.js';
import { queryDB, updateRecord } from '../../dbUtils.js';
import moment from 'moment-timezone';

export const PARTNER_SESSION_TABLE = 'partner_charger_charging_session';
export const PARTNER_INVOICE_TABLE = 'partner_charger_invoice';

export const getPartnerMonthRange = () => {
    const startDate = moment().startOf('month').subtract(4, 'hours').format('YYYY-MM-DD HH:mm:ss');
    const endDate   = moment().endOf('month').subtract(4, 'hours').format('YYYY-MM-DD HH:mm:ss');
    return { startDate, endDate };
};

/** Active partner customer row for this rider (by rider_id or mobile). */
export const resolvePartnerCustomer = async (rider_id) => queryDB(
    `SELECT
        pcc.customer_id, pcc.rider_id, pcc.customer_name, pcc.country_code, pcc.mobile_number,
        pcc.email, pcc.emirates, pcc.address, pcc.station_id,
        pcc.monthly_session_allocation, pcc.allocated_time_minutes,
        pcc.kwh_allocation_per_month, pcc.extra_charge_per_min_aed,
        ps.station_name
     FROM partner_charger_customers pcc
     INNER JOIN riders r ON r.rider_id = ?
     LEFT JOIN partner_charging_stations ps ON ps.station_id = pcc.station_id AND ps.status = 1
     WHERE pcc.status = 1
       AND (pcc.rider_id = ? OR (pcc.rider_id IS NULL AND pcc.mobile_number = r.rider_mobile))
     LIMIT 1`,
    [rider_id, rider_id]
);

export const countPartnerCustomerForRider = async (rider_id) => {
    const row = await queryDB(
        `SELECT COUNT(*) AS cnt
         FROM partner_charger_customers pcc
         INNER JOIN riders r ON r.rider_id = ?
         WHERE pcc.status = 1
           AND (pcc.rider_id = ? OR (pcc.rider_id IS NULL AND pcc.mobile_number = r.rider_mobile))`,
        [rider_id, rider_id]
    );
    return Number(row?.cnt || 0);
};

/** Link mobile-only admin customer row when user registers / logs in. */
export const linkPartnerChargerCustomerToRider = async (riderId, riderMobile, profile = {}) => {
    const name  = profile.customer_name || null;
    const email = profile.rider_email || profile.email || null;
    const emirates = profile.emirates || null;

    await db.execute(
        `UPDATE partner_charger_customers
         SET rider_id = COALESCE(rider_id, ?),
             customer_name = CASE
                 WHEN ? IS NOT NULL AND TRIM(?) <> '' THEN ?
                 ELSE customer_name
             END,
             email = COALESCE(NULLIF(TRIM(email), ''), ?),
             emirates = COALESCE(NULLIF(TRIM(emirates), ''), ?)
         WHERE status = 1
           AND mobile_number = ?
           AND (rider_id IS NULL OR rider_id = ?)`,
        [riderId, name, name, name, email, emirates, riderMobile, riderId]
    );
};

export const assertChargerAssignedToCustomer = async (customer_id, charger_id) => queryDB(
    `SELECT 1 AS ok
     FROM partner_customer_charger_map
     WHERE customer_id = ? AND charger_id = ?
     LIMIT 1`,
    [customer_id, charger_id]
);