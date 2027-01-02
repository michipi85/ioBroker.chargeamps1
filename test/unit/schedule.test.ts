import assert from 'node:assert/strict';
import { test } from 'node:test';
import { nextScheduleRun, scheduledChargeStopAt } from '../../src/schedule';
import { ScheduleAutomation } from '../../src/schedule-automation';
import { formatDateTimeKey } from '../../src/utils';
import type { Wallbox } from '../../src/wallbox';
import { addConnector, createWallbox, FakeAdapter, FakeBackend } from './helpers';

test('schedule duration stops charging after the configured minutes', () => {
    const start = new Date(2026, 5, 10, 12, 0);
    assert.equal(scheduledChargeStopAt(start, 120, '')?.getTime(), start.getTime() + 120 * 60_000);
});

test('schedule uses the earlier of duration and fixed end time', () => {
    const start = new Date(2026, 5, 10, 12, 0);
    assert.equal(scheduledChargeStopAt(start, 120, '16:00')?.getTime(), new Date(2026, 5, 10, 14, 0).getTime());
    assert.equal(scheduledChargeStopAt(start, 300, '16:00')?.getTime(), new Date(2026, 5, 10, 16, 0).getTime());
});

test('schedule end time before start is interpreted as the next day', () => {
    const start = new Date(2026, 5, 10, 22, 30);
    assert.equal(scheduledChargeStopAt(start, 0, '02:00')?.getTime(), new Date(2026, 5, 11, 2, 0).getTime());
});

test('empty or invalid limits leave scheduled charging without a timed stop', () => {
    const start = new Date(2026, 5, 10, 12, 0);
    assert.equal(scheduledChargeStopAt(start, 0, ''), undefined);
    assert.equal(scheduledChargeStopAt(start, 0, '25:30'), undefined);
});

test('next run is the next selected weekday', () => {
    const wednesday = new Date(2026, 5, 10, 12, 0);
    assert.equal(nextScheduleRun(wednesday, '11:00', [3])?.getTime(), new Date(2026, 5, 17, 11, 0).getTime());
    assert.equal(nextScheduleRun(wednesday, '13:00', [3, 4])?.getTime(), new Date(2026, 5, 10, 13, 0).getTime());
    assert.equal(nextScheduleRun(wednesday, '13:00', []), undefined);
    assert.equal(nextScheduleRun(wednesday, '25:00', [3]), undefined);
});

const SETTINGS = 'automation.schedule.settings';
const CONFIG = { scheduleAutomationEnabled: true, scheduleTime: '22:30', scheduleCurrent: 16, scheduleMonday: true };

async function startSchedule(
    adapter: FakeAdapter,
): Promise<{ schedule: ScheduleAutomation; backend: FakeBackend; wallbox: Wallbox }> {
    const wallbox = createWallbox(adapter);
    const backend = new FakeBackend();
    wallbox.backend = backend;
    await wallbox.objects.ensureBaseObjects();
    await addConnector(wallbox);
    const schedule = new ScheduleAutomation(adapter.asAdapter, wallbox);
    await schedule.start(true);
    await schedule.resume();
    return { schedule, backend, wallbox };
}

test('schedule states start with the configured values and change the next run', async () => {
    const adapter = new FakeAdapter(CONFIG);
    const { schedule } = await startSchedule(adapter);
    assert.equal(adapter.states[`${SETTINGS}.startTime`], '22:30');
    assert.equal(adapter.states[`${SETTINGS}.current`], 16);
    assert.equal(adapter.states[`${SETTINGS}.monday`], true);

    await Promise.all([
        schedule.applySetting('startTime', '7:05'),
        schedule.applySetting('monday', false),
        schedule.applySetting('thursday', 'true'),
    ]);
    schedule.stop();
    assert.equal(adapter.states[`${SETTINGS}.startTime`], '07:05');
    const nextRun = nextScheduleRun(new Date(), '07:05', [4])!;
    assert.equal(adapter.states['automation.schedule.nextRun'], formatDateTimeKey(nextRun));
});

test('simultaneous changes leave only one start timer', async () => {
    const adapter = new FakeAdapter(CONFIG);
    const timers = new Set<unknown>();
    const { setTimeout: set, clearTimeout: clear } = adapter;
    adapter.setTimeout = (callback, ms) => {
        const timer = set(callback, ms);
        timers.add(timer);
        return timer;
    };
    adapter.clearTimeout = timer => {
        timers.delete(timer);
        clear(timer);
    };
    const { schedule } = await startSchedule(adapter);
    await Promise.all(['10:00', '11:00', '12:00'].map(time => schedule.applySetting('startTime', time)));
    assert.equal(timers.size, 1);
    schedule.stop();
});

test('invalid schedule states are rejected and restored', async () => {
    const adapter = new FakeAdapter(CONFIG);
    const { schedule, wallbox } = await startSchedule(adapter);
    for (const [field, value, used] of [
        ['startTime', '25:00', '22:30'],
        ['startTime', '', '22:30'],
        ['current', 40, 16],
        ['durationMinutes', -1, 0],
        ['monday', 'x', true],
    ] as const) {
        adapter.states[`${SETTINGS}.${field}`] = value;
        wallbox.objects.invalidate(`${SETTINGS}.${field}`);
        await assert.rejects(schedule.applySetting(field, value), /Invalid/);
        assert.equal(adapter.states[`${SETTINGS}.${field}`], used);
    }
    await schedule.applySetting('endTime', '06:00');
    await schedule.applySetting('endTime', '');
    assert.equal(adapter.states[`${SETTINGS}.endTime`], '');
    schedule.stop();
});

test('schedule states survive a restart until the configuration changes', async () => {
    const adapter = new FakeAdapter(CONFIG);
    const first = await startSchedule(adapter);
    await first.schedule.applySetting('startTime', '23:00');
    first.schedule.stop();

    const second = await startSchedule(adapter);
    second.schedule.stop();
    assert.equal(adapter.states[`${SETTINGS}.startTime`], '23:00');

    adapter.config.scheduleCurrent = 10;
    const third = await startSchedule(adapter);
    third.schedule.stop();
    assert.equal(adapter.states[`${SETTINGS}.startTime`], '22:30');
    assert.equal(adapter.states[`${SETTINGS}.current`], 10);
});

test('a scheduled charge uses current and duration of the states', async () => {
    const adapter = new FakeAdapter(CONFIG);
    const { schedule, backend } = await startSchedule(adapter);
    await schedule.applySetting('current', 12);
    await schedule.applySetting('durationMinutes', 90);
    const before = Date.now();
    await (schedule as unknown as { run(): Promise<void> }).run();
    schedule.stop();
    assert.deepEqual(backend.commands, ['On 12', 'start']);
    const stopAt = Date.parse(String(adapter.states['automation.schedule.stopAt']));
    assert.ok(stopAt >= before + 90 * 60_000 && stopAt <= Date.now() + 90 * 60_000);
});
