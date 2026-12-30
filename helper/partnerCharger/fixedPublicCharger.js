import axios from 'axios';
import moment from 'moment-timezone';
import db from '../../config/db.js';
import { queryDB } from '../../dbUtils.js';
import { getMultipleRoute } from '../../utils.js';
import { ensurePartnerChargeSchema } from './partnerChargerSchema.js';
import {
    ENERGY_HOLD_AED,
    PROXIMITY_MAX_MINUTES,
    VAT_RATE,
    applyVat,
    calculateEnergy,
    calculateParking,
    cardRuleForCharger,
    sessionTotal,
} from './partnerChargerPricing.js';
import { getPartnerMonthRange, PARTNER_SESSION_TABLE } from './partnerChargerUtils.js';

const DUBAI = 'Asia/Dubai';
const PROXIMITY_FALLBACK_KM = 12;

const haversineSql = (latitudeColumn, longitudeColumn) => (
    `(6367 * ACOS(COS(RADIANS(?)) * COS(RADIANS(${latitudeColumn})) * COS(RADIANS(${longitudeColumn}) - RADIANS(?)) + SIN(RADIANS(?)) * SIN(RADIANS(${latitudeColumn}))))`
);

const DAY_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const toPublicClock = (value) => {
    if (!value || typeof value !== 'string') return '';
    const [hour, minute, second = '00'] = value.trim().split(':');
    if (hour == null || minute == null || hour === '' || minute === '') return '';
    return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:${String(second).padStart(2, '0')}`;
};

export const hoursForApp = (operatingHours) => {
    const alwaysOpen = { always_open: 1, open_days: '', open_timing: '', hours_label: 'Open 24 hours' };
    if (operatingHours == null || operatingHours === '') return alwaysOpen;

    let parsed = operatingHours;
    if (typeof operatingHours === 'string') {
        try { parsed = JSON.parse(operatingHours); } catch { return alwaysOpen; }
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.schedule) return alwaysOpen;
    if (parsed.always_open === true || parsed.always_open === 1 || parsed.always_open === '1') return alwaysOpen;

    const days = [];
    const timings = [];
    for (const key of DAY_ORDER) {
        const day = parsed.schedule[key];
        if (!day) continue;
        days.push(key.charAt(0).toUpperCase() + key.slice(1));
        const closed = day.closed === true || day.closed === 1 || day.closed === '1';
        const open = toPublicClock(day.open);
        const close = toPublicClock(day.close);
        timings.push(!closed && open && close ? `${open}-${close}` : 'Closed');
    }
    if (!days.length) return alwaysOpen;
    return {
        always_open : 0,
        open_days   : days.join(', '),
        open_timing : timings.join(', '),
        hours_label : timings.join(', '),
    };
};

export const splitAmenities = (value) => String(value || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean);

export const isCommunityStation = (station) => String(station?.network_type || 'public') === 'community';

export const isMemberOnlyCharger = (station, charger) => (
    isCommunityStation(station) || String(charger?.charging_mode || '').toLowerCase() === 'manual'
);

export const priceTag = (chargingType) => (
    String(chargingType || 'Free').trim() === 'Paid' ? 'Paid' : 'Free'
);

export const accessTagFor = (station, charger) => {
    if (isMemberOnlyCharger(station, charger)) return 'Community';
    return priceTag(charger?.charging_type);
};

export const parkingLabel = (parkingType, parkingRate) => {
    const type = String(parkingType || 'none').toLowerCase();
    if (type === 'free') return 'Free';
    if (type === 'hourly' && Number(parkingRate) > 0) return `AED ${Number(parkingRate).toFixed(2)} / hour`;
    return 'Not applicable';
};

export const showsOnPublicList = (station) => Number(station?.show_on_public_list) === 1;

const chargerKind = (value) => {
    const kind = String(value || '').trim().toUpperCase();
    return kind === 'DC' ? 'DC' : (kind === 'AC' ? 'AC' : '');
};

const money2 = (value) => parseFloat((Number(value) || 0).toFixed(2));

export const whatYouPayFromChargers = (chargers) => {
    const byKind = { AC: [], DC: [] };
    for (const row of chargers || []) {
        const kind = chargerKind(row.charger_type);
        if (kind) byKind[kind].push(row);
    }
    return ['AC', 'DC'].filter((kind) => byKind[kind].length).map((kind) => {
        const paidPrices = byKind[kind]
            .filter((row) => priceTag(row.charging_type) === 'Paid')
            .map((row) => Number(row.unit_price))
            .filter((value) => Number.isFinite(value));
        const paid = paidPrices.length > 0;
        const price = paid ? Math.max(...paidPrices) : 0;
        return {
            charger_type   : kind,
            label          : `${kind} Charging`,
            charging_type  : paid ? 'Paid' : 'Free',
            price_per_kwh  : paid ? money2(price) : 0,
            price_label    : paid ? `AED ${money2(price).toFixed(2)} / kWh` : 'Free',
        };
    });
};

export const overstayFromChargers = (chargers) => {
    let rate = 0;
    let startsIn = 0;
    for (const row of chargers || []) {
        const nextRate = Number(row.overstay_charge_per_min) || 0;
        if (nextRate > rate) {
            rate = nextRate;
            startsIn = Number(row.overstay_starts_in) || 0;
        }
    }
    const grace = startsIn > 0 ? ` after ${startsIn} min grace` : '';
    return {
        overstay_charge_per_min : money2(rate),
        overstay_starts_in      : startsIn,
        overstay_label          : rate > 0 ? `AED ${money2(rate).toFixed(2)} / min${grace}` : 'Not applicable',
    };
};

const chargerDisplayLabel = (row) => {
    const power = Number(row.rated_power_kw) || 0;
    const kind = chargerKind(row.charger_type) || String(row.charger_type || '').trim();
    const connector = String(row.connector_type || '').trim();
    return [row.charger_id, `${power} kW ${kind}`.trim(), connector].filter(Boolean).join(' · ');
};

export const locationMissing = (latitude, longitude) => {
    const lat = Number(latitude);
    const lng = Number(longitude);
    return !Number.isFinite(lat) || !Number.isFinite(lng);
};

const straightLineKm = (lat1, lng1, lat2, lng2) => {
    const toRad = (deg) => (deg * Math.PI) / 180;
    const dLat = toRad(lat2 - lat1);
    const dLng = toRad(lng2 - lng1);
    const a = Math.sin(dLat / 2) ** 2
        + Math.cos(toRad(lat1)) * Math.cos(toRad(lat2)) * Math.sin(dLng / 2) ** 2;
    return 6367 * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
};

export const drivingMinutes = async (latitude, longitude, station) => {
    const apiKey = process.env.Google_map_key;
    if (!apiKey) return null;
    const url = `https://maps.googleapis.com/maps/api/distancematrix/json?origins=${latitude},${longitude}&destinations=${station.latitude},${station.longitude}&mode=driving&key=${apiKey}`;
    try {
        const res = await axios.get(url, { timeout: 8000 });
        const element = res.data?.rows?.[0]?.elements?.[0];
        if (element?.status !== 'OK' || !element.duration?.value) return null;
        return element.duration.value / 60;
    } catch {
        return null;
    }
};

