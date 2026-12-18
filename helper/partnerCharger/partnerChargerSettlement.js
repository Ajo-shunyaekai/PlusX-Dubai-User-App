import moment from 'moment-timezone';
import db from '../../config/db.js';
import { queryDB, updateRecord } from '../../dbUtils.js';
import { createNotification, pushNotification } from '../../utils.js';
import { PARTNER_SESSION_TABLE } from './partnerChargerUtils.js';
import { latestMeterSample } from './partnerChargerMeter.js';
import {
    applyVat,
    calculateEnergy,
    calculateOverstay,
    calculateParking,
    sessionTotal,
} from './partnerChargerPricing.js';
import { settlePartnerPayment } from './partnerChargerPayment.js';
import { ensurePartnerChargeSchema } from './partnerChargerSchema.js';

const OPEN_STATUSES = ['S', 'O'];

const parseSnapshot = (value) => {
    if (!value) return {};
    if (typeof value === 'string') {
        try {
            return JSON.parse(value);
        } catch {
            return {};
        }
    }
    return value;
};

const stamp = (value) => {
    if (!value) return null;
    const parsed = moment(value);
    return parsed.isValid() ? parsed.format('YYYY-MM-DD HH:mm:ss') : null;
};

export const chargerStatusTime = async (charger_id, connector_id, start_time, status) => {
    const row = await queryDB(
        `SELECT created_at
         FROM partner_charger_session_history
         WHERE charger_id = ? AND connector_id = ? AND status = ? AND created_at >= ?
         ORDER BY id ASC
         LIMIT 1`,
        [charger_id, connector_id, status, start_time]
    );
    return row?.created_at || null;
};

const loadOpenSession = async (booking_id) => queryDB(
    `SELECT s.booking_id, s.rider_id, s.charger_id, s.connector_id, s.start_time, s.start_kwh,
            s.status, s.customer_data, s.total_consumption, s.end_kwh, s.energy_amount,
            s.charging_finished_at, s.payment_method_id, s.payment_intent_id,
            s.extra_payment_intent_id, s.stripe_customer_id, s.hold_amount, s.payment_status,
            rd.fcm_token
     FROM ${PARTNER_SESSION_TABLE} s
     LEFT JOIN riders rd ON rd.rider_id = s.rider_id
     WHERE s.booking_id = ? AND s.status IN ('S', 'O')
     LIMIT 1`,
    [booking_id]
);

const consumptionFromMeter = async (session) => {
    const meter = await latestMeterSample(session.charger_id, session.connector_id);
    const endKwh = parseFloat(meter?.energy || 0);
    const used = parseFloat((endKwh - parseFloat(session.start_kwh || 0)).toFixed(4));
    return { endKwh, used: Math.max(0, used) };
};

/**
 * Charging status Finished (gateway status Finishing) while the cable is still in.
 * Freeze kWh and remember the Finished time. Do not bill yet.
 */
export const noteChargingFinished = async (booking_id) => {
    await ensurePartnerChargeSchema();
    const session = await loadOpenSession(booking_id);
    if (!session || session.charging_finished_at) return { changed: false, session };

    const finishedAt = await chargerStatusTime(
        session.charger_id,
        session.connector_id,
        session.start_time,
        'Finishing'
    );
    if (!finishedAt) return { changed: false, session };

    const snapshot = parseSnapshot(session.customer_data);
    const patch = {
        charging_finished_at : stamp(finishedAt),
        status               : 'O',
    };

    if (session.status === 'S') {
        const { endKwh, used } = await consumptionFromMeter(session);
        const energy = calculateEnergy(snapshot.charging_type, snapshot.unit_price, used);
        Object.assign(patch, {
            total_consumption : used,
            end_kwh           : endKwh,
            energy_amount     : energy,
            overstay_minutes  : 0,
            overstay_amount   : 0,
            extra_minutes     : 0,
            extra_amount      : 0,
            subtotal          : energy,
        });
    }

    await updateRecord(PARTNER_SESSION_TABLE, patch, ['booking_id'], [booking_id]);

    if (session.status === 'S' && session.fcm_token) {
        const freeMinutes = Number(snapshot.overstay_starts_in) || 0;
        const startsAt = moment(finishedAt).tz('Asia/Dubai').add(freeMinutes, 'minutes').format('h:mm A');
        const place = snapshot.station_name || 'the charger';
        const heading = 'Charging complete';
        const desc = freeMinutes > 0
            ? `Charging complete at ${place}. Please move your vehicle. Overstay charges start at ${startsAt}.`
            : `Charging complete at ${place}. Please move your vehicle.`;
        const href = `partner_charger_booking/${booking_id}`;
        createNotification(heading, desc, 'Partner Charging Booking', 'Rider', 'Admin', '', session.rider_id, href);
        pushNotification(session.fcm_token, heading, desc, 'RDRFCM', href);
    }

    return { changed: true, session: { ...session, ...patch } };
};

