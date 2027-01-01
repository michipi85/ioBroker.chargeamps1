import assert from 'node:assert/strict';
import { test } from 'node:test';
import { pollDelay } from '../../src/cloud-backend';
import { addConnector, createWallbox, FakeAdapter, FakeBackend, REF, report } from './helpers';

const MAX_CURRENT_ID = 'chargepoints.CP1.connectors.1.settings.maxCurrent';

test('rejects invalid settings and shows the used value again', async () => {
    const adapter = new FakeAdapter();
    const wallbox = createWallbox(adapter);
    const backend = (wallbox.backend = new FakeBackend());
    await addConnector(wallbox, 10);
    await wallbox.publishSettings(REF);
    for (const value of [100, 5, -1, 'abc', true]) {
        adapter.states[MAX_CURRENT_ID] = value;
        wallbox.objects.invalidate(MAX_CURRENT_ID);
        await assert.rejects(wallbox.applySetting(MAX_CURRENT_ID, value), /Invalid maxCurrent/);
        assert.equal(adapter.states[MAX_CURRENT_ID], 10);
    }
    await assert.rejects(
        wallbox.applySetting('chargepoints.CP1.connectors.1.settings.mode', 'Quatsch'),
        /Invalid mode/,
    );
    assert.deepEqual(backend.commands, []);

    await wallbox.applySetting(MAX_CURRENT_ID, 16.7);
    assert.deepEqual(backend.commands, ['On 16']);
    assert.equal(adapter.states[MAX_CURRENT_ID], 16);
});

test('reports commands for unknown connectors', () => {
    assert.throws(
        () => createWallbox(new FakeAdapter()).resolveId('chargepoints.X.connectors.1.commands.remoteStart'),
        /not known/,
    );
});

test('creates objects once and writes only changed states', async () => {
    const adapter = new FakeAdapter();
    const wallbox = createWallbox(adapter);
    wallbox.backend = new FakeBackend();
    const cycle = async (): Promise<void> => {
        await addConnector(wallbox);
        report(wallbox, 'Charging', 10);
        const status = wallbox.getStatus(REF)!;
        await wallbox.publishStatus(status);
        await wallbox.publishMeasurements(status);
    };
    await cycle();
    assert.ok(adapter.objectWrites > 30);
    adapter.objectWrites = adapter.stateReads = adapter.history.length = 0;
    await cycle();
    assert.deepEqual([adapter.objectWrites, adapter.stateReads, adapter.history.length], [0, 0, 0]);
});

test('counts consumption and ignores meter resets', async () => {
    const adapter = new FakeAdapter();
    const wallbox = createWallbox(adapter);
    wallbox.backend = new FakeBackend();
    await addConnector(wallbox);
    for (const totalConsumptionKwh of [100, 101.5, 0.5, 1]) {
        await wallbox.publishMeasurements({ ...REF, status: 'Charging', totalConsumptionKwh });
    }
    assert.equal(adapter.states['chargepoints.CP1.connectors.1.status.dailyConsumptionKwh'], 2);
    assert.equal(adapter.states['chargepoints.CP1.connectors.1.status.monthlyConsumptionKwh'], 2);
});

test('resets the counters at midnight without new values', async context => {
    context.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: new Date(2027, 0, 30, 23, 0) });
    const adapter = new FakeAdapter();
    const wallbox = createWallbox(adapter);
    wallbox.backend = new FakeBackend();
    await addConnector(wallbox);
    const status = 'chargepoints.CP1.connectors.1.status';
    const charge = (totalConsumptionKwh: number): Promise<void> =>
        wallbox.publishMeasurements({ ...REF, status: 'Charging', totalConsumptionKwh });
    const counters = (): ioBroker.StateValue[] => [
        adapter.states[`${status}.dailyConsumptionKwh`],
        adapter.states[`${status}.monthlyConsumptionKwh`],
    ];
    const pass = async (ms: number): Promise<void> => {
        context.mock.timers.tick(ms);
        await new Promise(resolve => setImmediate(resolve));
    };
    const hour = 3_600_000;

    await charge(100);
    await charge(105);
    await wallbox.startCounterReset();
    await pass(hour - 1);
    assert.deepEqual(counters(), [5, 5]);
    await pass(1);
    assert.deepEqual(counters(), [0, 5]);
    await charge(107);
    assert.deepEqual(counters(), [2, 7]);
    await pass(24 * hour);
    assert.deepEqual(counters(), [0, 0]);
    await charge(108);
    assert.deepEqual(counters(), [1, 1]);
    wallbox.stopCounterReset();

    // After a restart on a later day, the stored values are reset without a new value, too
    context.mock.timers.setTime(new Date(2027, 1, 3, 8, 0).getTime());
    const restarted = createWallbox(adapter);
    restarted.backend = new FakeBackend();
    await addConnector(restarted);
    await restarted.startCounterReset();
    assert.deepEqual(counters(), [0, 1]);
    restarted.stopCounterReset();
});

test('waits longer after repeated errors', () => {
    assert.equal(pollDelay(60_000, 0, false), 60_000);
    assert.equal(pollDelay(60_000, 2, false), 240_000);
    assert.equal(pollDelay(60_000, 50, false), 900_000);
    assert.equal(pollDelay(60_000, 50, true), 3_600_000);
    assert.equal(pollDelay(1_800_000, 3, false), 1_800_000);
});
