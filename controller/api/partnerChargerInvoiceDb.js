import db from '../../config/db.js';

let invoiceColumnsCache = null;

export async function getPartnerInvoiceTableColumns() {
    if (invoiceColumnsCache) return invoiceColumnsCache;
    const [rows] = await db.execute(
        `SELECT COLUMN_NAME AS name
         FROM INFORMATION_SCHEMA.COLUMNS
         WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'partner_charger_invoice'`
    );
    invoiceColumnsCache = new Set(rows.map((r) => r.name));
    return invoiceColumnsCache;
}

/** Rider app list — mirrors scan-charge-invoice-list shape + billing_month. */
export async function partnerInvoiceAppListSelect(formatDateTimeInQuery) {
    const cols = await getPartnerInvoiceTableColumns();
    const billingMonth = cols.has('billing_month') ? 'billing_month' : "'' AS billing_month";
    const noSession = cols.has('no_of_session') ? 'no_of_session' : '0 AS no_of_session';

    return `invoice_id, invoice_status, ${noSession}, total_consumption,
        total_amount, station_name, ${billingMonth}, ${formatDateTimeInQuery(['created_at'])}`;
}

/** Rider app detail — monthly fields with legacy column fallbacks. */
export async function partnerInvoiceAppDetailSelect(formatDateTimeInQuery) {
    const cols = await getPartnerInvoiceTableColumns();
    const kwhAlloc = cols.has('kwh_allocation_per_month')
        ? 'kwh_allocation_per_month AS kwh_allocated'
        : cols.has('kwh_allocated')
            ? 'kwh_allocated'
            : '0 AS kwh_allocated';
    const perKwh = cols.has('per_kwh_charge') ? 'per_kwh_charge' : 'unit_price AS per_kwh_charge';
    const energyTotal = cols.has('energy_price_total')
        ? 'energy_price_total, energy_price_total AS energy_amount'
        : 'energy_amount, energy_amount AS energy_price_total';
    const billingMonth = cols.has('billing_month') ? 'billing_month' : "'' AS billing_month";
    const address = cols.has('customer_address') ? 'customer_address' : "'' AS customer_address";
    const noSession = cols.has('no_of_session') ? 'no_of_session' : '0 AS no_of_session';
    const bookingId = cols.has('booking_id') ? 'booking_id' : "'' AS booking_id";

    return `invoice_id, invoice_status, ${bookingId}, customer_id, customer_name, customer_email,
        ${address}, ${billingMonth}, station_id, station_name,
        total_consumption, ${kwhAlloc}, ${perKwh},
        ${energyTotal}, over_time_min, extra_charge_per_min, extra_charge_total,
        ${noSession}, subtotal, vat, total_amount,
        ${formatDateTimeInQuery(['created_at'])}`;
}