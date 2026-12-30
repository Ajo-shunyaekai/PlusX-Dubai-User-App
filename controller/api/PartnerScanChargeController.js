import axios from 'axios';
import moment from 'moment-timezone';
import db from '../../config/db.js';
import validateFields from '../../validation.js';
import { insertRecord, queryDB, updateRecord } from '../../dbUtils.js';
import { mergeParam, formatDateTimeInQuery, createNotification, pushNotification } from '../../utils.js';
import { tryCatchErrorHandler } from '../../middleware/errorHandler.js';
import logger from '../../logger.js';
import {
    PARTNER_SESSION_TABLE,
    PARTNER_INVOICE_TABLE,
    getPartnerMonthRange,
    resolvePartnerCustomer,
} from '../../helper/partnerCharger/partnerChargerUtils.js';
import { resolveBillingMonthRange, listSessionsForCustomerMonth } from '../../helper/partnerCharger/partnerChargerBilling.js';
import {
    partnerInvoiceAppDetailSelect,
    partnerInvoiceAppListSelect,
} from '../../helper/partnerCharger/partnerChargerInvoiceDb.js';
import {
    latestMeterSample,
    partnerChargerOfflineContent,
} from '../../helper/partnerCharger/partnerChargerMeter.js';
import { assignPartnerSessionIds, sessionIdForBooking } from '../../helper/partnerCharger/partnerChargerSessionId.js';
import { ensurePartnerChargeSchema } from '../../helper/partnerCharger/partnerChargerSchema.js';
import { calculateEnergy, ENERGY_HOLD_AED, sessionTotal } from '../../helper/partnerCharger/partnerChargerPricing.js';
import {
    accessTagFor,
    evaluateFixedStart,
    loadStationRow,
    sessionCodeFor,
    summaryFromSession,
    kwhUsedToday,
} from '../../helper/partnerCharger/fixedPublicCharger.js';
import {
    cancelEnergyHold,
    confirmHoldForStart,
    createPartnerHoldIntent,
    loadRiderForPayment,
    rememberCard,
} from '../../helper/partnerCharger/partnerChargerPayment.js';
import {
    finalizePartnerSession,
    freezeEnergyOnStop,
    previewOverstay,
} from '../../helper/partnerCharger/partnerChargerSettlement.js';

const logChargeError = (action, error, context = {}) => {
    const detail = error instanceof Error
        ? `${error.message}${error.stack ? `\n${error.stack}` : ''}`
        : String(error ?? 'Unknown error');
    const ctx = Object.entries(context)
        .filter(([, value]) => value !== undefined && value !== null && value !== '')
        .map(([key, value]) => `${key}=${value}`)
        .join(' ');
    logger.error(`[${action}]${ctx ? ` ${ctx} | ` : ' '}${detail}`);
};

const callPartnerHardware = async (action, charger_id, connector_id) => {
    const base = String(process.env.PARTNER_CHARGE_API_BASE_URL || '').trim().replace(/\/$/, '');
    const apiKey = String(process.env.PARTNER_CHARGE_API_KEY || '').trim();
    if (!base || !apiKey) {
        return { ok: false, error: 'config' };
    }

    const url = `${base}/${action}/${encodeURIComponent(charger_id)}/${encodeURIComponent(connector_id)}`;
    try {
        const response = await axios.post(url, undefined, {
            headers: { 'X-API-Key': apiKey },
            timeout: 15000,
            validateStatus: () => true,
        });
        const data = response.data && typeof response.data === 'object' ? response.data : {};
        return {
            ok         : true,
            httpStatus : response.status,
            status     : data.status || '',
            error      : data.error || '',
        };
    } catch (err) {
        logChargeError(`partner-charger-${action}`, err, { charger_id, connector_id, url });
        return { ok: false, error: 'network', detail: err?.message || 'network error' };
    }
};

const startCommandResult = (result) => {
    if (!result.ok && result.error === 'config') {
        return { accepted: false, code: 422, message: 'Charger control API is not configured.' };
    }
    if (!result.ok) {
        return { accepted: false, code: 422, message: 'Unable to start charging on the charger. Please try again.' };
    }
    if (result.httpStatus === 401 || result.error === 'unauthorized') {
        return { accepted: false, code: 401, message: 'Charger authorization failed.' };
    }
    if (result.httpStatus === 404 || result.error === 'offline') {
        return { accepted: false, code: 201, message: 'Charger is offline.' };
    }
    if (result.status === 'Accepted') return { accepted: true };
    if (result.status === 'Rejected') {
        return {
            accepted : false,
            code     : 422,
            message  : 'Charger refused the start command. Make sure the vehicle is plugged in.',
        };
    }
    return { accepted: false, code: 422, message: 'Unable to start charging on the charger. Please try again.' };
};

