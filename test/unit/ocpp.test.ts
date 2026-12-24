import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer, connect } from 'node:net';
import { test } from 'node:test';
import WebSocket from 'ws';
import type { ConnectorStatus } from '../../src/chargeamps-api';
import { applyMeterValues, OcppBackend } from '../../src/ocpp-backend';
import type { Wallbox } from '../../src/wallbox';
import { createWallbox, FakeAdapter, REF } from './helpers';

type Payload = Record<string, any>;

async function freePort(): Promise<number> {
    const server = createServer().listen(0, '127.0.0.1');
    await once(server, 'listening');
    const { port } = server.address() as { port: number };
    server.close();
    await once(server, 'close');
    return port;
}

async function startBackend(adapter: FakeAdapter): Promise<{ backend: OcppBackend; wallbox: Wallbox }> {
    const wallbox = createWallbox(adapter);
    const backend = new OcppBackend(adapter.asAdapter, wallbox, {
        onStatus: () => Promise.resolve(),
        onUpdated: () => Promise.resolve(),
    });
    wallbox.backend = backend;
    await backend.start();
    return { backend, wallbox };
}

/** Simulated wallbox that accepts every command. */
class ChargePointSimulator {
    public readonly received: [string, Payload][] = [];
    private readonly waiting = new Map<string, (payload: Payload) => void>();
    private nextId = 1;

    private constructor(public readonly ws: WebSocket) {
        ws.on('message', data => {
            const [type, id, action, payload] = JSON.parse((data as Buffer).toString()) as [
                number,
                string,
                any,
                Payload,
            ];
            if (type === 3) {
                const resolve = this.waiting.get(id);
                if (typeof resolve === 'function') {
                    resolve(action as Payload);
                }
            } else if (type === 2) {
                this.received.push([action as string, payload]);
                ws.send(JSON.stringify([3, id, { status: 'Accepted' }]));
            }
        });
    }

    public static async connect(port: number, id = 'CP1', auth?: string): Promise<ChargePointSimulator> {
        const ws = new WebSocket(`ws://127.0.0.1:${port}/${id}`, ['ocpp1.6'], { auth });
        const simulator = new ChargePointSimulator(ws);
        await once(ws, 'open');
        return simulator;
    }

    public call(action: string, payload: Payload): Promise<Payload> {
        const id = String(this.nextId++);
        return new Promise(resolve => {
            this.waiting.set(id, resolve);
            this.ws.send(JSON.stringify([2, id, action, payload]));
        });
    }
}

test('survives invalid requests and frees the port when stopped', async () => {
    const port = await freePort();
    const adapter = new FakeAdapter({ port, bind: '127.0.0.1' });
    const { backend } = await startBackend(adapter);
    const socket = connect(port, '127.0.0.1');
    socket.write(
        'GET /%E0%A4%A HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n\r\n',
    );
    const [answer] = (await once(socket, 'data')) as [Buffer];
    assert.match(answer.toString(), /^HTTP\/1.1 400/);

    const cp = await ChargePointSimulator.connect(port);
    cp.ws.send('no json');
    assert.ok((await cp.call('Heartbeat', {})).currentTime);
    await backend.stop();
    const server = createServer().listen(port, '127.0.0.1');
    await once(server, 'listening');
    server.close();
});

test('restricts charge points, passwords and RFID tags', async () => {
    const port = await freePort();
    const adapter = new FakeAdapter({
        port,
        bind: '127.0.0.1',
        ocppAllowedChargePoints: 'CP1, CP2',
        ocppPassword: 'secret',
        ocppAllowedIdTags: 'AABB, ccdd',
        // Only used by the cloud
        rfid: 'EEFF',
    });
    const { backend } = await startBackend(adapter);
    await assert.rejects(ChargePointSimulator.connect(port, 'OTHER', 'OTHER:secret'), /404/);
    await assert.rejects(ChargePointSimulator.connect(port, 'CP1'), /401/);
    await assert.rejects(ChargePointSimulator.connect(port, 'CP1', 'CP1:wrong!'), /401/);
    const cp = await ChargePointSimulator.connect(port, 'CP1', 'CP1:secret');
    const authorize = async (idTag: string): Promise<string> =>
        (await cp.call('Authorize', { idTag })).idTagInfo.status;
    assert.equal(await authorize('aabb'), 'Accepted');
    assert.equal(await authorize('CCDD'), 'Accepted');
    assert.equal(await authorize('FREMD'), 'Invalid');
    assert.equal(await authorize('EEFF'), 'Invalid');
    await cp.call('StatusNotification', { connectorId: 1, status: 'Preparing', errorCode: 'NoError' });
    await backend.remoteStart(REF);
    assert.deepEqual(cp.received.at(-1), ['RemoteStartTransaction', { connectorId: 1, idTag: 'AABB' }]);
    await backend.stop();
});

