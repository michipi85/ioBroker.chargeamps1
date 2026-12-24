import assert from 'node:assert/strict';
import { test } from 'node:test';
import { PvAutomation, type PvTiming } from '../../src/pv-automation';
import { chargingPower, pvCurrent, pvLimits } from '../../src/pv-logic';
import { ScheduleAutomation } from '../../src/schedule-automation';
import type { Wallbox } from '../../src/wallbox';
import { addConnector, createWallbox, FakeAdapter, FakeBackend, REF, report, sleep, waitFor } from './helpers';

const GRID = 'meter.0.power';

interface Setup {
    adapter: FakeAdapter;
    wallbox: Wallbox;
    backend: FakeBackend;
    pv: PvAutomation;
    grid: (value: ioBroker.StateValue, ageMs?: number) => void;
}

async function setup(config: Partial<ioBroker.AdapterConfig> = {}, timing: Partial<PvTiming> = {}): Promise<Setup> {
    const adapter = new FakeAdapter({
        pvAutomationEnabled: true,
        pvGridPowerState: GRID,
        pvSunsetState: '',
        pvStartDelaySeconds: 0,
        pvStopDelaySeconds: 0,
        ...config,
    });
    const wallbox = createWallbox(adapter);
    const backend = (wallbox.backend = new FakeBackend());
    await addConnector(wallbox);
    const pv = new PvAutomation(adapter.asAdapter, wallbox, {
        throttleMs: 0,
        settleMs: 0,
        currentIntervalMs: 0,
        ...timing,
    });
    const grid = (value: ioBroker.StateValue, ageMs = 0): void => {
        const state = { val: value, ts: Date.now() - ageMs, q: 0 } as ioBroker.State;
        adapter.foreign[GRID] = state;
        pv.onSourceState(GRID, state);
    };
    adapter.foreign[GRID] = { val: 0, ts: Date.now(), q: 0 } as ioBroker.State;
    await pv.start(true);
    return { adapter, wallbox, backend, pv, grid };
}

const decision = ({ adapter }: Setup): ioBroker.StateValue => adapter.states['automation.pv.decision'];

test('calculates limits and current', () => {
    const limits = pvLimits({
        pvMinCurrent: 6,
        pvMaxCurrent: 16,
        pvVoltage: 230,
        pvPhases: 3,
        pvStartSurplusOffsetWatts: 200,
        pvStopSurplusOffsetWatts: 0,
    });
    assert.equal(limits.startSurplus, 4340);
    assert.equal(limits.stopSurplus, 4140);
    assert.equal(pvCurrent(9000, limits), 13);
    assert.equal(pvCurrent(99_999, limits), 16);
    assert.equal(pvCurrent(7 * 690 + 10, limits, 6), 6, 'raise needs a reserve');
    assert.equal(pvCurrent(7 * 690 + 200, limits, 6), 7);
    assert.equal(pvCurrent(8 * 690, limits, 10), 8, 'lowered at once');
});

test('does not count phases and their total twice', () => {
    const item = (phase: string): { phase: string; current: number; voltage: number } => ({
        phase,
        current: 10,
        voltage: 230,
    });
    const status = {
        ...REF,
        status: 'Charging',
        totalConsumptionKwh: 0,
        measurements: ['L1', 'L2', 'L3', 'total'].map(item),
    };
    assert.equal(chargingPower(status, 16, 690, true), 6900);
    assert.equal(chargingPower(status, 16, 690, false), 16 * 690);

    // Single-phase: the total is the current of the used phase
    status.measurements[1].current = 0;
    status.measurements[2].current = 0;
    assert.equal(chargingPower(status, 16, 230, true), 2300);
});

test('reaches the possible current without oscillating', async () => {
    const s = await setup();
    const surplusWithoutCar = 9000;
    report(s.wallbox, 'Charging', 6);
    const currents: (number | null | undefined)[] = [];
    for (let cycle = 0; cycle < 3; cycle++) {
        for (let i = 0; i < 5; i++) {
            const current = s.wallbox.connectorSettings.get('CP1:1')?.maxCurrent ?? 0;
            // The grid value follows immediately, the measured current only with the next status
            s.grid(-(surplusWithoutCar - current * 690));
            await sleep(3);
        }
        const current = s.wallbox.connectorSettings.get('CP1:1')?.maxCurrent;
        currents.push(current);
        report(s.wallbox, 'Charging', current ?? 0);
    }
    s.pv.stop();
    assert.equal(currents.at(-1), 12, 'floor(13.04) with reserve is 12');
    assert.deepEqual(s.backend.commands, ['On 12']);
});