const stopCommandResult = (result) => {
    if (!result.ok && result.error === 'config') {
        return { close: false, code: 422, message: 'Charger control API is not configured.' };
    }
    if (!result.ok) {
        return { close: false, code: 422, message: 'Unable to stop charging on the charger. Please try again.' };
    }
    if (result.httpStatus === 401 || result.error === 'unauthorized') {
        return { close: false, code: 401, message: 'Charger authorization failed.' };
    }
    if (result.status === 'Rejected') {
        return { close: false, code: 422, message: 'Charger refused the stop command.' };
    }
    if (result.status === 'Accepted') return { close: true };
    if (result.httpStatus === 404 || String(result.error).toLowerCase().includes('offline')) {
        return { close: true };
    }
    return { close: false, code: 422, message: 'Unable to stop charging on the charger. Please try again.' };
};

const replyHardwareFailure = async (resp, outcome) => {
    if (outcome.code === 201) {
        const contentData = await partnerChargerOfflineContent();
        if (contentData?.content) {
            return resp.json({
                status        : 0,
                code          : 201,
                message       : [contentData.content],
                teamContactNo : contentData.contact_no,
            });
        }
    }
    return resp.json({
        status  : 0,
        code    : outcome.code,
        message : [outcome.message],
        error   : true,
    });
};

const buildSessionSnapshot = (customer, rider, charger, station, accessTag) => ({
    customer_id                : customer?.customer_id || null,
    customer_name              : customer?.customer_name || rider?.rider_name || '',
    customer_email             : customer?.email || rider?.rider_email || '',
    station_id                 : charger.station_id || station?.station_id || customer?.station_id || null,
    station_name               : charger.station_name || station?.station_name || customer?.station_name || '',
    monthly_session_allocation : customer?.monthly_session_allocation || 0,
    allocated_time_minutes     : customer?.allocated_time_minutes || 0,
    kwh_allocation_per_month   : customer?.kwh_allocation_per_month || 0,
    charging_type              : charger.charging_type,
    unit_price                 : charger.unit_price,
    charging_mode              : charger.charging_mode,
    time_limit                 : Number(charger.time_limit) || 0,
    kw_limit                   : Number(charger.kw_limit) || 0,
    overstay_charge_per_min    : Number(charger.overstay_charge_per_min) || 0,
    overstay_starts_in         : Number(charger.overstay_starts_in) || 0,
    parking_type               : station?.parking_type || 'none',
    parking_rate               : Number(station?.parking_rate) || 0,
    network_type               : station?.network_type || 'public',
    access_tag                 : accessTag,
    free_session_minutes       : Number(station?.free_session_minutes) || 0,
    free_daily_kwh             : Number(station?.free_daily_kwh) || 0,
    is_partner_customer        : customer ? 1 : 0,
});

const parseSnapshot = (value) => {
    if (!value) return {};
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return {}; }
    }
    return value;
};