test('keeps device information, settings and transactions after a restart', async () => {
    const port = await freePort();
    const adapter = new FakeAdapter({ port, bind: '127.0.0.1' });
    const status = 'chargepoints.CP1.connectors.1.status';
    let { backend, wallbox } = await startBackend(adapter);
    let cp = await ChargePointSimulator.connect(port);
    await cp.call('BootNotification', { chargePointVendor: 'CA', chargePointModel: 'Halo', firmwareVersion: '9.9' });
    await cp.call('StatusNotification', { connectorId: 1, status: 'Preparing', errorCode: 'NoError' });
    assert.equal(adapter.states['chargepoints.CP1.info.firmwareVersion'], '9.9');
    await wallbox.setCurrent(REF, 10);
    const { transactionId } = await cp.call('StartTransaction', { connectorId: 1, idTag: 'x', meterStart: 0 });
    await cp.call('MeterValues', {
        connectorId: 1,
        meterValue: [
            {
                sampledValue: [
                    { value: '5000' },
                    ...['L1', 'L2', 'L3'].map(phase => ({ value: '10', measurand: 'Current.Import', phase })),
                ],
            },
        ],
    });
    assert.equal(adapter.states[`${status}.totalConsumptionKwh`], 5);
    assert.equal(adapter.states[`${status}.measurements.L1.current`], 10);
    await backend.stop();

    // No BootNotification or StatusNotification after the reconnect
    ({ backend, wallbox } = await startBackend(adapter));
    cp = await ChargePointSimulator.connect(port);
    assert.equal(wallbox.connectorSettings.get('CP1:1')?.maxCurrent, 10);
    await cp.call('Heartbeat', {});
    await backend.remoteStop(REF);
    assert.deepEqual(cp.received.at(-1), ['RemoteStopTransaction', { transactionId }]);
    await cp.call('StopTransaction', { transactionId, meterStop: 6000 });
    assert.equal(adapter.states[`${status}.sessionId`], null);
    assert.equal(adapter.states[`${status}.totalConsumptionKwh`], 6);
    assert.equal(adapter.states['chargepoints.CP1.info.firmwareVersion'], '9.9');
    const next = await cp.call('StartTransaction', { connectorId: 1, idTag: 'x', meterStart: 6000 });
    assert.ok(next.transactionId > transactionId);
    await backend.stop();
});

test('updates the total with every message', () => {
    const status: ConnectorStatus = { ...REF, status: 'Charging', totalConsumptionKwh: 0 };
    const report = (measurand: string, values: number[], total?: number): void => {
        const sampledValue: Payload[] = values.map((value, i) => ({
            value: `${value}`,
            measurand,
            phase: `L${i + 1}`,
        }));
        if (total !== undefined) {
            sampledValue.push({ value: `${total}`, measurand });
        }
        applyMeterValues(status, [{ sampledValue }]);
    };
    const total = (): unknown => status.measurements?.find(({ phase }) => phase === 'total');

    report('Voltage', [228.5, 229, 229.06]);
    report('Current.Import', [12, 12, 12]);
    // The offered current is a limit and not a measurement
    report('Current.Offered', [], 12);
    assert.deepEqual(total(), { phase: 'total', current: 12, voltage: 228.85 });

    report('Voltage', [226.28, 226.67, 225.78]);
    report('Current.Import', [6.033, 5.757, 6.079]);
    assert.deepEqual(total(), { phase: 'total', current: 5.956, voltage: 226.24 });

    report('Current.Import', [6, 6, 6], 6.5);
    assert.deepEqual(total(), { phase: 'total', current: 6.5, voltage: 226.24 });
    // Charging with one or two phases
    report('Current.Import', [9.993, 0, 0.04]);
    assert.deepEqual(total(), { phase: 'total', current: 9.993, voltage: 226.24 });
    report('Current.Import', [10, 9, 0]);
    assert.deepEqual(total(), { phase: 'total', current: 9.5, voltage: 226.24 });
    report('Current.Import', [0, 0, 0]);
    assert.deepEqual(total(), { phase: 'total', current: 0, voltage: 226.24 });
});
