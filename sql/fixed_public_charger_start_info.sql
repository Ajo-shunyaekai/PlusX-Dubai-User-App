-- =====================================================================
-- Fixed public charger — "How to start charging" Information screen
-- App reads this from GET /fixed-public-charger-start-info
-- {hold_amount} is replaced with the current AED hold amount.
-- =====================================================================

INSERT INTO `response_module` (`name`, `sub_module`, `status`, `heading`)
SELECT 'fixed-public-charger', '', 1, 'How to start charging'
WHERE NOT EXISTS (
    SELECT 1 FROM `response_module`
    WHERE `name` = 'fixed-public-charger'
      AND (`sub_module` IS NULL OR `sub_module` = '')
);

INSERT INTO `response_content` (`module_name`, `response_type`, `sub_module`, `content`, `additional_content`, `status`)
SELECT 'fixed-public-charger', 'start-info', 'Reach the charger',
       'Go to the PlusX station and stay near the charger. Keep location on so the app can confirm you are there.',
       '1', 1
WHERE NOT EXISTS (
    SELECT 1 FROM `response_content`
    WHERE `module_name` = 'fixed-public-charger' AND `response_type` = 'start-info'
      AND `additional_content` = '1'
);

INSERT INTO `response_content` (`module_name`, `response_type`, `sub_module`, `content`, `additional_content`, `status`)
SELECT 'fixed-public-charger', 'start-info', 'Add a card',
       'We will hold AED {hold_amount} on your card. After your session we settle the amount and release the rest back to your account.',
       '2', 1
WHERE NOT EXISTS (
    SELECT 1 FROM `response_content`
    WHERE `module_name` = 'fixed-public-charger' AND `response_type` = 'start-info'
      AND `additional_content` = '2'
);

INSERT INTO `response_content` (`module_name`, `response_type`, `sub_module`, `content`, `additional_content`, `status`)
SELECT 'fixed-public-charger', 'start-info', 'Plug in your vehicle',
       'Make sure the charger gun is connected to your vehicle before you scan.',
       '3', 1
WHERE NOT EXISTS (
    SELECT 1 FROM `response_content`
    WHERE `module_name` = 'fixed-public-charger' AND `response_type` = 'start-info'
      AND `additional_content` = '3'
);

INSERT INTO `response_content` (`module_name`, `response_type`, `sub_module`, `content`, `additional_content`, `status`)
SELECT 'fixed-public-charger', 'start-info', 'Scan the QR code',
       'Scan the QR on the charger. Your charging session starts right away.',
       '4', 1
WHERE NOT EXISTS (
    SELECT 1 FROM `response_content`
    WHERE `module_name` = 'fixed-public-charger' AND `response_type` = 'start-info'
      AND `additional_content` = '4'
);
