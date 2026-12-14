import db from "../../config/db.js";
import { queryDB } from '../../dbUtils.js';
import validateFields from "../../validation.js";

import dotenv from 'dotenv';
dotenv.config();

import { mergeParam, getOpenAndCloseTimings, asyncHandler, getSingleRoute, getMultipleRoute} from '../../utils.js';
import { ensurePartnerChargeSchema } from './partnerChargerSchema.js';
import logger from '../../logger.js';

const haversine = (latitudeColumn, longitudeColumn) => (
    `(6367 * ACOS(COS(RADIANS(?)) * COS(RADIANS(${latitudeColumn})) * COS(RADIANS(${longitudeColumn}) - RADIANS(?)) + SIN(RADIANS(?)) * SIN(RADIANS(${latitudeColumn}))))`
);

const PARTNER_DAY_ORDER = ['monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday', 'sunday'];

const toPublicClock = (value) => {
    if (!value || typeof value !== 'string') return '';
    const [hour, minute, second = '00'] = value.trim().split(':');
    if (hour == null || minute == null || hour === '' || minute === '') return '';
    return `${hour.padStart(2, '0')}:${minute.padStart(2, '0')}:${String(second).padStart(2, '0')}`;
};

/** Same open_days / open_timing shape as public_charging_station_list. */
const partnerHoursToPublic = (operatingHours) => {
    const alwaysOpen = { always_open: 1, open_days: '', open_timing: '' };
    if (operatingHours == null || operatingHours === '') return alwaysOpen;

    let parsed = operatingHours;
    if (typeof operatingHours === 'string') {
        try {
            parsed = JSON.parse(operatingHours);
        } catch {
            return alwaysOpen;
        }
    }
    if (!parsed || typeof parsed !== 'object' || !parsed.schedule) return alwaysOpen;
    if (parsed.always_open === true || parsed.always_open === 1 || parsed.always_open === '1') return alwaysOpen;

    const days = [];
    const timings = [];
    for (const key of PARTNER_DAY_ORDER) {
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
    };
};

const mapPartnerStation = (row) => {
    const hours = partnerHoursToPublic(row.operating_hours);
    return {
        station_id     : row.station_id,
        station_name   : row.station_name,
        station_image  : '',
        latitude       : row.latitude,
        longitude      : row.longitude,
        charging_for   : '',
        charger_type   : row.charger_type || '',
        charging_point : Number(row.charging_point) || 0,
        price          : row.paid_price == null ? 'Free' : String(row.paid_price),
        status         : row.status,
        always_open    : hours.always_open,
        open_days      : hours.open_days,
        open_timing    : hours.open_timing,
        distance       : row.distance,
        address        : row.address || '',
        station_source : 'partner',
    };
};

const loadVisiblePartnerStations = async ({ latitude, longitude, search_text }) => {
    try {
        await ensurePartnerChargeSchema();
    } catch (err) {
        logger.error(`partner public station schema: ${err?.message || err}`);
        return [];
    }

    let sql = `
        SELECT
            ps.station_id, ps.station_name, ps.address, ps.latitude, ps.longitude,
            ps.operating_hours, ps.status,
            COALESCE(SUM(pc.connector_count), 0) AS charging_point,
            GROUP_CONCAT(DISTINCT pc.connector_type ORDER BY pc.connector_type SEPARATOR ', ') AS charger_type,
            MIN(CASE WHEN pc.charging_type = 'Paid' THEN pc.unit_price END) AS paid_price,
            ${haversine('ps.latitude', 'ps.longitude')} AS distance
        FROM partner_charging_stations ps
        LEFT JOIN partner_chargers pc ON pc.station_id = ps.station_id AND pc.status = 1
        WHERE ps.status = 1
          AND ps.show_on_public_list = 1
          AND ps.latitude IS NOT NULL
          AND ps.longitude IS NOT NULL`;
    const params = [latitude, longitude, latitude];
    if (search_text && search_text.trim() !== '') {
        sql += ' AND ps.station_name LIKE ?';
        params.push(`%${search_text.trim()}%`);
    }
    sql += `
        GROUP BY ps.station_id, ps.station_name, ps.address, ps.latitude, ps.longitude, ps.operating_hours, ps.status
        ORDER BY distance ASC`;

    const [rows] = await db.execute(sql, params);
    return rows.map(mapPartnerStation);
};

