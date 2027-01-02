import type { ChargePoint } from './chargeamps-api';
import { MAX_DURATION_MINUTES, WEEKDAYS } from './schedule';
import { CONNECTOR_MODES, DIMMER_VALUES, MAX_CURRENT, MIN_CURRENT, objectId } from './utils';

export type Translate = (key: string) => string;

/** Values of automation.pv.decision with their English texts, which are the keys of the translations. */
export const PV_DECISIONS = {
    disabled: 'disabled',
    missing_grid_power: 'missing grid power state',
    grid_power_invalid: 'grid power value invalid or outdated',
    connector_not_ready: 'target connector not ready',
    waiting_vehicle: 'waiting for vehicle',
    waiting_surplus: 'waiting for surplus',
    waiting_battery_soc: 'waiting for battery SOC',
    waiting_measurement: 'waiting for new measurement',
    start_pending: 'start pending',
    stop_pending: 'Stop timer scheduled',
    charging: 'charging with PV surplus',
    between_thresholds: 'surplus between start and stop thresholds',
    paused: 'charging paused, waiting for surplus or sunset',
    completion_pending: 'completion standby pending',
    completed: 'charging completed, automation disabled',
    error: 'Error',
} as const;

export const PV_ACTIONS = {
    start_timer: 'Start timer scheduled',
    stop_timer: 'Stop timer scheduled',
    standby_timer: 'Standby timer scheduled',
    set_mode: 'Set mode',
    set_current: 'Set current to',
    remote_start: 'Remote start',
    remote_start_skipped: 'Remote start skipped: missing RFID',
    remote_stop: 'Remote stop',
    standby: 'Set wallbox to standby',
    disabled_manually: 'PV automation disabled manually',
    disabled_by_schedule: 'PV automation disabled because schedule automation is enabled',
    disabled_by_remote_stop: 'PV automation disabled by manual remote stop',
    error: 'Error',
} as const;

export const SCHEDULE_ACTIONS = {
    not_configured: 'Schedule not configured',
    connector_not_ready: 'target connector not ready',
    planned: 'Next scheduled charge',
    set_mode: 'Set mode',
    set_current: 'Set current to',
    started: 'Scheduled charge started',
    remote_start_skipped: 'Remote start skipped: missing RFID',
    stop_planned: 'Scheduled stop planned',
    stopped_automatically: 'Scheduled charge stopped automatically',
    stopped_manually: 'Scheduled charge stopped manually',
    completed_by_vehicle: 'Scheduled charge completed by vehicle',
    disabled_manually: 'Schedule automation disabled manually',
    error: 'Error',
} as const;

export type PvDecision = keyof typeof PV_DECISIONS;
export type PvAction = keyof typeof PV_ACTIONS;
export type ScheduleAction = keyof typeof SCHEDULE_ACTIONS;

type StateOptions = Partial<Pick<ioBroker.StateCommon, 'unit' | 'states' | 'min' | 'max'>>;

/** Creates objects and writes states, both only when something is new or has changed. */
export class ObjectWriter {
    private readonly ensured = new Set<string>();
    private readonly written = new Map<string, ioBroker.StateValue>();

    public constructor(
        private readonly adapter: ioBroker.Adapter,
        private readonly t: Translate,
    ) {}

    /** Writes an acknowledged value if it differs from the last one. */
    public async write(id: string, value: ioBroker.StateValue | undefined): Promise<void> {
        const next = value ?? null;
        if (this.written.has(id) && this.written.get(id) === next) {
            return;
        }
        const isKnown = this.written.has(id);
        this.written.set(id, next);
        try {
            if (isKnown) {
                await this.adapter.setStateAsync(id, next, true);
            } else {
                await this.adapter.setStateChangedAsync(id, next, true);
            }
        } catch (error) {
            this.written.delete(id);
            throw error;
        }
    }

    /** Has to be called when somebody else wrote the state, so that the next write is not skipped. */
    public invalidate(id: string): void {
        this.written.delete(id);
    }

    public async read(id: string): Promise<ioBroker.StateValue> {
        return (await this.adapter.getStateAsync(id))?.val ?? null;
    }

    public async ensureChannel(
        id: string,
        name: string,
        native: Record<string, unknown> = {},
        type: 'channel' | 'device' = 'channel',
    ): Promise<void> {
        await this.ensure(id, { type, common: { name }, native });
    }

    /** Creates a read-only state (indicator or value). */
    public async ensureValue(
        id: string,
        name: string,
        type: ioBroker.CommonType,
        role: string,
        options: StateOptions = {},
    ): Promise<void> {
        await this.ensure(id, {
            type: 'state',
            common: { name, type, role, read: true, write: false, ...options },
            native: {},
        });
    }

    public async ensureSetting(
        id: string,
        name: string,
        type: ioBroker.CommonType,
        role: string,
        options: StateOptions = {},
    ): Promise<void> {
        await this.ensure(id, {
            type: 'state',
            common: { name, type, role, read: true, write: true, ...options },
            native: {},
        });
    }

