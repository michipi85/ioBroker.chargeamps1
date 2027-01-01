import { ChargeAmpsApiError } from './chargeamps-api';

export interface ConnectorRef {
    chargePointId: string;
    connectorId: number;
}

export const MIN_CURRENT = 6;
export const MAX_CURRENT = 32;
export const CONNECTOR_MODES = ['On', 'Off', 'Schedule'];
export const DIMMER_VALUES = ['off', 'low', 'medium', 'high'];

export function objectId(value: string): string {
    return value.replace(/[^a-zA-Z0-9_-]/g, '_');
}

export function connectorKey(ref: ConnectorRef): string {
    return `${ref.chargePointId}:${ref.connectorId}`;
}

export function sameConnector(a: ConnectorRef | undefined, b: ConnectorRef | undefined): boolean {
    return Boolean(a && b && connectorKey(a) === connectorKey(b));
}

export function arrayValue(value: unknown): Record<string, unknown>[] {
    return Array.isArray(value)
        ? value.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === 'object')
        : [];
}

/** Converts OCPP and configuration values to text without printing "[object Object]". */
export function text(value: unknown, fallback = ''): string {
    return typeof value === 'string' && value ? value : typeof value === 'number' ? String(value) : fallback;
}

/** Splits a comma, semicolon or whitespace separated list. */
export function parseList(value: string | undefined): string[] {
    return (value || '')
        .split(/[\s,;]+/)
        .map(item => item.trim())
        .filter(Boolean);
}

/** Like Number(), but null, booleans and empty strings are not a number instead of 0. */
export function strictNumber(value: unknown): number | null {
    if (typeof value === 'number') {
        return Number.isFinite(value) ? value : null;
    }
    if (typeof value === 'string' && value.trim()) {
        const number = Number(value);
        return Number.isFinite(number) ? number : null;
    }
    return null;
}

export function configNumber(value: unknown, fallback: number): number {
    return strictNumber(value) ?? fallback;
}

export function clamp(value: number, min: number, max: number): number {
    return Math.min(Math.max(value, min), max);
}

/** Validates a charging current that is about to be sent to the wallbox. */
export function validateCurrent(value: unknown): number {
    const number = strictNumber(value);
    const current = number === null ? NaN : Math.trunc(number);
    if (!(current >= MIN_CURRENT && current <= MAX_CURRENT)) {
        throw new Error(`Invalid maxCurrent value ${String(value)}: allowed are ${MIN_CURRENT} to ${MAX_CURRENT} A`);
    }
    return current;
}

export function validateOption(name: string, value: unknown, allowed: string[]): string {
    const match = allowed.find(item => item.toLowerCase() === text(value).toLowerCase());
    if (!match) {
        throw new Error(`Invalid ${name} value ${String(value)}: allowed are ${allowed.join(', ')}`);
    }
    return match;
}

export function roundKwh(value: number): number {
    return Math.round(value * 1000) / 1000;
}

export function formatDayKey(date: Date): string {
    const month = String(date.getMonth() + 1).padStart(2, '0');
    const day = String(date.getDate()).padStart(2, '0');
    return `${date.getFullYear()}-${month}-${day}`;
}

/** The start of the next day in local time, also on days with a clock change. */
export function nextMidnight(date: Date): Date {
    return new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1);
}

export function formatDateTimeKey(date: Date): string {
    const hours = String(date.getHours()).padStart(2, '0');
    const minutes = String(date.getMinutes()).padStart(2, '0');
    return `${formatDayKey(date)} ${hours}:${minutes}`;
}

export function parseClockTime(value: string): { hours: number; minutes: number; seconds: number } | undefined {
    const match = value.match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
    return match ? { hours: Number(match[1]), minutes: Number(match[2]), seconds: Number(match[3] || 0) } : undefined;
}

export function parseForeignDate(value: ioBroker.StateValue | undefined, reference: Date): Date | null {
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

function parseLocalDateTime(value: string): Date | null {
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

export function rfidLength(rfid: string, format: string | undefined, configuredLength: number): number {
    const isHex = (format || 'Hex').toLowerCase() === 'hex';
    const hex = rfid.replace(/[^a-fA-F0-9]/g, '');
    if (Number.isFinite(configuredLength) && configuredLength > 0) {
        return isHex && configuredLength === hex.length && hex.length % 2 === 0 ? hex.length / 2 : configuredLength;
    }
    return isHex ? Math.ceil(hex.length / 2) : rfid.length;
}

export function formatError(error: unknown): string {
    if (error instanceof ChargeAmpsApiError) {
        return `${error.message}${error.body ? `: ${error.body.slice(0, 500)}` : ''}`;
    }
    return error instanceof Error ? error.message : String(error);
}
