import { queryDB } from '../../dbUtils.js';

/**
 * Live meter sample written by the charger gateway.
 * Those rows keep an empty created_at. Rows this app used to insert for mock
 * charging have a real timestamp and are ignored.
 */
export const latestMeterSample = async (charger_id, connector_id) => queryDB(
    `SELECT energy, power, created_at
     FROM partner_charger_data_history
     WHERE charger_id = ? AND connector_id = ?
       AND created_at = '0000-00-00 00:00:00'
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
