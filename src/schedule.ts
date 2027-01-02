import { clamp, configNumber, MAX_CURRENT, MIN_CURRENT, parseClockTime, strictNumber, validateCurrent } from './utils';

/** Ordered like Date.getDay(). */
export const WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'] as const;

/** One week */
export const MAX_DURATION_MINUTES = 10_080;

type Weekday = (typeof WEEKDAYS)[number];

/** The keys are the names of the states below automation.schedule.settings. */
export interface ScheduleSettings extends Record<Weekday, boolean> {
    startTime: string;
    endTime: string;
    durationMinutes: number;
    current: number;
}

/** Returns the time as HH:mm, or undefined if it is not valid. */
function normalizeTime(value: unknown): string | undefined {
    const time = typeof value === 'string' ? parseClockTime(value.trim()) : undefined;
    return time && `${String(time.hours).padStart(2, '0')}:${String(time.minutes).padStart(2, '0')}`;
}

export function scheduleFromConfig(config: ioBroker.AdapterConfig): ScheduleSettings {
    return {
        startTime: normalizeTime(config.scheduleTime) ?? '',
        endTime: normalizeTime(config.scheduleEndTime) ?? '',
        durationMinutes: clamp(Math.floor(configNumber(config.scheduleDurationMinutes, 0)), 0, MAX_DURATION_MINUTES),
        current: clamp(Math.trunc(configNumber(config.scheduleCurrent, 16)), MIN_CURRENT, MAX_CURRENT),
        sunday: Boolean(config.scheduleSunday),
        monday: Boolean(config.scheduleMonday),
        tuesday: Boolean(config.scheduleTuesday),
        wednesday: Boolean(config.scheduleWednesday),
        thursday: Boolean(config.scheduleThursday),
        friday: Boolean(config.scheduleFriday),
        saturday: Boolean(config.scheduleSaturday),
    };
}

/** Checks a value of a state and returns the settings with this value. */
export function changeSchedule(
    settings: ScheduleSettings,
    field: string,
    value: ioBroker.StateValue,
): ScheduleSettings {
    if (field === 'startTime' || field === 'endTime') {
        const isEmptyEnd = field === 'endTime' && (value === null || String(value).trim() === '');
        const time = isEmptyEnd ? '' : normalizeTime(value);
        if (time === undefined) {
            throw new Error(`Invalid ${field} value ${String(value)}: expected a time like 22:30`);
        }
        return { ...settings, [field]: time };
    }
    if (field === 'durationMinutes') {
        const minutes = strictNumber(value);
        if (minutes === null || minutes < 0 || minutes > MAX_DURATION_MINUTES) {
            throw new Error(`Invalid durationMinutes value ${String(value)}: allowed are 0 to ${MAX_DURATION_MINUTES}`);
        }
        return { ...settings, durationMinutes: Math.floor(minutes) };
    }
    if (field === 'current') {
        return { ...settings, current: validateCurrent(value) };
    }
    if (WEEKDAYS.some(day => day === field)) {
        // Some widgets write numbers or texts instead of true and false
        const isSelected = ['true', '1'].includes(String(value));
        if (!isSelected && !['false', '0'].includes(String(value))) {
            throw new Error(`Invalid ${field} value ${String(value)}: allowed are true and false`);
        }
        return { ...settings, [field]: isSelected };
    }
    throw new Error('Unknown setting');
}

/** Next start time of the weekly schedule. Weekdays are numbered like Date.getDay(). */
export function nextScheduleRun(now: Date, time: string | undefined, weekdays: number[]): Date | undefined {
    const start = parseClockTime((time || '').trim());
    if (!start || !weekdays.length) {
        return undefined;
    }
    for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
        const candidate = new Date(now);
        candidate.setDate(now.getDate() + dayOffset);
        candidate.setHours(start.hours, start.minutes, 0, 0);
        if (candidate.getTime() > now.getTime() && weekdays.includes(candidate.getDay())) {
            return candidate;
        }
    }
    return undefined;
}

/** Earlier one of the maximum duration and the fixed end time, if any of them is configured. */
export function scheduledChargeStopAt(
    startedAt: Date,
    durationMinutes: number,
    endTime: string | undefined,
): Date | undefined {
    const stopTimes: number[] = [];
    const duration = Math.max(0, Math.floor(durationMinutes));
    if (duration > 0) {
        stopTimes.push(startedAt.getTime() + duration * 60_000);
    }

    const end = parseClockTime((endTime || '').trim());
    if (end) {
        const fixedEnd = new Date(startedAt);
        fixedEnd.setHours(end.hours, end.minutes, 0, 0);
        if (fixedEnd.getTime() <= startedAt.getTime()) {
            fixedEnd.setDate(fixedEnd.getDate() + 1);
        }
        stopTimes.push(fixedEnd.getTime());
    }
    return stopTimes.length ? new Date(Math.min(...stopTimes)) : undefined;
}