export const withinProximity = async (latitude, longitude, station) => {
    const minutes = await drivingMinutes(latitude, longitude, station);
    if (minutes != null) {
        return { near: minutes <= PROXIMITY_MAX_MINUTES, minutes: Math.round(minutes) };
    }
    const km = straightLineKm(Number(latitude), Number(longitude), Number(station.latitude), Number(station.longitude));
    return { near: km <= PROXIMITY_FALLBACK_KM, minutes: null, distance_km: Number(km.toFixed(1)) };
};

const stationIsOn = (station) => (
    station
    && Number(station.status) === 1
    && String(station.station_status || 'Active') === 'Active'
    && Number(station.app_enabled ?? 1) === 1
);

export const loadRiderMembers = async (rider_id) => {
    const [rows] = await db.execute(
        `SELECT pcc.customer_id, pcc.station_id, pcc.monthly_session_allocation,
                pcc.allocated_time_minutes, pcc.kwh_allocation_per_month, pcc.allocation_valid_until,
                pcc.customer_name, pcc.email
         FROM partner_charger_customers pcc
         INNER JOIN riders r ON r.rider_id = ?
         WHERE pcc.status = 1
           AND (pcc.rider_id = ? OR (pcc.rider_id IS NULL AND pcc.mobile_number = r.rider_mobile))`,
        [rider_id, rider_id]
    );
    return rows;
};

