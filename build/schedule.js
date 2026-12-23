"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.nextScheduleRun = nextScheduleRun;
exports.scheduledChargeStopAt = scheduledChargeStopAt;
const utils_1 = require("./utils");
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