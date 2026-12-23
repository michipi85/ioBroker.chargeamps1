"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.CloudBackend = void 0;
exports.pollDelay = pollDelay;
const chargeamps_api_1 = require("./chargeamps-api");
const utils_1 = require("./utils");
const MAX_RETRY_DELAY_MS = 15 * 60_000;
const MAX_AUTH_RETRY_DELAY_MS = 60 * 60_000;
/** Delay until the next poll. It doubles with every failure, for rejected logins up to one hour. */
function pollDelay(intervalMs, failures, isAuthError) {
    const limit = Math.max(intervalMs, isAuthError ? MAX_AUTH_RETRY_DELAY_MS : MAX_RETRY_DELAY_MS);
    return Math.min(limit, intervalMs * 2 ** Math.min(failures, 10));
}
class CloudBackend {
    adapter;
    wallbox;
    events;
    source = 'cloud';
    api;
    pollTimer;
    polling;
    failures = 0;
    lastError = '';
    stopped = false;
    constructor(adapter, wallbox, events) {
        this.adapter = adapter;
        this.wallbox = wallbox;
        this.events = events;
        const { email, password, apiKey, apiBaseUrl } = adapter.config;
        this.api = new chargeamps_api_1.ChargeAmpsApi({ email, password, apiKey, apiBaseUrl });
    }
    async start() {
        await this.refresh();
    }
    stop() {
        this.stopped = true;
        this.adapter.clearTimeout(this.pollTimer);
        this.api.destroy();
        return Promise.resolve();
    }
    /** Polls now. Calls during a running poll wait for that one. */
    refresh() {
        this.polling ??= this.poll()
            .finally(() => {
            this.polling = undefined;
        })
            // Not part of the poll, because the automations may request the next one
            .then(() => (this.stopped ? undefined : this.events.onUpdated()));
        return this.polling;
    }
    async writeConnectorSettings(changed) {
        await this.api.setConnectorSettings(changed);
    }
    async writeChargePointSettings(settings) {
        await this.api.setChargePointSettings(settings);
    }
    async remoteStart(ref) {
        const { rfid, rfidFormat, rfidLength: length } = this.adapter.config;
        if (!rfid) {
            this.adapter.log.warn('Remote start was skipped because the Charge Amps API requires an RFID for this command.');
            return 'missing_rfid';
        }
        await this.api.remoteStart(ref.chargePointId, ref.connectorId, {
            rfid,
            rfidFormat: rfidFormat || 'Hex',
            rfidLength: (0, utils_1.rfidLength)(rfid, rfidFormat, Number(length)),
            externalTransactionId: `iobroker-${Date.now()}`,
        });
        return 'started';
    }
    async remoteStop(ref) {
        await this.api.remoteStop(ref.chargePointId, ref.connectorId);
    }
    async reboot(chargePointId) {
        await this.api.reboot(chargePointId);
    }
    async poll() {
        this.adapter.clearTimeout(this.pollTimer);
        let isAuthError = false;
        try {
            let firstError;
            for (const chargePoint of await this.api.getChargePoints()) {
                try {
                    await this.update(chargePoint);
                }
                catch (error) {
                    // One unreachable charge point must not hide the others
                    firstError ??= error;
                }
            }
            if (firstError) {
                throw firstError instanceof Error ? firstError : new Error((0, utils_1.formatError)(firstError));
            }
            this.failures = 0;
            this.lastError = '';
            await this.wallbox.objects.write('info.connection', true);
        }
        catch (error) {
            if (this.stopped) {
                return;
            }
            this.failures++;
            isAuthError = error instanceof chargeamps_api_1.ChargeAmpsAuthError;
            await this.wallbox.objects.write('info.connection', false);
            const message = `Charge Amps polling failed: ${(0, utils_1.formatError)(error)}`;
            // Repeated messages only in debug
            this.adapter.log[message === this.lastError ? 'debug' : 'warn'](message);
            this.lastError = message;
        }
        if (this.stopped) {
            return;
        }
        const interval = Math.max(30, (0, utils_1.configNumber)(this.adapter.config.pollInterval, 60)) * 1000;
        this.pollTimer = this.adapter.setTimeout(() => void this.refresh(), pollDelay(interval, this.failures, isAuthError));
    }
    async update(chargePoint) {
        const { wallbox } = this;
        const [status, settings] = await Promise.all([
            this.api.getChargePointStatus(chargePoint.id),
            this.api.getChargePointSettings(chargePoint.id),
        ]);
        await wallbox.register(chargePoint);
        await wallbox.writeInfo(chargePoint);
        wallbox.chargePointSettings.set(chargePoint.id, settings);
        await wallbox.publishChargePointSettings(settings);
        await wallbox.objects.write(`chargepoints.${(0, utils_1.objectId)(chargePoint.id)}.status`, status.status);
        for (const { connectorId, type } of chargePoint.connectors) {
            const ref = { chargePointId: chargePoint.id, connectorId };
            wallbox.connectorSettings.set((0, utils_1.connectorKey)(ref), await this.api.getConnectorSettings(chargePoint.id, connectorId));
            await wallbox.objects.write(`${wallbox.baseId(ref)}.info.type`, type);
            await wallbox.publishSettings(ref);
            const connectorStatus = status.connectorStatuses.find(item => item.connectorId === connectorId);
            if (connectorStatus) {
                const current = { ...connectorStatus, ...ref };
                wallbox.setStatus(current, true);
                await wallbox.publishStatus(current);
                await wallbox.publishMeasurements(current);
                await this.events.onStatus(ref, connectorStatus.status);
            }
        }
    }
}
exports.CloudBackend = CloudBackend;
//# sourceMappingURL=cloud-backend.js.map