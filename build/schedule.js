"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.MAX_DURATION_MINUTES = exports.WEEKDAYS = void 0;
exports.scheduleFromConfig = scheduleFromConfig;
exports.changeSchedule = changeSchedule;
exports.nextScheduleRun = nextScheduleRun;
exports.scheduledChargeStopAt = scheduledChargeStopAt;
const utils_1 = require("./utils");
/** Ordered like Date.getDay(). */
exports.WEEKDAYS = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
/** One week */
exports.MAX_DURATION_MINUTES = 10_080;
/** Returns the time as HH:mm, or undefined if it is not valid. */
function normalizeTime(value) {
    const time = typeof value === 'string' ? (0, utils_1.parseClockTime)(value.trim()) : undefined;
    return time && `${String(time.hours).padStart(2, '0')}:${String(time.minutes).padStart(2, '0')}`;
}
function scheduleFromConfig(config) {
    return {
        startTime: normalizeTime(config.scheduleTime) ?? '',
        endTime: normalizeTime(config.scheduleEndTime) ?? '',
        durationMinutes: (0, utils_1.clamp)(Math.floor((0, utils_1.configNumber)(config.scheduleDurationMinutes, 0)), 0, exports.MAX_DURATION_MINUTES),
        current: (0, utils_1.clamp)(Math.trunc((0, utils_1.configNumber)(config.scheduleCurrent, 16)), utils_1.MIN_CURRENT, utils_1.MAX_CURRENT),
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
function changeSchedule(settings, field, value) {
    if (field === 'startTime' || field === 'endTime') {
        const isEmptyEnd = field === 'endTime' && (value === null || String(value).trim() === '');
        const time = isEmptyEnd ? '' : normalizeTime(value);
        if (time === undefined) {
            throw new Error(`Invalid ${field} value ${String(value)}: expected a time like 22:30`);
        }
        return { ...settings, [field]: time };
    }
    if (field === 'durationMinutes') {
        const minutes = (0, utils_1.strictNumber)(value);
        if (minutes === null || minutes < 0 || minutes > exports.MAX_DURATION_MINUTES) {
            throw new Error(`Invalid durationMinutes value ${String(value)}: allowed are 0 to ${exports.MAX_DURATION_MINUTES}`);
        }
        return { ...settings, durationMinutes: Math.floor(minutes) };
    }
    if (field === 'current') {
        return { ...settings, current: (0, utils_1.validateCurrent)(value) };
    }
    if (exports.WEEKDAYS.some(day => day === field)) {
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
function nextScheduleRun(now, time, weekdays) {
    const start = (0, utils_1.parseClockTime)((time || '').trim());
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
function scheduledChargeStopAt(startedAt, durationMinutes, endTime) {
    const stopTimes = [];
    const duration = Math.max(0, Math.floor(durationMinutes));
    if (duration > 0) {
        stopTimes.push(startedAt.getTime() + duration * 60_000);
    }
    const end = (0, utils_1.parseClockTime)((endTime || '').trim());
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
//# sourceMappingURL=schedule.js.map