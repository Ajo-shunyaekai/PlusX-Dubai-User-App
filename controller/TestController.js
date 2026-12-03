import path from 'path';
import { fileURLToPath } from 'url';
// import transporter from '../mailer.js';
// import fs from "fs";
import { insertRecord, queryDB, updateRecord } from '../dbUtils.js';
import db from "../config/db.js";  //, { startTransaction, commitTransaction, rollbackTransaction }

import moment from 'moment/moment.js';
import emailQueue from '../emailQueue.js';
import { createNotification, pushNotification, mergeParam } from '../utils.js';

import Stripe from "stripe";
import dotenv from 'dotenv';
dotenv.config();

import { tryCatchErrorHandler } from "../middleware/errorHandler.js";
import client, { io } from '../server.js'; // client: MQTT relay OFF for scan-charge cron
import { PARTNER_SESSION_TABLE } from './api/partnerChargerUtils.js';
import { mockIotOnSessionStop, nextIotSessionId, recordPartnerChargeHistory } from './api/partnerChargerMockIot.js';
import { isManualChargingMode } from './api/partnerChargerMeter.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname  = path.dirname(__filename);
const stripe     = new Stripe(process.env.STRIPE_SECRET_KEY);



import { taskQueue  } from "../taskQueue.js";
export function addTaskQ(fn) {
    return taskQueue.add(fn);
}

export const getPaymentSessionData = async (req, resp) => {
    const { session_id } = mergeParam(req);
    
    try {
        const session = await stripe.checkout.sessions.retrieve(session_id);
        
        if (session.status === 'open') {  //'open',
            // await stripe.checkout.sessions.expire(session_id);
            console.log('Session expired successfully');
            return resp.json({ 
                status : 1, 
                message: `Checkout Session Expired! Your checkout session has expired. Please start a new booking to continue.` 
            });
        }
        if(session.status == 'complete') {
            return resp.json({ status : 0, message: 'Payment received!' }); //paymentdata : session, 

        } else {
            return resp.json({ 
                status : 1, 
                message: `Checkout Session Expired! Your checkout session has expired. Please start a new booking to continue.` 
            });
        }
    } catch (error) {
        return resp.json({ error : error.message });
    }
}

export const getPaymentdetails = async (req, resp) => {
    const {rider_id, payment_intent_id } = mergeParam(req);
    
    try {
        const paymentIntent = await stripe.paymentIntents.retrieve(payment_intent_id);
        
        if(paymentIntent.status == 'succeeded') { //succeeded 
            return resp.json({ status : 1, message: 'Payment received!', code : 200, content : '' }); //paymentdata : paymentIntent, 
        } else {
            // await stripe.paymentIntents.cancel(payment_intent_id);
            return resp.json({ status : 0, message: 'Payment Not received', code : 422, content : `Checkout Session Expired! Your checkout session has expired. Please start a new booking to continue.` });
        }
    } catch (error) {
        return resp.json({ error : error.message });
    }
}

export const stripeWebhook = async (request, response) => {
    
    const endpointSecret = process.env.STRIPE_WEBHOOKS_KEY;
    const sig            = request.headers['stripe-signature'];
    let event;
    // console.log('body :', request.body);
    try {
        event = stripe.webhooks.constructEvent(request.body, sig, endpointSecret);
    } catch (err) {
        console.log('errmsg:', err.message);
        response.status(400).send(`Webhook Error: ${err.message}`);
        return;
    }
    // Handle the event
    const bookingType     = event.data.object.metadata?.booking_type;
    const bookingId       = event.data.object.metadata?.booking_id;
    const userId          = event.data.object.metadata?.user_id;
    const couponCode      = event.data.object.metadata?.coupon_code;
    const sessionId       = event.data.object.id;
    const paymentIntentId = event.data.object.payment_intent || event.data.object.id;
    
    switch (event.type) {
        case 'checkout.session.async_payment_failed':
            const checkoutSessionAsyncPaymentFailed = event.data.object;
            // Then define and call a function to handle the event checkout.session.async_payment_failed
            break;
        case 'checkout.session.async_payment_succeeded':
            
            await BookingConfirm(bookingType, bookingId, paymentIntentId, couponCode);
            // Then define and call a function to handle the event checkout.session.async_payment_succeeded
            break;
        case 'checkout.session.completed':      
            
            await BookingConfirm(bookingType, bookingId, paymentIntentId, couponCode);
            // Then define and call a function to handle the event checkout.session.completed
            break;
        case 'payment_intent.succeeded':
            
            await BookingConfirm(bookingType, bookingId, paymentIntentId, couponCode);
            break;
        case 'checkout.session.expired':
            const checkoutSessionExpired = event.data.object;
            // Then define and call a function to handle the event checkout.session.expired
            break;
        // ... handle other event types
        default:
            console.log(`Unhandled event type ${event.data.object}`);
    }
    // Return a 200 response to acknowledge receipt of the event
    response.status(200).send('success');
    return;
};

