import { queryDB } from '../../dbUtils.js';

const meterMaxAgeMinutes = () => {
    const n = Number(process.env.PARTNER_CHARGE_METER_MAX_AGE_MINUTES);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 5;
};

export const latestMeterSample = async (charger_id, connector_id) => queryDB(
    `SELECT energy, power, created_at
     FROM partner_charger_data_history
     WHERE charger_id = ? AND connector_id = ?
     ORDER BY created_at DESC
     LIMIT 1`,
    [charger_id, connector_id]
);

const freshMeterSample = async (charger_id, connector_id) => {
    const maxAge = meterMaxAgeMinutes();
    return queryDB(
        `SELECT energy, power, created_at
         FROM partner_charger_data_history
         WHERE charger_id = ? AND connector_id = ?
           AND created_at >= NOW() - INTERVAL ${maxAge} MINUTE
         ORDER BY created_at DESC
         LIMIT 1`,
        [charger_id, connector_id]
    );
};

export const isManualChargingMode = (mode) => String(mode || '').trim().toLowerCase() === 'manual';

/**
 * Online gate for start-partner-charge (aligned with community_chargers + INTERVAL 5 MINUTE).
 * Manual chargers do not depend on IoT telemetry: use the last reading, or 0 kWh when none exists.
 */
export const resolveMeterForPartnerStart = async (charger_id, connector_id, chargerRow) => {
    const fresh = await freshMeterSample(charger_id, connector_id);
    if (fresh?.created_at) {
        return { ok: true, meter: fresh };
    }

    const latest = await latestMeterSample(charger_id, connector_id);

    if (isManualChargingMode(chargerRow?.charging_mode)) {
        return {
            ok    : true,
            meter : latest?.created_at
                ? latest
                : { energy: 0, power: null, created_at: null },
            stale_meter : Boolean(latest?.created_at),
        };
    }

    const maxAge = meterMaxAgeMinutes();
    const liveCharger = await queryDB(
        `SELECT charger_id FROM partner_chargers
         WHERE charger_id = ? AND status = 1
           AND updated_at >= NOW() - INTERVAL ${maxAge} MINUTE
         LIMIT 1`,
        [charger_id]
    );
    if (liveCharger && latest?.created_at) {
        return { ok: true, meter: latest, stale_meter: true };
    }

    return { ok: false, meter: latest };
};

export const partnerChargerOfflineContent = async () => queryDB(
    `SELECT content, additional_content AS contact_no
     FROM response_content
     WHERE module_name = ? AND response_type = ? AND status = 1
     ORDER BY id DESC LIMIT 1`,
    ['partner-charger', 'offline']
);