const withDrivingDistance = async (origin, stations) => {
    if (!stations.length) return stations;
    return getMultipleRoute(origin, stations);
};

export const stationList = asyncHandler(async (req, resp) => {
    const { rider_id, latitude, longitude, page_no, search_text, sort_by } = mergeParam(req);
        
    const { isValid, errors } = validateFields(mergeParam(req), {
        rider_id: ["required"], latitude: ["required"], longitude: ["required"], page_no: ["required"]
    });
    
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const limit = 10;
    const start = (page_no * limit) - limit;
    const search = search_text && search_text.trim() !== '' ? search_text.trim() : '';

    const partners = await loadVisiblePartnerStations({ latitude, longitude, search_text: search });

    let countQuery = `SELECT COUNT(*) AS total FROM public_charging_station_list`;
    let countParams = [];
    if (search) {
        countQuery += " WHERE station_name LIKE ?";
        countParams.push(`%${search}%`);
    }
    const [[{ total: publicTotal }]] = await db.execute(countQuery, countParams);

    const partnerPage = partners.slice(start, start + limit);
    const publicNeed = limit - partnerPage.length;
    const publicOffset = Math.max(0, start - partners.length);
    let publicRows = [];
    if (publicNeed > 0) {
        let query = `
            SELECT 
                station_id, station_name, station_image, latitude, longitude, charging_for, charger_type, charging_point, price, status, always_open, 
                REPLACE(open_days, "_", ", ") AS open_days, 
                REPLACE(open_timing, "_", ", ") AS open_timing, 
                ${haversine('latitude', 'longitude')} AS distance 
            FROM 
                public_charging_station_list `;
        const queryParams = [latitude, longitude, latitude];
        if (search) {
            query += " WHERE station_name LIKE ?";
            queryParams.push(`%${search}%`);
        }
        const sortOrder = (sort_by === 'd') ? 'DESC' : 'ASC';
        query += ` ORDER BY distance ${sortOrder} LIMIT ${publicNeed} OFFSET ${publicOffset}`;
        const [rows] = await db.execute(query, queryParams);
        publicRows = rows.map((row) => ({ ...row, station_source: 'public' }));
    }

    const stations = [...partnerPage, ...publicRows];
    const origin = `${latitude}, ${longitude}`;
    const routeResults = await withDrivingDistance(origin, stations);
    const total = partners.length + Number(publicTotal || 0);
    const total_page = Math.ceil(total / limit) || 1;

    return resp.json({
        message : ["Charging Station List fetched successfully!"],
        data    : routeResults,
        total_page,
        status   : 1,
        code     : 200,
        base_url : `${process.env.DIR_UPLOADS}charging-station-images/`
    }); 
});