const usageByStation = async (rider_id, startDate, endDate) => {
    const [rows] = await db.execute(
        `SELECT pc.station_id,
                COUNT(*) AS used_sessions,
                COALESCE(SUM(s.total_consumption), 0) AS used_kwh,
                COALESCE(SUM(CASE WHEN s.status = 'C' THEN s.total_duration ELSE 0 END), 0) AS used_minutes
         FROM ${PARTNER_SESSION_TABLE} s
         INNER JOIN partner_chargers pc ON pc.charger_id = s.charger_id
         LEFT JOIN partner_charging_stations ps ON ps.station_id = pc.station_id
         WHERE s.rider_id = ? AND s.created_at BETWEEN ? AND ? AND s.status <> 'F'
           AND (
                s.access_tag = 'Community'
                OR pc.charging_mode = 'manual'
                OR ps.network_type = 'community'
           )
         GROUP BY pc.station_id`,
        [rider_id, startDate, endDate]
    );
    return new Map(rows.map((row) => [String(row.station_id), row]));
};

export const kwhUsedToday = async (rider_id, station_id) => {
    const start = moment().tz(DUBAI).startOf('day').format('YYYY-MM-DD HH:mm:ss');
    const end = moment().tz(DUBAI).endOf('day').format('YYYY-MM-DD HH:mm:ss');
    const row = await queryDB(
        `SELECT COALESCE(SUM(s.total_consumption), 0) AS used_kwh
         FROM ${PARTNER_SESSION_TABLE} s
         INNER JOIN partner_chargers pc ON pc.charger_id = s.charger_id
         WHERE s.rider_id = ? AND pc.station_id = ?
           AND s.start_time BETWEEN ? AND ? AND s.status IN ('C', 'S', 'O')`,
        [rider_id, station_id, start, end]
    );
    return Number(row?.used_kwh || 0);
};

const allocationState = (member, usage) => {
    if (!member) return { exhausted: false, expired: false };
    const today = moment().tz(DUBAI).format('YYYY-MM-DD');
    const validUntil = member.allocation_valid_until
        ? moment(member.allocation_valid_until).format('YYYY-MM-DD')
        : null;
    const expired = Boolean(validUntil && validUntil < today);
    const usedSessions = Number(usage?.used_sessions || 0);
    const usedKwh = Number(usage?.used_kwh || 0);
    const usedMinutes = Number(usage?.used_minutes || 0);
    const sessionCap = Number(member.monthly_session_allocation) || 0;
    const kwhCap = Number(member.kwh_allocation_per_month) || 0;
    const minuteCap = Number(member.allocated_time_minutes) || 0;
    const exhausted = (sessionCap > 0 && usedSessions >= sessionCap)
        || (kwhCap > 0 && usedKwh >= kwhCap)
        || (minuteCap > 0 && usedMinutes >= minuteCap);
    return {
        expired,
        exhausted,
        sessions_total : sessionCap,
        sessions_used  : usedSessions,
        sessions_left  : sessionCap > 0 ? Math.max(0, sessionCap - usedSessions) : null,
        minutes_total  : minuteCap,
        minutes_used   : usedMinutes,
        minutes_left   : minuteCap > 0 ? Math.max(0, minuteCap - usedMinutes) : null,
        kwh_total      : kwhCap,
        kwh_used       : usedKwh,
        kwh_left       : kwhCap > 0 ? Math.max(0, parseFloat((kwhCap - usedKwh).toFixed(3))) : null,
        valid_until    : validUntil,
    };
};

const listCaption = (state) => {
    if (state.sessions_total > 0) return `${state.sessions_left} of ${state.sessions_total} sessions left`;
    if (state.minutes_total > 0) return `${state.minutes_left} of ${state.minutes_total} min left`;
    if (state.kwh_total > 0) return `${state.kwh_left} of ${state.kwh_total} kWh left`;
    return '';
};

