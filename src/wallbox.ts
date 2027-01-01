import type { ChargePoint, ChargePointSettings, ConnectorSettings, ConnectorStatus } from './chargeamps-api';
import type { ObjectWriter } from './objects';
import {
    CONNECTOR_MODES,
    connectorKey,
    type ConnectorRef,
    DIMMER_VALUES,
    formatDayKey,
    formatError,
    nextMidnight,
    objectId,
    roundKwh,
    strictNumber,
    validateCurrent,
    validateOption,
} from './utils';

export type StartResult = 'started' | 'already_charging' | 'missing_rfid';

/** The two ways to reach a wallbox: Charge Amps cloud and local OCPP. */
export interface Backend {
    readonly source: 'cloud' | 'ocpp';
    start(): Promise<void>;
    stop(): Promise<void>;
    /** Reads the current values if the backend does not push them. */
    refresh(): Promise<void>;
    writeConnectorSettings(changed: ConnectorSettings, previous: ConnectorSettings, phases?: number): Promise<void>;
    writeChargePointSettings(settings: ChargePointSettings): Promise<void>;
    remoteStart(ref: ConnectorRef): Promise<StartResult>;
    remoteStop(ref: ConnectorRef): Promise<void>;
    reboot(chargePointId: string): Promise<void>;
}

interface Counters {
    day: ioBroker.StateValue;
    month: ioBroker.StateValue;
    lastTotal: number | null;
    daily: number;
    monthly: number;
    source: ioBroker.StateValue;
}