const BookingConfirm = async (bookingType, bookingId, paymentIntentId, couponCode) =>  {
    
    switch (bookingType) {
        case 'PCB':
            await portableChargerBookingConfirm(bookingId, paymentIntentId, couponCode);
            break;
        case 'CS':
            await pickAndDropBookingConfirm(bookingId, paymentIntentId, couponCode);
            break;
        case 'RSA':
            await rsaBookingConfirm(bookingId, paymentIntentId, couponCode);
            break;
        case 'SCI':
            await scanChargerInvoiceConfirm(bookingId, paymentIntentId);
            break;
        case 'PCI':
            await partnerChargerInvoiceConfirm(bookingId, paymentIntentId);
            break;
        default:
            console.log('Unknown booking type');
    }
    return false ;
}

const portableChargerBookingConfirm = async (booking_id, payment_intent_id, couponCode ) => {
    // const conn = await startTransaction();
    try { 
        const checkOrder = await queryDB(`
            SELECT 
                pcb.rider_id, pcb.user_name, pcb.country_code, pcb.contact_no, pcb.slot_date, pcb.slot_time, pcb.address, pcb.latitude, pcb.longitude, pcb.service_type, rd.fcm_token, rd.rider_email, pcb.vehicle_data, pcb.current_percent, pcb.package_data
            FROM portable_charger_booking as pcb
            LEFT JOIN riders AS rd ON rd.rider_id = pcb.rider_id
            WHERE pcb.booking_id = ? AND pcb.status = 'PNR'
            LIMIT 1
        `,[ booking_id ]);
        if (!checkOrder) {
            return false;
        }
        const ordHistoryCount = await queryDB(
            'SELECT COUNT(*) as count FROM portable_charger_history WHERE booking_id = ? AND order_status = "CNF"',[booking_id]
        );
        if (ordHistoryCount.count === 0) { 

            const insert = await insertRecord('portable_charger_history', ['booking_id', 'rider_id', 'order_status'], [booking_id, checkOrder.rider_id, 'CNF']);

            if(insert.affectedRows == 0) return false;
            await updateRecord('portable_charger_booking', { status : 'CNF', payment_intent_id}, ['booking_id', 'rider_id'], [booking_id, checkOrder.rider_id] );

            if(couponCode){
                const coupon = await queryDB(`SELECT coupan_percentage FROM coupon WHERE coupan_code = ? LIMIT 1 `, [ couponCode ]); 
        
                let coupan_percentage = coupon.coupan_percentage ;
                await insertRecord('coupon_usage', ['coupan_code', 'user_id', 'booking_id', 'coupan_percentage'], [couponCode, checkOrder.rider_id, booking_id, coupan_percentage]);
            }
            if (checkOrder.service_type.toLowerCase() === "get monthly subscription") {
                await db.execute('UPDATE portable_charger_subscriptions SET total_booking = total_booking + 1 WHERE rider_id = ?', [checkOrder.rider_id]);
            }
            const href    = 'portable_charger_booking/' + booking_id;
            const heading = 'Mobile & Portable EV Charging Service Booking!';
            const desc    = `Booking Confirmed! ${booking_id}`;
            createNotification(heading, desc, heading, 'Rider', 'Admin','', checkOrder.rider_id, href);
            createNotification(heading, desc, heading, 'Admin', 'Rider',  checkOrder.rider_id, '', href);
            pushNotification(checkOrder.fcm_token, heading, desc, 'RDRFCM', href);
        
            const battery_percent  = (checkOrder.current_percent == 1) ? 'More than 10%' : 'Less than 10%' ;
            const packageData      = (checkOrder.package_data && typeof checkOrder.package_data === 'string') ? JSON.parse(checkOrder.package_data) : checkOrder.package_data;
            const chargingFee      = parseFloat(packageData?.price || 0);
            const chargingFeeVat   = (chargingFee + Math.floor(chargingFee * 5) / 100).toFixed(2);
            const packageHtml      = packageData ? `<p>Package Details:</p>
                    <p>Package Name : ${packageData.package_name}</p>
                    <p>Charging Capacity : ${parseFloat(packageData.charging_capacity || 0)} kWh</p>
                    <p>Charging Fee (incl. VAT) : AED ${chargingFeeVat}</p>` : '';
            const htmlUser = `<html>
                <body>
                    <h4>Dear ${checkOrder.user_name},</h4>
                    <p>Thank you for choosing our mobile & portable EV charging service for your EV. We are pleased to confirm that your booking has been successfully received.</p> 
                    <p>Booking Details:</p>
                    <p>Booking ID: ${booking_id}</p>
                    <p>Date and Time of Service: ${moment(checkOrder.slot_date, 'YYYY MM DD').format('D MMM, YYYY,')} ${moment(checkOrder.slot_time, 'HH:mm').format('h:mm A')}</p>
                    ${packageHtml}
                    <p>Vehicle Battery Percentages : ${battery_percent}</p>
                    <p>We look forward to serving you and providing a seamless EV charging experience.</p>
                    <p> Best regards,<br/>PlusX Electric Team </p>
                </body>
            </html>`;
            emailQueue.addEmail(checkOrder.rider_email, 'PlusX Electric App: Booking Confirmation for Your Mobile & Portable EV Charging Service', htmlUser);

            const htmlAdmin = `<html>
                <body>
                    <h4>Dear Admin,</h4>
                    <p>We have received a new booking for our mobile & portable EV charging service. Please find the details below:</p> 
                    <p>Customer Name : ${checkOrder.user_name}</p>
                    <p>Contact No.   : ${checkOrder.country_code}-${checkOrder.contact_no}</p>
                    <p>Address       : ${checkOrder.address}</p>            
                    <p>Service Date & Time : ${moment(checkOrder.slot_date, 'YYYY MM DD').format('D MMM, YYYY,')} ${moment(checkOrder.slot_time, 'HH:mm').format('h:mm A')}</p>       
                    <p>Vechile Details : ${checkOrder.vehicle_data}</p>
                    ${packageHtml}
                    <p>Vehicle Battery Percentages : ${battery_percent}</p> 
                    <a href="https://www.google.com/maps?q=${checkOrder.latitude},${checkOrder.longitude}">Address Link</a><br>
                    <p> Best regards,<br/>PlusX Electric Team </p>
                </body>
            </html>`;
            // emailQueue.addEmail(process.env.MAIL_POD_ADMIN, `Portable Charger Booking - ${booking_id}`, htmlAdmin);
            emailQueue.addEmail([process.env.MAIL_POD_ADMIN, process.env.MAIL_CHINTAN_SHUNYA], `Mobile & Portable EV Charging Service Booking - ${booking_id}`, htmlAdmin);
            
            io.emit('notification-list', {msCount : 1});
            
            return true;
        } else {
            return false;
        }

    } catch(err) {
        // await rollbackTransaction(conn);
        console.error("Transaction failed:", err);
        tryCatchErrorHandler('stripe-POD-confirm', err, []);
    } finally {
        // if (conn) conn.release();
        return true;
    }
};