const loadStations = async (latitude, longitude, search) => {
    let sql = `
        SELECT
            ps.station_id, ps.station_name, ps.address, ps.latitude, ps.longitude,
            ps.operating_hours, ps.station_status, ps.status, ps.description, ps.amenities,
            ps.operator_name, ps.parking_type, ps.parking_rate, ps.network_type,
            ps.free_session_minutes, ps.free_daily_kwh, ps.app_enabled, ps.show_on_public_list,
            ps.cover_image, ps.available_for,
            COALESCE(SUM(pc.connector_count), 0) AS charging_point,
            GROUP_CONCAT(DISTINCT pc.connector_type ORDER BY pc.connector_type SEPARATOR ', ') AS charger_type,
            GROUP_CONCAT(DISTINCT pc.charger_type ORDER BY pc.charger_type SEPARATOR ', ') AS ac_dc_type,
            GROUP_CONCAT(DISTINCT CONCAT(pc.rated_power_kw, ' kW ', pc.charger_type) ORDER BY pc.rated_power_kw SEPARATOR ', ') AS power_label,
            MAX(CASE WHEN pc.charging_type = 'Paid' THEN pc.unit_price END) AS paid_price,
            MAX(pc.overstay_charge_per_min) AS overstay_charge_per_min,
            MAX(CASE WHEN pc.charging_mode = 'manual' THEN 1 ELSE 0 END) AS has_member_charger,
            ${haversineSql('ps.latitude', 'ps.longitude')} AS distance
        FROM partner_charging_stations ps
        LEFT JOIN partner_chargers pc ON pc.station_id = ps.station_id AND pc.status = 1
        WHERE ps.status = 1
          AND ps.latitude IS NOT NULL
          AND ps.longitude IS NOT NULL
          AND (ps.app_enabled IS NULL OR ps.app_enabled = 1)
          AND ps.station_status = 'Active'`;
    const params = [latitude, longitude, latitude];
    if (search) {
        sql += ' AND ps.station_name LIKE ?';
        params.push(`%${search}%`);
    }
    sql += `
        GROUP BY ps.station_id, ps.station_name, ps.address, ps.latitude, ps.longitude,
                 ps.operating_hours, ps.station_status, ps.status, ps.description, ps.amenities,
                 ps.operator_name, ps.parking_type, ps.parking_rate, ps.network_type,
                 ps.free_session_minutes, ps.free_daily_kwh, ps.app_enabled, ps.show_on_public_list,
                 ps.cover_image, ps.available_for
        ORDER BY distance ASC`;
    const [rows] = await db.execute(sql, params);
    return rows;
};

const mapListRow = (row, memberState) => {
    const hours = hoursForApp(row.operating_hours);
    const paid = row.paid_price != null;
    const community = isCommunityStation(row) || Number(row.has_member_charger) === 1;
    return {
        station_id        : row.station_id,
        station_name      : row.station_name,
        address           : row.address || '',
        latitude          : row.latitude,
        longitude         : row.longitude,
        distance          : row.distance,
        network_type      : community ? 'community' : 'public',
        network_label     : isCommunityStation(row) ? 'Community chargers' : (Number(row.has_member_charger) === 1 ? 'Closed network' : 'Public'),
        price_tag         : paid ? 'Paid' : 'Free',
        access_tag        : community ? 'Community' : (paid ? 'Paid' : 'Free'),
        price_per_kwh     : paid ? Number(row.paid_price) : 0,
        charger_type      : row.charger_type || '',
        power_label       : row.power_label || '',
        charging_point    : Number(row.charging_point) || 0,
        hours_label       : hours.hours_label,
        allocation_label  : memberState ? listCaption(memberState) : '',
        sessions_left     : memberState?.sessions_left ?? null,
        sessions_total    : memberState?.sessions_total ?? null,
        minutes_left      : memberState?.minutes_left ?? null,
        free_session_minutes : Number(row.free_session_minutes) || 0,
        free_daily_kwh    : Number(row.free_daily_kwh) || 0,
        start_disabled    : community && memberState && (memberState.exhausted || memberState.expired) ? 1 : 0,
    };
};

