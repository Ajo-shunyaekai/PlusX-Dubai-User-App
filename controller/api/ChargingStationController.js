import db from "../../config/db.js";
import { queryDB } from '../../dbUtils.js';
import validateFields from "../../validation.js";

import dotenv from 'dotenv';
dotenv.config();

import { mergeParam, getOpenAndCloseTimings, asyncHandler, getSingleRoute, getMultipleRoute} from '../../utils.js';
import { ensurePartnerChargeSchema } from '../../helper/partnerCharger/partnerChargerSchema.js';
import {
    canOpenPartnerStationDetail,
    fixedChargerDetail,
    loadPartnerPublicListStations,
} from '../../helper/partnerCharger/fixedPublicCharger.js';

const haversine = (latitudeColumn, longitudeColumn) => (
    `(6367 * ACOS(COS(RADIANS(?)) * COS(RADIANS(${latitudeColumn})) * COS(RADIANS(${longitudeColumn}) - RADIANS(?)) + SIN(RADIANS(?)) * SIN(RADIANS(${latitudeColumn}))))`
);

const withDrivingDistance = async (origin, stations) => {
    if (!stations.length) return stations;
    return getMultipleRoute(origin, stations);
};

const publicStationSelect = (extraColumns = '') => `
        SELECT 
            station_id, station_name, station_image, latitude, longitude, charging_for, charger_type, charging_point, price, status, always_open, 
            REPLACE(open_days, "_", ", ") AS open_days, 
            REPLACE(open_timing, "_", ", ") AS open_timing${extraColumns},
            ${haversine('latitude', 'longitude')} AS distance 
        FROM 
            public_charging_station_list `;

export const stationList = asyncHandler(async (req, resp) => {
    const { rider_id, latitude, longitude, page_no, search_text, sort_by } = mergeParam(req);
        
    const { isValid, errors } = validateFields(mergeParam(req), {
        rider_id: ["required"], latitude: ["required"], longitude: ["required"], page_no: ["required"]
    });
    
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    await ensurePartnerChargeSchema();

    const limit = 10;
    const start = (page_no * limit) - limit;
    const search = search_text && search_text.trim() !== '' ? search_text.trim() : '';
    const sortDesc = sort_by === 'd';
    const sortOrder = sortDesc ? 'DESC' : 'ASC';

    const partnerStations = await loadPartnerPublicListStations({
        latitude,
        longitude,
        search,
        sortDesc,
    });

    let query = publicStationSelect();
    const queryParams = [latitude, longitude, latitude];
    if (search) {
        query += " WHERE station_name LIKE ?";
        queryParams.push(`%${search}%`);
    }
    query += ` ORDER BY distance ${sortOrder}`;
    const [rows] = await db.execute(query, queryParams);
    const publicStations = rows.map((row) => ({ ...row, station_source: 'public' }));
    const combined = [...partnerStations, ...publicStations];
    const pageRows = combined.slice(start, start + limit);

    const origin = `${latitude}, ${longitude}`;
    const routeResults = await withDrivingDistance(origin, pageRows);
    const total = combined.length;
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

    if (!station) {
        const allowed = await canOpenPartnerStationDetail(rider_id, station_id);
        if (!allowed) {
            return resp.json({ status: 0, code: 422, message: ['Charging station not found.'] });
        }
        const partnerStation = await fixedChargerDetail({
            rider_id,
            station_id,
            latitude,
            longitude,
        });
        if (!partnerStation) {
            return resp.json({ status: 0, code: 422, message: ['Charging station not found.'] });
        }
        return resp.json({
            status       : 1,
            code         : 200,
            message      : ["Charging Station Details fetched successfully!"],
            data         : { ...partnerStation, station_source: 'partner' },
            gallery_data : partnerStation.cover_image ? [partnerStation.cover_image] : [],
            base_url     : `${process.env.DIR_UPLOADS}charging-station-images/`
        });
    }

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
});

export const nearestChargerList = asyncHandler(async (req, resp) => {
    const {rider_id, latitude, longitude } = mergeParam(req);
        
    const { isValid, errors } = validateFields(mergeParam(req), {
        rider_id: ["required"], latitude: ["required"], longitude: ["required"]
    });
    if (!isValid) return resp.json({ status: 0, code: 422, message: errors });

    await ensurePartnerChargeSchema();
    const partnerStations = await loadPartnerPublicListStations({
        latitude,
        longitude,
    });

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
        LIMIT 20
        `,[latitude, longitude ,latitude] 
    );
    const stations = [
        ...partnerStations,
        ...chargers.map((row) => ({ ...row, station_source: 'public' })),
    ];

    const origin = `${latitude}, ${longitude}`;
    const routeResults = await withDrivingDistance(origin, stations);
    return resp.json({
        status  : 1 ,
        code    : 200, 
        message : ['Nearest Portable Charger List fetch successfully!'],
        data    : routeResults
    });
});