/** Freeze energy when the user presses stop, before the cable is unplugged. */
export const freezeEnergyOnStop = async (booking_id) => {
    await ensurePartnerChargeSchema();
    const session = await loadOpenSession(booking_id);
    if (!session) return null;

    const snapshot = parseSnapshot(session.customer_data);
    const finishedAt = session.charging_finished_at || await chargerStatusTime(
        session.charger_id,
        session.connector_id,
        session.start_time,
        'Finishing'
    );
    const { endKwh, used } = session.status === 'O' && Number(session.end_kwh) > 0
        ? { endKwh: Number(session.end_kwh), used: Number(session.total_consumption) }
        : await consumptionFromMeter(session);
    const energy = calculateEnergy(snapshot.charging_type, snapshot.unit_price, used);

    const patch = {
        status           : 'O',
        total_consumption: used,
        end_kwh          : endKwh,
        energy_amount    : energy,
        subtotal         : energy,
    };
    if (finishedAt) patch.charging_finished_at = stamp(finishedAt);

    await updateRecord(PARTNER_SESSION_TABLE, patch, ['booking_id'], [booking_id]);
    return { ...session, ...patch, customer_data: snapshot };
};

/**
 * Cable unplugged (gateway status Available). Bill energy + overstay and settle the card.
 * Returns null while the cable is still plugged in.
 */
export const finalizePartnerSession = async (booking_id) => {
    await ensurePartnerChargeSchema();
    const conn = await db.getConnection();
    try {
        await conn.beginTransaction();
        const [rows] = await conn.execute(
            `SELECT booking_id, rider_id, charger_id, connector_id, start_time, start_kwh, status,
                    customer_data, total_consumption, end_kwh, energy_amount, charging_finished_at,
                    payment_method_id, payment_intent_id, extra_payment_intent_id, stripe_customer_id,
                    hold_amount, payment_status, ended_by
             FROM ${PARTNER_SESSION_TABLE}
             WHERE booking_id = ? AND status IN (?, ?)
             LIMIT 1
             FOR UPDATE`,
            [booking_id, ...OPEN_STATUSES]
        );
        const session = rows[0];
        if (!session) {
            await conn.rollback();
            return null;
        }

        const unpluggedAt = await chargerStatusTime(
            session.charger_id,
            session.connector_id,
            session.start_time,
            'Available'
        );
        if (!unpluggedAt) {
            await conn.rollback();
            return null;
        }

        const snapshot = parseSnapshot(session.customer_data);
        let finishedAt = session.charging_finished_at || await chargerStatusTime(
            session.charger_id,
            session.connector_id,
            session.start_time,
            'Finishing'
        );

        let used = Number(session.total_consumption) || 0;
        let endKwh = Number(session.end_kwh) || 0;
        let energy = Number(session.energy_amount) || 0;
        if (session.status === 'S') {
            const meter = await latestMeterSample(session.charger_id, session.connector_id);
            endKwh = parseFloat(meter?.energy || 0);
            used = Math.max(0, parseFloat((endKwh - parseFloat(session.start_kwh || 0)).toFixed(4)));
            energy = calculateEnergy(snapshot.charging_type, snapshot.unit_price, used);
        }

        const overstay = calculateOverstay({
            finishedAt,
            unpluggedAt,
            startsInMinutes : snapshot.overstay_starts_in,
            ratePerMin      : snapshot.overstay_charge_per_min,
        });
        const pluggedMinutes = Math.max(0, moment(unpluggedAt).diff(moment(session.start_time), 'minutes'));
        const parking = calculateParking(snapshot.parking_type, snapshot.parking_rate, pluggedMinutes);
        const subtotal = sessionTotal(energy, overstay.overstay_amount, parking);
        const { vat_amount, total } = applyVat(subtotal);
        const start = moment(session.start_time);
        const chargingEnd = finishedAt ? moment(finishedAt) : moment(unpluggedAt);
        const chargingMinutes = Math.max(0, chargingEnd.diff(start, 'minutes'));

        const payment = await settlePartnerPayment({
            session  : { ...session, booking_id },
            finalAed : total,
        });

        const endedBy = session.ended_by || 'Charging Completed';
        const [updated] = await conn.execute(
            `UPDATE ${PARTNER_SESSION_TABLE}
             SET total_consumption = ?, total_duration = ?, extra_minutes = ?,
                 end_time = ?, end_kwh = ?, energy_amount = ?, extra_amount = ?, subtotal = ?,
                 charging_finished_at = ?, overstay_minutes = ?, overstay_amount = ?,
                 parking_amount = ?, vat_amount = ?, ended_by = ?,
                 captured_amount = ?, amount_due = ?, payment_status = ?,
                 extra_payment_intent_id = ?, status = 'C'
             WHERE booking_id = ? AND status IN ('S', 'O')`,
            [
                used,
                chargingMinutes,
                overstay.overstay_minutes,
                stamp(unpluggedAt),
                endKwh,
                energy,
                overstay.overstay_amount,
                subtotal,
                stamp(finishedAt),
                overstay.overstay_minutes,
                overstay.overstay_amount,
                parking,
                vat_amount,
                endedBy,
                payment.captured_amount,
                payment.amount_due,
                payment.payment_status,
                payment.extra_payment_intent_id,
                booking_id,
            ]
        );
        await conn.commit();

        if (!updated.affectedRows) return null;

        const rider = await queryDB(
            `SELECT fcm_token FROM riders WHERE rider_id = ? LIMIT 1`,
            [session.rider_id]
        );
        const href = `partner_charger_booking/${booking_id}`;
        const paid = Number(payment.captured_amount) > 0;
        const heading = paid ? 'Payment taken' : 'Charging Session Completed';
        const desc = payment.amount_due > 0
            ? `Your session total is AED ${total.toFixed(2)}. AED ${Number(payment.amount_due).toFixed(2)} is still due.`
            : paid
                ? `Payment taken. Your charging session is complete. Total AED ${total.toFixed(2)}.`
                : `Your charging session is complete. Total AED ${total.toFixed(2)}.`;
        createNotification(heading, desc, 'Partner Charging Booking', 'Rider', 'Admin', '', session.rider_id, href);
        pushNotification(rider?.fcm_token, heading, desc, 'RDRFCM', href);

        return {
            closed : true,
            booking_id,
            total_consumption : used,
            total_duration    : chargingMinutes,
            charging_type     : snapshot.charging_type || 'Free',
            energy_amount     : energy,
            overstay_minutes  : overstay.overstay_minutes,
            overstay_amount   : overstay.overstay_amount,
            extra_minutes     : overstay.overstay_minutes,
            extra_amount      : overstay.overstay_amount,
            subtotal,
            captured_amount   : payment.captured_amount,
            amount_due        : payment.amount_due,
            payment_status    : payment.payment_status,
        };
    } catch (err) {
        await conn.rollback();
        throw err;
    } finally {
        conn.release();
    }
};