export const fixedChargerList = async ({ rider_id, latitude, longitude, search_text, filter }) => {
    await ensurePartnerChargeSchema();
    const search = search_text && String(search_text).trim() !== '' ? String(search_text).trim() : '';
    const selected = String(filter || 'all').trim().toLowerCase();
    const stations = await loadStations(latitude, longitude, search);
    const members = await loadRiderMembers(rider_id);
    const memberByStation = new Map(members.map((row) => [String(row.station_id), row]));
    const { startDate, endDate } = getPartnerMonthRange();
    const usage = await usageByStation(rider_id, startDate, endDate);

    const allocated = [];
    const nearby = [];
    for (const row of stations) {
        const stationId = String(row.station_id);
        const member = memberByStation.get(stationId);
        // Assigned stations always belong in allocated, including public stations
        // that were linked to this rider from the admin customer screen.
        if (member) {
            allocated.push(mapListRow(row, allocationState(member, usage.get(stationId))));
            continue;
        }
        if (!showsOnPublicList(row)) continue;
        if (isCommunityStation(row)) continue;
        nearby.push(mapListRow(row, null));
    }

    const matchTag = (item) => {
        if (selected === 'free') return item.price_tag === 'Free';
        if (selected === 'paid') return item.price_tag === 'Paid';
        return true;
    };

    const origin = `${latitude}, ${longitude}`;
    let allocatedOut = allocated.filter(matchTag);
    let nearbyOut = nearby.filter(matchTag);
    if (selected === 'allocated') nearbyOut = [];
    if (selected === 'free' || selected === 'paid') {
        allocatedOut = allocatedOut.filter(matchTag);
    }
    allocatedOut = await getMultipleRoute(origin, allocatedOut);
    nearbyOut = await getMultipleRoute(origin, nearbyOut);

    return {
        allocated_locations : allocatedOut,
        // TEMP: empty for frontend testing. Restore the line below afterwards.
        // nearby_stations     : nearbyOut,
        nearby_stations     : [],
    };
};

const mapPartnerPublicListRow = (row) => {
    const hours = hoursForApp(row.operating_hours);
    const paid = row.paid_price != null;
    return {
        station_id     : row.station_id,
        station_name   : row.station_name,
        station_image  : row.cover_image || '',
        latitude       : row.latitude,
        longitude      : row.longitude,
        charging_for   : row.available_for || 'EV',
        charger_type   : row.ac_dc_type || row.charger_type || '',
        charging_point : Number(row.charging_point) || 0,
        price          : paid ? 'Paid' : 'Free',
        status         : 1,
        always_open    : hours.always_open,
        open_days      : hours.open_days,
        open_timing    : hours.open_timing,
        distance       : row.distance,
        address        : row.address || '',
        description    : row.description || '',
        station_source : 'partner',
    };
};

export const loadPartnerPublicListStations = async ({
    latitude, longitude, search = '', sortDesc = false,
}) => {
    await ensurePartnerChargeSchema();
    const rows = await loadStations(latitude, longitude, search);
    const visible = rows.filter(showsOnPublicList).map(mapPartnerPublicListRow);
    if (sortDesc) visible.sort((a, b) => Number(b.distance) - Number(a.distance));
    return visible;
};

const chargesForStation = (station, chargers) => {
    const paid = chargers.some((row) => priceTag(row.charging_type) === 'Paid');
    const overstay = Math.max(0, ...chargers.map((row) => Number(row.overstay_charge_per_min) || 0));
    return cardRuleForCharger(
        paid ? 'Paid' : 'Free',
        overstay,
        station.parking_type,
        station.parking_rate
    );
};

