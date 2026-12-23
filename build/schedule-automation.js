"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScheduleAutomation = void 0;
const schedule_1 = require("./schedule");
const utils_1 = require("./utils");
const SCHEDULE = 'automation.schedule';
/** Some vehicles report SuspendedEV for a moment when charging starts. */
const COMPLETION_DELAY_MS = 5 * 60_000;
const STOP_RETRY_MS = 60_000;
/** Starts charging at configured times and stops it after a duration or at an end time. */
class ScheduleAutomation {
    adapter;
    wallbox;
    completionDelayMs;
    enabled = false;
    charging = false;
    stopped = false;
    startTimer;
    stopTimer;
    completionTimer;
    constructor(adapter, wallbox, completionDelayMs = COMPLETION_DELAY_MS) {
        this.adapter = adapter;
        this.wallbox = wallbox;
        this.completionDelayMs = completionDelayMs;
    }
    async start(enabled) {
        this.enabled = enabled;
        this.charging = Boolean(await this.wallbox.objects.read(`${SCHEDULE}.charging`));
        await this.wallbox.objects.write(`${SCHEDULE}.enabled`, enabled);
    }
    /** Called when the backend is ready: continues a running charge and plans the next one. */
    async resume() {
        const ref = this.connector();
        if (this.charging && ref) {
            await this.armStoredStop(ref);
        }
        await this.planNextRun();
    }
    stop() {
        this.stopped = true;
        this.adapter.clearTimeout(this.startTimer);
        this.adapter.clearTimeout(this.stopTimer);
        this.adapter.clearTimeout(this.completionTimer);
    }
    isEnabled() {
        return this.enabled;
    }
    async setEnabled(enabled) {
        const isAllowed = enabled && this.adapter.config.scheduleAutomationEnabled;
        if (enabled && !isAllowed) {
            this.adapter.log.warn('Schedule automation has to be enabled in the settings of the instance first');
        }
        this.enabled = isAllowed;
        await this.wallbox.objects.write(`${SCHEDULE}.enabled`, isAllowed);
        await this.planNextRun();
        if (!enabled) {
            await this.setAction('disabled_manually');
        }
    }
    async onStatus(ref, status) {
        if (!this.charging || this.stopped || !(0, utils_1.sameConnector)(ref, this.connector())) {
            return;
        }
        if (!this.stopTimer) {
            await this.armStoredStop(ref);
        }
        if (status !== 'SuspendedEV') {
            this.adapter.clearTimeout(this.completionTimer);
            this.completionTimer = undefined;
        }
        else if (!this.completionTimer) {
            this.completionTimer = this.adapter.setTimeout(() => {
                this.completionTimer = undefined;
                void this.guard(() => this.finish('completed_by_vehicle'));
            }, this.completionDelayMs);
        }
    }
    async onManualStop(ref) {
        if (this.charging && (0, utils_1.sameConnector)(ref, this.connector())) {
            await this.finish('stopped_manually');
        }
    }
    connector() {
        const { scheduleChargePointId, scheduleConnectorId } = this.adapter.config;
        return this.wallbox.find(scheduleChargePointId, scheduleConnectorId);
    }
    weekdays() {
        const { config } = this.adapter;
        return [
            config.scheduleSunday,
            config.scheduleMonday,
            config.scheduleTuesday,
            config.scheduleWednesday,
            config.scheduleThursday,
            config.scheduleFriday,
            config.scheduleSaturday,
        ].flatMap((isSelected, day) => (isSelected ? [day] : []));
    }
    async planNextRun() {
        const { objects } = this.wallbox;
        this.adapter.clearTimeout(this.startTimer);
        this.startTimer = undefined;
        if (this.stopped) {
            return;
        }
        const nextRun = this.enabled
            ? (0, schedule_1.nextScheduleRun)(new Date(), this.adapter.config.scheduleTime, this.weekdays())
            : undefined;
        await objects.write(`${SCHEDULE}.active`, Boolean(nextRun));
        await objects.write(`${SCHEDULE}.nextRun`, nextRun ? (0, utils_1.formatDateTimeKey)(nextRun) : '');
        if (nextRun) {
            this.startTimer = this.adapter.setTimeout(() => {
                this.startTimer = undefined;
                void this.run();
            }, Math.max(1, nextRun.getTime() - Date.now()));
            if (!this.charging) {
                await this.setAction('planned', (0, utils_1.formatDateTimeKey)(nextRun));
            }
        }
        else if (this.enabled) {
            await this.setAction('not_configured');
        }
    }
    async run() {
        await this.guard(() => this.startCharge());
        await this.guard(() => this.planNextRun());
    }
    async startCharge() {
        const { objects } = this.wallbox;
        const ref = this.connector();
        if (!ref) {
            this.adapter.log.warn('Scheduled charge skipped: the connector is not known');
            await this.setAction('connector_not_ready');
            return;
        }
        const current = (0, utils_1.clamp)(Math.trunc((0, utils_1.configNumber)(this.adapter.config.scheduleCurrent, 16)), utils_1.MIN_CURRENT, utils_1.MAX_CURRENT);
        await this.wallbox.setCurrent(ref, current);
        const result = await this.wallbox.remoteStart(ref);
        const startedAt = new Date();
        await objects.write(`${SCHEDULE}.lastRun`, (0, utils_1.formatDateTimeKey)(startedAt));
        if (result === 'missing_rfid') {
            await this.setAction('remote_start_skipped');
            return;
        }
        this.charging = true;
        await objects.write(`${SCHEDULE}.charging`, true);
        await this.setAction('started', `${current} A`);
        const { scheduleDurationMinutes, scheduleEndTime } = this.adapter.config;
        const endTime = scheduleEndTime?.trim();
        if (endTime && !(0, utils_1.parseClockTime)(endTime)) {
            this.adapter.log.warn(`Ignoring invalid schedule end time: ${endTime}`);
        }
        const stopAt = (0, schedule_1.scheduledChargeStopAt)(startedAt, (0, utils_1.configNumber)(scheduleDurationMinutes, 0), endTime);
        await objects.write(`${SCHEDULE}.stopAt`, stopAt?.toISOString() || '');
        await objects.write(`${SCHEDULE}.stopPending`, Boolean(stopAt));
        this.adapter.clearTimeout(this.stopTimer);
        this.stopTimer = undefined;
        if (stopAt) {
            this.armStop(ref, stopAt.getTime() - Date.now());
            await this.setAction('stop_planned', (0, utils_1.formatDateTimeKey)(stopAt));
        }
        await this.wallbox.backend.refresh();
    }
    async armStoredStop(ref) {
        const stopAt = Date.parse(String(await this.wallbox.objects.read(`${SCHEDULE}.stopAt`)));
        if (Number.isFinite(stopAt)) {
            this.armStop(ref, stopAt - Date.now());
        }
    }
    armStop(ref, delayMs) {
        this.adapter.clearTimeout(this.stopTimer);
        this.stopTimer = this.adapter.setTimeout(() => {
            this.stopTimer = undefined;
            void this.stopCharge(ref);
        }, Math.max(1, delayMs));
    }
    async stopCharge(ref) {
        if (!this.charging) {
            return;
        }
        const isStopped = await this.guard(async () => {
            const status = this.wallbox.getStatus(ref)?.status;
            if (status === 'SuspendedEV') {
                await this.finish('completed_by_vehicle');
                return;
            }
            await this.wallbox.backend.remoteStop(ref);
            await this.finish('stopped_automatically');
            await this.wallbox.backend.refresh();
        });
        if (!isStopped && this.charging && !this.stopped) {
            this.armStop(ref, STOP_RETRY_MS);
        }
    }
    async finish(action) {
        const { objects } = this.wallbox;
        this.adapter.clearTimeout(this.stopTimer);
        this.adapter.clearTimeout(this.completionTimer);
        this.stopTimer = undefined;
        this.completionTimer = undefined;
        this.charging = false;
        await objects.write(`${SCHEDULE}.charging`, false);
        await objects.write(`${SCHEDULE}.stopAt`, '');
        await objects.write(`${SCHEDULE}.stopPending`, false);
        await this.setAction(action);
    }
    async setAction(action, detail = '') {
        await this.wallbox.objects.write(`${SCHEDULE}.lastAction`, action);
        await this.wallbox.objects.write(`${SCHEDULE}.lastActionDetail`, detail);
    }
    /** Runs a timer callback. Errors must not leave it, otherwise they would terminate the adapter. */
    async guard(callback) {
        try {
            await callback();
            return true;
        }
        catch (error) {
            if (!this.stopped) {
                this.adapter.log.warn(`Schedule automation failed: ${(0, utils_1.formatError)(error)}`);
                await this.setAction('error', (0, utils_1.formatError)(error)).catch(() => undefined);
            }
            return false;
        }
    }
}
exports.ScheduleAutomation = ScheduleAutomation;
//# sourceMappingURL=schedule-automation.js.map