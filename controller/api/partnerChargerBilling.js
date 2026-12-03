import moment from 'moment';
import db from '../../config/db.js';
import { queryDB } from '../../dbUtils.js';
import { PARTNER_SESSION_TABLE } from './partnerChargerUtils.js';

/** Same month window as admin / community scan-charger invoices (UTC+4 alignment). */
export const resolveBillingMonthRange = (invoiceMonth) => {
    const date = moment(invoiceMonth, 'YYYY-MM-DD');
    if (!date.isValid()) return null;
    return {
        billing_month: `${date.format('MMMM')} - ${date.format('YYYY')}`,
        startDate: date.clone().startOf('month').subtract(4, 'hours').format('YYYY-MM-DD HH:mm:ss'),
        endDate: date.clone().endOf('month').subtract(4, 'hours').format('YYYY-MM-DD HH:mm:ss'),
    };
};

export const listSessionsForCustomerMonth = async (customer_id, startDate, endDate) => {
    const [rows] = await db.execute(
        `SELECT booking_id, charger_id, connector_id, total_consumption, total_duration, extra_minutes,
                energy_amount, extra_amount, subtotal, start_time, end_time, status, created_at
         FROM ${PARTNER_SESSION_TABLE}
         WHERE customer_id = ?
           AND status = 'C'
           AND created_at >= ?
           AND created_at <= ?
         ORDER BY created_at DESC`,
        [customer_id, startDate, endDate]
    );
    return rows;
};