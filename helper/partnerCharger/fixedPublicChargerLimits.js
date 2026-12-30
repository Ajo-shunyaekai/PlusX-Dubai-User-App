import axios from 'axios';
import moment from 'moment-timezone';
import db from '../../config/db.js';
import { queryDB, updateRecord } from '../../dbUtils.js';
import { createNotification, pushNotification } from '../../utils.js';
import { PARTNER_SESSION_TABLE, getPartnerMonthRange } from './partnerChargerUtils.js';
import { latestMeterSample } from './partnerChargerMeter.js';
import { calculateEnergy } from './partnerChargerPricing.js';
import { kwhUsedToday } from './fixedPublicCharger.js';
import { calculateOverstay } from './partnerChargerPricing.js';
import { closeOfflineSession, freezeEnergyOnStop } from './partnerChargerSettlement.js';
import { ensurePartnerChargeSchema } from './partnerChargerSchema.js';

const DUBAI = 'Asia/Dubai';
const OFFLINE_AFTER_MINUTES = 5;

const parseSnapshot = (value) => {
    if (!value) return {};
    if (typeof value === 'string') {
        try { return JSON.parse(value); } catch { return {}; }
    }
    return value;
};

const stopHardware = async (charger_id, connector_id) => {
    const base = String(process.env.PARTNER_CHARGE_API_BASE_URL || '').trim().replace(/\/$/, '');
    const apiKey = String(process.env.PARTNER_CHARGE_API_KEY || '').trim();
    if (!base || !apiKey) return;
    const url = `${base}/stop/${encodeURIComponent(charger_id)}/${encodeURIComponent(connector_id)}`;
    try {
        await axios.post(url, undefined, {
            headers: { 'X-API-Key': apiKey },
            timeout: 15000,
            validateStatus: () => true,
        });
    } catch {
        /* Offline chargers often reject the stop. Billing still closes. */
    }
};

const notify = (session, heading, desc) => {
    const href = `partner_charger_booking/${session.booking_id}`;
    createNotification(heading, desc, 'Partner Charging Booking', 'Rider', 'Admin', '', session.rider_id, href);
    pushNotification(session.fcm_token, heading, desc, 'RDRFCM', href);
};

/**
 * Stops a running session when a free limit, allocation, or the card hold is reached,
 * and closes it immediately when the charger stops reporting.
 */