/** GET /partner-charge-profile */
export const partnerChargeProfile = async (req, resp) => {
    try {
        const { rider_id } = mergeParam(req);
        const { isValid, errors } = validateFields(mergeParam(req), { rider_id: ['required'] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const customer = await resolvePartnerCustomer(rider_id);
        if (!customer) {
            return resp.json({
                status  : 1,
                code    : 200,
                message : ['Partner charge profile fetched.'],
                data    : { is_partner_customer: 0, chargers: [], vehicles: [] },
            });
        }

        const [chargers] = await db.execute(
            `SELECT m.charger_id, pc.charging_type, pc.unit_price, pc.connector_count,
                    pc.charger_status, pc.rated_power_kw, pc.connector_type
             FROM partner_customer_charger_map m
             INNER JOIN partner_chargers pc ON pc.charger_id = m.charger_id AND pc.status = 1
             WHERE m.customer_id = ?
             ORDER BY pc.charger_id`,
            [customer.customer_id]
        );

        const [vehicles] = await db.execute(
            `SELECT vehicle_id, vehicle_type, vehicle_make, vehicle_model, vehicle_specification,
                    vehicle_emirates, vehicle_code, vehicle_number, default_vehicle
             FROM partner_customer_vehicles
             WHERE customer_id = ? AND status = 1
             ORDER BY default_vehicle DESC, id ASC`,
            [customer.customer_id]
        );

        const { startDate, endDate } = getPartnerMonthRange();
        const usage = await queryDB(
            `SELECT
                (SELECT COUNT(*) FROM ${PARTNER_SESSION_TABLE}
                 WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status <> 'F') AS used_sessions,
                (SELECT COALESCE(SUM(total_consumption), 0) FROM ${PARTNER_SESSION_TABLE}
                 WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status IN ('C', 'S')) AS used_kwh,
                (SELECT COALESCE(SUM(total_duration), 0) FROM ${PARTNER_SESSION_TABLE}
                 WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status = 'C') AS used_minutes`,
            [
                rider_id, startDate, endDate,
                rider_id, startDate, endDate,
                rider_id, startDate, endDate,
            ]
        );

        return resp.json({
            status  : 1,
            code    : 200,
            message : ['Partner charge profile fetched successfully.'],
            data    : {
                is_partner_customer          : 1,
                customer_id                  : customer.customer_id,
                station_id                   : customer.station_id,
                station_name                 : customer.station_name,
                monthly_session_allocation   : customer.monthly_session_allocation,
                allocated_time_minutes       : customer.allocated_time_minutes,
                kwh_allocation_per_month     : customer.kwh_allocation_per_month,
                extra_charge_per_min_aed     : customer.extra_charge_per_min_aed,
                used_sessions                : Number(usage?.used_sessions || 0),
                used_kwh                     : parseFloat(usage?.used_kwh || 0),
                used_minutes                 : Number(usage?.used_minutes || 0),
                chargers,
                vehicles,
            },
        });
    } catch (error) {
        console.log('partnerChargeProfile error', error);
        tryCatchErrorHandler(req.originalUrl, error, resp);
    }
};

/** POST /start-partner-charge — Body: rider_id, charger_id, connector_id */
export const partnerChargingStart = async (req, resp) => {
    let paymentIntentToCancel = null;
    try {
        const { rider_id, charger_id, connector_id: rawConnector } = mergeParam(req);
        const connector_id = Math.max(1, parseInt(rawConnector, 10) || 1);

        const { isValid, errors } = validateFields(mergeParam(req), {
            rider_id   : ['required'],
            charger_id : ['required'],
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        await ensurePartnerChargeSchema();

        const { latitude, longitude } = mergeParam(req);
        const rider = await loadRiderForPayment(rider_id);
        if (!rider) {
            return resp.json({ message: ['Rider not found.'], status: 0, code: 422, error: true });
        }

        const charger = await queryDB(
            `SELECT pc.charger_id, pc.station_id, pc.charging_type, pc.unit_price, pc.connector_count,
                    pc.charger_status, pc.charging_mode, pc.status,
                    pc.time_limit, pc.kw_limit,
                    pc.overstay_charge_per_min, pc.overstay_starts_in,
                    ps.station_name
             FROM partner_chargers pc
             LEFT JOIN partner_charging_stations ps ON ps.station_id = pc.station_id AND ps.status = 1
             WHERE pc.charger_id = ? AND pc.status = 1
             LIMIT 1`,
            [charger_id]
        );
        if (!charger) {
            return resp.json({ message: ['Charger Id not valid!'], status: 0, code: 422, error: true });
        }

        const charging_type = String(charger.charging_type || 'Free').trim();
        if (!['Free', 'Paid'].includes(charging_type)) {
            return resp.json({ message: ['Charger pricing configuration is invalid.'], status: 0, code: 422, error: true });
        }
        if (charging_type === 'Paid') {
            const unit = charger.unit_price;
            if (unit === null || unit === undefined || !Number.isFinite(Number(unit))) {
                return resp.json({
                    message : ['Paid charger is not configured with a unit price.'],
                    status  : 0,
                    code    : 422,
                    error   : true,
                });
            }
        }

        if (connector_id > Number(charger.connector_count || 1)) {
            return resp.json({
                message : ['Invalid connector for this charger.'],
                status  : 0,
                code    : 422,
                error   : true,
            });
        }

        const station = await loadStationRow(charger.station_id);
        if (!station) {
            return resp.json({ message: ['Charging station not found.'], status: 0, code: 422, error: true });
        }
        const gate = await evaluateFixedStart({
            rider_id,
            station,
            charger,
            latitude,
            longitude,
        });
        if (!gate.ok) return resp.json(gate.body);
        const customer = gate.member;

        const { startDate, endDate } = getPartnerMonthRange();
        const sessionChecks = await queryDB(
            `SELECT
                (SELECT COUNT(*) FROM ${PARTNER_SESSION_TABLE} WHERE rider_id = ? AND status IN ('S', 'O')) AS active_session,
                (SELECT COUNT(*) FROM ${PARTNER_SESSION_TABLE}
                 WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status <> 'F') AS total_session,
                (SELECT COUNT(*) FROM ${PARTNER_SESSION_TABLE}
                 WHERE charger_id = ? AND connector_id = ? AND status IN ('S', 'O')) AS connector_busy,
                (SELECT COALESCE(SUM(total_consumption), 0) FROM ${PARTNER_SESSION_TABLE}
                 WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status IN ('C', 'S', 'O')) AS used_kwh,
                (SELECT COALESCE(SUM(total_duration), 0) FROM ${PARTNER_SESSION_TABLE}
                 WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status = 'C') AS used_minutes`,
            [
                rider_id,
                rider_id, startDate, endDate,
                charger_id, connector_id,
                rider_id, startDate, endDate,
                rider_id, startDate, endDate,
            ]
        );

        if (sessionChecks?.active_session > 0) {
            return resp.json({
                message : ['A booking is currently running. Please end the current session before creating a new booking.'],
                status  : 0,
                code    : 422,
                error   : true,
            });
        }
        if (sessionChecks?.connector_busy > 0) {
            return resp.json({ message: ['The connector is already occupied.'], status: 0, code: 422, error: true });
        }
        const meter = await latestMeterSample(charger_id, connector_id);
        if (meter?.energy === undefined || meter?.energy === null) {
            return replyHardwareFailure(resp, {
                code    : 201,
                message : 'Charger is offline or not sending meter data. Please try again later.',
            });
        }

        const { needsCard, needsHold } = gate.rule;
        const { payment_method_id, payment_intent_id } = mergeParam(req);
        let payment = {
            paymentMethodId  : null,
            paymentIntentId  : null,
            stripeCustomerId : null,
            holdAmount       : 0,
            paymentStatus    : 'none',
        };
        if (needsHold) {
            const hold = payment_intent_id
                ? await confirmHoldForStart({ paymentIntentId: payment_intent_id, riderId: rider_id })
                : await createPartnerHoldIntent({
                    rider,
                    chargerId       : charger_id,
                    connectorId     : connector_id,
                    paymentMethodId : payment_method_id,
                });
            if (!hold.ok) {
                return resp.json({
                    status        : 0,
                    code          : 422,
                    error         : true,
                    card_required : hold.cardRequired ? 1 : 0,
                    message       : [hold.message || 'Payment could not be authorised.'],
                });
            }
            if (!hold.authorised) {
                return resp.json({
                    status           : 1,
                    code             : 200,
                    payment_required : 1,
                    message          : [`Confirm the AED ${ENERGY_HOLD_AED} hold to start charging.`],
                    data             : hold.sheet,
                });
            }
            payment = hold;
            paymentIntentToCancel = hold.paymentIntentId || null;
        } else if (needsCard) {
            const card = await rememberCard({ rider, paymentMethodId: payment_method_id });
            if (!card.ok) {
                return resp.json({
                    status        : 0,
                    code          : 422,
                    error         : true,
                    card_required : card.cardRequired ? 1 : 0,
                    message       : [card.message],
                });
            }
            payment = card;
        }

        const hardware = await callPartnerHardware('start', charger_id, connector_id);
        const started = startCommandResult(hardware);
        if (!started.accepted) {
            logChargeError('partnerChargingStart', started.message, {
                rider_id,
                charger_id,
                connector_id,
                httpStatus   : hardware.httpStatus,
                chargerStatus: hardware.status,
                chargerError : hardware.error || hardware.detail,
            });
            await cancelEnergyHold(payment.paymentIntentId);
            return replyHardwareFailure(resp, started);
        }

        const start_time = moment().tz('Asia/Dubai').format('YYYY-MM-DD HH:mm:ss');
        const accessTag = accessTagFor(station, charger);
        const customer_data = JSON.stringify(buildSessionSnapshot(customer, rider, charger, station, accessTag));

        let insert;
        try {
            insert = await insertRecord(
                PARTNER_SESSION_TABLE,
                [
                    'booking_id', 'rider_id', 'customer_id', 'charger_id', 'connector_id',
                    'total_consumption', 'total_duration', 'extra_minutes',
                    'start_time', 'end_time', 'start_kwh', 'end_kwh', 'customer_data', 'status',
                    'payment_method_id', 'payment_intent_id', 'stripe_customer_id', 'hold_amount', 'payment_status',
                    'access_tag',
                ],
                [
                    'booking_id', rider_id, customer?.customer_id || null, charger_id, connector_id,
                    0, 0, 0,
                    start_time, null, meter?.energy || 0, 0, customer_data, 'S',
                    payment.paymentMethodId, payment.paymentIntentId, payment.stripeCustomerId,
                    payment.holdAmount || 0, payment.paymentStatus || 'none',
                    accessTag,
                ]
            );
        } catch (insertErr) {
            await cancelEnergyHold(payment.paymentIntentId);
            await callPartnerHardware('stop', charger_id, connector_id);
            throw insertErr;
        }

        if (!insert?.insertId) {
            logChargeError('partnerChargingStart', 'Session insert returned no id', {
                rider_id, charger_id, connector_id,
            });
            await cancelEnergyHold(payment.paymentIntentId);
            await callPartnerHardware('stop', charger_id, connector_id);
            return resp.json({ status: 0, message: 'Failed to Start Charge! Please try again after some time.' });
        }

        const booking_id = `PC${String(insert.insertId).padStart(3, '0')}`;
        const session_code = sessionCodeFor(insert.insertId, start_time);
        await updateRecord(PARTNER_SESSION_TABLE, { booking_id, session_code }, ['id'], [insert.insertId]);

        if (customer && !customer.rider_id) {
            await updateRecord(
                'partner_charger_customers',
                { rider_id },
                ['customer_id'],
                [customer.customer_id]
            );
        }

        try {
            await assignPartnerSessionIds();
        } catch (sessionErr) {
            logChargeError('partnerChargingStart session id', sessionErr, {
                rider_id, charger_id, connector_id, booking_id,
            });
        }
        paymentIntentToCancel = null;
        const href = `partner_charger_booking/${booking_id}`;
        const startedHeading = 'Charging started';
        const startedDesc = `Charging has started at ${station.station_name || 'the charger'}.`;
        createNotification(startedHeading, startedDesc, 'Partner Charging Booking', 'Rider', 'Admin', '', rider_id, href);
        pushNotification(rider.fcm_token, startedHeading, startedDesc, 'RDRFCM', href);
        const source_session_id = await sessionIdForBooking(charger_id, connector_id, booking_id);
        if (source_session_id) {
            await updateRecord(
                PARTNER_SESSION_TABLE,
                { source_session_id },
                ['booking_id'],
                [booking_id]
            );
        }

        return resp.json({
            booking_id,
            charger_id,
            connector_id,
            charging_type,
            unit_price               : charging_type === 'Paid' ? charger.unit_price : null,
            station_id               : charger.station_id || null,
            overstay_charge_per_min  : Number(charger.overstay_charge_per_min) || 0,
            overstay_starts_in       : Number(charger.overstay_starts_in) || 0,
            hold_amount              : payment.holdAmount || 0,
            session_code,
            access_tag               : accessTag,
            status                   : 1,
            code                     : 200,
            message                  : ['Charging started successfully, you can track real-time speed on the app.'],
        });
    } catch (error) {
        const params = mergeParam(req);
        if (paymentIntentToCancel) {
            await cancelEnergyHold(paymentIntentToCancel).catch(() => {});
        }
        logChargeError('partnerChargingStart', error, {
            rider_id     : params?.rider_id,
            charger_id   : params?.charger_id,
            connector_id : params?.connector_id,
        });
        if (!resp.headersSent) {
            return resp.json({
                status  : 0,
                code    : 500,
                error   : true,
                message : ['Unable to start charging. Please try again.'],
            });
        }
    }
};

/** POST /stop-partner-charge */
export const partnerStopCharge = async (req, resp) => {
    try {
        const { rider_id, booking_id } = mergeParam(req);
        const { isValid, errors } = validateFields(mergeParam(req), {
            rider_id   : ['required'],
            booking_id : ['required'],
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const chargingData = await queryDB(
            `SELECT s.charger_id, s.connector_id, s.status, s.customer_data
             FROM ${PARTNER_SESSION_TABLE} s
             WHERE s.booking_id = ? AND s.rider_id = ? AND s.status IN ('S', 'O')
             LIMIT 1`,
            [booking_id, rider_id]
        );
        if (!chargingData) {
            return resp.json({ message: ['No charging activity was recorded'], status: 0, code: 422, error: true });
        }

        try {
            await assignPartnerSessionIds();
        } catch (sessionErr) {
            logChargeError('partnerStopCharge session id', sessionErr, { rider_id, booking_id });
        }

        if (chargingData.status === 'S') {
            const hardware = await callPartnerHardware(
                'stop',
                chargingData.charger_id,
                chargingData.connector_id
            );
            const stopped = stopCommandResult(hardware);
            if (!stopped.close) {
                logChargeError('partnerStopCharge', stopped.message, {
                    rider_id,
                    booking_id,
                    charger_id    : chargingData.charger_id,
                    connector_id  : chargingData.connector_id,
                    httpStatus    : hardware.httpStatus,
                    chargerStatus : hardware.status,
                    chargerError  : hardware.error || hardware.detail,
                });
                return replyHardwareFailure(resp, stopped);
            }
        }

        await updateRecord(PARTNER_SESSION_TABLE, { ended_by: 'User' }, ['booking_id'], [booking_id]);
        const frozen = await freezeEnergyOnStop(booking_id);
        const closed = await finalizePartnerSession(booking_id);
        if (closed?.closed) {
            return resp.json({
                status  : 1,
                code    : 200,
                message : ['Charging stopped successfully.'],
                data    : closed,
            });
        }

        const snapshot = parseSnapshot(frozen?.customer_data || chargingData.customer_data);
        const overstay = previewOverstay(frozen, snapshot);
        const energy = Number(frozen?.energy_amount || 0);
        return resp.json({
            status  : 1,
            code    : 200,
            message : ['Charging stopped. Overstay charges start after the free minutes if the cable stays plugged in.'],
            data    : {
                booking_id,
                status                  : 'O',
                charging_type           : snapshot.charging_type || 'Free',
                energy_amount           : energy,
                overstay_minutes        : overstay.overstay_minutes,
                overstay_amount         : overstay.overstay_amount,
                overstay_charge_per_min : Number(snapshot.overstay_charge_per_min) || 0,
                overstay_starts_in      : Number(snapshot.overstay_starts_in) || 0,
                extra_minutes           : overstay.overstay_minutes,
                extra_amount            : overstay.overstay_amount,
                subtotal                : sessionTotal(energy, overstay.overstay_amount),
            },
        });
    } catch (error) {
        const params = mergeParam(req);
        logChargeError('partnerStopCharge', error, {
            rider_id   : params?.rider_id,
            booking_id : params?.booking_id,
        });
        if (!resp.headersSent) {
            return resp.json({
                status  : 0,
                code    : 500,
                error   : true,
                message : ['Unable to stop charging. Please try again.'],
            });
        }
    }
};

/** GET /partner-charge-detail */
export const partnerChargingDetail = async (req, resp) => {
    try {
        const { rider_id, booking_id } = mergeParam(req);
        const { isValid, errors } = validateFields(mergeParam(req), {
            rider_id   : ['required'],
            booking_id : ['required'],
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        await ensurePartnerChargeSchema();
        const chargingData = await queryDB(
            `SELECT start_time, end_time, start_kwh, charger_id, connector_id, status, customer_data,
                    total_consumption, total_duration, energy_amount, overstay_minutes, overstay_amount,
                    parking_amount, subtotal, vat_amount, peak_kw, charging_finished_at,
                    captured_amount, amount_due, payment_status, hold_amount, access_tag, ended_by,
                    session_code, booking_id
             FROM ${PARTNER_SESSION_TABLE}
             WHERE booking_id = ? AND rider_id = ?
             LIMIT 1`,
            [booking_id, rider_id]
        );
        if (!chargingData) {
            return resp.json({ message: ['No charging activity was recorded'], status: 0, code: 422, error: true });
        }

        if (chargingData.status === 'F') {
            const [contentData] = await db.execute(
                `SELECT content, sub_module
                 FROM response_content
                 WHERE module_name = ? AND sub_module IN (?, ?) AND status = 1
                 ORDER BY id DESC`,
                ['partner-charger', 'Possible reasons:', 'What you can do:']
            );
            const grouped = {};
            for (const { sub_module, content } of contentData) {
                if (!grouped[sub_module]) grouped[sub_module] = { sub_module, contents: [] };
                grouped[sub_module].contents.push(content);
            }
            return resp.json({ status: 0, code: 201, message: Object.values(grouped) });
        }

        const customer_data = parseSnapshot(chargingData.customer_data);
        const meter = await latestMeterSample(chargingData.charger_id, chargingData.connector_id);
        const currentReading = parseFloat(meter?.energy || 0);
        const start_time = moment(chargingData.start_time);
        const now = moment();
        const charging_type = customer_data.charging_type || 'Free';

        let total_consumption = Math.max(0, parseFloat((currentReading - parseFloat(chargingData.start_kwh || 0)).toFixed(4)));
        let energy_amount = calculateEnergy(charging_type, customer_data.unit_price, total_consumption);
        let overstay = { overstay_minutes: 0, overstay_amount: 0 };
        let session_time = Math.max(0, now.diff(start_time, 'minutes'));

        if (chargingData.status === 'C' || chargingData.status === 'O') {
            total_consumption = Number(chargingData.total_consumption) || 0;
            energy_amount = Number(chargingData.energy_amount) || 0;
            session_time = chargingData.status === 'C'
                ? Number(chargingData.total_duration) || 0
                : session_time;
        }
        if (chargingData.status === 'C') {
            overstay = {
                overstay_minutes : Number(chargingData.overstay_minutes) || 0,
                overstay_amount  : Number(chargingData.overstay_amount) || 0,
            };
        } else if (chargingData.status === 'O') {
            overstay = previewOverstay(chargingData, customer_data);
        }

        const subtotal = chargingData.status === 'C'
            ? Number(chargingData.subtotal) || sessionTotal(energy_amount, overstay.overstay_amount)
            : sessionTotal(energy_amount, overstay.overstay_amount);

        const speedKw = parseFloat(((meter?.power || 0) / 1000).toFixed(2));
        const isFreeSession = String(charging_type || 'Free').trim().toLowerCase() !== 'paid';
        const chargerTimeCap = isFreeSession ? Number(customer_data.time_limit) || 0 : 0;
        const sessionCap = isFreeSession
            ? (chargerTimeCap > 0 ? chargerTimeCap : (Number(customer_data.free_session_minutes) || 0))
            : 0;
        const sessionKwCap = isFreeSession ? Number(customer_data.kw_limit) || 0 : 0;
        const dailyCap = isFreeSession ? Number(customer_data.free_daily_kwh) || 0 : 0;
        const hold = Number(chargingData.hold_amount) || 0;
        const summary = chargingData.status === 'C'
            ? summaryFromSession(chargingData, customer_data)
            : null;
        let kwhLeftToday = null;
        if (dailyCap > 0 && customer_data.station_id) {
            const usedToday = await kwhUsedToday(rider_id, customer_data.station_id);
            const liveExtra = chargingData.status === 'S' ? total_consumption : 0;
            kwhLeftToday = Math.max(0, parseFloat((dailyCap - usedToday - liveExtra).toFixed(3)));
        }

        return resp.json({
            status  : 1,
            code    : 200,
            message : ['Charging Data'],
            data    : {
                booking_id,
                session_code             : chargingData.session_code || '',
                session_status           : chargingData.status,
                station_id               : customer_data.station_id,
                station_name             : customer_data.station_name,
                charger_id               : chargingData.charger_id,
                connector_id             : chargingData.connector_id,
                charging_type,
                access_tag               : chargingData.access_tag || customer_data.access_tag || charging_type,
                unit_price               : customer_data.unit_price,
                reat_time_speed          : speedKw,
                peak_kw                  : Math.max(Number(chargingData.peak_kw) || 0, speedKw),
                energy_added             : total_consumption.toFixed(2),
                session_time,
                minutes_left             : sessionCap > 0 ? Math.max(0, sessionCap - session_time) : null,
                session_minute_cap       : sessionCap,
                kw_limit                 : sessionKwCap,
                kwh_left                 : sessionKwCap > 0
                    ? Math.max(0, parseFloat((sessionKwCap - total_consumption).toFixed(3)))
                    : null,
                kwh_left_today           : kwhLeftToday,
                energy_amount,
                overstay_minutes         : overstay.overstay_minutes,
                overstay_amount          : overstay.overstay_amount,
                overstay_charge_per_min  : Number(customer_data.overstay_charge_per_min) || 0,
                overstay_starts_in       : Number(customer_data.overstay_starts_in) || 0,
                parking_amount           : Number(chargingData.parking_amount) || 0,
                parking_label            : customer_data.parking_type === 'hourly'
                    ? `AED ${Number(customer_data.parking_rate || 0).toFixed(2)} / hour`
                    : (customer_data.parking_type === 'free' ? 'Free' : 'Not applicable'),
                extra_amount             : overstay.overstay_amount,
                session_cost             : subtotal.toFixed(2),
                hold_amount              : hold,
                hold_left                : Math.max(0, parseFloat((hold - subtotal).toFixed(2))),
                captured_amount          : Number(chargingData.captured_amount) || 0,
                amount_due               : Number(chargingData.amount_due) || 0,
                payment_status           : chargingData.payment_status || 'none',
                start_time               : start_time.isValid() ? start_time.format('YYYY-MM-DD HH:mm:ss') : chargingData.start_time,
                summary,
            },
        });
    } catch (error) {
        console.log('partnerChargingDetail error', error);
        tryCatchErrorHandler(req.originalUrl, error, resp);
    }
};

/** GET /partner-charge-history */
export const partnerChargingHistory = async (req, resp) => {
    try {
        const { rider_id, page_no = 1, limit = 10 } = mergeParam(req);
        const { isValid, errors } = validateFields(mergeParam(req), { rider_id: ['required'] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        await ensurePartnerChargeSchema();
        const customer = await resolvePartnerCustomer(rider_id);

        const { startDate, endDate } = getPartnerMonthRange();
        const offset = (page_no - 1) * limit;

        const used = await queryDB(
            `SELECT COUNT(*) AS used_session
             FROM ${PARTNER_SESSION_TABLE}
             WHERE rider_id = ? AND created_at BETWEEN ? AND ? AND status <> 'F'`,
            [rider_id, startDate, endDate]
        );

        const [sessions] = await db.execute(
            `SELECT SQL_CALC_FOUND_ROWS
                booking_id, charger_id, connector_id, total_consumption, total_duration,
                energy_amount, overstay_minutes, overstay_amount, subtotal,
                captured_amount, amount_due, payment_status,
                JSON_UNQUOTE(JSON_EXTRACT(customer_data, '$.charging_type')) AS charging_type,
                ${formatDateTimeInQuery(['created_at'])}
             FROM ${PARTNER_SESSION_TABLE}
             WHERE rider_id = ? AND status = 'C'
             ORDER BY id DESC
             LIMIT ${Number(limit)} OFFSET ${Number(offset)}`,
            [rider_id]
        );

        const [[{ total }]] = await db.query('SELECT FOUND_ROWS() AS total');
        const totalPage = Math.max(Math.ceil(total / limit), 1);
        const used_session = Number(used?.used_session || 0);
        const pending_session = customer
            ? Math.max(customer.monthly_session_allocation - used_session, 0)
            : 0;

        const [invoiceRows] = await db.execute(
            `SELECT invoice_id FROM ${PARTNER_INVOICE_TABLE} WHERE rider_id = ? LIMIT 1`,
            [rider_id]
        );

        return resp.json({
            status  : 1,
            code    : 200,
            message : ['Charging Data'],
            data    : {
                isInvoiceCreated : invoiceRows.length > 0 ? 1 : 0,
                is_partner_customer : customer ? 1 : 0,
                total_session    : customer?.monthly_session_allocation || 0,
                used_session,
                pending_session  : String(pending_session),
                session_list     : sessions,
                total,
                totalPage,
            },
        });
    } catch (error) {
        console.log('partnerChargingHistory error', error);
        tryCatchErrorHandler(req.originalUrl, error, resp);
    }
};

export const partnerChargeInvoices = async (req, resp) => {
    try {
        const { rider_id, page_no = 1, limit = 10 } = mergeParam(req);
        const { isValid, errors } = validateFields(mergeParam(req), { rider_id: ['required'] });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const offset = (page_no - 1) * limit;
        const listColumns = await partnerInvoiceAppListSelect(formatDateTimeInQuery);
        const [invoiceData] = await db.execute(
            `SELECT SQL_CALC_FOUND_ROWS
                ${listColumns}
             FROM ${PARTNER_INVOICE_TABLE}
             WHERE rider_id = ?
             ORDER BY id DESC
             LIMIT ${Number(limit)} OFFSET ${Number(offset)}`,
            [rider_id]
        );

        const [[{ total }]] = await db.query('SELECT FOUND_ROWS() AS total');
        const totalPage = Math.max(Math.ceil(total / limit), 1);

        return resp.json({
            status  : 1,
            code    : 200,
            message : ['Invoice Data'],
            data    : { invoice_list: invoiceData, total, totalPage },
        });
    } catch (error) {
        console.log('partnerChargeInvoices error', error);
        tryCatchErrorHandler(req.originalUrl, error, resp);
    }
};

export const partnerChargeInvoiceDetail = async (req, resp) => {
    try {
        const { rider_id, invoice_id } = mergeParam(req);
        const { isValid, errors } = validateFields(mergeParam(req), {
            rider_id   : ['required'],
            invoice_id : ['required'],
        });
        if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

        const detailColumns = await partnerInvoiceAppDetailSelect(formatDateTimeInQuery);
        const invoiceData = await queryDB(
            `SELECT ${detailColumns}
             FROM ${PARTNER_INVOICE_TABLE}
             WHERE rider_id = ? AND invoice_id = ?
             LIMIT 1`,
            [rider_id, invoice_id]
        );

        if (!invoiceData) {
            return resp.json({ message: ['No invoice was found'], status: 0, code: 422, error: true });
        }

        let sessions = [];
        const monthLabel = String(invoiceData.billing_month || '').trim();
        const parsed = moment(monthLabel, 'MMMM - YYYY', true);
        if (parsed.isValid() && invoiceData.customer_id) {
            const range = resolveBillingMonthRange(parsed.format('YYYY-MM-DD'));
            if (range) {
                sessions = await listSessionsForCustomerMonth(
                    invoiceData.customer_id,
                    range.startDate,
                    range.endDate
                );
            }
        }

        return resp.json({
            status  : 1,
            code    : 200,
            message : ['Invoice Data'],
            data    : { ...invoiceData, sessions },
        });
    } catch (error) {
        console.log('partnerChargeInvoiceDetail error', error);
        tryCatchErrorHandler(req.originalUrl, error, resp);
    }
};

/** Home widget — active partner session */
export const partnerChargingDetailForHome = async (rider_id) => {
    try {
        await ensurePartnerChargeSchema();
        const chargingData = await queryDB(
            `SELECT booking_id, start_time, start_kwh, charger_id, connector_id, customer_data,
                    status, total_consumption, energy_amount, charging_finished_at
             FROM ${PARTNER_SESSION_TABLE}
             WHERE rider_id = ? AND status IN ('S', 'O')
             ORDER BY id DESC LIMIT 1`,
            [rider_id]
        );
        if (!chargingData) return null;

        const customer_data = parseSnapshot(chargingData.customer_data);
        const meter = await latestMeterSample(chargingData.charger_id, chargingData.connector_id);
        const currentReading = parseFloat(meter?.energy || 0);
        const start_time = moment(chargingData.start_time);
        const session_time = Math.max(0, moment().diff(start_time, 'minutes'));
        const liveKwh = Math.max(0, currentReading - parseFloat(chargingData.start_kwh || 0));
        const energy = chargingData.status === 'O'
            ? Number(chargingData.energy_amount) || 0
            : calculateEnergy(customer_data.charging_type, customer_data.unit_price, liveKwh);
        const overstay = chargingData.status === 'O'
            ? previewOverstay(chargingData, customer_data)
            : { overstay_amount: 0 };

        return {
            booking_id      : chargingData.booking_id,
            charger_id      : chargingData.charger_id,
            connector_id    : chargingData.connector_id,
            session_status  : chargingData.status,
            charging_type   : customer_data.charging_type,
            reat_time_speed : parseFloat(((meter?.power || 0) / 1000).toFixed(2)) || 0,
            energy_added    : chargingData.status === 'O' ? Number(chargingData.total_consumption) || 0 : liveKwh,
            session_time,
            session_cost    : sessionTotal(energy, overstay.overstay_amount).toFixed(2),
            start_time      : start_time.isValid() ? start_time.format('YYYY-MM-DD HH:mm:ss') : chargingData.start_time,
        };
    } catch (err) {
        console.error('partnerChargingDetailForHome', err);
        return null;
    }
};