const pickAndDropBookingConfirm = async (request_id, payment_intent_id, couponCode) => {
    // const conn = await startTransaction();
    console.log('WEbHooks Valet');
    try { 
        
        const checkOrder = await queryDB(`
            SELECT 
                cs.rider_id, cs.pickup_address, cs.pickup_latitude, cs.pickup_longitude, rd.fcm_token, cs.name, cs.slot_date_time, rd.rider_email, cs.vehicle_data, cs.country_code, cs.contact_no 
            FROM 
                charging_service as cs
            LEFT JOIN
                riders AS rd ON rd.rider_id = cs.rider_id
            WHERE 
                cs.request_id = ? AND cs.order_status = 'PNR'
            LIMIT 1
        `,[ request_id ] );

        if (!checkOrder) {
            return false;
        }
        const ordHistoryCount = await queryDB(
            'SELECT COUNT(*) as count FROM charging_service_history WHERE service_id = ? AND order_status = "CNF"',[request_id]
        );
        if (ordHistoryCount.count === 0) { 
            
            const insert = await insertRecord('charging_service_history', ['service_id', 'rider_id', 'order_status'], [request_id, checkOrder.rider_id, 'CNF']);
            
            if(insert.affectedRows == 0) return false;
            await updateRecord('charging_service', { order_status : 'CNF', payment_intent_id }, ['request_id', 'rider_id'], [request_id, checkOrder.rider_id] );
            if(couponCode){
                const coupon = await queryDB(`SELECT coupan_percentage FROM coupon WHERE coupan_code = ? LIMIT 1 `, [ couponCode ]); 
        
                let coupan_percentage = coupon.coupan_percentage ;
                await insertRecord('coupon_usage', ['coupan_code', 'user_id', 'booking_id', 'coupan_percentage'], [couponCode, checkOrder.rider_id, request_id, coupan_percentage]);
            }
            const href    = 'charging_service/' + request_id;
            const heading = 'EV Pick Up & Drop Off Booking!';
            const desc    = `Booking Confirmed! ${request_id}`;
            createNotification(heading, desc, 'Charging Service', 'Rider', 'Admin','', checkOrder.rider_id, href);
            createNotification(heading, desc, 'Charging Service', 'Admin', 'Rider', checkOrder.rider_id, '', href);
            pushNotification(checkOrder.fcm_token, heading, desc, 'RDRFCM', href);
        
            const htmlUser = `<html>
                <body>
                    <h4>Dear ${checkOrder.name},</h4>
                    <p>Thank you for choosing our EV Pickup and Drop Off service. We are pleased to confirm that your booking has been successfully received.</p>
                    <p>Booking Details:</p>
                    
                    <p>Booking ID: ${request_id}</p>
                    <p>Service Date and Time : ${moment(checkOrder.slot_date_time, 'YYYY-MM-DD HH:mm:ss').format('D MMM, YYYY, h:mm A')}</p>
                    <p>Address : ${checkOrder.pickup_address}</p>

                    <p>We look forward to serving you and providing a seamless EV experience.</p>   
                    <p>Best Regards,<br/> PlusX Electric Team </p>
                </body>
            </html>`;
            emailQueue.addEmail(checkOrder.rider_email, 'PlusX Electric App: Booking Confirmation for Your EV Pickup and Drop Off Service', htmlUser);
            
            const htmlAdmin = `<html>
                <body>
                    <h4>Dear Admin,</h4>
                    <p>We have received a new booking for our EV Pickup and Drop-Off service. Please find the details below:</p> 

                    <p>Customer Name : ${checkOrder.name}</p>
                    <p>Contact No.   : ${checkOrder.country_code}-${checkOrder.contact_no}</p>
                    <p>Address       : ${checkOrder.pickup_address}</p>
                    <p>Service Date and Time : ${moment(checkOrder.slot_date_time, 'YYYY-MM-DD HH:mm:ss').format('D MMM, YYYY, h:mm A')}</p>
                    <p>Vehicle Details: ${checkOrder.vehicle_data}</p>
                
                    <a href="https://www.google.com/maps?q=${checkOrder.pickup_latitude},${checkOrder.pickup_longitude}">Address Link</a><br>           
                    <p>Best regards,<br/> PlusX Electric Team </p>
                </body>
            </html>`;
            emailQueue.addEmail(process.env.MAIL_CS_ADMIN, `EV Pickup and Drop-Off - ${request_id}`, htmlAdmin);
            io.emit('notification-list', {msCount : 1});
            return true
        } else {
            return false;
        }
    } catch(err) {
        // await rollbackTransaction(conn);
        console.error("Transaction failed:", err);
        tryCatchErrorHandler(err, []);
        return false;
    } finally {
        // if (conn) conn.release();
        return false
    }
};

