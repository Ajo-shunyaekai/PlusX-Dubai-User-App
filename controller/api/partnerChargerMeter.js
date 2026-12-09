import { queryDB } from '../../dbUtils.js';

/** Newest meter sample the charger gateway stored for this connector. */
export const latestMeterSample = async (charger_id, connector_id) => queryDB(
    `SELECT energy, power, created_at
     FROM partner_charger_data_history
     WHERE charger_id = ? AND connector_id = ?
     ORDER BY id DESC
     LIMIT 1`,
    [charger_id, connector_id]
);

export const partnerChargerOfflineContent = async () => queryDB(
    `SELECT content, additional_content AS contact_no
     FROM response_content
     WHERE module_name = ? AND response_type = ? AND status = 1
     ORDER BY id DESC LIMIT 1`,
    ['partner-charger', 'offline']
);
