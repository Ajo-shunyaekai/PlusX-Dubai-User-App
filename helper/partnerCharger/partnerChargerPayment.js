import Stripe from 'stripe';
import dotenv from 'dotenv';
import { queryDB } from '../../dbUtils.js';
import { createAutoDebit, findCustomerByEmail } from '../../controller/PaymentController.js';
import { ENERGY_HOLD_AED, splitSettlement } from './partnerChargerPricing.js';

dotenv.config();

const STRIPE_API_VERSION = '2024-04-10';
const HOLD_FILS = ENERGY_HOLD_AED * 100;
const OPEN_INTENT = ['requires_payment_method', 'requires_confirmation', 'requires_action'];

const stripeClient = () => new Stripe(process.env.STRIPE_SECRET_KEY);
const filsToAed = (fils) => parseFloat((Number(fils) / 100).toFixed(2));
const stripeAmount = (fils) => (fils < 200 ? 200 : Math.floor(fils));

/** Same customer lookup as /payment-intent and /add-card. */
const customerForRider = async (rider) => {
    const stripe = stripeClient();
    const email = String(rider?.rider_email || '').trim();
    if (!email) return { ok: false, cardRequired: true, message: 'No card found, Please add a card.' };

    const existing = await findCustomerByEmail(email);
    if (existing?.success && existing.customer_id) {
        return { ok: true, customerId: existing.customer_id };
    }

    const customer = await stripe.customers.create({
        name  : rider.rider_name || undefined,
        email,
    });
    return { ok: true, customerId: customer.id };
};

const paymentSheet = async (customerId, paymentIntent) => {
    const stripe = stripeClient();
    const ephemeralKey = await stripe.ephemeralKeys.create(
        { customer: customerId },
        { apiVersion: STRIPE_API_VERSION }
    );
    return {
        paymentIntentId     : paymentIntent.id,
        paymentIntentSecret : paymentIntent.client_secret,
        ephemeralKey        : ephemeralKey.secret,
        customer            : customerId,
        publishableKey      : process.env.STRIPE_PUBLISER_KEY,
    };
};

/** Same unused-intent cleanup as /payment-intent: cancel after 4 minutes if the user never confirmed. */
const scheduleUnusedIntentCancel = (paymentIntentId) => {
    setTimeout(async () => {
        try {
            const stripe = stripeClient();
            const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
            if (OPEN_INTENT.includes(paymentIntent.status)) {
                await stripe.paymentIntents.cancel(paymentIntentId);
            }
        } catch (err) {
            console.error('partner hold intent cancel', err?.message || err);
        }
    }, 4 * 60 * 1000);
};

/**
 * AED 100 hold, using the same PaymentIntent shape as /payment-intent.
 * capture_method is manual so the bank only reserves the amount.
 * A saved card follows /saved-card-payment (off_session + confirm).
 * Without a saved card, the app confirms the returned payment sheet, then calls start again.
 */
export const createPartnerHoldIntent = async ({ rider, chargerId, connectorId, paymentMethodId }) => {
    try {
        const customer = await customerForRider(rider);
        if (!customer.ok) return customer;

        const stripe = stripeClient();
        const intent = {
            amount                    : stripeAmount(HOLD_FILS),
            currency                  : 'aed',
            customer                  : customer.customerId,
            automatic_payment_methods : { enabled: false },
            payment_method_types      : ['card'],
            use_stripe_sdk            : true,
            capture_method            : 'manual',
            description               : 'Partner charging pre-authorisation',
            metadata                  : {
                booking_type : 'PCH',
                user_id      : String(rider.rider_id || ''),
                charger_id   : String(chargerId || ''),
                connector_id : String(connectorId || ''),
            },
        };

        if (paymentMethodId) {
            intent.payment_method = paymentMethodId;
            intent.confirm = true;
            intent.off_session = true;
        } else {
            intent.setup_future_usage = 'off_session';
            intent.payment_method_options = {
                card: { request_three_d_secure: 'any' },
            };
        }

        const paymentIntent = await stripe.paymentIntents.create(intent);
        scheduleUnusedIntentCancel(paymentIntent.id);
        const sheet = await paymentSheet(customer.customerId, paymentIntent);

        if (paymentIntent.status === 'requires_capture') {
            return {
                ok               : true,
                authorised       : true,
                paymentMethodId  : paymentIntent.payment_method,
                paymentIntentId  : paymentIntent.id,
                stripeCustomerId : customer.customerId,
                holdAmount       : ENERGY_HOLD_AED,
                paymentStatus    : 'hold',
                sheet,
            };
        }

        return {
            ok         : true,
            authorised : false,
            sheet,
        };
    } catch (err) {
        const failedIntent = err?.raw?.payment_intent || err?.payment_intent;
        if (failedIntent?.client_secret && failedIntent.customer) {
            const sheet = await paymentSheet(failedIntent.customer, failedIntent);
            return { ok: true, authorised: false, sheet };
        }
        return {
            ok      : false,
            message : err?.message || 'Payment could not be authorised.',
        };
    }
};

