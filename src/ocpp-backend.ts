import type { ChargePoint, ConnectorSettings, ConnectorStatus, Measurement } from './chargeamps-api';
import { type OcppClientConnection, OcppServer } from './ocpp-server';
import type { ConnectorRef } from './utils';
import { arrayValue, configNumber, connectorKey, formatError, objectId, parseList, strictNumber, text } from './utils';
import type { Backend, StartResult, Wallbox } from './wallbox';

type Payload = Record<string, unknown>;

const DEFAULT_ID_TAG = 'ioBroker';
/** Lower currents in A are measuring noise of an unused phase */
const MIN_PHASE_CURRENT = 0.5;
const LISTEN_RETRY_MS = 60_000;
/** Time for a charge point to report its status by itself after connecting. */
const STATUS_REQUEST_DELAY_MS = 10_000;

export interface OcppEvents {
    onStatus: (ref: ConnectorRef, status: string) => Promise<void>;
    onUpdated: () => Promise<void>;
}

export class OcppBackend implements Backend {
    public readonly source = 'ocpp';
    private server: OcppServer | undefined;
    private listenTimer: ioBroker.Timeout | undefined;
    private readonly statusTimers = new Map<string, ioBroker.Timeout | undefined>();
    private readonly allowedIdTags: Set<string>;
    /** Tag used for remote starts */
    private readonly idTag: string;
    private lastTransactionId = 0;
    private stopped = false;

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly wallbox: Wallbox,
        private readonly events: OcppEvents,
    ) {
        const idTags = parseList(adapter.config.ocppAllowedIdTags);
        this.allowedIdTags = new Set(idTags.map(tag => tag.toLowerCase()));
        this.idTag = idTags[0] || DEFAULT_ID_TAG;
    }

    public async start(): Promise<void> {
        const { config, log } = this.adapter;
        if (!this.allowedIdTags.size) {
            log.warn('Every RFID tag may charge. Enter the allowed RFID tags in the settings to restrict this.');
        }
        if (!config.ocppPassword && !parseList(config.ocppAllowedChargePoints).length) {
            log.warn(
                'Every device in the network may connect as charge point. Enter allowed charge point IDs or a password in the settings to restrict this.',
            );
        }
        await this.restore();
        await this.listen();
    }

    public async stop(): Promise<void> {
        this.stopped = true;
        this.adapter.clearTimeout(this.listenTimer);
        this.statusTimers.forEach(timer => this.adapter.clearTimeout(timer));
        await this.server?.close();
    }

    public refresh(): Promise<void> {
        // Charge points push their values
        return Promise.resolve();
    }

    public writeChargePointSettings(): Promise<void> {
        return Promise.reject(new Error('Charge point light settings are not supported by OCPP 1.6J'));
    }

    public async writeConnectorSettings(
        changed: ConnectorSettings,
        previous: ConnectorSettings,
        phases?: number,
    ): Promise<void> {
        const { chargePointId, connectorId } = changed;
        if (changed.rfidLock !== previous.rfidLock || changed.cableLock !== previous.cableLock) {
            throw new Error('RFID and cable lock settings are not standardized in OCPP 1.6J');
        }
        if (changed.mode !== previous.mode) {
            await this.command(
                chargePointId,
                'ChangeAvailability',
                { connectorId, type: changed.mode === 'Off' ? 'Inoperative' : 'Operative' },
                ['Accepted', 'Scheduled'],
            );
        }
        if (changed.maxCurrent === previous.maxCurrent) {
            return;
        }
        if (changed.maxCurrent === null || changed.maxCurrent === undefined) {
            for (const chargingProfilePurpose of ['TxDefaultProfile', 'TxProfile']) {
                // "Unknown" only means that there was no such profile
                await this.command(chargePointId, 'ClearChargingProfile', { connectorId, chargingProfilePurpose }, [
                    'Accepted',
                    'Unknown',
                ]);
            }
            return;
        }
        await this.setChargingProfile(changed, 'TxDefaultProfile', phases);
        const transactionId = this.transactionId(changed);
        if (transactionId !== undefined) {
            await this.setChargingProfile(changed, 'TxProfile', phases, transactionId);
        }
    }

    public async remoteStart(ref: ConnectorRef): Promise<StartResult> {
        const status = this.wallbox.getStatus(ref)?.status || 'unknown';
        if (status === 'Charging') {
            return 'already_charging';
        }
        try {
            await this.command(ref.chargePointId, 'RemoteStartTransaction', {
                connectorId: ref.connectorId,
                idTag: this.idTag,
            });
        } catch (error) {
            const source = this.allowedIdTags.size ? 'first allowed RFID tag' : 'default idTag';
            throw new Error(`${formatError(error)} (connector status: ${status}, ${source})`);
        }
        return 'started';
    }

    public async remoteStop(ref: ConnectorRef): Promise<void> {
        const transactionId = this.transactionId(ref);
        if (transactionId === undefined) {
            throw new Error('OCPP remote stop requires an active transaction ID');
        }
        await this.command(ref.chargePointId, 'RemoteStopTransaction', { transactionId });
    }

    public async reboot(chargePointId: string): Promise<void> {
        await this.command(chargePointId, 'Reset', { type: 'Soft' });
    }

    private async listen(): Promise<void> {
        const { config, log } = this.adapter;
        const port = configNumber(config.port, 9220);
        const server = new OcppServer(this.adapter, {
            allowedChargePoints: parseList(config.ocppAllowedChargePoints),
            password: config.ocppPassword,
        });
        server.onClientConnect = client => this.guard(this.onConnect(client));
        server.onClientDisconnect = chargePointId => {
            log.info(`OCPP charge point disconnected: ${chargePointId}`);
            this.guard(this.wallbox.objects.write('info.connection', server.hasClients()));
        };
        server.onClientError = (chargePointId, action, error) =>
            log.warn(`OCPP ${action || 'connection'} error from ${chargePointId}: ${formatError(error)}`);
        server.onRejected = reason => log.warn(`OCPP connection rejected: ${reason}`);
        server.onServerError = error => log.error(`OCPP server error: ${formatError(error)}`);
        server.onRequest = (client, action, payload) => this.handleRequest(client.chargePointId, action, payload);
        this.server = server;
        try {
            await server.listen(port, config.bind);
            log.info(`OCPP 1.6J server listening on ws://${config.bind || '0.0.0.0'}:${port}/<ChargePointId>`);
        } catch (error) {
            log.error(`Cannot open OCPP port ${port}, next try in one minute: ${formatError(error)}`);
            if (!this.stopped) {
                this.listenTimer = this.adapter.setTimeout(() => this.guard(this.listen()), LISTEN_RETRY_MS);
            }
        }
    }

    private async onConnect(client: OcppClientConnection): Promise<void> {
        const { chargePointId } = client;
        this.adapter.log.info(`OCPP charge point connected: ${chargePointId}`);
        this.adapter.clearTimeout(this.statusTimers.get(chargePointId));
        // After a mere reconnect many charge points report nothing until something changes
        this.statusTimers.set(
            chargePointId,
            this.adapter.setTimeout(() => {
                this.statusTimers.delete(chargePointId);
                client
                    .sendCommand('TriggerMessage', { requestedMessage: 'StatusNotification' })
                    .catch(error => this.adapter.log.debug(`TriggerMessage failed: ${formatError(error)}`));
            }, STATUS_REQUEST_DELAY_MS),
        );
        await this.wallbox.objects.write('info.connection', true);
    }

    private guard(promise: Promise<void>): void {
        promise.catch(error => {
            if (!this.stopped) {
                this.adapter.log.warn(`OCPP: ${formatError(error)}`);
            }
        });
    }

    /** Sends a command and throws unless the charge point answers with one of the expected statuses. */
    private async command(
        chargePointId: string,
        action: string,
        payload: Payload,
        accepted: string[] = ['Accepted'],
    ): Promise<void> {
        const client = this.server?.getClient(chargePointId);
        if (!client) {
            throw new Error(`OCPP charge point ${chargePointId} is not connected`);
        }
        const response = await client.sendCommand(action, payload);
        if (!accepted.includes(text(response.status))) {
            throw new Error(`OCPP ${action} was ${text(response.status, 'not answered')}`);
        }
    }

    private async setChargingProfile(
        { chargePointId, connectorId, maxCurrent }: ConnectorSettings,
        chargingProfilePurpose: 'TxDefaultProfile' | 'TxProfile',
        numberPhases?: number,
        transactionId?: number,
    ): Promise<void> {
        await this.command(chargePointId, 'SetChargingProfile', {
            connectorId,
            csChargingProfiles: {
                chargingProfileId: (chargingProfilePurpose === 'TxDefaultProfile' ? 100 : 200) + connectorId,
                transactionId,
                stackLevel: 0,
                chargingProfilePurpose,
                chargingProfileKind: 'Relative',
                // Without a duration the limit applies until the end of the transaction
                chargingSchedule: {
                    chargingRateUnit: 'A',
                    chargingSchedulePeriod: [{ startPeriod: 0, limit: maxCurrent, numberPhases }],
                },
            },
        });
    }

    private transactionId(ref: ConnectorRef): number | undefined {
        return this.wallbox.getStatus(ref)?.sessionId || undefined;
    }

    /** Loads the connectors and running transactions of the last run, because charge points do not repeat them. */
    private async restore(): Promise<void> {
        const { wallbox } = this;
        const { objects } = wallbox;
        await objects.ensureValue('info.lastTransactionId', 'Last OCPP transaction ID', 'number', 'value');
        this.lastTransactionId = strictNumber(await objects.read('info.lastTransactionId')) ?? 0;

        const prefix = `${this.adapter.namespace}.chargepoints.`;
        const { rows } = await this.adapter.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
        for (const { id, value } of rows) {
            const { chargePointId, connectorId } = (value?.native || {}) as Partial<ConnectorRef>;
            if (!chargePointId || !connectorId || !/\.connectors\.\d+$/.test(id)) {
                continue;
            }
            const base = `${id.slice(this.adapter.namespace.length + 1)}.status`;
            const sessionId = strictNumber(await objects.read(`${base}.sessionId`));
            const status: ConnectorStatus = {
                chargePointId,
                connectorId,
                status: text(await objects.read(`${base}.status`), 'Unknown'),
                totalConsumptionKwh: strictNumber(await objects.read(`${base}.totalConsumptionKwh`)) ?? 0,
                sessionId,
                startTime: text(await objects.read(`${base}.startTime`)),
                endTime: text(await objects.read(`${base}.endTime`)),
            };
            this.lastTransactionId = Math.max(this.lastTransactionId, sessionId ?? 0);
            wallbox.setStatus(status, false);
            await this.ensureConnector(status);
        }
    }

    private async ensureConnector(ref: ConnectorRef): Promise<void> {
        const { wallbox } = this;
        const { chargePointId, connectorId } = ref;
        if (wallbox.connectorSettings.has(connectorKey(ref))) {
            return;
        }
        await wallbox.register({
            ...describe(chargePointId),
            connectors: [{ chargePointId, connectorId, type: 'OCPP 1.6J' }],
        });
        const base = wallbox.baseId(ref);
        await wallbox.objects.write(`${base}.info.type`, 'OCPP 1.6J');
        // OCPP has no command to read these values: continue with the last known ones
        wallbox.connectorSettings.set(connectorKey(ref), {
            chargePointId,
            connectorId,
            mode: text(await wallbox.objects.read(`${base}.settings.mode`), 'Off'),
            rfidLock: Boolean(await wallbox.objects.read(`${base}.settings.rfidLock`)),
            cableLock: Boolean(await wallbox.objects.read(`${base}.settings.cableLock`)),
            maxCurrent: strictNumber(await wallbox.objects.read(`${base}.settings.maxCurrent`)),
        });
        await wallbox.publishSettings(ref);
    }

    private async handleRequest(chargePointId: string, action: string, payload: Payload): Promise<Payload> {
        switch (action) {
            case 'BootNotification':
                await this.handleBoot(chargePointId, payload);
                return { status: 'Accepted', currentTime: new Date().toISOString(), interval: 60 };
            case 'Heartbeat':
                return { currentTime: new Date().toISOString() };
            case 'Authorize':
                return { idTagInfo: this.authorize(payload.idTag) };
            case 'StatusNotification':
                await this.handleStatus(chargePointId, payload);
                return {};
            case 'MeterValues':
                await this.handleMeterValues(chargePointId, payload);
                return {};
            case 'StartTransaction':
                return this.handleStartTransaction(chargePointId, payload);
            case 'StopTransaction':
                await this.handleStopTransaction(chargePointId, payload);
                return {};
            default:
                this.adapter.log.debug(`Ignoring unsupported OCPP action ${action} from ${chargePointId}`);
                return {};
        }
    }

    private authorize(idTag: unknown): { status: string } {
        const isAllowed = !this.allowedIdTags.size || this.allowedIdTags.has(text(idTag).toLowerCase());
        if (!isAllowed) {
            this.adapter.log.warn(`RFID tag ${text(idTag, '(empty)')} is not in the list of allowed tags`);
        }
        return { status: isAllowed ? 'Accepted' : 'Invalid' };
    }

    private async handleBoot(chargePointId: string, boot: Payload): Promise<void> {
        const chargePoint = describe(chargePointId, boot);
        await this.wallbox.register(chargePoint);
        await this.wallbox.writeInfo(chargePoint);
        await this.wallbox.objects.write('info.connection', true);
    }

    private async handleStatus(chargePointId: string, payload: Payload): Promise<void> {
        const connectorId = strictNumber(payload.connectorId);
        if (connectorId === null || !Number.isInteger(connectorId) || connectorId < 0) {
            return;
        }
        this.adapter.clearTimeout(this.statusTimers.get(chargePointId));
        this.statusTimers.delete(chargePointId);

        const status = text(payload.status, 'Unknown');
        const cpStatusId = `chargepoints.${objectId(chargePointId)}.status`;
        if (connectorId === 0) {
            await this.wallbox.register(describe(chargePointId));
            await this.wallbox.objects.write(cpStatusId, status);
            return;
        }

        const ref = { chargePointId, connectorId };
        await this.ensureConnector(ref);
        const current: ConnectorStatus = { ...this.currentStatus(ref), status };
        this.wallbox.setStatus(current, false);
        await this.updateMode(ref, status);
        await this.wallbox.objects.write(cpStatusId, status);
        await this.wallbox.publishStatus(current);
        await this.events.onStatus(ref, status);
        await this.events.onUpdated();
    }

    /** The availability is the only part of the mode that a charge point reports. */
    private async updateMode(ref: ConnectorRef, status: string): Promise<void> {
        const settings = this.wallbox.connectorSettings.get(connectorKey(ref));
        const isOff = settings?.mode === 'Off';
        if (settings && (status === 'Unavailable' ? !isOff : isOff && ['Available', 'Preparing'].includes(status))) {
            settings.mode = isOff ? 'On' : 'Off';
            await this.wallbox.publishSettings(ref);
        }
    }

    private async handleMeterValues(chargePointId: string, payload: Payload): Promise<void> {
        const connectorId = strictNumber(payload.connectorId);
        if (connectorId === null || !Number.isInteger(connectorId) || connectorId < 1) {
            return;
        }
        const ref = { chargePointId, connectorId };
        await this.ensureConnector(ref);
        const status = { ...this.currentStatus(ref) };
        const isMeasured = applyMeterValues(status, payload.meterValue);
        this.wallbox.setStatus(status, isMeasured);
        await this.wallbox.publishStatus(status);
        await this.wallbox.publishMeasurements(status);
        await this.events.onUpdated();
    }

    private async handleStartTransaction(chargePointId: string, payload: Payload): Promise<Payload> {
        const connectorId = strictNumber(payload.connectorId);
        if (connectorId === null || !Number.isInteger(connectorId) || connectorId < 1) {
            throw new Error('StartTransaction without valid connectorId');
        }
        const ref = { chargePointId, connectorId };
        await this.ensureConnector(ref);
        const idTagInfo = this.authorize(payload.idTag);
        const transactionId = ++this.lastTransactionId;
        await this.wallbox.objects.write('info.lastTransactionId', transactionId);

        const status: ConnectorStatus = {
            ...this.currentStatus(ref),
            sessionId: transactionId,
            startTime: text(payload.timestamp, new Date().toISOString()),
        };
        if (idTagInfo.status === 'Accepted') {
            status.status = 'Charging';
        }
        this.wallbox.setStatus(status, false);
        await this.wallbox.publishStatus(status);
        return { transactionId, idTagInfo };
    }

    private async handleStopTransaction(chargePointId: string, payload: Payload): Promise<void> {
        const transactionId = strictNumber(payload.transactionId);
        const ref = [...this.wallbox.connectors.values()].find(
            item => item.chargePointId === chargePointId && this.transactionId(item) === transactionId,
        );
        if (!ref) {
            this.adapter.log.debug(`Unknown transaction ${text(payload.transactionId)} of ${chargePointId} stopped`);
            return;
        }
        const status: ConnectorStatus = {
            ...this.currentStatus(ref),
            sessionId: null,
            endTime: text(payload.timestamp, new Date().toISOString()),
        };
        const meterStop = strictNumber(payload.meterStop);
        if (meterStop !== null && meterStop > 0) {
            status.totalConsumptionKwh = meterStop / 1000;
        }
        this.wallbox.setStatus(status, false);
        await this.wallbox.publishStatus(status);
        await this.wallbox.publishMeasurements(status);
    }

    private currentStatus(ref: ConnectorRef): ConnectorStatus {
        return this.wallbox.getStatus(ref) || { ...ref, status: 'Unknown', totalConsumptionKwh: 0 };
    }
}

