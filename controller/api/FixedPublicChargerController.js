import validateFields from '../../validation.js';
import { mergeParam, asyncHandler } from '../../utils.js';
import { ensurePartnerChargeSchema } from '../../helper/partnerCharger/partnerChargerSchema.js';
import { PARTNER_SESSION_TABLE } from '../../helper/partnerCharger/partnerChargerUtils.js';
import db from '../../config/db.js';
import { queryDB } from '../../dbUtils.js';
import {
    evaluateFixedStart,
    fixedChargerDetail,
    fixedChargerList,
    loadStationRow,
    locationMissing,
    summaryFromSession,
} from '../../helper/partnerCharger/fixedPublicCharger.js';
import { ENERGY_HOLD_AED } from '../../helper/partnerCharger/partnerChargerPricing.js';

const parseSnapshot = (value) => {
    if (!value) return {};
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return {}; }
    }
    return value;
};

export const fixedPublicChargerList = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { isValid, errors } = validateFields(params, {
        rider_id  : ['required'],
        latitude  : ['required'],
        longitude : ['required'],
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const data = await fixedChargerList({
        rider_id    : params.rider_id,
        latitude    : params.latitude,
        longitude   : params.longitude,
        search_text : params.search_text,
        filter      : params.filter,
    });

    return resp.json({
        status  : 1,
        code    : 200,
        message : ['Fixed public chargers fetched successfully!'],
        data,
    });
});

export const fixedPublicChargerDetail = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { isValid, errors } = validateFields(params, {
        rider_id   : ['required'],
        station_id : ['required'],
        latitude   : ['required'],
        longitude  : ['required'],
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const data = await fixedChargerDetail({
        rider_id   : params.rider_id,
        station_id : params.station_id,
        latitude   : params.latitude,
        longitude  : params.longitude,
    });
    if (!data) return resp.json({ status: 0, code: 422, message: ['Charging station not found.'] });

    return resp.json({
        status  : 1,
        code    : 200,
        message : ['Location details fetched successfully!'],
        data,
    });
});

const START_INFO_MODULE = 'fixed-public-charger';
const START_INFO_TYPE   = 'start-info';

const fillHoldAmount = (value) => String(value || '').split('{hold_amount}').join(String(ENERGY_HOLD_AED));

/** Information screen shown after Start Charging on location details. */
export const fixedPublicChargerStartInfo = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { isValid, errors } = validateFields(params, { rider_id: ['required'] });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const headingRow = await queryDB(
        `SELECT heading
         FROM response_module
         WHERE name = ? AND status = 1 AND (sub_module IS NULL OR sub_module = '')
         LIMIT 1`,
        [START_INFO_MODULE]
    );

    const [rows] = await db.execute(
        `SELECT content, sub_module, additional_content
         FROM response_content
         WHERE module_name = ? AND response_type = ? AND status = 1
         ORDER BY CAST(additional_content AS UNSIGNED) ASC, id ASC`,
        [START_INFO_MODULE, START_INFO_TYPE]
    );

    if (!rows.length) {
        return resp.json({ status: 0, code: 422, message: ['Start charging information not found.'] });
    }

    return resp.json({
        status  : 1,
        code    : 200,
        message : ['Start charging information fetched successfully!'],
        data    : {
            heading         : fillHoldAmount(headingRow?.heading) || 'How to start charging',
            hold_amount_aed : ENERGY_HOLD_AED,
            steps           : rows.map((row, index) => ({
                step_no     : Number(row.additional_content) || (index + 1),
                title       : fillHoldAmount(row.sub_module),
                description : fillHoldAmount(row.content),
            })),
        },
    });
});

/** Start Charging, before the QR scanner opens. */
export const fixedPublicChargerPrepare = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { isValid, errors } = validateFields(params, {
        rider_id   : ['required'],
        station_id : ['required'],
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    await ensurePartnerChargeSchema();
    if (locationMissing(params.latitude, params.longitude)) {
        return resp.json({
            status            : 0,
            code              : 422,
            location_required : 1,
            message           : ['Turn on location to start charging.'],
        });
    }

    const station = await loadStationRow(params.station_id);
    if (!station) return resp.json({ status: 0, code: 422, message: ['Charging station not found.'] });

    const gate = await evaluateFixedStart({
        rider_id  : params.rider_id,
        station,
        charger   : null,
        latitude  : params.latitude,
        longitude : params.longitude,
    });
    if (!gate.ok) return resp.json(gate.body);

    return resp.json({
        status           : 1,
        code             : 200,
        ready_to_scan    : 1,
        message          : ['You can scan the charger QR code.'],
        charges_can_apply: gate.rule.needsCard ? 1 : 0,
        payment_required : gate.rule.needsHold ? 1 : 0,
        hold_amount_aed  : gate.rule.needsHold ? ENERGY_HOLD_AED : 0,
        access_tag       : gate.access_tag,
        data             : {
            station_id   : station.station_id,
            station_name : station.station_name,
            latitude     : station.latitude,
            longitude    : station.longitude,
        },
    });
});

/** Bookings → Fixed Charging Sessions. */
export const fixedChargingSessions = asyncHandler(async (req, resp) => {
    const params = mergeParam(req);
    const { isValid, errors } = validateFields(params, { rider_id: ['required'] });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    await ensurePartnerChargeSchema();
    const filter = String(params.filter || 'all').trim().toLowerCase();
    const tag = filter === 'paid' ? 'Paid' : filter === 'free' ? 'Free' : filter === 'community' ? 'Community' : '';
    const page = Math.max(1, parseInt(params.page_no, 10) || 1);
    const limit = 20;
    const offset = (page - 1) * limit;

    const filterSql = tag ? ' AND access_tag = ?' : '';
    const filterParams = tag ? [params.rider_id, tag] : [params.rider_id];

    const totals = await queryDB(
        `SELECT COUNT(*) AS sessions,
                COALESCE(SUM(total_consumption), 0) AS energy_kwh,
                COALESCE(SUM(subtotal + vat_amount), 0) AS total_paid
         FROM ${PARTNER_SESSION_TABLE}
         WHERE rider_id = ? AND status = 'C'${filterSql}`,
        filterParams
    );

    const [rows] = await db.execute(
        `SELECT booking_id, charger_id, session_code, access_tag, total_consumption, total_duration,
                energy_amount, overstay_amount, parking_amount, subtotal, vat_amount, peak_kw,
                captured_amount, amount_due, payment_status, hold_amount, ended_by,
                start_time, end_time, customer_data
         FROM ${PARTNER_SESSION_TABLE}
         WHERE rider_id = ? AND status = 'C'${filterSql}
         ORDER BY id DESC
         LIMIT ${limit} OFFSET ${offset}`,
        filterParams
    );

    const sessions = rows.map((row) => {
        const snapshot = parseSnapshot(row.customer_data);
        const summary = summaryFromSession(row, snapshot);
        return {
            ...summary,
            month_label : summary.started_at
                ? new Date(summary.started_at).toLocaleString('en-GB', { month: 'long', year: 'numeric', timeZone: 'Asia/Dubai' }).toUpperCase()
                : '',
        };
    });

    return resp.json({
        status  : 1,
        code    : 200,
        message : ['Fixed charging sessions fetched successfully!'],
        data    : {
            sessions_count : Number(totals?.sessions || 0),
            energy_kwh     : parseFloat(Number(totals?.energy_kwh || 0).toFixed(1)),
            total_paid     : parseFloat(Number(totals?.total_paid || 0).toFixed(2)),
            page_no        : page,
            sessions,
        },
    });
});
