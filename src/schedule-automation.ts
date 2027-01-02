import type { ScheduleAction } from './objects';
import {
    changeSchedule,
    nextScheduleRun,
    scheduledChargeStopAt,
    scheduleFromConfig,
    type ScheduleSettings,
    WEEKDAYS,
} from './schedule';
import { type ConnectorRef, formatDateTimeKey, formatError, parseClockTime, sameConnector } from './utils';
import type { Wallbox } from './wallbox';

const SCHEDULE = 'automation.schedule';
const SETTINGS = `${SCHEDULE}.settings`;

/** Some vehicles report SuspendedEV for a moment when charging starts. */
const COMPLETION_DELAY_MS = 5 * 60_000;
const STOP_RETRY_MS = 60_000;

/** Starts charging at configured times and stops it after a duration or at an end time. */
export class ScheduleAutomation {
    private enabled = false;
    private charging = false;
    private stopped = false;
    private settings: ScheduleSettings;
    private planId = 0;
    private startTimer: ioBroker.Timeout | undefined;
    private stopTimer: ioBroker.Timeout | undefined;
    private completionTimer: ioBroker.Timeout | undefined;

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly wallbox: Wallbox,
        private readonly completionDelayMs = COMPLETION_DELAY_MS,
    ) {
        this.settings = scheduleFromConfig(adapter.config);
    }

    public async start(enabled: boolean): Promise<void> {
        this.enabled = enabled;
        await this.loadSettings();
        this.charging = Boolean(await this.wallbox.objects.read(`${SCHEDULE}.charging`));
        await this.wallbox.objects.write(`${SCHEDULE}.enabled`, enabled);
    }

    /** Called when the backend is ready: continues a running charge and plans the next one. */
    public async resume(): Promise<void> {
        const ref = this.connector();
        if (this.charging && ref) {
            await this.armStoredStop(ref);
        }
        await this.planNextRun();
    }

    public stop(): void {
        this.stopped = true;
        this.adapter.clearTimeout(this.startTimer);
        this.adapter.clearTimeout(this.stopTimer);
        this.adapter.clearTimeout(this.completionTimer);
    }

    public isEnabled(): boolean {
        return this.enabled;
    }

    public async setEnabled(enabled: boolean): Promise<void> {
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
    public async applySetting(field: string, value: ioBroker.StateValue): Promise<void> {
        try {
            this.settings = changeSchedule(this.settings, field, value);
        } finally {
            // Also shows the value again that is still used if the new one is invalid
            await this.publishSettings();
        }
        await this.planNextRun();
    }

    public async onStatus(ref: ConnectorRef, status: string): Promise<void> {
        if (!this.charging || this.stopped || !sameConnector(ref, this.connector())) {
            return;
        }
        if (!this.stopTimer) {
            await this.armStoredStop(ref);
        }
        if (status !== 'SuspendedEV') {
            this.adapter.clearTimeout(this.completionTimer);
            this.completionTimer = undefined;
        } else if (!this.completionTimer) {
            this.completionTimer = this.adapter.setTimeout(() => {
                this.completionTimer = undefined;
                void this.guard(() => this.finish('completed_by_vehicle'));
            }, this.completionDelayMs);
        }
    }

    public async onManualStop(ref: ConnectorRef): Promise<void> {
        if (this.charging && sameConnector(ref, this.connector())) {
            await this.finish('stopped_manually');
        }
    }

    private connector(): ConnectorRef | undefined {
        const { scheduleChargePointId, scheduleConnectorId } = this.adapter.config;
        return this.wallbox.find(scheduleChargePointId, scheduleConnectorId);
    }

    /**
     * The states keep the schedule across restarts. The configuration of the instance only replaces them
     * if the schedule was changed there since the last start.
     */
    private async loadSettings(): Promise<void> {
        const { scheduleEndTime } = this.adapter.config;
        if (scheduleEndTime?.trim() && !parseClockTime(scheduleEndTime.trim())) {
            this.adapter.log.warn(`Ignoring invalid schedule end time: ${scheduleEndTime}`);
        }

        this.settings = scheduleFromConfig(this.adapter.config);
        const configured = JSON.stringify(this.settings);
        const channel = await this.adapter.getObjectAsync(SETTINGS);
        const isConfigChanged = channel?.native?.configured !== configured;
        if (!isConfigChanged) {
            for (const field of Object.keys(this.settings)) {
                const value = await this.wallbox.objects.read(`${SETTINGS}.${field}`);
                try {
                    this.settings = changeSchedule(this.settings, field, value);
                } catch {
                    // Missing or invalid: the configured value stays
                }
            }
        }
        await this.publishSettings();
        if (isConfigChanged) {
            await this.adapter.extendObjectAsync(SETTINGS, { native: { configured } });
        }
    }

    private async publishSettings(): Promise<void> {
        for (const field of Object.keys(this.settings) as (keyof ScheduleSettings)[]) {
            await this.wallbox.objects.write(`${SETTINGS}.${field}`, this.settings[field]);
        }
    }

    private async planNextRun(): Promise<void> {
        const { objects } = this.wallbox;
        this.adapter.clearTimeout(this.startTimer);
        this.startTimer = undefined;
        if (this.stopped) {
            return;
        }
        const weekdays = WEEKDAYS.flatMap((day, index) => (this.settings[day] ? [index] : []));
        const nextRun = this.enabled ? nextScheduleRun(new Date(), this.settings.startTime, weekdays) : undefined;
        // Several settings may change at once: set the timer before waiting, so that no outdated one remains
        if (nextRun) {
            this.startTimer = this.adapter.setTimeout(
                () => {
                    this.startTimer = undefined;
                    void this.run();
                },
                Math.max(1, nextRun.getTime() - Date.now()),
            );
        }

        const planId = ++this.planId;
        await objects.write(`${SCHEDULE}.active`, Boolean(nextRun));
        if (planId !== this.planId) {
            return;
        }
        await objects.write(`${SCHEDULE}.nextRun`, nextRun ? formatDateTimeKey(nextRun) : '');
        if (planId !== this.planId) {
            return;
        }
        if (nextRun) {
            if (!this.charging) {
                await this.setAction('planned', formatDateTimeKey(nextRun));
            }
        } else if (this.enabled) {
            await this.setAction('not_configured');
        }
    }

    private async run(): Promise<void> {
        await this.guard(() => this.startCharge());
        await this.guard(() => this.planNextRun());
    }

    private async startCharge(): Promise<void> {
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
        await objects.write(`${SCHEDULE}.lastRun`, formatDateTimeKey(startedAt));
        if (result === 'missing_rfid') {
            await this.setAction('remote_start_skipped');
            return;
        }

        this.charging = true;
        await objects.write(`${SCHEDULE}.charging`, true);
        await this.setAction('started', `${current} A`);

        const stopAt = scheduledChargeStopAt(startedAt, durationMinutes, endTime);
        await objects.write(`${SCHEDULE}.stopAt`, stopAt?.toISOString() || '');
        await objects.write(`${SCHEDULE}.stopPending`, Boolean(stopAt));
        this.adapter.clearTimeout(this.stopTimer);
        this.stopTimer = undefined;
        if (stopAt) {
            this.armStop(ref, stopAt.getTime() - Date.now());
            await this.setAction('stop_planned', formatDateTimeKey(stopAt));
        }
        await this.wallbox.backend.refresh();
    }

    private async armStoredStop(ref: ConnectorRef): Promise<void> {
        const stopAt = Date.parse(String(await this.wallbox.objects.read(`${SCHEDULE}.stopAt`)));
        if (Number.isFinite(stopAt)) {
            this.armStop(ref, stopAt - Date.now());
        }
    }

    private armStop(ref: ConnectorRef, delayMs: number): void {
        this.adapter.clearTimeout(this.stopTimer);
        this.stopTimer = this.adapter.setTimeout(
            () => {
                this.stopTimer = undefined;
                void this.stopCharge(ref);
            },
            Math.max(1, delayMs),
        );
    }

    private async stopCharge(ref: ConnectorRef): Promise<void> {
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

    private async finish(action: ScheduleAction): Promise<void> {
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

    private async setAction(action: ScheduleAction, detail = ''): Promise<void> {
        await this.wallbox.objects.write(`${SCHEDULE}.lastAction`, action);
        await this.wallbox.objects.write(`${SCHEDULE}.lastActionDetail`, detail);
    }

    /** Runs a timer callback. Errors must not leave it, otherwise they would terminate the adapter. */
    private async guard(callback: () => Promise<void>): Promise<boolean> {
        try {
            await callback();
            return true;
        } catch (error) {
            if (!this.stopped) {
                this.adapter.log.warn(`Schedule automation failed: ${formatError(error)}`);
                await this.setAction('error', formatError(error)).catch(() => undefined);
            }
            return false;
        }
    }
}