test('a rejected start is logged and does not terminate the adapter', async () => {
    const s = await setup();
    report(s.wallbox, 'Preparing');
    s.grid(-9000);
    await sleep(0);
    s.backend.failWith = new Error('Rejected');
    await waitFor(() => s.adapter.states['automation.pv.lastAction'] === 'error');
    s.pv.stop();
    assert.ok(s.adapter.warnings.some(message => message.includes('Rejected')));
    assert.equal(s.adapter.states['automation.pv.lastAction'], 'error');
    assert.equal(s.adapter.states['automation.pv.startPending'], false);
});

test('starts with surplus and pauses without', async () => {
    const s = await setup({}, { maxHoldMs: 0 });
    report(s.wallbox, 'Preparing');
    s.grid(-9000);
    await waitFor(() => s.adapter.states['automation.pv.lastAction'] === 'remote_start');
    assert.ok(s.backend.commands.includes('start'));
    report(s.wallbox, 'Charging', 6);
    s.backend.commands.length = 0;
    s.grid(5000);
    await waitFor(() => s.backend.commands.includes('stop'));
    s.pv.stop();
    assert.ok(s.backend.commands.includes('stop'));
    assert.equal(s.adapter.states['automation.pv.pausedByAutomation'], true);
});

test('pauses when the grid value is missing or outdated', async () => {
    for (const [value, age] of [
        [null, 0],
        ['', 0],
        [-9000, 700_000],
    ] as const) {
        const s = await setup();
        report(s.wallbox, 'Charging', 6);
        s.grid(value, age);
        await waitFor(() => s.backend.commands.length > 0);
        s.pv.stop();
        assert.deepEqual(s.backend.commands, ['stop']);
    }
});

test('ends the automation once the vehicle is full', async () => {
    const s = await setup({ pvCompletionStandbyDelaySeconds: 0 });
    report(s.wallbox, 'SuspendedEV');
    s.grid(-9000);
    await waitFor(() => decision(s) === 'completed');
    s.pv.stop();
    assert.deepEqual(s.backend.commands, ['Off 6']);
    assert.equal(decision(s), 'completed');
    assert.equal(s.adapter.states['automation.pv.enabled'], false);
});

test('writes the decision only when it changes and limits evaluations', async () => {
    const s = await setup({}, { throttleMs: 20 });
    report(s.wallbox, 'Available');
    for (let i = 0; i < 20; i++) {
        s.grid(-3000 - i);
        await sleep(1);
    }
    await sleep(30);
    s.pv.stop();
    assert.equal(s.adapter.history.filter(([id]) => id === 'automation.pv.decision').length, 1);
    assert.equal(decision(s), 'waiting_vehicle');
});

test('a short SuspendedEV does not end a scheduled charge', async () => {
    const adapter = new FakeAdapter({ scheduleAutomationEnabled: true });
    adapter.states['automation.schedule.charging'] = true;
    const wallbox = createWallbox(adapter);
    wallbox.backend = new FakeBackend();
    await addConnector(wallbox);
    const schedule = new ScheduleAutomation(adapter.asAdapter, wallbox, 20);
    await schedule.start(true);
    await schedule.resume();
    await schedule.onStatus(REF, 'SuspendedEV');
    await schedule.onStatus(REF, 'Charging');
    await sleep(40);
    assert.equal(adapter.states['automation.schedule.charging'], true);
    await schedule.onStatus(REF, 'SuspendedEV');
    await waitFor(() => adapter.states['automation.schedule.lastAction'] === 'completed_by_vehicle');
    schedule.stop();
    assert.equal(adapter.states['automation.schedule.charging'], false);
    assert.equal(adapter.states['automation.schedule.lastAction'], 'completed_by_vehicle');
});