export const enforceFixedSessionLimits = async (booking_id) => {
    await ensurePartnerChargeSchema();
    const session = await queryDB(
        `SELECT s.booking_id, s.rider_id, s.charger_id, s.connector_id, s.start_time, s.start_kwh,
                s.status, s.customer_data, s.total_consumption, s.hold_amount, s.peak_kw,
                s.limit_notified, s.overstay_notified, s.charging_finished_at, s.ended_by,
                rd.fcm_token
         FROM ${PARTNER_SESSION_TABLE} s
         LEFT JOIN riders rd ON rd.rider_id = s.rider_id
         WHERE s.booking_id = ? AND s.status IN ('S', 'O')
         LIMIT 1`,
        [booking_id]
    );
    if (!session) return { changed: false };

    const snapshot = parseSnapshot(session.customer_data);
    const meter = await latestMeterSample(session.charger_id, session.connector_id);
    const sampleAge = meter?.created_at ? moment().diff(moment(meter.created_at), 'minutes') : OFFLINE_AFTER_MINUTES;
    const startedAgo = moment().diff(moment(session.start_time), 'minutes');

    if (session.status === 'S' && startedAgo >= OFFLINE_AFTER_MINUTES && sampleAge >= OFFLINE_AFTER_MINUTES) {
        await stopHardware(session.charger_id, session.connector_id);
        await closeOfflineSession(booking_id);
        return { changed: true, ended_by: 'Offline' };
    }

    if (session.status === 'O' && !Number(session.overstay_notified)) {
        const overstay = calculateOverstay({
            finishedAt      : session.charging_finished_at,
            unpluggedAt     : moment().format('YYYY-MM-DD HH:mm:ss'),
            startsInMinutes : snapshot.overstay_starts_in,
            ratePerMin      : snapshot.overstay_charge_per_min,
        });
        if (overstay.overstay_minutes > 0) {
            notify(
                session,
                'Overstay started',
                `Overstay charges have started at AED ${Number(snapshot.overstay_charge_per_min) || 0} per minute. Please move your vehicle.`
            );
            await updateRecord(PARTNER_SESSION_TABLE, { overstay_notified: 1 }, ['booking_id'], [booking_id]);
        }
        return { changed: false };
    }

    if (session.status !== 'S' || meter?.energy == null) return { changed: false };

    const used = Math.max(0, parseFloat((parseFloat(meter.energy) - parseFloat(session.start_kwh || 0)).toFixed(4)));
    const minutes = Math.max(0, moment().diff(moment(session.start_time), 'seconds') / 60);
    const speedKw = parseFloat(((Number(meter.power) || 0) / 1000).toFixed(3));
    if (speedKw > Number(session.peak_kw || 0)) {
        await updateRecord(PARTNER_SESSION_TABLE, { peak_kw: speedKw }, ['booking_id'], [booking_id]);
    }

    const energy = calculateEnergy(snapshot.charging_type, snapshot.unit_price, used);
    const isFreeSession = String(snapshot.charging_type || 'Free').trim().toLowerCase() !== 'paid';
    let chargerTimeCap = isFreeSession ? Number(snapshot.time_limit) || 0 : 0;
    let sessionKwCap = isFreeSession ? Number(snapshot.kw_limit) || 0 : 0;
    if (isFreeSession && (chargerTimeCap <= 0 || sessionKwCap <= 0)) {
        const charger = await queryDB(
            `SELECT charging_type, time_limit, kw_limit
             FROM partner_chargers
             WHERE charger_id = ? AND status = 1
             LIMIT 1`,
            [session.charger_id]
        );
        if (String(charger?.charging_type || 'Free').trim().toLowerCase() !== 'paid') {
            if (chargerTimeCap <= 0) chargerTimeCap = Number(charger?.time_limit) || 0;
            if (sessionKwCap <= 0) sessionKwCap = Number(charger?.kw_limit) || 0;
        }
    }
    const sessionCap = isFreeSession
        ? (chargerTimeCap > 0 ? chargerTimeCap : (Number(snapshot.free_session_minutes) || 0))
        : 0;
    const dailyCap = isFreeSession ? Number(snapshot.free_daily_kwh) || 0 : 0;
    const isAllocatedMemberSession = snapshot.access_tag === 'Community'
        || String(snapshot.network_type || '') === 'community'
        || String(snapshot.charging_mode || '').toLowerCase() === 'manual';
    const minuteCap = isAllocatedMemberSession ? Number(snapshot.allocated_time_minutes) || 0 : 0;
    const kwhCap = isAllocatedMemberSession ? Number(snapshot.kwh_allocation_per_month) || 0 : 0;
    let monthKwh = used;
    let monthMinutes = minutes;
    if ((kwhCap > 0 || minuteCap > 0) && snapshot.customer_id) {
        const { startDate, endDate } = getPartnerMonthRange();
        const month = await queryDB(
            `SELECT COALESCE(SUM(s.total_consumption), 0) AS used_kwh,
                    COALESCE(SUM(CASE WHEN s.status = 'C' THEN s.total_duration ELSE 0 END), 0) AS used_minutes
             FROM ${PARTNER_SESSION_TABLE} s
             INNER JOIN partner_chargers pc ON pc.charger_id = s.charger_id
             LEFT JOIN partner_charging_stations ps ON ps.station_id = pc.station_id
             WHERE s.rider_id = ? AND s.created_at BETWEEN ? AND ? AND s.status <> 'F'
               AND (
                    s.access_tag = 'Community'
                    OR pc.charging_mode = 'manual'
                    OR ps.network_type = 'community'
               )`,
            [session.rider_id, startDate, endDate]
        );
        monthKwh = Number(month?.used_kwh || 0) + used;
        monthMinutes = Number(month?.used_minutes || 0) + minutes;
    }
    let todayKwh = used;
    if (dailyCap > 0 && snapshot.station_id) {
        const stored = await kwhUsedToday(session.rider_id, snapshot.station_id);
        todayKwh = stored + used;
    }

    const nearLimit = (sessionCap > 0 && minutes >= sessionCap * 0.8 && minutes < sessionCap)
        || (sessionKwCap > 0 && used >= sessionKwCap * 0.8 && used < sessionKwCap)
        || (dailyCap > 0 && todayKwh >= dailyCap * 0.8 && todayKwh < dailyCap);
    if (nearLimit && !Number(session.limit_notified)) {
        notify(session, 'Free limit nearly reached', 'Your free charging limit is nearly reached. Charging will stop when the limit is used.');
        await updateRecord(PARTNER_SESSION_TABLE, { limit_notified: 1 }, ['booking_id'], [booking_id]);
    }

    let endedBy = '';
    if (sessionCap > 0 && minutes >= sessionCap) endedBy = 'Limit reached';
    else if (sessionKwCap > 0 && used >= sessionKwCap) endedBy = 'Limit reached';
    else if (dailyCap > 0 && todayKwh >= dailyCap) endedBy = 'Limit reached';
    else if (minuteCap > 0 && monthMinutes >= minuteCap) endedBy = 'Allocation reached';
    else if (kwhCap > 0 && monthKwh >= kwhCap) endedBy = 'Allocation reached';
    else if (Number(session.hold_amount) > 0 && energy >= Number(session.hold_amount)) endedBy = 'Hold reached';

    if (!endedBy) return { changed: false };

    await stopHardware(session.charger_id, session.connector_id);
    await updateRecord(PARTNER_SESSION_TABLE, { ended_by: endedBy }, ['booking_id'], [booking_id]);
    await freezeEnergyOnStop(booking_id);
    return { changed: true, ended_by: endedBy };
};

export const listOpenPartnerBookings = async () => {
    const [rows] = await db.execute(
        `SELECT booking_id FROM ${PARTNER_SESSION_TABLE} WHERE status IN ('S', 'O')`
    );
    return rows;
};