const rsaBookingConfirm = async (request_id, payment_intent_id, couponCode) => {
    // const conn = await startTransaction();
    console.log('WEbHooks RSA');
    try { 
        const checkOrder = await queryDB(`
            SELECT 
                rsa.request_id, rsa.rider_id, rsa.name, rsa.country_code, rsa.contact_no, 
                rsa.pickup_address, rsa.pickup_latitude, rsa.pickup_longitude, 
                rd.fcm_token, rd.rider_email, rsa.vehicle_data, rsa.current_percent
            FROM 
                road_assistance as rsa
            LEFT JOIN
                riders AS rd ON rd.rider_id = rsa.rider_id
            WHERE 
                rsa.request_id = ?  AND rsa.order_status = 'PNR'
            LIMIT 1
        `,[ request_id ]);

        if (!checkOrder) {
            return false;
        }
        const ordHistoryCount = await queryDB(
            'SELECT COUNT(*) as count FROM order_history WHERE order_id = ? AND order_status = "CNF"',[request_id]
        );
        if (ordHistoryCount.count === 0) { 

            const insert = await insertRecord('order_history', ['order_id', 'order_status', 'rider_id'], [request_id, 'CNF', checkOrder.rider_id]);
            if(insert.affectedRows == 0) return false;
            
            await updateRecord('road_assistance', { order_status : 'CNF', payment_intent_id}, ['request_id', 'rider_id'], [request_id, checkOrder.rider_id] );
            if(couponCode){
                const coupon = await queryDB(`SELECT coupan_percentage FROM coupon WHERE coupan_code = ? LIMIT 1 `, [ couponCode ]); 
        
                let coupan_percentage = coupon.coupan_percentage ;
                await insertRecord('coupon_usage', ['coupan_code', 'user_id', 'booking_id', 'coupan_percentage'], [couponCode, checkOrder.rider_id, request_id, coupan_percentage]);
            }
            
            const href    = 'road_assistance/' + request_id;
            const heading = 'EV Roadside Assistance';
            const desc    = `Booking Confirmed! ID : ${request_id}`;
            createNotification(heading, desc, 'Roadside Assistance', 'Rider', 'Admin','', checkOrder.rider_id, href);
            createNotification(heading, desc, 'Roadside Assistance', 'Admin', 'Rider',  checkOrder.rider_id, '', href);
            pushNotification(checkOrder.fcm_token, heading, desc, 'RDRFCM', href);
        
            const battery_percent  =   (checkOrder.current_percent == 1) ? 'More than 5%' : '0%' ;
            const htmlUser = `<html>
                <body>
                    <h4>Dear ${checkOrder.name},</h4>
                    <p>Thank you for choosing our Roadside Assistance service for your EV. We are pleased to confirm that your booking has been successfully received.</p> 
                    <p>Booking Details: </p>
                    <p>Booking ID: ${request_id}</p>
                    <p>Address: ${checkOrder.pickup_address}</p>
                    <p>Vehicle Battery Percentages : ${battery_percent}</p>  
                    <p>We look forward to serving you and providing a seamless EV charging experience.</p>
                    <p>Best regards,<br/> PlusX Electric Team </p>
                </body>
            </html>`;
            emailQueue.addEmail(checkOrder.rider_email, 'PlusX Electric App: Booking Confirmation for EV Roadside Assistance Service', htmlUser);
            const htmlAdmin = `<html>
                <body>
                    <h4>Dear Admin,</h4>
                    <p>We have received a new booking for the EV Roadside Assistance service. Please find the details below:</p>
                    <p>Customer Name  : ${checkOrder.name}</p>
                    <p>Contact No.    : ${checkOrder.country_code}-${checkOrder.contact_no}</p>
                    <p>Address        : ${checkOrder.pickup_address}</p>
                    <p>Vechile Details : ${checkOrder.vehicle_data}</p>
                    <p>Vehicle Battery Percentages : ${battery_percent}</p>  
                    <a href="https://www.google.com/maps?q=${checkOrder.pickup_latitude},${checkOrder.pickup_longitude}">Address Link</a><br>           
                    <p>Best regards,<br/> PlusX Electric Team </p>
                </body>
            </html>`;
            
            const adminEmails = [ 
                process.env.MAIL_POD_ADMIN, 
                process.env.MAIL_CHINTAN, 
                process.env.MAIL_NADIA, 
                process.env.MAIL_JAHID, 
                process.env.MAIL_JALAL, 
                process.env.MAIL_ABDUR, 
                process.env.MAIL_ZAKIR, 
                process.env.MAIL_JAVED, 
                process.env.MAIL_CHINTAN_SHUNYA 
            ];
            emailQueue.addEmail(adminEmails, `EV Roadside Assistance Booking - ${request_id}`, htmlAdmin);
            
            io.emit('notification-list', {msCount : 1});
            return true;
        } else {
            return false;
        }
    } catch(err) {
        // await rollbackTransaction(conn);
        console.error("Transaction failed:", err);
        tryCatchErrorHandler('RSA-booking-cnf', err, []);
    } finally {
        // if (conn) conn.release();
        return true;
    }
};