export const fixedChargerDetail = async ({ rider_id, station_id, latitude, longitude }) => {
    await ensurePartnerChargeSchema();
    const station = await queryDB(
        `SELECT station_id, station_name, address, latitude, longitude, operating_hours, station_status,
                status, description, amenities, operator_name, parking_type, parking_rate, network_type,
                free_session_minutes, free_daily_kwh, app_enabled, show_on_public_list, cover_image
         FROM partner_charging_stations
         WHERE station_id = ? AND status = 1
         LIMIT 1`,
        [station_id]
    );
    if (!station) return null;

    const [chargers] = await db.execute(
        `SELECT charger_id, rated_power_kw, charger_type, connector_type, connector_count,
                charging_type, unit_price, charger_status, charging_mode,
                time_limit, kw_limit,
                overstay_charge_per_min, overstay_starts_in
         FROM partner_chargers
         WHERE station_id = ? AND status = 1
         ORDER BY charger_id`,
        [station_id]
    );
    const ids = chargers.map((row) => row.charger_id);
    let busy = new Map();
    if (ids.length) {
        const [busyRows] = await db.execute(
            `SELECT charger_id, COUNT(*) AS occupied
             FROM ${PARTNER_SESSION_TABLE}
             WHERE status IN ('S', 'O') AND charger_id IN (${ids.map(() => '?').join(',')})
             GROUP BY charger_id`,
            ids
        );
        busy = new Map(busyRows.map((row) => [row.charger_id, Number(row.occupied) || 0]));
    }

    const members = await loadRiderMembers(rider_id);
    const member = members.find((row) => String(row.station_id) === String(station_id)) || null;
    const { startDate, endDate } = getPartnerMonthRange();
    const usage = await usageByStation(rider_id, startDate, endDate);
    const allocation = allocationState(member, usage.get(String(station_id)));
    const todayKwh = await kwhUsedToday(rider_id, station_id);
    const dailyCap = Number(station.free_daily_kwh) || 0;
    const sessionCap = Number(station.free_session_minutes) || 0;
    const paidPrice = chargers
        .filter((row) => priceTag(row.charging_type) === 'Paid')
        .map((row) => Number(row.unit_price))
        .filter((value) => Number.isFinite(value));
    const price = paidPrice.length ? Math.max(...paidPrice) : null;
    const whatYouPay = whatYouPayFromChargers(chargers);
    const overstayInfo = overstayFromChargers(chargers);
    const overstay = overstayInfo.overstay_charge_per_min;
    const overstayStarts = overstayInfo.overstay_starts_in;
    const rule = chargesForStation(station, chargers);
    const hours = hoursForApp(station.operating_hours);
    const community = isCommunityStation(station);
    const on = stationIsOn(station);

    let startDisabled = 0;
    let startDisabledReason = '';
    if (!on) {
        startDisabled = 1;
        startDisabledReason = 'This location is turned off.';
    } else if (community && !member) {
        startDisabled = 1;
        startDisabledReason = 'This charger is for members of this community only.';
    } else if (community && allocation.expired) {
        startDisabled = 1;
        startDisabledReason = 'Your free sessions at this location have expired.';
    } else if (community && allocation.exhausted) {
        startDisabled = 1;
        startDisabledReason = 'You have used your free sessions at this location.';
    } else if (!community && price == null && dailyCap > 0 && todayKwh >= dailyCap) {
        startDisabled = 1;
        startDisabledReason = 'You have used your free kWh for today.';
    }

    const origin = `${latitude}, ${longitude}`;
    const [withRoute] = await getMultipleRoute(origin, [{
        latitude: station.latitude,
        longitude: station.longitude,
    }]);

    return {
        station_id           : station.station_id,
        station_name         : station.station_name,
        address              : station.address || '',
        latitude             : station.latitude,
        longitude            : station.longitude,
        distance             : withRoute?.distance ?? null,
        duration             : withRoute?.duration ?? '',
        description          : station.description || '',
        amenities            : splitAmenities(station.amenities),
        operator_name        : station.operator_name || 'PlusX Electric',
        cover_image          : station.cover_image || '',
        show_on_public_list  : showsOnPublicList(station) ? 1 : 0,
        location_on          : on ? 1 : 0,
        network_type         : community ? 'community' : 'public',
        price_tag            : price == null ? 'Free' : 'Paid',
        access_tag           : community ? 'Community' : (price == null ? 'Free' : 'Paid'),
        price_per_kwh        : price,
        what_you_pay         : whatYouPay,
        overstay_charge_per_min : overstay,
        overstay_starts_in   : overstayStarts,
        overstay_label       : overstayInfo.overstay_label,
        other_charges        : {
            overstay_charge_per_min : overstay,
            overstay_starts_in      : overstayStarts,
            overstay_label          : overstayInfo.overstay_label,
        },
        parking_type         : station.parking_type || 'none',
        parking_label        : parkingLabel(station.parking_type, station.parking_rate),
        parking_rate         : Number(station.parking_rate) || 0,
        hours_label          : hours.hours_label,
        always_open          : hours.always_open,
        open_days            : hours.open_days,
        open_timing          : hours.open_timing,
        free_session_minutes : sessionCap,
        free_minutes_left    : sessionCap,
        free_daily_kwh       : dailyCap,
        kwh_left_today       : dailyCap > 0 ? Math.max(0, parseFloat((dailyCap - todayKwh).toFixed(3))) : null,
        allocation,
        allocation_label     : member ? listCaption(allocation) : '',
        charges_can_apply    : rule.needsCard ? 1 : 0,
        hold_amount_aed      : rule.needsHold ? ENERGY_HOLD_AED : 0,
        hold_note            : rule.needsHold
            ? `AED ${ENERGY_HOLD_AED} is held on the selected card before charging. It is released except for the amount you owe.`
            : '',
        start_disabled       : startDisabled,
        start_disabled_reason: startDisabledReason,
        chargers_count       : chargers.length,
        chargers_label       : `${chargers.length} Charger${chargers.length === 1 ? '' : 's'}`,
        chargers             : chargers.map((row) => ({
            charger_id       : row.charger_id,
            charger_label    : chargerDisplayLabel(row),
            rated_power_kw   : Number(row.rated_power_kw) || 0,
            charger_type     : row.charger_type || '',
            connector_type   : row.connector_type || '',
            charging_type    : priceTag(row.charging_type),
            unit_price       : priceTag(row.charging_type) === 'Paid' ? Number(row.unit_price) : 0,
            overstay_charge_per_min : Number(row.overstay_charge_per_min) || 0,
            overstay_starts_in : Number(row.overstay_starts_in) || 0,
            availability     : (busy.get(row.charger_id) || 0) > 0 ? 'Occupied' : 'Available',
        })),
    };
};