/** Known charge points with their latest values, and the commands to control them. */
export class Wallbox {
    public backend!: Backend;
    public readonly connectors = new Map<string, ConnectorRef>();
    public readonly chargePointSettings = new Map<string, ChargePointSettings>();
    public readonly connectorSettings = new Map<string, ConnectorSettings>();
    private readonly chargePointIds = new Map<string, string>();
    private readonly statuses = new Map<string, ConnectorStatus>();
    private readonly measuredAt = new Map<string, number>();
    private readonly counters = new Map<string, Counters>();
    private midnightTimer: ioBroker.Timeout | undefined;

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        public readonly objects: ObjectWriter,
    ) {}

    public async register(chargePoint: ChargePoint): Promise<void> {
        await this.objects.ensureChargePoint(chargePoint);
        const cpId = objectId(chargePoint.id);
        this.chargePointIds.set(cpId, chargePoint.id);
        for (const { connectorId } of chargePoint.connectors) {
            this.connectors.set(`${cpId}.${connectorId}`, { chargePointId: chargePoint.id, connectorId });
        }
    }

    public async writeInfo(chargePoint: ChargePoint): Promise<void> {
        const base = `chargepoints.${objectId(chargePoint.id)}.info`;
        await this.objects.write(`${base}.name`, chargePoint.name);
        await this.objects.write(`${base}.type`, chargePoint.type);
        await this.objects.write(`${base}.firmwareVersion`, chargePoint.firmwareVersion);
        await this.objects.write(`${base}.hardwareVersion`, chargePoint.hardwareVersion);
        await this.objects.write(`${base}.isLoadbalanced`, chargePoint.isLoadbalanced);
    }

    /** Finds the connector that an automation is configured for. */
    public find(chargePointId: string | undefined, connectorId: unknown): ConnectorRef | undefined {
        const id = chargePointId?.trim();
        if (id) {
            return this.connectors.get(`${objectId(id)}.${strictNumber(connectorId) || 1}`);
        }
        return this.connectors.size === 1 ? [...this.connectors.values()][0] : undefined;
    }

    /** Object ID of a connector, relative to the adapter instance. */
    public baseId(ref: ConnectorRef): string {
        return `chargepoints.${objectId(ref.chargePointId)}.connectors.${ref.connectorId}`;
    }

    public getStatus(ref: ConnectorRef): ConnectorStatus | undefined {
        return this.statuses.get(connectorKey(ref));
    }

    /** Stores a status. "isMeasured" says that it contains freshly measured currents. */
    public setStatus(status: ConnectorStatus, isMeasured: boolean): void {
        this.statuses.set(connectorKey(status), status);
        if (isMeasured) {
            this.measuredAt.set(connectorKey(status), Date.now());
        }
    }

    public getMeasuredAt(ref: ConnectorRef): number {
        return this.measuredAt.get(connectorKey(ref)) ?? 0;
    }

    /** Resolves "chargepoints.<id>.connectors.<n>…" and "chargepoints.<id>…". */
    public resolveId(relativeId: string): { chargePointId: string; ref?: ConnectorRef } {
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
    public async setMode(ref: ConnectorRef, mode: string): Promise<boolean> {
        const settings = this.requireSettings(ref);
        if (settings.mode === mode) {
            return false;
        }
        await this.changeSettings({ ...settings, mode }, settings);
        return true;
    }

    /** Changes the current limit. Returns false if nothing had to be changed. */
    public async setCurrent(ref: ConnectorRef, current: number, phases?: number): Promise<boolean> {
        const settings = this.requireSettings(ref);
        const maxCurrent = validateCurrent(current);
        if (settings.maxCurrent === maxCurrent) {
            return false;
        }
        await this.changeSettings({ ...settings, maxCurrent }, settings, phases);
        return true;
    }

    public async remoteStart(ref: ConnectorRef): Promise<StartResult> {
        await this.setMode(ref, 'On');
        return this.backend.remoteStart(ref);
    }

    /** Handles a value that the user wrote to one of the "settings" states. */
    public async applySetting(relativeId: string, value: ioBroker.StateValue): Promise<void> {
        const { chargePointId, ref } = this.resolveId(relativeId);
        const field = relativeId.slice(relativeId.lastIndexOf('.') + 1);
        try {
            if (ref) {
                const settings = this.requireSettings(ref);
                const changed = { ...settings };
                if (field === 'mode') {
                    changed.mode = validateOption('mode', value, CONNECTOR_MODES);
                } else if (field === 'rfidLock' || field === 'cableLock') {
                    changed[field] = Boolean(value);
                } else if (field === 'maxCurrent') {
                    changed.maxCurrent = value === null || value === '' ? null : validateCurrent(value);
                } else {
                    throw new Error('Unknown setting');
                }
                await this.changeSettings(changed, settings);
            } else {
                const settings = this.chargePointSettings.get(chargePointId);
                if (!settings) {
                    throw new Error(`Settings of charge point ${chargePointId} are not known yet`);
                }
                const changed = { ...settings };
                if (field === 'dimmer') {
                    changed.dimmer = validateOption('dimmer', value, DIMMER_VALUES);
                } else if (field === 'downLight') {
                    changed.downLight = Boolean(value);
                } else {
                    throw new Error('Unknown setting');
                }
                await this.backend.writeChargePointSettings(changed);
                this.chargePointSettings.set(chargePointId, changed);
                await this.publishChargePointSettings(changed);
            }
        } catch (error) {
            // Show the value again that the wallbox still uses
            if (ref) {
                await this.publishSettings(ref);
            } else {
                await this.publishChargePointSettings(this.chargePointSettings.get(chargePointId));
            }
            throw error;
        }
    }

    public async publishSettings(ref: ConnectorRef): Promise<void> {
        const settings = this.connectorSettings.get(connectorKey(ref));
        if (settings) {
            const base = `${this.baseId(ref)}.settings`;
            await this.objects.write(`${base}.mode`, settings.mode);
            await this.objects.write(`${base}.rfidLock`, settings.rfidLock);
            await this.objects.write(`${base}.cableLock`, settings.cableLock);
            await this.objects.write(`${base}.maxCurrent`, settings.maxCurrent);
        }
    }

    public async publishChargePointSettings(settings: ChargePointSettings | undefined): Promise<void> {
        if (settings) {
            const base = `chargepoints.${objectId(settings.id)}.settings`;
            await this.objects.write(`${base}.dimmer`, settings.dimmer);
            await this.objects.write(`${base}.downLight`, settings.downLight);
        }
    }

    public async publishStatus(status: ConnectorStatus): Promise<void> {
        const base = `${this.baseId(status)}.status`;
        await this.objects.write(`${base}.status`, status.status);
        await this.objects.write(`${base}.totalConsumptionKwh`, status.totalConsumptionKwh);
        await this.objects.write(`${base}.sessionId`, status.sessionId);
        await this.objects.write(`${base}.startTime`, status.startTime ?? '');
        await this.objects.write(`${base}.endTime`, status.endTime ?? '');
    }

    /** Publishes currents, voltages and the daily and monthly consumption. */
    public async publishMeasurements(status: ConnectorStatus): Promise<void> {
        const base = `${this.baseId(status)}.status`;
        await this.updateCounters(base, status);
        for (const { phase, current, voltage } of status.measurements || []) {
            await this.objects.ensureMeasurement(`${base}.measurements`, phase);
            await this.objects.write(`${base}.measurements.${objectId(phase)}.current`, current);
            await this.objects.write(`${base}.measurements.${objectId(phase)}.voltage`, voltage);
        }
    }

    /** Resets expired counters now and at every midnight, even if the wallbox does not report anything. */
    public async startCounterReset(): Promise<void> {
        this.midnightTimer = this.adapter.setTimeout(
            () => void this.startCounterReset(),
            nextMidnight(new Date()).getTime() - Date.now(),
        );
        for (const ref of this.connectors.values()) {
            const base = `${this.baseId(ref)}.status`;
            try {
                const counters = await this.getCounters(base);
                if (this.resetExpired(counters)) {
                    await this.writeCounters(base, counters);
                }
            } catch (error) {
                this.adapter.log.warn(`Resetting the consumption counters at ${base} failed: ${formatError(error)}`);
            }
        }
    }

    public stopCounterReset(): void {
        this.adapter.clearTimeout(this.midnightTimer);
    }

    private requireSettings(ref: ConnectorRef): ConnectorSettings {
        const settings = this.connectorSettings.get(connectorKey(ref));
        if (!settings) {
            throw new Error(`Settings of connector ${connectorKey(ref)} are not known yet`);
        }
        return settings;
    }

    private async changeSettings(
        changed: ConnectorSettings,
        previous: ConnectorSettings,
        phases?: number,
    ): Promise<void> {
        await this.backend.writeConnectorSettings(changed, previous, phases);
        this.connectorSettings.set(connectorKey(changed), changed);
        await this.publishSettings(changed);
    }

    private async readCounters(base: string): Promise<Counters> {
        const { objects } = this;
        return {
            day: await objects.read(`${base}.counterDay`),
            month: await objects.read(`${base}.counterMonth`),
            lastTotal: strictNumber(await objects.read(`${base}.lastCounterTotalConsumptionKwh`)),
            daily: strictNumber(await objects.read(`${base}.dailyConsumptionKwh`)) ?? 0,
            monthly: strictNumber(await objects.read(`${base}.monthlyConsumptionKwh`)) ?? 0,
            source: await objects.read(`${base}.counterSource`),
        };
    }

    private async getCounters(base: string): Promise<Counters> {
        const stored = this.counters.get(base) ?? (await this.readCounters(base));
        // Another call may have been faster while reading
        const counters = this.counters.get(base) ?? stored;
        this.counters.set(base, counters);
        return counters;
    }

    /** Sets the counters of a past day or month to zero. Returns true if there was something to reset. */
    private resetExpired(counters: Counters): boolean {
        const day = formatDayKey(new Date());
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

    private async writeCounters(base: string, counters: Counters): Promise<void> {
        await this.objects.write(`${base}.dailyConsumptionKwh`, roundKwh(counters.daily));
        await this.objects.write(`${base}.monthlyConsumptionKwh`, roundKwh(counters.monthly));
        await this.objects.write(`${base}.counterDay`, counters.day);
        await this.objects.write(`${base}.counterMonth`, counters.month);
    }

    private async updateCounters(base: string, status: ConnectorStatus): Promise<void> {
        const total = strictNumber(status.totalConsumptionKwh);
        if (total === null || total < 0) {
            return;
        }

        const counters = await this.getCounters(base);
        this.resetExpired(counters);
        const { source } = this.backend;

        const isFirstOcppValue = source === 'ocpp' && counters.source !== 'ocpp';
        // Repair the one-time jump caused by the former reset handling when upgrading to OCPP.
        if (
            isFirstOcppValue &&
            !counters.source &&
            total > 0.01 &&
            Math.abs(counters.daily - total) < 0.001 &&
            counters.monthly >= total - 0.001 &&
            (counters.lastTotal === null || counters.lastTotal >= total - 0.001)
        ) {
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