const partnerChargerInvoiceConfirm = async (invoice_id, payment_intent_id) => {
    console.log('Webhooks Partner Charge Invoice');
    try {
        const checkOrder = await queryDB(`
            SELECT invoice_id, rider_id
            FROM partner_charger_invoice
            WHERE invoice_id = ? AND invoice_status = ?
            LIMIT 1
        `, [invoice_id, 0]);

        if (!checkOrder) {
            return false;
        }
        await updateRecord(
            'partner_charger_invoice',
            { invoice_status: 1, payment_intent_id },
            ['invoice_id', 'rider_id'],
            [invoice_id, checkOrder.rider_id]
        );
        return true;
    } catch (err) {
        console.error('partnerChargerInvoiceConfirm:', err);
        tryCatchErrorHandler('stripe-PCI-confirm', err, []);
        return false;
    }
};

const scanChargerInvoiceConfirm = async (invoice_id, payment_intent_id) => {
    console.log('Webhooks Scan Charge Invoice');
    try {
        const checkOrder = await queryDB(`
            SELECT invoice_id, rider_id
            FROM scan_charger_invoice
            WHERE invoice_id = ? AND invoice_status = ?
            LIMIT 1
        `, [invoice_id, 0]);

        if (!checkOrder) {
            return false;
        }
        await updateRecord('scan_charger_invoice', { invoice_status : 1, payment_intent_id }, ['invoice_id', 'rider_id'], [invoice_id, checkOrder.rider_id]);

        return true;
    } catch(err) {
        console.error("Transaction failed:", err);
        tryCatchErrorHandler('stripe-SCI-confirm', err, []);
        return false;
    }
};

