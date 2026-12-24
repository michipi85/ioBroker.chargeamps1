"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.OcppBackend = void 0;
exports.applyMeterValues = applyMeterValues;
const ocpp_server_1 = require("./ocpp-server");
const utils_1 = require("./utils");
const DEFAULT_ID_TAG = 'ioBroker';
/** Lower currents in A are measuring noise of an unused phase */
const MIN_PHASE_CURRENT = 0.5;
const LISTEN_RETRY_MS = 60_000;
/** Time for a charge point to report its status by itself after connecting. */
const STATUS_REQUEST_DELAY_MS = 10_000;
class OcppBackend {
    adapter;
    wallbox;
    events;
    source = 'ocpp';
    server;
    listenTimer;
    statusTimers = new Map();
    allowedIdTags;
    /** Tag used for remote starts */
    idTag;
    lastTransactionId = 0;
    stopped = false;
    constructor(adapter, wallbox, events) {
        this.adapter = adapter;
        this.wallbox = wallbox;
        this.events = events;
        const idTags = (0, utils_1.parseList)(adapter.config.ocppAllowedIdTags);
        this.allowedIdTags = new Set(idTags.map(tag => tag.toLowerCase()));
        this.idTag = idTags[0] || DEFAULT_ID_TAG;
    }
    async start() {
        const { config, log } = this.adapter;
        if (!this.allowedIdTags.size) {
            log.warn('Every RFID tag may charge. Enter the allowed RFID tags in the settings to restrict this.');
        }
        if (!config.ocppPassword && !(0, utils_1.parseList)(config.ocppAllowedChargePoints).length) {
            log.warn('Every device in the network may connect as charge point. Enter allowed charge point IDs or a password in the settings to restrict this.');
        }
        await this.restore();
        await this.listen();
    }
    async stop() {
        this.stopped = true;
        this.adapter.clearTimeout(this.listenTimer);
        this.statusTimers.forEach(timer => this.adapter.clearTimeout(timer));
        await this.server?.close();
    }
    refresh() {
        // Charge points push their values
        return Promise.resolve();
    }
    writeChargePointSettings() {
        return Promise.reject(new Error('Charge point light settings are not supported by OCPP 1.6J'));
    }
    async writeConnectorSettings(changed, previous, phases) {
        const { chargePointId, connectorId } = changed;
        if (changed.rfidLock !== previous.rfidLock || changed.cableLock !== previous.cableLock) {
            throw new Error('RFID and cable lock settings are not standardized in OCPP 1.6J');
        }
        if (changed.mode !== previous.mode) {
            await this.command(chargePointId, 'ChangeAvailability', { connectorId, type: changed.mode === 'Off' ? 'Inoperative' : 'Operative' }, ['Accepted', 'Scheduled']);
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
    async remoteStart(ref) {
        const status = this.wallbox.getStatus(ref)?.status || 'unknown';
        if (status === 'Charging') {
            return 'already_charging';
        }
        try {
            await this.command(ref.chargePointId, 'RemoteStartTransaction', {
                connectorId: ref.connectorId,
                idTag: this.idTag,
            });
        }
        catch (error) {
            const source = this.allowedIdTags.size ? 'first allowed RFID tag' : 'default idTag';
            throw new Error(`${(0, utils_1.formatError)(error)} (connector status: ${status}, ${source})`);
        }
        return 'started';
    }
    async remoteStop(ref) {
        const transactionId = this.transactionId(ref);
        if (transactionId === undefined) {
            throw new Error('OCPP remote stop requires an active transaction ID');
        }
        await this.command(ref.chargePointId, 'RemoteStopTransaction', { transactionId });
    }
    async reboot(chargePointId) {
        await this.command(chargePointId, 'Reset', { type: 'Soft' });
    }
    async listen() {
        const { config, log } = this.adapter;
        const port = (0, utils_1.configNumber)(config.port, 9220);
        const server = new ocpp_server_1.OcppServer(this.adapter, {
            allowedChargePoints: (0, utils_1.parseList)(config.ocppAllowedChargePoints),
            password: config.ocppPassword,
        });
        server.onClientConnect = client => this.guard(this.onConnect(client));
        server.onClientDisconnect = chargePointId => {
            log.info(`OCPP charge point disconnected: ${chargePointId}`);
            this.guard(this.wallbox.objects.write('info.connection', server.hasClients()));
        };
        server.onClientError = (chargePointId, action, error) => log.warn(`OCPP ${action || 'connection'} error from ${chargePointId}: ${(0, utils_1.formatError)(error)}`);
        server.onRejected = reason => log.warn(`OCPP connection rejected: ${reason}`);
        server.onServerError = error => log.error(`OCPP server error: ${(0, utils_1.formatError)(error)}`);
        server.onRequest = (client, action, payload) => this.handleRequest(client.chargePointId, action, payload);
        this.server = server;
        try {
            await server.listen(port, config.bind);
            log.info(`OCPP 1.6J server listening on ws://${config.bind || '0.0.0.0'}:${port}/<ChargePointId>`);
        }
        catch (error) {
            log.error(`Cannot open OCPP port ${port}, next try in one minute: ${(0, utils_1.formatError)(error)}`);
            if (!this.stopped) {
                this.listenTimer = this.adapter.setTimeout(() => this.guard(this.listen()), LISTEN_RETRY_MS);
            }
        }
    }
    async onConnect(client) {
        const { chargePointId } = client;
        this.adapter.log.info(`OCPP charge point connected: ${chargePointId}`);
        this.adapter.clearTimeout(this.statusTimers.get(chargePointId));
        // After a mere reconnect many charge points report nothing until something changes
        this.statusTimers.set(chargePointId, this.adapter.setTimeout(() => {
            this.statusTimers.delete(chargePointId);
            client
                .sendCommand('TriggerMessage', { requestedMessage: 'StatusNotification' })
                .catch(error => this.adapter.log.debug(`TriggerMessage failed: ${(0, utils_1.formatError)(error)}`));
        }, STATUS_REQUEST_DELAY_MS));
        await this.wallbox.objects.write('info.connection', true);
    }
    guard(promise) {
        promise.catch(error => {
            if (!this.stopped) {
                this.adapter.log.warn(`OCPP: ${(0, utils_1.formatError)(error)}`);
            }
        });
    }
    /** Sends a command and throws unless the charge point answers with one of the expected statuses. */
    async command(chargePointId, action, payload, accepted = ['Accepted']) {
        const client = this.server?.getClient(chargePointId);
        if (!client) {
            throw new Error(`OCPP charge point ${chargePointId} is not connected`);
        }
        const response = await client.sendCommand(action, payload);
        if (!accepted.includes((0, utils_1.text)(response.status))) {
            throw new Error(`OCPP ${action} was ${(0, utils_1.text)(response.status, 'not answered')}`);
        }
    }
    async setChargingProfile({ chargePointId, connectorId, maxCurrent }, chargingProfilePurpose, numberPhases, transactionId) {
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
    transactionId(ref) {
        return this.wallbox.getStatus(ref)?.sessionId || undefined;
    }
    /** Loads the connectors and running transactions of the last run, because charge points do not repeat them. */
    async restore() {
        const { wallbox } = this;
        const { objects } = wallbox;
        await objects.ensureValue('info.lastTransactionId', 'Last OCPP transaction ID', 'number', 'value');
        this.lastTransactionId = (0, utils_1.strictNumber)(await objects.read('info.lastTransactionId')) ?? 0;
        const prefix = `${this.adapter.namespace}.chargepoints.`;
        const { rows } = await this.adapter.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
        for (const { id, value } of rows) {
            const { chargePointId, connectorId } = (value?.native || {});
            if (!chargePointId || !connectorId || !/\.connectors\.\d+$/.test(id)) {
                continue;
            }
            const base = `${id.slice(this.adapter.namespace.length + 1)}.status`;
            const sessionId = (0, utils_1.strictNumber)(await objects.read(`${base}.sessionId`));
            const status = {
                chargePointId,
                connectorId,
                status: (0, utils_1.text)(await objects.read(`${base}.status`), 'Unknown'),
                totalConsumptionKwh: (0, utils_1.strictNumber)(await objects.read(`${base}.totalConsumptionKwh`)) ?? 0,
                sessionId,
                startTime: (0, utils_1.text)(await objects.read(`${base}.startTime`)),
                endTime: (0, utils_1.text)(await objects.read(`${base}.endTime`)),
            };
            this.lastTransactionId = Math.max(this.lastTransactionId, sessionId ?? 0);
            wallbox.setStatus(status, false);
            await this.ensureConnector(status);
        }
    }
    async ensureConnector(ref) {
        const { wallbox } = this;
        const { chargePointId, connectorId } = ref;
        if (wallbox.connectorSettings.has((0, utils_1.connectorKey)(ref))) {
            return;
        }
        await wallbox.register({
            ...describe(chargePointId),
            connectors: [{ chargePointId, connectorId, type: 'OCPP 1.6J' }],
        });
        const base = wallbox.baseId(ref);
        await wallbox.objects.write(`${base}.info.type`, 'OCPP 1.6J');
        // OCPP has no command to read these values: continue with the last known ones
        wallbox.connectorSettings.set((0, utils_1.connectorKey)(ref), {
            chargePointId,
            connectorId,
            mode: (0, utils_1.text)(await wallbox.objects.read(`${base}.settings.mode`), 'Off'),
            rfidLock: Boolean(await wallbox.objects.read(`${base}.settings.rfidLock`)),
            cableLock: Boolean(await wallbox.objects.read(`${base}.settings.cableLock`)),
            maxCurrent: (0, utils_1.strictNumber)(await wallbox.objects.read(`${base}.settings.maxCurrent`)),
        });
        await wallbox.publishSettings(ref);
    }
    async handleRequest(chargePointId, action, payload) {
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
    authorize(idTag) {
        const isAllowed = !this.allowedIdTags.size || this.allowedIdTags.has((0, utils_1.text)(idTag).toLowerCase());
        if (!isAllowed) {
            this.adapter.log.warn(`RFID tag ${(0, utils_1.text)(idTag, '(empty)')} is not in the list of allowed tags`);
        }
        return { status: isAllowed ? 'Accepted' : 'Invalid' };
    }
    async handleBoot(chargePointId, boot) {
        const chargePoint = describe(chargePointId, boot);
        await this.wallbox.register(chargePoint);
        await this.wallbox.writeInfo(chargePoint);
        await this.wallbox.objects.write('info.connection', true);
    }
    async handleStatus(chargePointId, payload) {
        const connectorId = (0, utils_1.strictNumber)(payload.connectorId);
        if (connectorId === null || !Number.isInteger(connectorId) || connectorId < 0) {
            return;
        }
        this.adapter.clearTimeout(this.statusTimers.get(chargePointId));
        this.statusTimers.delete(chargePointId);
        const status = (0, utils_1.text)(payload.status, 'Unknown');
        const cpStatusId = `chargepoints.${(0, utils_1.objectId)(chargePointId)}.status`;
        if (connectorId === 0) {
            await this.wallbox.register(describe(chargePointId));
            await this.wallbox.objects.write(cpStatusId, status);
            return;
        }
        const ref = { chargePointId, connectorId };
        await this.ensureConnector(ref);
        const current = { ...this.currentStatus(ref), status };
        this.wallbox.setStatus(current, false);
        await this.updateMode(ref, status);
        await this.wallbox.objects.write(cpStatusId, status);
        await this.wallbox.publishStatus(current);
        await this.events.onStatus(ref, status);
        await this.events.onUpdated();
    }
    /** The availability is the only part of the mode that a charge point reports. */
    async updateMode(ref, status) {
        const settings = this.wallbox.connectorSettings.get((0, utils_1.connectorKey)(ref));
        const isOff = settings?.mode === 'Off';
        if (settings && (status === 'Unavailable' ? !isOff : isOff && ['Available', 'Preparing'].includes(status))) {
            settings.mode = isOff ? 'On' : 'Off';
            await this.wallbox.publishSettings(ref);
        }
    }
    async handleMeterValues(chargePointId, payload) {
        const connectorId = (0, utils_1.strictNumber)(payload.connectorId);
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
    async handleStartTransaction(chargePointId, payload) {
        const connectorId = (0, utils_1.strictNumber)(payload.connectorId);
        if (connectorId === null || !Number.isInteger(connectorId) || connectorId < 1) {
            throw new Error('StartTransaction without valid connectorId');
        }
        const ref = { chargePointId, connectorId };
        await this.ensureConnector(ref);
        const idTagInfo = this.authorize(payload.idTag);
        const transactionId = ++this.lastTransactionId;
        await this.wallbox.objects.write('info.lastTransactionId', transactionId);
        const status = {
            ...this.currentStatus(ref),
            sessionId: transactionId,
            startTime: (0, utils_1.text)(payload.timestamp, new Date().toISOString()),
        };
        if (idTagInfo.status === 'Accepted') {
            status.status = 'Charging';
        }
        this.wallbox.setStatus(status, false);
        await this.wallbox.publishStatus(status);
        return { transactionId, idTagInfo };
    }
    async handleStopTransaction(chargePointId, payload) {
        const transactionId = (0, utils_1.strictNumber)(payload.transactionId);
        const ref = [...this.wallbox.connectors.values()].find(item => item.chargePointId === chargePointId && this.transactionId(item) === transactionId);
        if (!ref) {
            this.adapter.log.debug(`Unknown transaction ${(0, utils_1.text)(payload.transactionId)} of ${chargePointId} stopped`);
            return;
        }
        const status = {
            ...this.currentStatus(ref),
            sessionId: null,
            endTime: (0, utils_1.text)(payload.timestamp, new Date().toISOString()),
        };
        const meterStop = (0, utils_1.strictNumber)(payload.meterStop);
        if (meterStop !== null && meterStop > 0) {
            status.totalConsumptionKwh = meterStop / 1000;
        }
        this.wallbox.setStatus(status, false);
        await this.wallbox.publishStatus(status);
        await this.wallbox.publishMeasurements(status);
    }
    currentStatus(ref) {
        return this.wallbox.getStatus(ref) || { ...ref, status: 'Unknown', totalConsumptionKwh: 0 };
    }
}
exports.OcppBackend = OcppBackend;
function describe(chargePointId, boot = {}) {
    const serialNumber = (0, utils_1.text)(boot.chargePointSerialNumber);
    return {
        id: chargePointId,
        name: serialNumber || chargePointId,
        type: `${(0, utils_1.text)(boot.chargePointVendor, 'OCPP')} ${(0, utils_1.text)(boot.chargePointModel, '1.6J')}`,
        isLoadbalanced: false,
        firmwareVersion: (0, utils_1.text)(boot.firmwareVersion),
        hardwareVersion: serialNumber,
        connectors: [],
    };
}
/** Transfers the samples of a MeterValues message. Returns true if it contained currents. */
function applyMeterValues(status, meterValues) {
    let isMeasured = false;
    const updated = new Set();
    const measurements = new Map((status.measurements || []).map(item => [item.phase, { ...item }]));
    for (const meterValue of (0, utils_1.arrayValue)(meterValues)) {
        for (const sample of (0, utils_1.arrayValue)(meterValue.sampledValue)) {
            const value = (0, utils_1.strictNumber)(sample.value);
            if (value === null) {
                continue;
            }
            const measurand = (0, utils_1.text)(sample.measurand, 'Energy.Active.Import.Register');
            if (measurand === 'Energy.Active.Import.Register') {
                // Values per phase are only a part of the register
                if (!sample.phase) {
                    status.totalConsumptionKwh = (0, utils_1.text)(sample.unit, 'Wh').toLowerCase() === 'kwh' ? value : value / 1000;
                }
                continue;
            }
            const phase = (0, utils_1.text)(sample.phase, 'total');
            const measurement = measurements.get(phase) || { phase, current: 0, voltage: 0 };
            if (measurand === 'Current.Import') {
                measurement.current = value;
                isMeasured = true;
            }
            else if (measurand === 'Voltage') {
                measurement.voltage = value;
            }
            else {
                continue;
            }
            measurements.set(phase, measurement);
            updated.add(`${phase}.${measurand}`);
        }
    }
    // Total without own values of the charge point: averages, comparable to the current limit
    const phases = [...measurements.values()].filter(item => /^L[1-3](-N)?$/i.test(item.phase));
    const isUpdated = (measurand) => !updated.has(`total.${measurand}`) && phases.some(item => updated.has(`${item.phase}.${measurand}`));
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
function average(values) {
    return values.reduce((sum, value) => sum + value, 0) / Math.max(1, values.length);
}
function round(value, digits) {
    return Number(value.toFixed(digits));
}
//# sourceMappingURL=ocpp-backend.js.map