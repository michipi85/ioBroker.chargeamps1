import type { ScheduleAction } from './objects';
import { nextScheduleRun, scheduledChargeStopAt } from './schedule';
import {
    clamp,
    configNumber,
    type ConnectorRef,
    formatDateTimeKey,
    formatError,
    MAX_CURRENT,
    MIN_CURRENT,
    parseClockTime,
    sameConnector,
} from './utils';
import type { Wallbox } from './wallbox';

const SCHEDULE = 'automation.schedule';

/** Some vehicles report SuspendedEV for a moment when charging starts. */
const COMPLETION_DELAY_MS = 5 * 60_000;
const STOP_RETRY_MS = 60_000;

/** Starts charging at configured times and stops it after a duration or at an end time. */
export class ScheduleAutomation {
    private enabled = false;
    private charging = false;
    private stopped = false;
    private startTimer: ioBroker.Timeout | undefined;
    private stopTimer: ioBroker.Timeout | undefined;
    private completionTimer: ioBroker.Timeout | undefined;

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly wallbox: Wallbox,
        private readonly completionDelayMs = COMPLETION_DELAY_MS,
    ) {}

    public async start(enabled: boolean): Promise<void> {
        this.enabled = enabled;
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

    private weekdays(): number[] {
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

    private async planNextRun(): Promise<void> {
        const { objects } = this.wallbox;
        this.adapter.clearTimeout(this.startTimer);
        this.startTimer = undefined;
        if (this.stopped) {
            return;
        }
        const nextRun = this.enabled
            ? nextScheduleRun(new Date(), this.adapter.config.scheduleTime, this.weekdays())
            : undefined;
        await objects.write(`${SCHEDULE}.active`, Boolean(nextRun));
        await objects.write(`${SCHEDULE}.nextRun`, nextRun ? formatDateTimeKey(nextRun) : '');
        if (nextRun) {
            this.startTimer = this.adapter.setTimeout(
                () => {
                    this.startTimer = undefined;
                    void this.run();
                },
                Math.max(1, nextRun.getTime() - Date.now()),
            );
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

        const current = clamp(
            Math.trunc(configNumber(this.adapter.config.scheduleCurrent, 16)),
            MIN_CURRENT,
            MAX_CURRENT,
        );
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

        const { scheduleDurationMinutes, scheduleEndTime } = this.adapter.config;
        const endTime = scheduleEndTime?.trim();
        if (endTime && !parseClockTime(endTime)) {
            this.adapter.log.warn(`Ignoring invalid schedule end time: ${endTime}`);
        }
        const stopAt = scheduledChargeStopAt(startedAt, configNumber(scheduleDurationMinutes, 0), endTime);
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