export const failedPODBooking = async () => {
    // const conn = await db.getConnection();
    try {
        // await conn.beginTransaction();
        // 1. Insert into destination table
        await db.query(`
            INSERT INTO failed_portable_charger_booking (booking_id, rider_id, vehicle_id, service_name, service_price, service_type, service_feature, user_name, country_code, contact_no, slot, slot_date, slot_time, address, latitude, longitude, status, address_alert, parking_number, parking_floor, address_id, device_name, payment_intent_id, vehicle_data)

            SELECT 
                booking_id, rider_id, vehicle_id, service_name, service_price, service_type, service_feature, user_name, country_code, contact_no, slot, slot_date, slot_time, address, latitude, longitude, status, address_alert, parking_number, parking_floor, address_id, device_name, payment_intent_id, vehicle_data 
            FROM 
                portable_charger_booking
            WHERE status = ? AND created_at < NOW() - INTERVAL 6 MINUTE`, 
        ['PNR']); 
    
        // 2. Delete from source table status payment_intent_id
        await db.query( `DELETE FROM portable_charger_booking WHERE status = ? AND created_at < NOW() - INTERVAL 6 MINUTE`, ['PNR'] );
    
        // await conn.commit();
        // console.log("POD Data moved successfully!");
        return "POD Data moved successfully!";
    
    } catch (err) {
        // await conn.rollback();
        console.error("Transaction failed:", err);
        tryCatchErrorHandler(err, []);
        return false;
    } finally {
        // conn.release();
        console.log("POD Data connection released");
        return "connection released";
    }
};

export const failedValetBooking = async () => {
    // const conn = await db.getConnection();
    try {
        // await conn.beginTransaction();
        // 1. Insert into destination table
        await db.query(`
            INSERT INTO failed_charging_service (request_id, rider_id, name, country_code, contact_no, vehicle_id, slot, slot_date_time, pickup_address, parking_number, parking_floor, price, order_status, pickup_latitude, pickup_longitude, device_name, payment_intent_id, vehicle_data)

            SELECT 
                request_id, rider_id, name, country_code, contact_no, vehicle_id, slot, slot_date_time, pickup_address, parking_number, parking_floor, price, order_status, pickup_latitude, pickup_longitude, device_name, payment_intent_id, vehicle_data 
            FROM 
                charging_service
            WHERE order_status = ? AND created_at < NOW() - INTERVAL 6 MINUTE`, 
        ['PNR']);
    
        // 2. Delete from source table status payment_intent_id
        await db.query( `DELETE FROM charging_service WHERE order_status = ? AND created_at < NOW() - INTERVAL 6 MINUTE`, ['PNR'] );
    
        // await conn.commit();
        // console.log("Valet Data moved successfully!");
        return "Valet Data moved successfully!";
    
    } catch (err) {
        // await conn.rollback();
        console.error("Transaction failed:", err);
        tryCatchErrorHandler('failed-valet-cron', err, []);
        return false;
    } finally {
        // conn.release();
        console.log("Valet Data connection released");
        return "connection released";
    }
};

export const failedRSABooking = async () => {
    // const conn = await db.getConnection();
    try {
        // await conn.beginTransaction();
        // 1. Insert into destination table
        
        await db.query(`
            INSERT INTO failed_road_assistance (request_id, rider_id, vehicle_id, price, name, country_code, contact_no, pickup_address, pickup_latitude, pickup_longitude, order_status, parking_number, parking_floor, address_id, device_name, payment_intent_id, vehicle_data)

            SELECT request_id, rider_id, vehicle_id, price, name, country_code, contact_no, pickup_address, pickup_latitude, pickup_longitude, order_status, parking_number, parking_floor, address_id, device_name, payment_intent_id, vehicle_data 
            FROM 
                road_assistance
            WHERE 
                order_status = ? AND created_at < NOW() - INTERVAL 6 MINUTE`, 
        ['PNR']);
    
        // 2. Delete from source table 
        await db.query( `DELETE FROM road_assistance WHERE order_status = ? AND created_at < NOW() - INTERVAL 6 MINUTE`, ['PNR'] );
    
        // await conn.commit();
        // console.log("RSA Data moved successfully!");
        return "RSA Data moved successfully!";
    
    } catch (err) {
        // await conn.rollback();
        console.error("Transaction failed:", err);
        tryCatchErrorHandler('failed-rsa-cron', err, []);
        return false;
    } finally {
        // conn.release();
        console.log("RSA Data connection released!");
        return "connection released";
    }
};

/**
 * Scan charge — 3-minute plug-in check (cron backup).
 *
 * chargingStart also schedules startChargingCheck via setTimeout after 3 min.
 * That timer is lost on server restart; this cron runs every minute so sessions
 * are still validated from the DB.
 *
 * Logic: status S + started >= 3 min ago → if energy did not increase vs start_kwh,
 * mark Failed (F) and turn charger relay OFF (not plugged in / no draw).
 */

