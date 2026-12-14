import moment from 'moment-timezone';

export const ENERGY_HOLD_AED = 50;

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

export const sessionTotal = (energyAmount, overstayAmount) => (
    parseFloat(((Number(energyAmount) || 0) + (Number(overstayAmount) || 0)).toFixed(4))
);

/** How a final bill is split between the AED 50 hold and a later charge. Amounts are in fils. */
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

export const cardRuleForCharger = (chargingType, overstayPerMin) => {
    const paid = String(chargingType || 'Free').trim() === 'Paid';
    const hasOverstay = (Number(overstayPerMin) || 0) > 0;
    return {
        needsCard : paid || hasOverstay,
        needsHold : paid,
    };
};