    public async ensureButton(id: string, name: string): Promise<void> {
        await this.ensure(id, {
            type: 'state',
            common: { name, type: 'boolean', role: 'button', read: false, write: true },
            native: {},
        });
    }

    public async ensureBaseObjects(): Promise<void> {
        await this.ensureChannel('info', 'Information');
        await this.ensureValue('info.connection', 'Connected', 'boolean', 'indicator.connected');
        await this.ensureChannel('chargepoints', 'Charge points');
        await this.ensureChannel('automation', 'Automation');

        const pv = 'automation.pv';
        await this.ensureChannel(pv, 'PV automation');
        await this.ensureSetting(`${pv}.enabled`, 'PV automation enabled', 'boolean', 'switch');
        await this.ensureValue(`${pv}.active`, 'PV automation active', 'boolean', 'indicator');
        await this.ensureValue(`${pv}.surplusPower`, 'Surplus power', 'number', 'value.power', { unit: 'W' });
        await this.ensureValue(`${pv}.batterySoc`, 'Battery state of charge', 'number', 'value.battery', { unit: '%' });
        await this.ensureValue(`${pv}.calculatedCurrent`, 'Calculated current', 'number', 'value.current', {
            unit: 'A',
        });
        await this.ensureValue(`${pv}.decision`, 'Decision', 'string', 'text', { states: this.labels(PV_DECISIONS) });
        await this.ensureValue(`${pv}.lastAction`, 'Last action', 'string', 'text', {
            states: this.labels(PV_ACTIONS),
        });
        await this.ensureValue(`${pv}.lastActionDetail`, 'Details of the last action', 'string', 'text');
        await this.ensureValue(`${pv}.startPending`, 'Start pending', 'boolean', 'indicator');
        await this.ensureValue(`${pv}.stopPending`, 'Stop pending', 'boolean', 'indicator');
        await this.ensureValue(`${pv}.completionPending`, 'Completion standby pending', 'boolean', 'indicator');
        await this.ensureValue(`${pv}.pausedByAutomation`, 'Paused by PV automation', 'boolean', 'indicator');
        await this.ensureValue(`${pv}.sunset`, 'Sunset', 'string', 'date');

        const schedule = 'automation.schedule';
        await this.ensureChannel(schedule, 'Schedule automation');
        await this.ensureSetting(`${schedule}.enabled`, 'Schedule automation enabled', 'boolean', 'switch');
        await this.ensureValue(`${schedule}.active`, 'Schedule automation active', 'boolean', 'indicator');
        await this.ensureValue(`${schedule}.charging`, 'Scheduled charging active', 'boolean', 'indicator');
        await this.ensureValue(`${schedule}.nextRun`, 'Next run', 'string', 'date');
        await this.ensureValue(`${schedule}.lastRun`, 'Last run', 'string', 'date');
        await this.ensureValue(`${schedule}.stopAt`, 'Scheduled stop at', 'string', 'date');
        await this.ensureValue(`${schedule}.stopPending`, 'Scheduled stop pending', 'boolean', 'indicator');
        await this.ensureValue(`${schedule}.lastAction`, 'Last action', 'string', 'text', {
            states: this.labels(SCHEDULE_ACTIONS),
        });
        await this.ensureValue(`${schedule}.lastActionDetail`, 'Details of the last action', 'string', 'text');

        const settings = `${schedule}.settings`;
        await this.ensureChannel(settings, 'Settings');
        await this.ensureSetting(`${settings}.startTime`, 'Start time (HH:mm)', 'string', 'text');
        await this.ensureSetting(`${settings}.endTime`, 'End time (HH:mm, empty: none)', 'string', 'text');
        await this.ensureSetting(`${settings}.durationMinutes`, 'Maximum duration (0: unlimited)', 'number', 'level', {
            unit: 'min',
            min: 0,
            max: MAX_DURATION_MINUTES,
        });
        await this.ensureSetting(`${settings}.current`, 'Charging current', 'number', 'level.current', {
            unit: 'A',
            min: MIN_CURRENT,
            max: MAX_CURRENT,
        });
        for (const day of WEEKDAYS) {
            const name = day.charAt(0).toUpperCase() + day.slice(1);
            await this.ensureSetting(`${settings}.${day}`, name, 'boolean', 'switch');
        }
    }