export const canOpenPartnerStationDetail = async (rider_id, station_id) => {
    await ensurePartnerChargeSchema();
    const station = await queryDB(
        `SELECT station_id, show_on_public_list
         FROM partner_charging_stations
         WHERE station_id = ? AND status = 1
         LIMIT 1`,
        [station_id]
    );
    if (!station) return false;
    if (showsOnPublicList(station)) return true;
    const members = await loadRiderMembers(rider_id);
    return members.some((row) => String(row.station_id) === String(station_id));
};

const fail = (message, extra = {}) => ({
    ok   : false,
    body : { status: 0, code: 422, error: true, message: [message], ...extra },
});

export const evaluateFixedStart = async ({
    rider_id, station, charger, latitude, longitude,
}) => {
    if (locationMissing(latitude, longitude)) {
        return fail('Turn on location to start charging.', { location_required: 1 });
    }
    if (!stationIsOn(station)) {
        return fail('This location is turned off.');
    }

    const proximity = await withinProximity(latitude, longitude, station);
    if (!proximity.near) {
        return fail('You are not in the proximity of the charger location.', {
            proximity_error : 1,
            navigate        : 1,
            latitude        : station.latitude,
            longitude       : station.longitude,
        });
    }

    const members = await loadRiderMembers(rider_id);
    const member = members.find((row) => String(row.station_id) === String(station.station_id)) || null;
    const memberOnly = charger
        ? isMemberOnlyCharger(station, charger)
        : isCommunityStation(station);

    if (memberOnly && !member) {
        return fail('This charger is for members of this community only.', { start_disabled: 1 });
    }

    const { startDate, endDate } = getPartnerMonthRange();
    const usageMap = await usageByStation(rider_id, startDate, endDate);
    const allocation = allocationState(member, usageMap.get(String(station.station_id)));
    if (memberOnly && allocation.expired) {
        return fail('Your free sessions at this location have expired.', { start_disabled: 1 });
    }
    if (memberOnly && allocation.exhausted) {
        return fail('You have used your free sessions at this location.', { start_disabled: 1 });
    }

    const chargingType = charger ? priceTag(charger.charging_type) : (station.paid_price != null ? 'Paid' : 'Free');
    if (!memberOnly && chargingType === 'Free') {
        const dailyCap = Number(station.free_daily_kwh) || 0;
        if (dailyCap > 0) {
            const used = await kwhUsedToday(rider_id, station.station_id);
            if (used >= dailyCap) {
                return fail('You have used your free kWh for today.', { start_disabled: 1 });
            }
        }
    }

    const rule = cardRuleForCharger(
        chargingType,
        charger?.overstay_charge_per_min ?? station.overstay_charge_per_min,
        station.parking_type,
        station.parking_rate
    );

    return {
        ok        : true,
        member    : memberOnly ? member : null,
        access_tag: memberOnly ? 'Community' : chargingType,
        rule,
        proximity,
    };
};

