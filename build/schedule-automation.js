"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.ScheduleAutomation = void 0;
const schedule_1 = require("./schedule");
const utils_1 = require("./utils");
const SCHEDULE = 'automation.schedule';
const SETTINGS = `${SCHEDULE}.settings`;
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
    settings;
    planId = 0;
    startTimer;
    stopTimer;
    completionTimer;
    constructor(adapter, wallbox, completionDelayMs = COMPLETION_DELAY_MS) {
        this.adapter = adapter;
        this.wallbox = wallbox;
        this.completionDelayMs = completionDelayMs;
        this.settings = (0, schedule_1.scheduleFromConfig)(adapter.config);
    }
    async start(enabled) {
        this.enabled = enabled;
        await this.loadSettings();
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
    /** Handles a value that the user wrote to one of the "settings" states. It applies from the next start on. */
    async applySetting(field, value) {
        try {
            this.settings = (0, schedule_1.changeSchedule)(this.settings, field, value);
        }
        finally {
            // Also shows the value again that is still used if the new one is invalid
            await this.publishSettings();
        }
        await this.planNextRun();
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
    /**
     * The states keep the schedule across restarts. The configuration of the instance only replaces them
     * if the schedule was changed there since the last start.
     */
    async loadSettings() {
        const { scheduleEndTime } = this.adapter.config;
        if (scheduleEndTime?.trim() && !(0, utils_1.parseClockTime)(scheduleEndTime.trim())) {
            this.adapter.log.warn(`Ignoring invalid schedule end time: ${scheduleEndTime}`);
        }
        this.settings = (0, schedule_1.scheduleFromConfig)(this.adapter.config);
        const configured = JSON.stringify(this.settings);
        const channel = await this.adapter.getObjectAsync(SETTINGS);
        const isConfigChanged = channel?.native?.configured !== configured;
        if (!isConfigChanged) {
            for (const field of Object.keys(this.settings)) {
                const value = await this.wallbox.objects.read(`${SETTINGS}.${field}`);
                try {
                    this.settings = (0, schedule_1.changeSchedule)(this.settings, field, value);
                }
                catch {
                    // Missing or invalid: the configured value stays
                }
            }
        }
        await this.publishSettings();
        if (isConfigChanged) {
            await this.adapter.extendObjectAsync(SETTINGS, { native: { configured } });
        }
    }
    async publishSettings() {
        for (const field of Object.keys(this.settings)) {
            await this.wallbox.objects.write(`${SETTINGS}.${field}`, this.settings[field]);
        }
    }
    async planNextRun() {
        const { objects } = this.wallbox;
        this.adapter.clearTimeout(this.startTimer);
        this.startTimer = undefined;
        if (this.stopped) {
            return;
        }
        const weekdays = schedule_1.WEEKDAYS.flatMap((day, index) => (this.settings[day] ? [index] : []));
        const nextRun = this.enabled ? (0, schedule_1.nextScheduleRun)(new Date(), this.settings.startTime, weekdays) : undefined;
        // Several settings may change at once: set the timer before waiting, so that no outdated one remains
        if (nextRun) {
            this.startTimer = this.adapter.setTimeout(() => {
                this.startTimer = undefined;
                void this.run();
            }, Math.max(1, nextRun.getTime() - Date.now()));
        }
        const planId = ++this.planId;
        await objects.write(`${SCHEDULE}.active`, Boolean(nextRun));
        if (planId !== this.planId) {
            return;
        }
        await objects.write(`${SCHEDULE}.nextRun`, nextRun ? (0, utils_1.formatDateTimeKey)(nextRun) : '');
        if (planId !== this.planId) {
            return;
        }
        if (nextRun) {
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
        const { current, durationMinutes, endTime } = this.settings;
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
        const stopAt = (0, schedule_1.scheduledChargeStopAt)(startedAt, durationMinutes, endTime);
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