/** The app confirmed the payment sheet. Start only when the AED 100 hold is authorised. */
export const confirmHoldForStart = async ({ paymentIntentId, riderId }) => {
    try {
        const stripe = stripeClient();
        const paymentIntent = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (String(paymentIntent.metadata?.user_id || '') !== String(riderId)) {
            return { ok: false, message: 'This payment does not belong to you.' };
        }
        if (paymentIntent.metadata?.booking_type !== 'PCH') {
            return { ok: false, message: 'This payment is not a charging hold.' };
        }

        const used = await queryDB(
            `SELECT booking_id
             FROM partner_charger_charging_session
             WHERE payment_intent_id = ?
             LIMIT 1`,
            [paymentIntentId]
        );
        if (used) {
            return { ok: false, message: 'This payment is already used for a charging session.' };
        }

        if (paymentIntent.status === 'requires_capture') {
            return {
                ok               : true,
                authorised       : true,
                paymentMethodId  : paymentIntent.payment_method,
                paymentIntentId  : paymentIntent.id,
                stripeCustomerId : paymentIntent.customer,
                holdAmount       : ENERGY_HOLD_AED,
                paymentStatus    : 'hold',
            };
        }

        if (OPEN_INTENT.includes(paymentIntent.status)) {
            const sheet = await paymentSheet(paymentIntent.customer, paymentIntent);
            return { ok: true, authorised: false, sheet };
        }

        return { ok: false, message: 'Payment could not be authorised. Please try another card.' };
    } catch (err) {
        return { ok: false, message: err?.message || 'Payment could not be authorised.' };
    }
};

/** Saved card for a free charger that can still bill overstay. Same check as /saved-card-payment. */
export const rememberCard = async ({ rider, paymentMethodId }) => {
    if (!paymentMethodId) {
        return { ok: false, cardRequired: true, message: 'No card found, Please add a card.' };
    }
    try {
        const customer = await customerForRider(rider);
        if (!customer.ok) return { ok: false, cardRequired: true, message: 'No card found, Please add a card.' };

        const stripe = stripeClient();
        const methods = await stripe.paymentMethods.list({ customer: customer.customerId, type: 'card' });
        const ownsCard = methods.data.some((method) => method.id === paymentMethodId);
        if (!ownsCard) {
            return { ok: false, cardRequired: true, message: 'No card found, Please add a card.' };
        }
        return {
            ok               : true,
            paymentMethodId,
            stripeCustomerId : customer.customerId,
            holdAmount       : 0,
            paymentStatus    : 'card_saved',
        };
    } catch (err) {
        return { ok: false, message: err?.message || 'The saved card could not be checked.' };
    }
};

export const cancelEnergyHold = async (paymentIntentId) => {
    if (!paymentIntentId) return;
    const stripe = stripeClient();
    try {
        const current = await stripe.paymentIntents.retrieve(paymentIntentId);
        if (current.status === 'requires_capture' || OPEN_INTENT.includes(current.status)) {
            await stripe.paymentIntents.cancel(paymentIntentId);
        }
    } catch (err) {
        if (err?.code !== 'payment_intent_unexpected_state') throw err;
    }
};

