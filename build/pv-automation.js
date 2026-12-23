"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.PvAutomation = void 0;
const pv_logic_1 = require("./pv-logic");
const utils_1 = require("./utils");
const PV = 'automation.pv';
const DEFAULT_TIMING = {
    throttleMs: 5_000,
    settleMs: 15_000,
    maxHoldMs: 180_000,
    currentIntervalMs: 30_000,
    tickMs: 60_000,
};
/** Adapts the charging current to the PV surplus and starts and stops charging. */
class PvAutomation {
    adapter;
    wallbox;
    enabled = false;
    paused = false;
    evaluating = false;
    evaluateAgain = false;
    stopped = false;
    lastEvaluation = 0;
    lastCommandAt = 0;
    lastCurrentChangeAt = 0;
    lastError = '';
    timers = {};
    throttleTimer;
    tickTimer;
    sources = new Map();
    gridId;
    socId;
    sunsetId;
    limits;
    timing;
    constructor(adapter, wallbox, timing = {}) {
        this.adapter = adapter;
        this.wallbox = wallbox;
        const { config } = adapter;
        this.gridId = config.pvGridPowerState?.trim() || '';
        this.socId = config.pvBatterySocState?.trim() || '';
        this.sunsetId = config.pvSunsetState?.trim() || '';
        this.limits = (0, pv_logic_1.pvLimits)(config);
        this.timing = { ...DEFAULT_TIMING, ...timing };
    }
    async start(enabled) {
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
    stop() {
        this.stopped = true;
        this.adapter.clearInterval(this.tickTimer);
        this.adapter.clearTimeout(this.throttleTimer);
        for (const name of ['start', 'stop', 'completion']) {
            this.adapter.clearTimeout(this.timers[name]);
        }
    }
    /** Takes over a changed source state. Returns false if the state is not used here. */
    onSourceState(id, state) {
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
    async enable() {
        this.enabled = true;
        await this.wallbox.objects.write(`${PV}.enabled`, true);
        await this.evaluate();
    }
    async disable(action) {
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
    async onManualStop(ref) {
        if (this.enabled && (0, utils_1.sameConnector)(ref, this.connector())) {
            await this.disable('disabled_by_remote_stop');
        }
    }
    async evaluate() {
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
        }
        catch (error) {
            await this.reportError('PV automation failed', error);
        }
        finally {
            this.evaluating = false;
        }
    }
    connector() {
        const { pvChargePointId, pvConnectorId } = this.adapter.config;
        return this.wallbox.find(pvChargePointId, pvConnectorId);
    }
    async decide() {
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
            const delay = (0, utils_1.configNumber)(this.adapter.config.pvCompletionStandbyDelaySeconds, 360);
            await this.startTimer('completion', 'standby_timer', delay, '', () => this.standby(ref));
            return 'completion_pending';
        }
        await this.clearTimer('completion');
        const sunset = (0, utils_1.parseForeignDate)(this.sources.get(this.sunsetId)?.val, new Date());
        await objects.write(`${PV}.sunset`, sunset ? (0, utils_1.formatDateTimeKey)(sunset) : '');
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
    async decideCharging(ref, status) {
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
        const present = this.wallbox.connectorSettings.get((0, utils_1.connectorKey)(ref))?.maxCurrent;
        const surplus = Math.round(gridPower +
            (0, pv_logic_1.chargingPower)(this.wallbox.getStatus(ref), present, this.limits.wattsPerAmp, !this.lastCommandAt || hasNewMeasurement));
        const current = (0, pv_logic_1.pvCurrent)(surplus, this.limits, isCharging ? present : undefined);
        const soc = this.readBatterySoc();
        const isSocOk = !this.socId || (soc !== null && soc >= (0, utils_1.configNumber)(this.adapter.config.pvMinBatterySoc, 20));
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
            const delay = (0, utils_1.configNumber)(this.adapter.config.pvStartDelaySeconds, 120);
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
    readGridPower() {
        const { config } = this.adapter;
        const state = this.sources.get(this.gridId);
        const value = readNumber(state);
        const maxAge = (0, utils_1.configNumber)(config.pvGridPowerMaxAgeSeconds, 600);
        if (!state || value === null || (maxAge > 0 && Date.now() - state.ts > maxAge * 1000)) {
            return null;
        }
        return config.pvGridPowerExportIsNegative === false ? value : -value;
    }
    /** The age is not checked, because a full battery reports the same value for hours. */
    readBatterySoc() {
        return this.socId ? readNumber(this.sources.get(this.socId)) : null;
    }
    async applyCurrent(ref, current, isCharging) {
        if (Date.now() < this.lastCurrentChangeAt + this.timing.currentIntervalMs) {
            return;
        }
        if (await this.wallbox.setCurrent(ref, current, (0, utils_1.configNumber)(this.adapter.config.pvPhases, 3))) {
            this.lastCurrentChangeAt = Date.now();
            if (isCharging) {
                this.lastCommandAt = Date.now();
            }
            await this.setAction('set_current', `${current} A`);
        }
    }
    async resume(ref, current) {
        const phases = (0, utils_1.configNumber)(this.adapter.config.pvPhases, 3);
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
    async schedulePause(ref, reason) {
        const delay = (0, utils_1.configNumber)(this.adapter.config.pvStopDelaySeconds, 90);
        await this.startTimer('stop', 'stop_timer', delay, reason, async () => {
            // Set before the command, because the resulting status may arrive before its answer
            await this.setPaused(true);
            try {
                await this.wallbox.backend.remoteStop(ref);
            }
            catch (error) {
                await this.setPaused(false);
                throw error;
            }
            this.lastCommandAt = Date.now();
            await this.setAction('remote_stop', reason);
            await this.wallbox.backend.refresh();
        });
    }
    /** Vehicle is full or the sun has set: switch the wallbox to standby and end the automation. */
    async standby(ref) {
        await this.wallbox.setMode(ref, 'Off');
        await this.disable('standby');
        await this.wallbox.objects.write(`${PV}.decision`, 'completed');
        await this.wallbox.backend.refresh();
    }
    async startTimer(name, action, delaySeconds, detail, callback) {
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
    async runTimer(name, callback) {
        try {
            await this.wallbox.objects.write(`${PV}.${name}Pending`, false);
            await callback();
        }
        catch (error) {
            await this.reportError(`PV ${name} failed`, error);
        }
    }
    async clearTimer(name) {
        this.adapter.clearTimeout(this.timers[name]);
        this.timers[name] = undefined;
        await this.wallbox.objects.write(`${PV}.${name}Pending`, false);
    }
    async clearTimers() {
        await this.clearTimer('start');
        await this.clearTimer('stop');
        await this.clearTimer('completion');
    }
    async setPaused(paused) {
        this.paused = paused;
        await this.wallbox.objects.write(`${PV}.pausedByAutomation`, paused);
    }
    async setInactive(decision) {
        await this.wallbox.objects.write(`${PV}.active`, false);
        await this.wallbox.objects.write(`${PV}.decision`, decision);
    }
    async setAction(action, detail = '') {
        await this.wallbox.objects.write(`${PV}.lastAction`, action);
        await this.wallbox.objects.write(`${PV}.lastActionDetail`, detail);
    }
    async reportError(prefix, error) {
        if (this.stopped) {
            return;
        }
        const message = `${prefix}: ${(0, utils_1.formatError)(error)}`;
        this.adapter.log[message === this.lastError ? 'debug' : 'warn'](message);
        this.lastError = message;
        try {
            await this.wallbox.objects.write(`${PV}.decision`, 'error');
            await this.setAction('error', (0, utils_1.formatError)(error));
        }
        catch (writeError) {
            this.adapter.log.warn(`Cannot write PV automation states: ${(0, utils_1.formatError)(writeError)}`);
        }
    }
}
exports.PvAutomation = PvAutomation;
function readNumber(state) {
    return state && !state.q ? (0, utils_1.strictNumber)(state.val) : null;
}
function isVehicleConnected(status, paused) {
    return (['Preparing', 'Connected', 'Charging', 'SuspendedEVSE'].includes(status) ||
        (paused && ['Finishing', 'SuspendedEV'].includes(status)));
}
//# sourceMappingURL=pv-automation.js.map