/**
 * Charger went offline. Bill only the energy already delivered. No overstay.
 */
export const closeOfflineSession = async (booking_id) => {
    await ensurePartnerChargeSchema();
    const session = await loadOpenSession(booking_id);
    if (!session) return null;

    const snapshot = parseSnapshot(session.customer_data);
    const meter = await latestMeterSample(session.charger_id, session.connector_id);
    let endKwh = Number(session.end_kwh) || Number(session.start_kwh) || 0;
    let used = Number(session.total_consumption) || 0;
    if (meter?.energy != null && meter.energy !== '') {
        endKwh = parseFloat(meter.energy || 0);
        used = Math.max(used, Math.max(0, parseFloat((endKwh - parseFloat(session.start_kwh || 0)).toFixed(4))));
    }
    const energy = calculateEnergy(snapshot.charging_type, snapshot.unit_price, used);
    const subtotal = sessionTotal(energy, 0, 0);
    const { vat_amount, total } = applyVat(subtotal);
    const now = moment().tz('Asia/Dubai').format('YYYY-MM-DD HH:mm:ss');
    const minutes = Math.max(0, moment(now).diff(moment(session.start_time), 'minutes'));

    const payment = await settlePartnerPayment({
        session  : { ...session, booking_id },
        finalAed : total,
    });

    await updateRecord(PARTNER_SESSION_TABLE, {
        status               : 'C',
        total_consumption    : used,
        total_duration       : minutes,
        end_time             : now,
        end_kwh              : endKwh,
        energy_amount        : energy,
        extra_amount         : 0,
        overstay_minutes     : 0,
        overstay_amount      : 0,
        parking_amount       : 0,
        subtotal,
        vat_amount,
        ended_by             : 'Offline',
        charging_finished_at : session.charging_finished_at || now,
        captured_amount      : payment.captured_amount,
        amount_due           : payment.amount_due,
        payment_status       : payment.payment_status,
        extra_payment_intent_id : payment.extra_payment_intent_id,
    }, ['booking_id'], [booking_id]);

    const href = `partner_charger_booking/${booking_id}`;
    const heading = 'Charger offline';
    const desc = `The charger went offline. You are billed only for ${used.toFixed(2)} kWh already delivered. Total AED ${total.toFixed(2)}.`;
    createNotification(heading, desc, 'Partner Charging Booking', 'Rider', 'Admin', '', session.rider_id, href);
    pushNotification(session.fcm_token, heading, desc, 'RDRFCM', href);
    return { closed: true, booking_id, ended_by: 'Offline' };
};

/** Preview overstay for an open session. This does not save or charge. */
export const previewOverstay = (session, snapshot) => {
    if (!session?.charging_finished_at) return { overstay_minutes: 0, overstay_amount: 0 };
    return calculateOverstay({
        finishedAt      : session.charging_finished_at,
        unpluggedAt     : moment().format('YYYY-MM-DD HH:mm:ss'),
        startsInMinutes : snapshot.overstay_starts_in,
        ratePerMin      : snapshot.overstay_charge_per_min,
    });
};