const captureHold = async (paymentIntentId, captureFils) => {
    const stripe = stripeClient();
    const current = await stripe.paymentIntents.retrieve(paymentIntentId);
    if (current.status === 'succeeded') {
        return { ok: true, capturedFils: current.amount_received || current.amount };
    }
    if (current.status === 'canceled') {
        return { ok: false, message: 'The card hold has already been released.' };
    }
    const captured = await stripe.paymentIntents.capture(paymentIntentId, {
        amount_to_capture: stripeAmount(captureFils),
    });
    if (captured.status !== 'succeeded') {
        return { ok: false, message: 'The charging amount could not be collected from the card hold.' };
    }
    return { ok: true, capturedFils: captured.amount_received || stripeAmount(captureFils) };
};

/**
 * Take the real total from the AED 100 hold and release the rest.
 * Anything above AED 100 is charged with createAutoDebit, the same saved-card charge used by other modules.
 */
export const settlePartnerPayment = async ({ session, finalAed }) => {
    const plan = splitSettlement(finalAed, session.hold_amount);
    let capturedAed = 0;
    let dueAed = 0;
    let paymentStatus = Number(finalAed) > 0 ? 'due' : 'waived';
    let extraPaymentIntentId = session.extra_payment_intent_id || null;

    try {
        if (session.payment_intent_id && plan.cancelHold) {
            await cancelEnergyHold(session.payment_intent_id);
            paymentStatus = 'waived';
        } else if (session.payment_intent_id && plan.captureFils > 0) {
            const captured = await captureHold(session.payment_intent_id, plan.captureFils);
            if (!captured.ok) {
                return {
                    captured_amount         : 0,
                    amount_due              : parseFloat(Number(finalAed).toFixed(2)),
                    payment_status          : 'due',
                    extra_payment_intent_id : extraPaymentIntentId,
                    payment_message         : captured.message,
                };
            }
            capturedAed = filsToAed(captured.capturedFils);
            paymentStatus = 'captured';
        } else if (!session.payment_intent_id && Number(finalAed) <= 0) {
            paymentStatus = 'waived';
        }

        if (plan.extraFils > 0 && session.stripe_customer_id && session.payment_method_id) {
            if (session.extra_payment_intent_id) {
                const stripe = stripeClient();
                const existing = await stripe.paymentIntents.retrieve(session.extra_payment_intent_id);
                if (existing.status === 'succeeded') {
                    capturedAed = parseFloat((capturedAed + filsToAed(existing.amount_received || existing.amount)).toFixed(2));
                    paymentStatus = 'captured';
                }
            } else {
                const extra = await createAutoDebit(
                    session.stripe_customer_id,
                    session.payment_method_id,
                    plan.extraFils
                );
                if (extra?.status === 1 && extra.paymentIntent) {
                    capturedAed = parseFloat((capturedAed + filsToAed(extra.paymentIntent.amount_received || extra.paymentIntent.amount)).toFixed(2));
                    extraPaymentIntentId = extra.paymentIntent.id;
                    paymentStatus = 'captured';
                } else {
                    dueAed = filsToAed(plan.extraFils);
                    paymentStatus = capturedAed > 0 ? 'partial' : 'due';
                }
            }
        } else if (plan.extraFils > 0) {
            dueAed = filsToAed(plan.extraFils);
            paymentStatus = capturedAed > 0 ? 'partial' : 'due';
        }
    } catch (err) {
        const missed = Math.max(0, parseFloat(Number(finalAed).toFixed(2)) - capturedAed);
        return {
            captured_amount         : capturedAed,
            amount_due              : parseFloat(missed.toFixed(2)),
            payment_status          : capturedAed > 0 ? 'partial' : 'due',
            extra_payment_intent_id : extraPaymentIntentId,
            payment_message         : err?.message || 'Payment could not be completed.',
        };
    }

    return {
        captured_amount         : capturedAed,
        amount_due              : dueAed,
        payment_status          : paymentStatus,
        extra_payment_intent_id : extraPaymentIntentId,
        payment_message         : null,
    };
};

export const loadRiderForPayment = (rider_id) => queryDB(
    `SELECT rider_id, rider_name, rider_email, rider_mobile, fcm_token
     FROM riders
     WHERE rider_id = ?
     LIMIT 1`,
    [rider_id]
);