function describe(chargePointId: string, boot: Payload = {}): ChargePoint {
    const serialNumber = text(boot.chargePointSerialNumber);
    return {
        id: chargePointId,
        name: serialNumber || chargePointId,
        type: `${text(boot.chargePointVendor, 'OCPP')} ${text(boot.chargePointModel, '1.6J')}`,
        isLoadbalanced: false,
        firmwareVersion: text(boot.firmwareVersion),
        hardwareVersion: serialNumber,
        connectors: [],
    };
}

/** Transfers the samples of a MeterValues message. Returns true if it contained currents. */
export function applyMeterValues(status: ConnectorStatus, meterValues: unknown): boolean {
    let isMeasured = false;
    const updated = new Set<string>();
    const measurements = new Map<string, Measurement>(
        (status.measurements || []).map(item => [item.phase, { ...item }]),
    );
    for (const meterValue of arrayValue(meterValues)) {
        for (const sample of arrayValue(meterValue.sampledValue)) {
            const value = strictNumber(sample.value);
            if (value === null) {
                continue;
            }
            const measurand = text(sample.measurand, 'Energy.Active.Import.Register');
            if (measurand === 'Energy.Active.Import.Register') {
                // Values per phase are only a part of the register
                if (!sample.phase) {
                    status.totalConsumptionKwh = text(sample.unit, 'Wh').toLowerCase() === 'kwh' ? value : value / 1000;
                }
                continue;
            }
            const phase = text(sample.phase, 'total');
            const measurement = measurements.get(phase) || { phase, current: 0, voltage: 0 };
            if (measurand === 'Current.Import') {
                measurement.current = value;
                isMeasured = true;
            } else if (measurand === 'Voltage') {
                measurement.voltage = value;
            } else {
                continue;
            }
            measurements.set(phase, measurement);
            updated.add(`${phase}.${measurand}`);
        }
    }

    // Total without own values of the charge point: averages, comparable to the current limit
    const phases = [...measurements.values()].filter(item => /^L[1-3](-N)?$/i.test(item.phase));
    const isUpdated = (measurand: string): boolean =>
        !updated.has(`total.${measurand}`) && phases.some(item => updated.has(`${item.phase}.${measurand}`));
    const total = measurements.get('total') || { phase: 'total', current: 0, voltage: 0 };
    if (isUpdated('Current.Import')) {
        const currents = phases.map(({ current }) => current);
        // Phases that a single-phase vehicle does not use would distort the average
        const used = currents.filter(current => current >= MIN_PHASE_CURRENT);
        total.current = round(average(used.length ? used : currents), 3);
        measurements.set('total', total);
    }
    if (isUpdated('Voltage')) {
        total.voltage = round(average(phases.map(({ voltage }) => voltage).filter(voltage => voltage > 0)), 2);
        measurements.set('total', total);
    }
    status.measurements = [...measurements.values()];
    return isMeasured;
}

function average(values: number[]): number {
    return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}

function round(value: number, digits: number): number {
    return Number(value.toFixed(digits));
}
