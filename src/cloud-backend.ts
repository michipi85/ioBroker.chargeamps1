import {
    ChargeAmpsApi,
    ChargeAmpsAuthError,
    type ChargePoint,
    type ChargePointSettings,
    type ConnectorSettings,
} from './chargeamps-api';
import type { ConnectorRef } from './utils';
import { configNumber, connectorKey, formatError, objectId, rfidLength } from './utils';
import type { Backend, StartResult, Wallbox } from './wallbox';

const MAX_RETRY_DELAY_MS = 15 * 60_000;
const MAX_AUTH_RETRY_DELAY_MS = 60 * 60_000;

/** Delay until the next poll. It doubles with every failure, for rejected logins up to one hour. */
export function pollDelay(intervalMs: number, failures: number, isAuthError: boolean): number {
    const limit = Math.max(intervalMs, isAuthError ? MAX_AUTH_RETRY_DELAY_MS : MAX_RETRY_DELAY_MS);
    return Math.min(limit, intervalMs * 2 ** Math.min(failures, 10));
}

export interface CloudEvents {
    onStatus: (ref: ConnectorRef, status: string) => Promise<void>;
    onUpdated: () => Promise<void>;
}

export class CloudBackend implements Backend {
    public readonly source = 'cloud';
    private readonly api: ChargeAmpsApi;
    private pollTimer: ioBroker.Timeout | undefined;
    private polling: Promise<void> | undefined;
    private failures = 0;
    private lastError = '';
    private stopped = false;

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly wallbox: Wallbox,
        private readonly events: CloudEvents,
    ) {
        const { email, password, apiKey, apiBaseUrl } = adapter.config;
        this.api = new ChargeAmpsApi({ email, password, apiKey, apiBaseUrl });
    }

    public async start(): Promise<void> {
        await this.refresh();
    }

    public stop(): Promise<void> {
        this.stopped = true;
        this.adapter.clearTimeout(this.pollTimer);
        this.api.destroy();
        return Promise.resolve();
    }

    /** Polls now. Calls during a running poll wait for that one. */
    public refresh(): Promise<void> {
        this.polling ??= this.poll()
            .finally(() => {
                this.polling = undefined;
            })
            // Not part of the poll, because the automations may request the next one
            .then(() => (this.stopped ? undefined : this.events.onUpdated()));
        return this.polling;
    }

    public async writeConnectorSettings(changed: ConnectorSettings): Promise<void> {
        await this.api.setConnectorSettings(changed);
    }

    public async writeChargePointSettings(settings: ChargePointSettings): Promise<void> {
        await this.api.setChargePointSettings(settings);
    }

    public async remoteStart(ref: ConnectorRef): Promise<StartResult> {
        const { rfid, rfidFormat, rfidLength: length } = this.adapter.config;
        if (!rfid) {
            this.adapter.log.warn(
                'Remote start was skipped because the Charge Amps API requires an RFID for this command.',
            );
            return 'missing_rfid';
        }
        await this.api.remoteStart(ref.chargePointId, ref.connectorId, {
            rfid,
            rfidFormat: rfidFormat || 'Hex',
            rfidLength: rfidLength(rfid, rfidFormat, Number(length)),
            externalTransactionId: `iobroker-${Date.now()}`,
        });
        return 'started';
    }

    public async remoteStop(ref: ConnectorRef): Promise<void> {
        await this.api.remoteStop(ref.chargePointId, ref.connectorId);
    }

    public async reboot(chargePointId: string): Promise<void> {
        await this.api.reboot(chargePointId);
    }

    private async poll(): Promise<void> {
        this.adapter.clearTimeout(this.pollTimer);
        let isAuthError = false;
        try {
            let firstError: unknown;
            for (const chargePoint of await this.api.getChargePoints()) {
                try {
                    await this.update(chargePoint);
                } catch (error) {
                    // One unreachable charge point must not hide the others
                    firstError ??= error;
                }
            }
            if (firstError) {
                throw firstError instanceof Error ? firstError : new Error(formatError(firstError));
            }
            this.failures = 0;
            this.lastError = '';
            await this.wallbox.objects.write('info.connection', true);
        } catch (error) {
            if (this.stopped) {
                return;
            }
            this.failures++;
            isAuthError = error instanceof ChargeAmpsAuthError;
            await this.wallbox.objects.write('info.connection', false);
            const message = `Charge Amps polling failed: ${formatError(error)}`;
            // Repeated messages only in debug
            this.adapter.log[message === this.lastError ? 'debug' : 'warn'](message);
            this.lastError = message;
        }
        if (this.stopped) {
            return;
        }
        const interval = Math.max(30, configNumber(this.adapter.config.pollInterval, 60)) * 1000;
        this.pollTimer = this.adapter.setTimeout(
            () => void this.refresh(),
            pollDelay(interval, this.failures, isAuthError),
        );
    }

    private async update(chargePoint: ChargePoint): Promise<void> {
        const { wallbox } = this;
        const [status, settings] = await Promise.all([
            this.api.getChargePointStatus(chargePoint.id),
            this.api.getChargePointSettings(chargePoint.id),
        ]);
        await wallbox.register(chargePoint);
        await wallbox.writeInfo(chargePoint);
        wallbox.chargePointSettings.set(chargePoint.id, settings);
        await wallbox.publishChargePointSettings(settings);
        await wallbox.objects.write(`chargepoints.${objectId(chargePoint.id)}.status`, status.status);

        for (const { connectorId, type } of chargePoint.connectors) {
            const ref = { chargePointId: chargePoint.id, connectorId };
            wallbox.connectorSettings.set(
                connectorKey(ref),
                await this.api.getConnectorSettings(chargePoint.id, connectorId),
            );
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