export const loadStationRow = async (station_id) => queryDB(
    `SELECT station_id, station_name, address, latitude, longitude, station_status, status,
            description, amenities, operator_name, parking_type, parking_rate, network_type,
            free_session_minutes, free_daily_kwh, app_enabled,
            (SELECT MAX(CASE WHEN charging_type = 'Paid' THEN unit_price END)
             FROM partner_chargers WHERE station_id = partner_charging_stations.station_id AND status = 1) AS paid_price,
            (SELECT MAX(overstay_charge_per_min)
             FROM partner_chargers WHERE station_id = partner_charging_stations.station_id AND status = 1) AS overstay_charge_per_min
     FROM partner_charging_stations
     WHERE station_id = ? AND status = 1
     LIMIT 1`,
    [station_id]
);

export const sessionCodeFor = (sessionId, startTime) => {
    const day = moment(startTime).tz(DUBAI);
    const stamp = day.isValid() ? day.format('YYYYMMDD') : moment().tz(DUBAI).format('YYYYMMDD');
    return `FX-${stamp}-${String(sessionId).padStart(4, '0')}`;
};

export const money = (value) => parseFloat((Number(value) || 0).toFixed(2));

export const summaryFromSession = (session, snapshot, extras = {}) => {
    const energy = Number(session.energy_amount) || 0;
    const overstay = Number(session.overstay_amount) || 0;
    const parking = Number(session.parking_amount) || 0;
    const subtotal = Number(session.subtotal) || sessionTotal(energy, overstay, parking);
    const vat = session.vat_amount != null
        ? Number(session.vat_amount)
        : applyVat(subtotal).vat_amount;
    const total = parseFloat((subtotal + vat).toFixed(2));
    const hold = Number(session.hold_amount) || 0;
    const captured = Number(session.captured_amount) || 0;
    const kwh = Number(session.total_consumption) || 0;
    const rate = Number(snapshot.unit_price) || 0;
    return {
        session_code     : session.session_code || extras.session_code || '',
        booking_id       : session.booking_id,
        access_tag       : session.access_tag || snapshot.access_tag || priceTag(snapshot.charging_type),
        station_name     : snapshot.station_name || '',
        station_id       : snapshot.station_id || null,
        charger_id       : session.charger_id,
        duration_minutes : Number(session.total_duration) || 0,
        energy_kwh       : money(kwh),
        peak_kw          : Number(session.peak_kw) || Number(extras.peak_kw) || 0,
        energy_rate      : rate,
        energy_amount    : money(energy),
        energy_line      : snapshot.charging_type === 'Paid' && rate
            ? `${money(kwh)} kWh × AED ${money(rate)}`
            : `${money(kwh)} kWh`,
        overstay_amount  : money(overstay),
        overstay_minutes : Number(session.overstay_minutes) || 0,
        parking_amount   : money(parking),
        parking_label    : parking > 0
            ? parkingLabel(snapshot.parking_type, snapshot.parking_rate)
            : (snapshot.parking_type === 'free' ? 'Free' : 'Not applicable'),
        subtotal         : money(subtotal),
        vat_rate         : VAT_RATE,
        vat_amount       : money(vat),
        total            : money(total),
        captured_amount  : money(captured),
        hold_amount      : money(hold),
        hold_released    : money(Math.max(0, hold - captured)),
        amount_due       : money(session.amount_due),
        payment_status   : session.payment_status || 'none',
        started_at       : session.start_time,
        ended_at         : session.end_time,
        ended_by         : session.ended_by || 'Charging Completed',
    };
};
