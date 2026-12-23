import type { PvAction, PvDecision } from './objects';
import { chargingPower, pvCurrent, type PvLimits, pvLimits } from './pv-logic';
import {
    configNumber,
    connectorKey,
    type ConnectorRef,
    formatDateTimeKey,
    formatError,
    parseForeignDate,
    sameConnector,
    strictNumber,
} from './utils';
import type { Wallbox } from './wallbox';

const PV = 'automation.pv';

export interface PvTiming {
    /** Minimum time between two evaluations caused by changed source states */
    throttleMs: number;
    /** Time the vehicle needs to follow a changed current */
    settleMs: number;
    /** Longest time to wait for a new measurement after a command */
    maxHoldMs: number;
    /** Minimum time between two changes of the current */
    currentIntervalMs: number;
    /** Regular evaluation, needed to notice sunset and outdated values */
    tickMs: number;
}

const DEFAULT_TIMING: PvTiming = {
    throttleMs: 5_000,
    settleMs: 15_000,
    maxHoldMs: 180_000,
    currentIntervalMs: 30_000,
    tickMs: 60_000,
};

type TimerName = 'start' | 'stop' | 'completion';

/** Adapts the charging current to the PV surplus and starts and stops charging. */
export class PvAutomation {
    private enabled = false;
    private paused = false;
    private evaluating = false;
    private evaluateAgain = false;
    private stopped = false;
    private lastEvaluation = 0;
    private lastCommandAt = 0;
    private lastCurrentChangeAt = 0;
    private lastError = '';
    private readonly timers: Partial<Record<TimerName, ioBroker.Timeout>> = {};
    private throttleTimer: ioBroker.Timeout | undefined;
    private tickTimer: ioBroker.Interval | undefined;
    private readonly sources = new Map<string, ioBroker.State | null | undefined>();
    private readonly gridId: string;
    private readonly socId: string;
    private readonly sunsetId: string;
    private readonly limits: PvLimits;
    private readonly timing: PvTiming;

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly wallbox: Wallbox,
        timing: Partial<PvTiming> = {},
    ) {
        const { config } = adapter;
        this.gridId = config.pvGridPowerState?.trim() || '';
        this.socId = config.pvBatterySocState?.trim() || '';
        this.sunsetId = config.pvSunsetState?.trim() || '';
        this.limits = pvLimits(config);
        this.timing = { ...DEFAULT_TIMING, ...timing };
    }

    public async start(enabled: boolean): Promise<void> {
        const { adapter, wallbox } = this;
        this.enabled = enabled;
        this.paused = Boolean(await wallbox.objects.read(`${PV}.pausedByAutomation`));
        await wallbox.objects.write(`${PV}.enabled`, enabled);
        for (const name of ['start', 'stop', 'completion']) {
            await wallbox.objects.write(`${PV}.${name}Pending`, false);
        }
        if (!adapter.config.pvAutomationEnabled) {
            await this.setInactive('disabled');
            return;
        }
        const ids = [this.gridId, this.socId, this.sunsetId].filter(Boolean);
        for (const id of ids) {
            this.sources.set(id, await adapter.getForeignStateAsync(id));
        }
        if (ids.length) {
            await adapter.subscribeForeignStatesAsync(ids);
        }
        this.tickTimer = adapter.setInterval(() => void this.evaluate(), this.timing.tickMs);
    }

    public stop(): void {
        this.stopped = true;
        this.adapter.clearInterval(this.tickTimer);
        this.adapter.clearTimeout(this.throttleTimer);
        for (const name of ['start', 'stop', 'completion'] as const) {
            this.adapter.clearTimeout(this.timers[name]);
        }
    }

    /** Takes over a changed source state. Returns false if the state is not used here. */
    public onSourceState(id: string, state: ioBroker.State | null | undefined): boolean {
        if (!this.sources.has(id)) {
            return false;
        }
        this.sources.set(id, state);
        if (this.enabled && !this.throttleTimer && !this.stopped) {
            const remaining = Math.max(0, this.lastEvaluation + this.timing.throttleMs - Date.now());
            this.throttleTimer = this.adapter.setTimeout(() => {
                this.throttleTimer = undefined;
                void this.evaluate();
            }, remaining);
        }
        return true;
    }

    public async enable(): Promise<void> {
        this.enabled = true;
        await this.wallbox.objects.write(`${PV}.enabled`, true);
        await this.evaluate();
    }

    public async disable(action?: PvAction): Promise<void> {
        this.enabled = false;
        await this.wallbox.objects.write(`${PV}.enabled`, false);
        await this.setPaused(false);
        await this.clearTimers();
        await this.setInactive('disabled');
        if (action) {
            await this.setAction(action);
        }
    }

    /** A manual remote stop has priority over the automation. */
    public async onManualStop(ref: ConnectorRef): Promise<void> {
        if (this.enabled && sameConnector(ref, this.connector())) {
            await this.disable('disabled_by_remote_stop');
        }
    }

    public async evaluate(): Promise<void> {
        if (this.stopped || !this.enabled) {
            return;
        }
        if (this.evaluating) {
            this.evaluateAgain = true;
            return;
        }
        this.evaluating = true;
        try {
            do {
                this.evaluateAgain = false;
                this.lastEvaluation = Date.now();
                const decision = await this.decide();
                await this.wallbox.objects.write(`${PV}.decision`, decision);
            } while (this.evaluateAgain && this.enabled && !this.stopped);
            this.lastError = '';
        } catch (error) {
            await this.reportError('PV automation failed', error);
        } finally {
            this.evaluating = false;
        }
    }

    private connector(): ConnectorRef | undefined {
        const { pvChargePointId, pvConnectorId } = this.adapter.config;
        return this.wallbox.find(pvChargePointId, pvConnectorId);
    }

    private async decide(): Promise<PvDecision> {
        const { objects } = this.wallbox;
        if (!this.gridId) {
            await objects.write(`${PV}.active`, false);
            return 'missing_grid_power';
        }
        const ref = this.connector();
        const status = ref && this.wallbox.getStatus(ref)?.status;
        if (!ref || !status) {
            await this.clearTimers();
            await objects.write(`${PV}.active`, false);
            return 'connector_not_ready';
        }

        if (status === 'SuspendedEV' && !this.paused) {
            await this.clearTimer('start');
            await this.clearTimer('stop');
            const delay = configNumber(this.adapter.config.pvCompletionStandbyDelaySeconds, 360);
            await this.startTimer('completion', 'standby_timer', delay, '', () => this.standby(ref));
            return 'completion_pending';
        }
        await this.clearTimer('completion');

        const sunset = parseForeignDate(this.sources.get(this.sunsetId)?.val, new Date());
        await objects.write(`${PV}.sunset`, sunset ? formatDateTimeKey(sunset) : '');
        if (sunset && Date.now() >= sunset.getTime() && (this.paused || status === 'Finishing')) {
            await this.standby(ref);
            return 'completed';
        }

        if (await this.wallbox.setMode(ref, 'On')) {
            await this.setAction('set_mode', 'On');
        }
        if (!isVehicleConnected(status, this.paused)) {
            await this.clearTimers();
            await objects.write(`${PV}.active`, false);
            return 'waiting_vehicle';
        }
        await objects.write(`${PV}.active`, true);
        return this.decideCharging(ref, status);
    }

    private async decideCharging(ref: ConnectorRef, status: string): Promise<PvDecision> {
        const { objects } = this.wallbox;
        const isCharging = (status === 'Charging' || status === 'SuspendedEVSE') && !this.paused;
        const gridPower = this.readGridPower();
        if (gridPower === null) {
            await this.clearTimer('start');
            if (isCharging) {
                await this.schedulePause(ref, 'grid power');
            }
            return 'grid_power_invalid';
        }

        // The grid value reacts at once, the measured charging power only with the next status.
        // Combining both right after a command would calculate a wrong surplus.
        const measuredAt = this.wallbox.getMeasuredAt(ref);
        const hasNewMeasurement = measuredAt >= this.lastCommandAt + this.timing.settleMs;
        if (this.lastCommandAt && !hasNewMeasurement && Date.now() < this.lastCommandAt + this.timing.maxHoldMs) {
            return 'waiting_measurement';
        }

        const present = this.wallbox.connectorSettings.get(connectorKey(ref))?.maxCurrent;
        const surplus = Math.round(
            gridPower +
                chargingPower(
                    this.wallbox.getStatus(ref),
                    present,
                    this.limits.wattsPerAmp,
                    !this.lastCommandAt || hasNewMeasurement,
                ),
        );
        const current = pvCurrent(surplus, this.limits, isCharging ? present : undefined);
        const soc = this.readBatterySoc();
        const isSocOk = !this.socId || (soc !== null && soc >= configNumber(this.adapter.config.pvMinBatterySoc, 20));
        await objects.write(`${PV}.surplusPower`, surplus);
        await objects.write(`${PV}.batterySoc`, soc);
        await objects.write(`${PV}.calculatedCurrent`, current);

        if (surplus >= this.limits.startSurplus && isSocOk) {
            await this.clearTimer('stop');
            await this.applyCurrent(ref, current, isCharging);
            if (isCharging) {
                await this.clearTimer('start');
                return 'charging';
            }
            const delay = configNumber(this.adapter.config.pvStartDelaySeconds, 120);
            await this.startTimer('start', 'start_timer', delay, '', () => this.resume(ref, current));
            return 'start_pending';
        }

        await this.clearTimer('start');
        if (surplus <= this.limits.stopSurplus || !isSocOk) {
            if (isCharging) {
                await this.applyCurrent(ref, current, true);
                await this.schedulePause(ref, isSocOk ? 'surplus' : 'battery SOC');
                return 'stop_pending';
            }
            await this.clearTimer('stop');
            return this.paused ? 'paused' : isSocOk ? 'waiting_surplus' : 'waiting_battery_soc';
        }
        if (!isCharging) {
            await this.clearTimer('stop');
            return this.paused ? 'paused' : 'between_thresholds';
        }
        await this.applyCurrent(ref, current, true);
        return this.timers.stop ? 'stop_pending' : 'between_thresholds';
    }

    /** Surplus at the grid connection in W, null if the value is missing or outdated. */
    private readGridPower(): number | null {
        const { config } = this.adapter;
        const state = this.sources.get(this.gridId);
        const value = readNumber(state);
        const maxAge = configNumber(config.pvGridPowerMaxAgeSeconds, 600);
        if (!state || value === null || (maxAge > 0 && Date.now() - state.ts > maxAge * 1000)) {
            return null;
        }
        return config.pvGridPowerExportIsNegative === false ? value : -value;
    }

    /** The age is not checked, because a full battery reports the same value for hours. */
    private readBatterySoc(): number | null {
        return this.socId ? readNumber(this.sources.get(this.socId)) : null;
    }

    private async applyCurrent(ref: ConnectorRef, current: number, isCharging: boolean): Promise<void> {
        if (Date.now() < this.lastCurrentChangeAt + this.timing.currentIntervalMs) {
            return;
        }
        if (await this.wallbox.setCurrent(ref, current, configNumber(this.adapter.config.pvPhases, 3))) {
            this.lastCurrentChangeAt = Date.now();
            if (isCharging) {
                this.lastCommandAt = Date.now();
            }
            await this.setAction('set_current', `${current} A`);
        }
    }

    private async resume(ref: ConnectorRef, current: number): Promise<void> {
        const phases = configNumber(this.adapter.config.pvPhases, 3);
        await this.wallbox.setCurrent(ref, current, phases);
        const result = await this.wallbox.remoteStart(ref);
        if (result === 'missing_rfid') {
            await this.setAction('remote_start_skipped');
            return;
        }
        this.lastCommandAt = Date.now();
        await this.setPaused(false);
        await this.setAction('remote_start', `${current} A`);
        await this.wallbox.backend.refresh();
    }

    private async schedulePause(ref: ConnectorRef, reason: string): Promise<void> {
        const delay = configNumber(this.adapter.config.pvStopDelaySeconds, 90);
        await this.startTimer('stop', 'stop_timer', delay, reason, async () => {
            // Set before the command, because the resulting status may arrive before its answer
            await this.setPaused(true);
            try {
                await this.wallbox.backend.remoteStop(ref);
            } catch (error) {
                await this.setPaused(false);
                throw error;
            }
            this.lastCommandAt = Date.now();
            await this.setAction('remote_stop', reason);
            await this.wallbox.backend.refresh();
        });
    }

    /** Vehicle is full or the sun has set: switch the wallbox to standby and end the automation. */
    private async standby(ref: ConnectorRef): Promise<void> {
        await this.wallbox.setMode(ref, 'Off');
        await this.disable('standby');
        await this.wallbox.objects.write(`${PV}.decision`, 'completed' satisfies PvDecision);
        await this.wallbox.backend.refresh();
    }

    private async startTimer(
        name: TimerName,
        action: PvAction,
        delaySeconds: number,
        detail: string,
        callback: () => Promise<void>,
    ): Promise<void> {
        if (this.timers[name] || this.stopped) {
            return;
        }
        this.timers[name] = this.adapter.setTimeout(() => {
            this.timers[name] = undefined;
            void this.runTimer(name, callback);
        }, delaySeconds * 1000);
        await this.wallbox.objects.write(`${PV}.${name}Pending`, true);
        await this.setAction(action, detail);
    }

    /** Errors of timers must be caught here, otherwise they would terminate the adapter. */
    private async runTimer(name: TimerName, callback: () => Promise<void>): Promise<void> {
        try {
            await this.wallbox.objects.write(`${PV}.${name}Pending`, false);
            await callback();
        } catch (error) {
            await this.reportError(`PV ${name} failed`, error);
        }
    }

    private async clearTimer(name: TimerName): Promise<void> {
        this.adapter.clearTimeout(this.timers[name]);
        this.timers[name] = undefined;
        await this.wallbox.objects.write(`${PV}.${name}Pending`, false);
    }

    private async clearTimers(): Promise<void> {
        await this.clearTimer('start');
        await this.clearTimer('stop');
        await this.clearTimer('completion');
    }

    private async setPaused(paused: boolean): Promise<void> {
        this.paused = paused;
        await this.wallbox.objects.write(`${PV}.pausedByAutomation`, paused);
    }

    private async setInactive(decision: PvDecision): Promise<void> {
        await this.wallbox.objects.write(`${PV}.active`, false);
        await this.wallbox.objects.write(`${PV}.decision`, decision);
    }

    private async setAction(action: PvAction, detail = ''): Promise<void> {
        await this.wallbox.objects.write(`${PV}.lastAction`, action);
        await this.wallbox.objects.write(`${PV}.lastActionDetail`, detail);
    }

    private async reportError(prefix: string, error: unknown): Promise<void> {
        if (this.stopped) {
            return;
        }
        const message = `${prefix}: ${formatError(error)}`;
        this.adapter.log[message === this.lastError ? 'debug' : 'warn'](message);
        this.lastError = message;
        try {
            await this.wallbox.objects.write(`${PV}.decision`, 'error' satisfies PvDecision);
            await this.setAction('error', formatError(error));
        } catch (writeError) {
            this.adapter.log.warn(`Cannot write PV automation states: ${formatError(writeError)}`);
        }
    }
}

function readNumber(state: ioBroker.State | null | undefined): number | null {
    return state && !state.q ? strictNumber(state.val) : null;
}

function isVehicleConnected(status: string, paused: boolean): boolean {
    return (
        ['Preparing', 'Connected', 'Charging', 'SuspendedEVSE'].includes(status) ||
        (paused && ['Finishing', 'SuspendedEV'].includes(status))
    );
}
