import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ConnectorSettings } from '../../src/chargeamps-api';
import { ObjectWriter } from '../../src/objects';
import type { Backend, StartResult } from '../../src/wallbox';
import { Wallbox } from '../../src/wallbox';

const { native } = JSON.parse(readFileSync(join(process.cwd(), 'io-package.json'), 'utf8')) as {
    native: ioBroker.AdapterConfig;
};

export const sleep = (ms: number): Promise<void> => new Promise(resolve => setTimeout(resolve, ms));

/** Waits for a result instead of a fixed time, because timers are inaccurate, especially on Windows. */
export async function waitFor(condition: () => boolean, timeoutMs = 2000): Promise<void> {
    const end = Date.now() + timeoutMs;
    while (!condition() && Date.now() < end) {
        await sleep(2);
    }
}

/** Adapter with states and objects in memory. */
export class FakeAdapter {
    public readonly namespace = 'chargeamps1.0';
    public readonly config: ioBroker.AdapterConfig;
    public readonly states: Record<string, ioBroker.StateValue> = {};
    public readonly foreign: Record<string, ioBroker.State> = {};
    public readonly objects: Record<string, ioBroker.PartialObject> = {};
    public readonly history: [string, ioBroker.StateValue][] = [];
    public readonly warnings: string[] = [];
    public objectWrites = 0;
    public stateReads = 0;
    public readonly log = {
        debug: (): void => undefined,
        info: (): void => undefined,
        warn: (message: string): number => this.warnings.push(message),
        error: (message: string): number => this.warnings.push(message),
    };

    public constructor(config: Partial<ioBroker.AdapterConfig> = {}) {
        this.config = { ...native, ...config };
    }

    public get asAdapter(): ioBroker.Adapter {
        return this as unknown as ioBroker.Adapter;
    }

    public setTimeout = (callback: () => void, ms: number): NodeJS.Timeout => setTimeout(callback, ms);
    public clearTimeout = (timer: NodeJS.Timeout | undefined): void => clearTimeout(timer);
    public setInterval = (callback: () => void, ms: number): NodeJS.Timeout => setInterval(callback, ms);
    public clearInterval = (timer: NodeJS.Timeout | undefined): void => clearInterval(timer);

    public extendObjectAsync(id: string, object: ioBroker.PartialObject): Promise<void> {
        this.objectWrites++;
        const native = { ...this.objects[id]?.native, ...object.native };
        this.objects[id] = { ...this.objects[id], ...object, native } as ioBroker.PartialObject;
        return Promise.resolve();
    }

    public getObjectAsync(id: string): Promise<ioBroker.PartialObject | null> {
        return Promise.resolve(this.objects[id] ?? null);
    }

    public setStateAsync(id: string, value: ioBroker.StateValue): Promise<void> {
        this.history.push([id, value]);
        this.states[id] = value;
        return Promise.resolve();
    }

    public async setStateChangedAsync(id: string, value: ioBroker.StateValue): Promise<void> {
        this.stateReads++;
        if (this.states[id] !== value) {
            await this.setStateAsync(id, value);
        }
    }

    public getStateAsync(id: string): Promise<ioBroker.State | null> {
        this.stateReads++;
        return Promise.resolve(id in this.states ? ({ val: this.states[id] } as ioBroker.State) : null);
    }

    public getForeignStateAsync(id: string): Promise<ioBroker.State | null> {
        return Promise.resolve(this.foreign[id] || null);
    }

    public subscribeForeignStatesAsync(): Promise<void> {
        return Promise.resolve();
    }

    public getObjectListAsync(): Promise<{ rows: { id: string; value: ioBroker.PartialObject }[] }> {
        const rows = Object.entries(this.objects).map(([id, value]) => ({ id: `${this.namespace}.${id}`, value }));
        return Promise.resolve({ rows: rows.filter(({ id }) => id.includes('.chargepoints.')) });
    }
}

export function createWallbox(adapter: FakeAdapter): Wallbox {
    return new Wallbox(adapter.asAdapter, new ObjectWriter(adapter.asAdapter, key => key));
}

/** Records commands instead of sending them. */
export class FakeBackend implements Backend {
    public readonly source = 'cloud';
    public readonly commands: string[] = [];
    public failWith: Error | undefined;

    public start = (): Promise<void> => Promise.resolve();
    public stop = (): Promise<void> => Promise.resolve();
    public refresh = (): Promise<void> => Promise.resolve();
    public writeChargePointSettings = (): Promise<void> => this.run('chargePointSettings');
    public reboot = (): Promise<void> => this.run('reboot');
    public remoteStop = (): Promise<void> => this.run('stop');

    public writeConnectorSettings(changed: ConnectorSettings): Promise<void> {
        return this.run(`${changed.mode} ${changed.maxCurrent}`);
    }

    public async remoteStart(): Promise<StartResult> {
        await this.run('start');
        return 'started';
    }

    private run(command: string): Promise<void> {
        this.commands.push(command);
        return this.failWith ? Promise.reject(this.failWith) : Promise.resolve();
    }
}

export const REF = { chargePointId: 'CP1', connectorId: 1 };

export async function addConnector(wallbox: Wallbox, maxCurrent = 6): Promise<void> {
    await wallbox.register({
        id: 'CP1',
        name: 'Halo',
        type: 'HALO',
        isLoadbalanced: false,
        firmwareVersion: '1',
        hardwareVersion: '1',
        connectors: [{ ...REF, type: 'Type2' }],
    });
    wallbox.connectorSettings.set('CP1:1', { ...REF, mode: 'On', rfidLock: true, cableLock: false, maxCurrent });
}

export function report(wallbox: Wallbox, status: string, current = 0): void {
    wallbox.setStatus(
        {
            ...REF,
            status,
            totalConsumptionKwh: 1,
            measurements: ['L1', 'L2', 'L3'].map(phase => ({ phase, current, voltage: 230 })),
        },
        true,
    );
}