export const communityChargerCheckCron = async () => {
    try {
        
        const [rows] = await db.execute(`
            SELECT
                b.booking_id, b.charger_id, b.start_kwh, b.start_time, b.rider_id,
                (
                    SELECT cc.energy
                    FROM community_chargers cc
                    WHERE cc.charger_id = b.charger_id
                    LIMIT 1
                ) AS current_energy, rd.fcm_token
            FROM scan_charger_booking b
            LEFT JOIN riders AS rd ON rd.rider_id = b.rider_id
            WHERE b.status = 'S' AND b.created_at <= NOW() - INTERVAL 1 MINUTE 
            Having current_energy < 1 `
        );

        for (const row of rows) {

            addTaskQ(async () => { 

                const startKwh         = parseFloat(row.start_kwh) || 0;
                const currentReading   = parseFloat(row.current_energy) || 0;
                const totalConsumption = parseFloat(currentReading) - parseFloat(startKwh);

                const start_time_moment = moment(row.start_time, "YYYY-MM-DD HH:mm:ss", "Asia/Dubai");
                const end_time          = moment().subtract(1, "hour").subtract(30, "minutes");
                const diffInMinutes     = end_time.diff(start_time_moment, "minutes");

                const updtObj = {
                    total_consumption : totalConsumption,
                    total_duration    : diffInMinutes,
                    end_time          : moment(end_time, "YYYY-MM-DD HH:mm:ss").format("YYYY-MM-DD HH:mm:ss"),
                    end_kwh           : currentReading,
                    status            : "C"
                };
                await updateRecord("scan_charger_booking", updtObj, ["booking_id"], [row.booking_id] );

                const href    = 'community_charger_booking/' + row.booking_id;
                const heading = 'Charging Completed!';
                const desc    = `Your vehicle has completed charging.`;
                createNotification(heading, desc, 'Community Charging Booking', 'Rider', 'Admin','', row.rider_id, href);
                pushNotification(row.fcm_token, heading, desc, 'RDRFCM', href);


                client.publish(`/supro/EVONE/${row.charger_id}/DL/RL`, "OFF", { qos: 0, retain: false });
            });
        }
    } catch (err) {
        console.error("scanChargePlugCheckCron error:", err);
        tryCatchErrorHandler("scan-charge-plug-check-cron", err, []);
    }
};

export const communityChargerOngoingCheckCron = async () => {
    try {
        
        const [rows] = await db.execute(`
            SELECT b.booking_id, b.rider_id, rd.fcm_token
            FROM scan_charger_booking b
            LEFT JOIN riders AS rd ON rd.rider_id = b.rider_id
            WHERE b.status = 'S' `
        ); //AND b.created_at <= NOW() - INTERVAL 1 MINUTE   Having current_energy < 1 

        for (const row of rows) {

            addTaskQ(async () => { 

                const href    = 'community_charger_booking/' + row.booking_id;
                const heading = 'Charging in Progress ';
                const desc    = `Your vehicle is currently charging. Please keep an eye on your charging session.`;
                createNotification(heading, desc, 'Community Charging Booking', 'Rider', 'Admin','', row.rider_id, href);
                pushNotification(row.fcm_token, heading, desc, 'RDRFCM', href);

            });
        }
    } catch (err) {
        console.error("scanChargePlugCheckCron error:", err);
        tryCatchErrorHandler("scan-charge-plug-check-cron", err, []);
    }
};

const partnerCronSessionAmounts = (
    charging_type,
    unit_price,
    total_consumption,
    extra_minutes,
    extra_charge_per_min
) => {
    const energy_amount = charging_type === 'Paid'
        ? parseFloat((total_consumption * (parseFloat(unit_price) || 0)).toFixed(4))
        : 0;
    const extra_amount = parseFloat((extra_minutes * (parseFloat(extra_charge_per_min) || 0)).toFixed(4));
    const subtotal = parseFloat((energy_amount + extra_amount).toFixed(4));
    return { energy_amount, extra_amount, subtotal };
};

/**
 * Partner scan charge — same cron backup as communityChargerCheckCron (minute tick).
 * Auto-completes stale low-energy sessions and notifies the rider.
 */
