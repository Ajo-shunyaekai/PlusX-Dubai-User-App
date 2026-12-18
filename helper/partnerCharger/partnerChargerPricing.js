import moment from 'moment-timezone';

export const ENERGY_HOLD_AED = 100;
export const VAT_RATE = 0.05;
/** Driving time used by the proximity check. Meeting notes: 10–20 minutes. */
export const PROXIMITY_MAX_MINUTES = 15;

/** Whole minutes after the free window. At exactly the free time the charge is 0. */
export const calculateOverstay = ({ finishedAt, unpluggedAt, startsInMinutes, ratePerMin }) => {
    const rate = Number(ratePerMin) || 0;
    if (!finishedAt || !unpluggedAt || rate <= 0) {
        return { overstay_minutes: 0, overstay_amount: 0 };
    }

    const start = moment(finishedAt);
    const end = moment(unpluggedAt);
    if (!start.isValid() || !end.isValid() || !end.isAfter(start)) {
        return { overstay_minutes: 0, overstay_amount: 0 };
    }

    const freeSeconds = Math.round((Number(startsInMinutes) || 0) * 60);
    const pluggedSeconds = end.diff(start, 'seconds');
    const overstay_minutes = Math.floor(Math.max(0, pluggedSeconds - freeSeconds) / 60);
    const overstay_amount = parseFloat((overstay_minutes * rate).toFixed(4));
    return { overstay_minutes, overstay_amount };
};

export const calculateEnergy = (chargingType, unitPrice, kwh) => {
    const used = Math.max(0, Number(kwh) || 0);
    if (String(chargingType || 'Free').trim() !== 'Paid') return 0;
    return parseFloat((used * (Number(unitPrice) || 0)).toFixed(4));
};

export const sessionTotal = (energyAmount, overstayAmount, parkingAmount = 0) => (
    parseFloat((
        (Number(energyAmount) || 0)
        + (Number(overstayAmount) || 0)
        + (Number(parkingAmount) || 0)
    ).toFixed(4))
);

/** Parking is billed for the whole time the cable stays in, when the location charges by the hour. */
export const calculateParking = (parkingType, ratePerHour, pluggedMinutes) => {
    if (String(parkingType || 'none').trim().toLowerCase() !== 'hourly') return 0;
    const rate = Number(ratePerHour) || 0;
    const minutes = Math.max(0, Number(pluggedMinutes) || 0);
    if (rate <= 0 || minutes <= 0) return 0;
    return parseFloat(((minutes / 60) * rate).toFixed(4));
};

export const applyVat = (subtotal) => {
    const base = Math.max(0, Number(subtotal) || 0);
    const vat_amount = parseFloat((base * VAT_RATE).toFixed(2));
    const total = parseFloat((base + vat_amount).toFixed(2));
    return { subtotal: parseFloat(base.toFixed(4)), vat_amount, total };
};

/** How a final bill is split between the AED 100 hold and a later charge. Amounts are in fils. */
export const splitSettlement = (finalAed, holdAed) => {
    const finalFils = Math.max(0, Math.round((Number(finalAed) || 0) * 100));
    const holdFils = Math.max(0, Math.round((Number(holdAed) || 0) * 100));

    if (finalFils === 0) {
        return { captureFils: 0, extraFils: 0, cancelHold: holdFils > 0 };
    }
    if (holdFils === 0) {
        return { captureFils: 0, extraFils: finalFils, cancelHold: false };
    }
    return {
        captureFils : Math.min(finalFils, holdFils),
        extraFils   : Math.max(0, finalFils - holdFils),
        cancelHold  : false,
    };
};

export const cardRuleForCharger = (chargingType, overstayPerMin, parkingType, parkingRate) => {
    const paid = String(chargingType || 'Free').trim() === 'Paid';
    const hasOverstay = (Number(overstayPerMin) || 0) > 0;
    const hasParking = String(parkingType || 'none').trim().toLowerCase() === 'hourly'
        && (Number(parkingRate) || 0) > 0;
    const needsCard = paid || hasOverstay || hasParking;
    return {
        needsCard,
        needsHold : needsCard,
    };
};
