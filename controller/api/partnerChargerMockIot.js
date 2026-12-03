import moment from 'moment-timezone';
import { insertRecord, queryDB, updateRecord } from '../../dbUtils.js';

const truthy = (v) => ['1', 'true', 'yes', 'on'].includes(String(v ?? '').trim().toLowerCase());

export const isPartnerChargeMockIot = () => truthy(process.env.PARTNER_CHARGE_MOCK_IOT);

const mockKwhDelta = () => {
    const n = Number(process.env.PARTNER_CHARGE_MOCK_KWH_DELTA);
    return Number.isFinite(n) && n > 0 ? n : 5.5;
};

const nowDubai = () => moment().tz('Asia/Dubai').format('YYYY-MM-DD HH:mm:ss');

export const nextIotSessionId = async (charger_id) => {
    const row = await queryDB(
        `SELECT MAX(CAST(session_id AS UNSIGNED)) AS max_num
         FROM partner_charger_session_history
         WHERE charger_id = ?`,
        [charger_id]
    );
    return String((Number(row?.max_num) || 0) + 1);
};

const lastCumulativeEnergy = async (charger_id, connector_id) => {
    const row = await queryDB(
        `SELECT energy FROM partner_charger_data_history
         WHERE charger_id = ? AND connector_id = ?
         ORDER BY created_at DESC LIMIT 1`,
        [charger_id, connector_id]
    );
    const e = parseFloat(row?.energy);
    return Number.isFinite(e) ? e : 100;
};

/** Fresh meter row so start API passes the 5-minute online check. */
export const ensureMockMeterBaseline = async (charger_id, connector_id) => {
    const energy = await lastCumulativeEnergy(charger_id, connector_id);
    const power  = 7200;
    const voltage = 230;
    const current = 31.3;
    const created_at = nowDubai();

    await insertRecord(
        'partner_charger_data_history',
        ['charger_id', 'connector_id', 'energy', 'power', 'voltage', 'current', 'created_at'],
        [charger_id, connector_id, energy.toFixed(4), power, voltage, current, created_at]
    );

    await updateRecord(
        'partner_chargers',
        { online: `mock-${Date.now()}` },
        ['charger_id'],
        [charger_id]
    );

    return { energy, power, created_at };
};

/** App-side history when no IoT gateway is writing (manual chargers). */
export const recordPartnerChargeHistory = async ({
    charger_id,
    connector_id,
    session_id,
    status,
    energy,
    power = null,
    voltage = null,
    current = null,
}) => {
    const created_at = nowDubai();
    const energyValue = Number.isFinite(parseFloat(energy)) ? parseFloat(energy).toFixed(4) : '0.0000';

    await insertRecord(
        'partner_charger_session_history',
        ['session_id', 'charger_id', 'connector_id', 'error_code', 'status', 'created_at'],
        [String(session_id), charger_id, connector_id, null, status, created_at]
    );

    await insertRecord(
        'partner_charger_data_history',
        ['charger_id', 'connector_id', 'energy', 'power', 'voltage', 'current', 'created_at'],
        [charger_id, connector_id, energyValue, power, voltage, current, created_at]
    );
};

export const mockIotOnSessionStart = async ({
    charger_id,
    connector_id,
    iot_session_id,
    start_kwh,
}) => {
    const created_at = nowDubai();
    const power = 7200;

    await insertRecord(
        'partner_charger_session_history',
        ['session_id', 'charger_id', 'connector_id', 'error_code', 'status', 'created_at'],
        [iot_session_id, charger_id, connector_id, null, 'charging', created_at]
    );

    await insertRecord(
        'partner_charger_data_history',
        ['charger_id', 'connector_id', 'energy', 'power', 'voltage', 'current', 'created_at'],
        [charger_id, connector_id, parseFloat(start_kwh).toFixed(4), power, 230, 31.3, created_at]
    );
};

export const mockIotOnSessionStop = async ({
    charger_id,
    connector_id,
    iot_session_id,
    start_kwh,
}) => {
    const delta = mockKwhDelta();
    const end_kwh = parseFloat(start_kwh) + delta;
    const created_at = nowDubai();
    const power = 4800;

    await insertRecord(
        'partner_charger_data_history',
        ['charger_id', 'connector_id', 'energy', 'power', 'voltage', 'current', 'created_at'],
        [charger_id, connector_id, end_kwh.toFixed(4), power, 228, 21, created_at]
    );

    await insertRecord(
        'partner_charger_session_history',
        ['session_id', 'charger_id', 'connector_id', 'error_code', 'status', 'created_at'],
        [iot_session_id, charger_id, connector_id, null, 'completed', created_at]
    );

    return end_kwh;
};