export const partnerChargerCheckCron = async () => {
    try {
        const [rows] = await db.execute(`
            SELECT
                b.booking_id, b.charger_id, b.connector_id, b.start_kwh, b.start_time,
                b.rider_id, b.customer_data, pc.charging_mode,
                (
                    SELECT pch.energy
                    FROM partner_charger_data_history pch
                    WHERE pch.charger_id = b.charger_id AND pch.connector_id = b.connector_id
                    ORDER BY pch.created_at DESC
                    LIMIT 1
                ) AS current_energy,
                rd.fcm_token
            FROM ${PARTNER_SESSION_TABLE} b
            LEFT JOIN riders AS rd ON rd.rider_id = b.rider_id
            LEFT JOIN partner_chargers AS pc ON pc.charger_id = b.charger_id
            WHERE b.status = 'S' AND b.created_at <= NOW() - INTERVAL 1 MINUTE
            HAVING current_energy < 1
        `);

        for (const row of rows) {
            addTaskQ(async () => {
                let currentReading = parseFloat(row.current_energy) || 0;
                const customer_data = typeof row.customer_data === 'string'
                    ? JSON.parse(row.customer_data)
                    : (row.customer_data || {});

                if (customer_data.mock_iot) {
                    const iot_session_id = customer_data.iot_session_id
                        || await nextIotSessionId(row.charger_id);
                    const end_kwh = await mockIotOnSessionStop({
                        charger_id   : row.charger_id,
                        connector_id : row.connector_id,
                        iot_session_id,
                        start_kwh    : row.start_kwh,
                    });
                    currentReading = parseFloat(end_kwh) || currentReading;
                } else if (isManualChargingMode(row.charging_mode)) {
                    const iot_session_id = customer_data.iot_session_id
                        || await nextIotSessionId(row.charger_id);
                    await recordPartnerChargeHistory({
                        charger_id   : row.charger_id,
                        connector_id : row.connector_id,
                        session_id   : iot_session_id,
                        status       : 'completed',
                        energy       : currentReading,
                    });
                }

                const startKwh = parseFloat(row.start_kwh) || 0;
                const totalConsumption = parseFloat((currentReading - startKwh).toFixed(4));

                const start_time_moment = moment(row.start_time, 'YYYY-MM-DD HH:mm:ss', 'Asia/Dubai');
                const end_time          = moment().subtract(1, 'hour').subtract(30, 'minutes');
                const diffInMinutes     = end_time.diff(start_time_moment, 'minutes');

                const allocated_time = Number(customer_data.allocated_time_minutes || 0);
                const extra_minutes  = diffInMinutes > allocated_time ? diffInMinutes - allocated_time : 0;
                const charging_type  = customer_data.charging_type || 'Free';
                const { energy_amount, extra_amount, subtotal } = partnerCronSessionAmounts(
                    charging_type,
                    customer_data.unit_price,
                    totalConsumption,
                    extra_minutes,
                    customer_data.extra_charge_per_min_aed
                );

                await updateRecord(
                    PARTNER_SESSION_TABLE,
                    {
                        total_consumption : totalConsumption,
                        total_duration    : diffInMinutes,
                        extra_minutes,
                        end_time          : moment(end_time).format('YYYY-MM-DD HH:mm:ss'),
                        end_kwh           : currentReading,
                        energy_amount,
                        extra_amount,
                        subtotal,
                        status            : 'C',
                    },
                    ['booking_id'],
                    [row.booking_id]
                );

                const href    = 'partner_charger_booking/' + row.booking_id;
                const heading = 'Charging Completed!';
                const desc    = `Your vehicle has completed charging.`;
                createNotification(heading, desc, 'Partner Charging Booking', 'Rider', 'Admin','', row.rider_id, href);
                pushNotification(row.fcm_token, heading, desc, 'RDRFCM', href);
            });
        }
    } catch (err) {
        console.error('partnerChargerCheckCron error:', err);
        tryCatchErrorHandler('partner-charger-check-cron', err, []);
    }
};

/** Partner scan charge — ongoing session reminders (same schedule as community). */
export const partnerChargerOngoingCheckCron = async () => {
    try {
        const [rows] = await db.execute(`
            SELECT b.booking_id, b.rider_id, rd.fcm_token
            FROM ${PARTNER_SESSION_TABLE} b
            LEFT JOIN riders AS rd ON rd.rider_id = b.rider_id
            WHERE b.status = 'S'
        `);

        for (const row of rows) {
            addTaskQ(async () => {
                const href    = 'partner_charger_booking/' + row.booking_id;
                const heading = 'Charging in Progress ';
                const desc    = `Your vehicle is currently charging. Please keep an eye on your charging session.`;
                createNotification(heading, desc, 'Partner Charging Booking', 'Rider', 'Admin','', row.rider_id, href);
                pushNotification(row.fcm_token, heading, desc, 'RDRFCM', href);
            });
        }
    } catch (err) {
        console.error('partnerChargerOngoingCheckCron error:', err);
        tryCatchErrorHandler('partner-charger-ongoing-cron', err, []);
    }
};