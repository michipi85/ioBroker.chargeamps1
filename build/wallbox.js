"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.Wallbox = void 0;
const utils_1 = require("./utils");
/** Known charge points with their latest values, and the commands to control them. */
class Wallbox {
    adapter;
    objects;
    backend;
    connectors = new Map();
    chargePointSettings = new Map();
    connectorSettings = new Map();
    chargePointIds = new Map();
    statuses = new Map();
    measuredAt = new Map();
    counters = new Map();
    midnightTimer;
    constructor(adapter, objects) {
        this.adapter = adapter;
        this.objects = objects;
    }
    async register(chargePoint) {
        await this.objects.ensureChargePoint(chargePoint);
        const cpId = (0, utils_1.objectId)(chargePoint.id);
        this.chargePointIds.set(cpId, chargePoint.id);
        for (const { connectorId } of chargePoint.connectors) {
            this.connectors.set(`${cpId}.${connectorId}`, { chargePointId: chargePoint.id, connectorId });
        }
    }
    async writeInfo(chargePoint) {
        const base = `chargepoints.${(0, utils_1.objectId)(chargePoint.id)}.info`;
        await this.objects.write(`${base}.name`, chargePoint.name);
        await this.objects.write(`${base}.type`, chargePoint.type);
        await this.objects.write(`${base}.firmwareVersion`, chargePoint.firmwareVersion);
        await this.objects.write(`${base}.hardwareVersion`, chargePoint.hardwareVersion);
        await this.objects.write(`${base}.isLoadbalanced`, chargePoint.isLoadbalanced);
    }
    /** Finds the connector that an automation is configured for. */
    find(chargePointId, connectorId) {
        const id = chargePointId?.trim();
        if (id) {
            return this.connectors.get(`${(0, utils_1.objectId)(id)}.${(0, utils_1.strictNumber)(connectorId) || 1}`);
        }
        return this.connectors.size === 1 ? [...this.connectors.values()][0] : undefined;
    }
    /** Object ID of a connector, relative to the adapter instance. */
    baseId(ref) {
        return `chargepoints.${(0, utils_1.objectId)(ref.chargePointId)}.connectors.${ref.connectorId}`;
    }
    getStatus(ref) {
        return this.statuses.get((0, utils_1.connectorKey)(ref));
    }
    /** Stores a status. "isMeasured" says that it contains freshly measured currents. */
    setStatus(status, isMeasured) {
        this.statuses.set((0, utils_1.connectorKey)(status), status);
        if (isMeasured) {
            this.measuredAt.set((0, utils_1.connectorKey)(status), Date.now());
        }
    }
    getMeasuredAt(ref) {
        return this.measuredAt.get((0, utils_1.connectorKey)(ref)) ?? 0;
    }
    /** Resolves "chargepoints.<id>.connectors.<n>…" and "chargepoints.<id>…". */
    resolveId(relativeId) {
        const parts = relativeId.split('.');
        const chargePointId = this.chargePointIds.get(parts[1]);
        if (!chargePointId) {
            throw new Error(`Charge point ${parts[1]} is not known yet`);
        }
        if (parts[2] !== 'connectors') {
            return { chargePointId };
        }
        const ref = this.connectors.get(`${parts[1]}.${parts[3]}`);
        if (!ref) {
            throw new Error(`Connector ${parts[3]} of charge point ${chargePointId} is not known yet`);
        }
        return { chargePointId, ref };
    }
    /** Switches the connector mode. Returns false if nothing had to be changed. */
    async setMode(ref, mode) {
        const settings = this.requireSettings(ref);
        if (settings.mode === mode) {
            return false;
        }
        await this.changeSettings({ ...settings, mode }, settings);
        return true;
    }
    /** Changes the current limit. Returns false if nothing had to be changed. */
    async setCurrent(ref, current, phases) {
        const settings = this.requireSettings(ref);
        const maxCurrent = (0, utils_1.validateCurrent)(current);
        if (settings.maxCurrent === maxCurrent) {
            return false;
        }
        await this.changeSettings({ ...settings, maxCurrent }, settings, phases);
        return true;
    }
    async remoteStart(ref) {
        await this.setMode(ref, 'On');
        return this.backend.remoteStart(ref);
    }
    /** Handles a value that the user wrote to one of the "settings" states. */
    async applySetting(relativeId, value) {
        const { chargePointId, ref } = this.resolveId(relativeId);
        const field = relativeId.slice(relativeId.lastIndexOf('.') + 1);
        try {
            if (ref) {
                const settings = this.requireSettings(ref);
                const changed = { ...settings };
                if (field === 'mode') {
                    changed.mode = (0, utils_1.validateOption)('mode', value, utils_1.CONNECTOR_MODES);
                }
                else if (field === 'rfidLock' || field === 'cableLock') {
                    changed[field] = Boolean(value);
                }
                else if (field === 'maxCurrent') {
                    changed.maxCurrent = value === null || value === '' ? null : (0, utils_1.validateCurrent)(value);
                }
                else {
                    throw new Error('Unknown setting');
                }
                await this.changeSettings(changed, settings);
            }
            else {
                const settings = this.chargePointSettings.get(chargePointId);
                if (!settings) {
                    throw new Error(`Settings of charge point ${chargePointId} are not known yet`);
                }
                const changed = { ...settings };
                if (field === 'dimmer') {
                    changed.dimmer = (0, utils_1.validateOption)('dimmer', value, utils_1.DIMMER_VALUES);
                }
                else if (field === 'downLight') {
                    changed.downLight = Boolean(value);
                }
                else {
                    throw new Error('Unknown setting');
                }
                await this.backend.writeChargePointSettings(changed);
                this.chargePointSettings.set(chargePointId, changed);
                await this.publishChargePointSettings(changed);
            }
        }
        catch (error) {
            // Show the value again that the wallbox still uses
            if (ref) {
                await this.publishSettings(ref);
            }
            else {
                await this.publishChargePointSettings(this.chargePointSettings.get(chargePointId));
            }
            throw error;
        }
    }
    async publishSettings(ref) {
        const settings = this.connectorSettings.get((0, utils_1.connectorKey)(ref));
        if (settings) {
            const base = `${this.baseId(ref)}.settings`;
            await this.objects.write(`${base}.mode`, settings.mode);
            await this.objects.write(`${base}.rfidLock`, settings.rfidLock);
            await this.objects.write(`${base}.cableLock`, settings.cableLock);
            await this.objects.write(`${base}.maxCurrent`, settings.maxCurrent);
        }
    }
    async publishChargePointSettings(settings) {
        if (settings) {
            const base = `chargepoints.${(0, utils_1.objectId)(settings.id)}.settings`;
            await this.objects.write(`${base}.dimmer`, settings.dimmer);
            await this.objects.write(`${base}.downLight`, settings.downLight);
        }
    }
    async publishStatus(status) {
        const base = `${this.baseId(status)}.status`;
        await this.objects.write(`${base}.status`, status.status);
        await this.objects.write(`${base}.totalConsumptionKwh`, status.totalConsumptionKwh);
        await this.objects.write(`${base}.sessionId`, status.sessionId);
        await this.objects.write(`${base}.startTime`, status.startTime ?? '');
        await this.objects.write(`${base}.endTime`, status.endTime ?? '');
    }
    /** Publishes currents, voltages and the daily and monthly consumption. */
    async publishMeasurements(status) {
        const base = `${this.baseId(status)}.status`;
        await this.updateCounters(base, status);
        for (const { phase, current, voltage } of status.measurements || []) {
            await this.objects.ensureMeasurement(`${base}.measurements`, phase);
            await this.objects.write(`${base}.measurements.${(0, utils_1.objectId)(phase)}.current`, current);
            await this.objects.write(`${base}.measurements.${(0, utils_1.objectId)(phase)}.voltage`, voltage);
        }
    }
    /** Resets expired counters now and at every midnight, even if the wallbox does not report anything. */
    async startCounterReset() {
        this.midnightTimer = this.adapter.setTimeout(() => void this.startCounterReset(), (0, utils_1.nextMidnight)(new Date()).getTime() - Date.now());
        for (const ref of this.connectors.values()) {
            const base = `${this.baseId(ref)}.status`;
            try {
                const counters = await this.getCounters(base);
                if (this.resetExpired(counters)) {
                    await this.writeCounters(base, counters);
                }
            }
            catch (error) {
                this.adapter.log.warn(`Resetting the consumption counters at ${base} failed: ${(0, utils_1.formatError)(error)}`);
            }
        }
    }
    stopCounterReset() {
        this.adapter.clearTimeout(this.midnightTimer);
    }
    requireSettings(ref) {
        const settings = this.connectorSettings.get((0, utils_1.connectorKey)(ref));
        if (!settings) {
            throw new Error(`Settings of connector ${(0, utils_1.connectorKey)(ref)} are not known yet`);
        }
        return settings;
    }
    async changeSettings(changed, previous, phases) {
        await this.backend.writeConnectorSettings(changed, previous, phases);
        this.connectorSettings.set((0, utils_1.connectorKey)(changed), changed);
        await this.publishSettings(changed);
    }
    async readCounters(base) {
        const { objects } = this;
        return {
            day: await objects.read(`${base}.counterDay`),
            month: await objects.read(`${base}.counterMonth`),
            lastTotal: (0, utils_1.strictNumber)(await objects.read(`${base}.lastCounterTotalConsumptionKwh`)),
            daily: (0, utils_1.strictNumber)(await objects.read(`${base}.dailyConsumptionKwh`)) ?? 0,
            monthly: (0, utils_1.strictNumber)(await objects.read(`${base}.monthlyConsumptionKwh`)) ?? 0,
            source: await objects.read(`${base}.counterSource`),
        };
    }
    async getCounters(base) {
        const stored = this.counters.get(base) ?? (await this.readCounters(base));
        // Another call may have been faster while reading
        const counters = this.counters.get(base) ?? stored;
        this.counters.set(base, counters);
        return counters;
    }
    /** Sets the counters of a past day or month to zero. Returns true if there was something to reset. */
    resetExpired(counters) {
        const day = (0, utils_1.formatDayKey)(new Date());
        const month = day.slice(0, 7);
        if (counters.day === day && counters.month === month) {
            return false;
        }
        if (counters.day !== day) {
            counters.daily = 0;
        }
        if (counters.month !== month) {
            counters.monthly = 0;
        }
        Object.assign(counters, { day, month });
        return true;
    }
    async writeCounters(base, counters) {
        await this.objects.write(`${base}.dailyConsumptionKwh`, (0, utils_1.roundKwh)(counters.daily));
        await this.objects.write(`${base}.monthlyConsumptionKwh`, (0, utils_1.roundKwh)(counters.monthly));
        await this.objects.write(`${base}.counterDay`, counters.day);
        await this.objects.write(`${base}.counterMonth`, counters.month);
    }
    async updateCounters(base, status) {
        const total = (0, utils_1.strictNumber)(status.totalConsumptionKwh);
        if (total === null || total < 0) {
            return;
        }
        const counters = await this.getCounters(base);
        this.resetExpired(counters);
        const { source } = this.backend;
        const isFirstOcppValue = source === 'ocpp' && counters.source !== 'ocpp';
        // Repair the one-time jump caused by the former reset handling when upgrading to OCPP.
        if (isFirstOcppValue &&
            !counters.source &&
            total > 0.01 &&
            Math.abs(counters.daily - total) < 0.001 &&
            counters.monthly >= total - 0.001 &&
            (counters.lastTotal === null || counters.lastTotal >= total - 0.001)) {
            counters.daily = 0;
            counters.monthly = Math.max(0, counters.monthly - total);
            this.adapter.log.warn(`Corrected invalid consumption-counter jump at ${base}`);
        }
        if (counters.lastTotal !== null && !isFirstOcppValue) {
            // A lower meter value means that the source was reset or replaced: it is only a new baseline.
            const delta = Math.max(0, total - counters.lastTotal);
            counters.daily += delta;
            counters.monthly += delta;
        }
        Object.assign(counters, { lastTotal: total, source });
        await this.writeCounters(base, counters);
        await this.objects.write(`${base}.lastCounterTotalConsumptionKwh`, total);
        await this.objects.write(`${base}.counterSessionId`, String(status.sessionId ?? ''));
        await this.objects.write(`${base}.counterSource`, source);
    }
}
exports.Wallbox = Wallbox;
//# sourceMappingURL=wallbox.js.map