    public async ensureChargePoint(chargePoint: ChargePoint): Promise<void> {
        const cp = `chargepoints.${objectId(chargePoint.id)}`;
        await this.ensureChannel(cp, chargePoint.name, { chargePointId: chargePoint.id }, 'device');
        await this.ensureChannel(`${cp}.info`, 'Information');
        await this.ensureValue(`${cp}.info.name`, 'Name', 'string', 'info.name');
        await this.ensureValue(`${cp}.info.type`, 'Type', 'string', 'text');
        await this.ensureValue(`${cp}.info.firmwareVersion`, 'Firmware version', 'string', 'info.firmware');
        await this.ensureValue(`${cp}.info.hardwareVersion`, 'Hardware version', 'string', 'info.hardware');
        await this.ensureValue(`${cp}.info.isLoadbalanced`, 'Load balanced', 'boolean', 'indicator');
        await this.ensureValue(`${cp}.status`, 'Status', 'string', 'text');

        await this.ensureChannel(`${cp}.settings`, 'Settings');
        await this.ensureSetting(`${cp}.settings.dimmer`, 'Dimmer', 'string', 'text', {
            states: Object.fromEntries(
                DIMMER_VALUES.map(value => [value, value.charAt(0).toUpperCase() + value.slice(1)]),
            ),
        });
        await this.ensureSetting(`${cp}.settings.downLight`, 'Down light', 'boolean', 'switch.light');
        await this.ensureChannel(`${cp}.commands`, 'Commands');
        await this.ensureButton(`${cp}.commands.reboot`, 'Reboot');
        await this.ensureChannel(`${cp}.connectors`, 'Connectors');

        for (const connector of chargePoint.connectors) {
            await this.ensureConnector(cp, chargePoint.id, connector.connectorId);
        }
    }

    private async ensureConnector(cp: string, chargePointId: string, connectorId: number): Promise<void> {
        const base = `${cp}.connectors.${connectorId}`;
        await this.ensureChannel(base, `Connector ${connectorId}`, { chargePointId, connectorId });
        await this.ensureChannel(`${base}.info`, 'Information');
        await this.ensureValue(`${base}.info.type`, 'Type', 'string', 'text');

        const status = `${base}.status`;
        const energy = { unit: 'kWh' };
        await this.ensureChannel(status, 'Status');
        await this.ensureValue(`${status}.status`, 'Status', 'string', 'text');
        await this.ensureValue(
            `${status}.totalConsumptionKwh`,
            'Total consumption',
            'number',
            'value.energy.consumed',
            energy,
        );
        await this.ensureValue(`${status}.sessionId`, 'Session ID', 'number', 'value');
        await this.ensureValue(`${status}.startTime`, 'Start time', 'string', 'date');
        await this.ensureValue(`${status}.endTime`, 'End time', 'string', 'date');
        await this.ensureValue(
            `${status}.dailyConsumptionKwh`,
            'Daily consumption',
            'number',
            'value.energy.consumed',
            energy,
        );
        await this.ensureValue(
            `${status}.monthlyConsumptionKwh`,
            'Monthly consumption',
            'number',
            'value.energy.consumed',
            energy,
        );
        await this.ensureValue(
            `${status}.lastCounterTotalConsumptionKwh`,
            'Last counter total consumption',
            'number',
            'value.energy.consumed',
            energy,
        );
        await this.ensureValue(`${status}.counterDay`, 'Counter day', 'string', 'text');
        await this.ensureValue(`${status}.counterMonth`, 'Counter month', 'string', 'text');
        await this.ensureValue(`${status}.counterSessionId`, 'Counter session ID', 'string', 'text');
        await this.ensureValue(`${status}.counterSource`, 'Counter source', 'string', 'text');
        await this.ensureChannel(`${status}.measurements`, 'Measurements');

        const settings = `${base}.settings`;
        await this.ensureChannel(settings, 'Settings');
        await this.ensureSetting(`${settings}.mode`, 'Mode', 'string', 'text', {
            states: Object.fromEntries(CONNECTOR_MODES.map(mode => [mode, mode])),
        });
        await this.ensureSetting(`${settings}.rfidLock`, 'RFID lock', 'boolean', 'switch.lock');
        await this.ensureSetting(`${settings}.cableLock`, 'Cable lock', 'boolean', 'switch.lock');
        await this.ensureSetting(`${settings}.maxCurrent`, 'Maximum current', 'number', 'level.current', {
            unit: 'A',
            min: MIN_CURRENT,
            max: MAX_CURRENT,
        });

        const commands = `${base}.commands`;
        await this.ensureChannel(commands, 'Commands');
        await this.ensureButton(`${commands}.remoteStart`, 'Remote start');
        await this.ensureButton(`${commands}.remoteStop`, 'Remote stop');
        await this.ensureButton(`${commands}.enableCharging`, 'Switch wallbox on');
        await this.ensureButton(`${commands}.disableCharging`, 'Set wallbox to standby');
        await this.ensureButton(`${commands}.useSchedule`, 'Use schedule');
    }

    public async ensureMeasurement(base: string, phase: string): Promise<void> {
        const id = `${base}.${objectId(phase)}`;
        await this.ensureChannel(id, phase);
        await this.ensureValue(`${id}.current`, 'Current', 'number', 'value.current', { unit: 'A' });
        await this.ensureValue(`${id}.voltage`, 'Voltage', 'number', 'value.voltage', { unit: 'V' });
    }

    private labels(texts: Record<string, string>): Record<string, string> {
        return Object.fromEntries(Object.entries(texts).map(([code, key]) => [code, this.t(key)]));
    }

    /** Objects are written once per start; names changed by the user are kept. */
    private async ensure(id: string, object: ioBroker.PartialObject): Promise<void> {
        if (this.ensured.has(id)) {
            return;
        }
        await this.adapter.extendObjectAsync(id, object, { preserve: { common: ['name'] } });
        this.ensured.add(id);
    }
}