export const stationDetail = asyncHandler(async (req, resp) => {
    const {rider_id, station_id, latitude, longitude } = mergeParam(req);
    let gallery = [];
    const { isValid, errors } = validateFields(mergeParam(req), {
        rider_id   : ["required"], 
        station_id : ["required"], 
        latitude   : ["required"], 
        longitude  : ["required"]
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const station = await queryDB(`
        SELECT 
            station_id, station_name, address, status, station_image, latitude, longitude, description, charging_for, charger_type, charging_point, price, status, always_open, 
            REPLACE(open_days, "_", ", ") AS open_days, 
            REPLACE(open_timing, "_", ", ") AS open_timing, 
            available_charging_point, occupied_charging_point 
        FROM 
            public_charging_station_list 
        WHERE 
            station_id = ?`, 
        [station_id]
    );

    if (station) {
        station.station_source = 'public';
        station.schedule = getOpenAndCloseTimings(station);
        [gallery] = await db.execute(`SELECT image_name FROM public_charging_station_gallery WHERE station_id = ? ORDER BY id DESC LIMIT 5`, [station_id]);
        const imgName = gallery.map(row => row.image_name);
        const origin       = `${latitude},${longitude}`;
        const destination  = `${station.latitude},${station.longitude}`;
        const distancedata = await getSingleRoute(origin, destination);
        station.distance   = parseFloat(distancedata.distance) || parseFloat(0);

        return resp.json({
            status       : 1,
            code         : 200,
            message      : ["Charging Station Details fetched successfully!"],
            data         : station,
            gallery_data : imgName,
            base_url     : `${process.env.DIR_UPLOADS}charging-station-images/`
        });
    }

    let partner = null;
    try {
        await ensurePartnerChargeSchema();
        partner = await queryDB(
            `SELECT
                ps.station_id, ps.station_name, ps.address, ps.status, ps.latitude, ps.longitude,
                ps.operating_hours,
                COALESCE(SUM(pc.connector_count), 0) AS charging_point,
                GROUP_CONCAT(DISTINCT pc.connector_type ORDER BY pc.connector_type SEPARATOR ', ') AS charger_type,
                MIN(CASE WHEN pc.charging_type = 'Paid' THEN pc.unit_price END) AS paid_price
             FROM partner_charging_stations ps
             LEFT JOIN partner_chargers pc ON pc.station_id = ps.station_id AND pc.status = 1
             WHERE ps.station_id = ? AND ps.status = 1 AND ps.show_on_public_list = 1
             GROUP BY ps.station_id, ps.station_name, ps.address, ps.status, ps.latitude, ps.longitude, ps.operating_hours`,
            [station_id]
        );
    } catch (err) {
        logger.error(`partner station detail: ${err?.message || err}`);
    }

    if (!partner) {
        return resp.json({ status: 0, code: 422, message: ['Charging station not found.'] });
    }

    const occupiedRow = await queryDB(
        `SELECT COUNT(*) AS occupied
         FROM partner_charger_charging_session s
         INNER JOIN partner_chargers pc ON pc.charger_id = s.charger_id
         WHERE pc.station_id = ? AND s.status IN ('S', 'O')`,
        [station_id]
    );
    const chargingPoint = Number(partner.charging_point) || 0;
    const occupied = Number(occupiedRow?.occupied) || 0;
    const detail = {
        ...mapPartnerStation(partner),
        description               : '',
        available_charging_point  : Math.max(0, chargingPoint - occupied),
        occupied_charging_point   : occupied,
    };
    detail.schedule = getOpenAndCloseTimings(detail);

    const origin = `${latitude},${longitude}`;
    const destination = `${detail.latitude},${detail.longitude}`;
    const distancedata = await getSingleRoute(origin, destination);
    detail.distance = parseFloat(distancedata.distance) || parseFloat(0);

    return resp.json({
        status       : 1,
        code         : 200,
        message      : ["Charging Station Details fetched successfully!"],
        data         : detail,
        gallery_data : [],
        base_url     : `${process.env.DIR_UPLOADS}charging-station-images/`
    });
});

export const nearestChargerList = asyncHandler(async (req, resp) => {
    const {rider_id, latitude, longitude } = mergeParam(req);
        
    const { isValid, errors } = validateFields(mergeParam(req), {
        rider_id: ["required"], latitude: ["required"], longitude: ["required"]
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    const partners = await loadVisiblePartnerStations({ latitude, longitude, search_text: '' });
    const publicNeed = Math.max(0, 20 - partners.length);
    let publicRows = [];
    if (publicNeed > 0) {
        const [chargers] = await db.execute(`
            SELECT 
                station_id, station_name, address, status, station_image, latitude, longitude, description, charging_for, charger_type, charging_point, price, status, always_open, 
                REPLACE(open_days, "_", ", ") AS open_days, 
                REPLACE(open_timing, "_", ", ") AS open_timing,
                ${haversine('latitude', 'longitude')} AS distance  
            FROM 
                public_charging_station_list 
            ORDER BY 
                distance ASC 
            LIMIT ${publicNeed}
            `,[latitude, longitude ,latitude] 
        );
        publicRows = chargers.map((row) => ({ ...row, station_source: 'public' }));
    }

    const origin = `${latitude}, ${longitude}`;
    const routeResults = await withDrivingDistance(origin, [...partners.slice(0, 20), ...publicRows]);
    return resp.json({
        status  : 1 ,
        code    : 200, 
        message : ['Nearest Portable Charger List fetch successfully!'],
        data    : routeResults
    });
});
