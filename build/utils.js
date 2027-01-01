"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.DIMMER_VALUES = exports.CONNECTOR_MODES = exports.MAX_CURRENT = exports.MIN_CURRENT = void 0;
exports.objectId = objectId;
exports.connectorKey = connectorKey;
exports.sameConnector = sameConnector;
exports.arrayValue = arrayValue;
exports.text = text;
exports.parseList = parseList;
exports.strictNumber = strictNumber;
exports.configNumber = configNumber;
exports.clamp = clamp;
exports.validateCurrent = validateCurrent;
exports.validateOption = validateOption;
exports.roundKwh = roundKwh;
exports.formatDayKey = formatDayKey;
exports.nextMidnight = nextMidnight;
exports.formatDateTimeKey = formatDateTimeKey;
exports.parseClockTime = parseClockTime;
exports.parseForeignDate = parseForeignDate;
exports.rfidLength = rfidLength;
exports.formatError = formatError;
const chargeamps_api_1 = require("./chargeamps-api");
exports.MIN_CURRENT = 6;
exports.MAX_CURRENT = 32;
exports.CONNECTOR_MODES = ['On', 'Off', 'Schedule'];
exports.DIMMER_VALUES = ['off', 'low', 'medium', 'high'];
function objectId(value) {
    return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}
function connectorKey(ref) {
    return `${ref.chargePointId}:${ref.connectorId}`;
}
function sameConnector(a, b) {
    return Boolean(a && b && connectorKey(a) === connectorKey(b));
}
function arrayValue(value) {
    return Array.isArray(value)
        ? value.filter((item) => Boolean(item) && typeof item === 'object')
        : [];
}
/** Converts OCPP and configuration values to text without printing "[object Object]". */
function text(value, fallback = '') {
    return typeof value === 'string' && value ? value : typeof value === 'number' ? String(value) : fallback;
}
/** Splits a comma, semicolon or whitespace separated list. */
function parseList(value) {
    return (value || '')
        .split(/[\s,;]+/)
        .map(item => item.trim())
        .filter(Boolean);
}
/** Like Number(), but null, booleans and empty strings are not a number instead of 0. */
function strictNumber(value) {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string' && value.trim()) {
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }
    return null;
}
function configNumber(value, fallback) {
    return strictNumber(value) ?? fallback;
}
function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}
/** Validates a charging current that is about to be sent to the wallbox. */
function validateCurrent(value) {
    const number = strictNumber(value);
    const current = number === null ? NaN : Math.trunc(number);
    if (!(current >= exports.MIN_CURRENT && current <= exports.MAX_CURRENT)) {
        throw new Error(`Invalid maxCurrent value ${String(value)}: allowed are ${exports.MIN_CURRENT} to ${exports.MAX_CURRENT} A`);
    }
    return current;
}
function validateOption(name, value, allowed) {
    const match = allowed.find(item => item.toLowerCase() === text(value).toLowerCase());
    if (!match) {
        throw new Error(`Invalid ${name} value ${String(value)}: allowed are ${allowed.join(', ')}`);
    }
    return match;
}
function roundKwh(value) {
    return Math.round(value * 1000) / 1000;
}
function formatDayKey(date) {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}
/** The start of the next day in local time, also on days with a clock change. */
function nextMidnight(date) {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}
function formatDateTimeKey(date) {
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${formatDayKey(date)} ${hours}:${minutes}`;
}
function parseClockTime(value) {
    const match = value.match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
    return match ? { hours: Number(match[1]), minutes: Number(match[2]), seconds: Number(match[3] || 0) } : undefined;
}
function parseForeignDate(value, reference) {
    if (typeof value === 'number') {
        const date = new Date(value < 100_000_000_000 ? value * 1000 : value);
        return Number.isNaN(date.getTime()) ? null : date;
    }
    if (typeof value !== 'string' || !value.trim()) {
        return null;
    }
    const trimmed = value.trim();
    if (/^\d+$/.test(trimmed)) {
        return parseForeignDate(Number(trimmed), reference);
    }
    const time = parseClockTime(trimmed);
    if (time) {
        const date = new Date(reference);
        date.setHours(time.hours, time.minutes, time.seconds, 0);
        return date;
    }
    const localDate = parseLocalDateTime(trimmed);
    if (localDate) {
        return localDate;
    }
    const timestamp = Date.parse(trimmed);
    return Number.isFinite(timestamp) ? new Date(timestamp) : null;
}
function parseLocalDateTime(value) {
    const match = value.match(/^(\d{1,4})[.-](\d{1,2})[.-](\d{1,4}),?\s+([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
    if (!match) {
        return null;
    }
    const yearFirst = match[1].length === 4;
    const year = Number(yearFirst ? match[1] : match[3]);
    const month = Number(match[2]);
    const day = Number(yearFirst ? match[3] : match[1]);
    const date = new Date(year, month - 1, day, Number(match[4]), Number(match[5]), Number(match[6] || 0), 0);
    return date.getFullYear() === year && date.getMonth() === month - 1 && date.getDate() === day ? date : null;
}
function rfidLength(rfid, format, configuredLength) {
    const isHex = (format || 'Hex').toLowerCase() === 'hex';
    const hex = rfid.replace(/[^a-fA-F0-9]/g, '');
    if (Number.isFinite(configuredLength) && configuredLength > 0) {
        return isHex && configuredLength === hex.length && hex.length % 2 === 0 ? hex.length / 2 : configuredLength;
    }
    return isHex ? Math.ceil(hex.length / 2) : rfid.length;
}
function formatError(error) {
    if (error instanceof chargeamps_api_1.ChargeAmpsApiError) {
        return `${error.message}${error.body ? `: ${error.body.slice(0, 500)}` : ''}`;
    }
    return error instanceof Error ? error.message : String(error);
}
//# sourceMappingURL=utils.js.map