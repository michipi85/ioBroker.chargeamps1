import { join } from 'node:path';
import { Adapter, type AdapterOptions, I18n } from '@iobroker/adapter-core';
import { CloudBackend } from './cloud-backend';
import { ObjectWriter } from './objects';
import { OcppBackend } from './ocpp-backend';
import { PvAutomation } from './pv-automation';
import { ScheduleAutomation } from './schedule-automation';
import { type ConnectorRef, formatError } from './utils';
import { Wallbox } from './wallbox';

const PV_ENABLED = 'automation.pv.enabled';
const SCHEDULE_ENABLED = 'automation.schedule.enabled';
const SCHEDULE_SETTINGS = 'automation.schedule.settings.';

class ChargeAmps extends Adapter {
    private wallbox: Wallbox | undefined;
    private pv: PvAutomation | undefined;
    private schedule: ScheduleAutomation | undefined;

    public constructor(options: Partial<AdapterOptions> = {}) {
        super({ ...options, name: 'chargeamps1' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }

    private async onReady(): Promise<void> {
        if (await this.migrateConfig()) {
            // The changed configuration restarts the instance
            return;
        }

        const i18n = await I18n.init(join(__dirname, '..', 'admin'), this);
        const objects = new ObjectWriter(this, key => i18n.translate(key));
        await objects.ensureBaseObjects();
        await objects.write('info.connection', false);
        await this.deleteObsoleteObjects();

        const wallbox = new Wallbox(this, objects);
        const pv = new PvAutomation(this, wallbox);
        const schedule = new ScheduleAutomation(this, wallbox);
        const events = {
            onStatus: (ref: ConnectorRef, status: string) => schedule.onStatus(ref, status),
            onUpdated: () => pv.evaluate(),
        };
        const isScheduleEnabled = Boolean(this.config.scheduleAutomationEnabled);
        await schedule.start(isScheduleEnabled);
        await pv.start(Boolean(this.config.pvAutomationEnabled) && !isScheduleEnabled);

        if (this.config.connectionMode === 'ocpp') {
            wallbox.backend = new OcppBackend(this, wallbox, events);
        } else if (this.config.email && this.config.password && this.config.apiKey) {
            wallbox.backend = new CloudBackend(this, wallbox, events);
        } else {
            this.log.warn('Please configure email, password and API key.');
            return;
        }
        this.wallbox = wallbox;
        this.pv = pv;
        this.schedule = schedule;

        for (const pattern of ['chargepoints.*.settings.*', 'chargepoints.*.commands.*', `${SCHEDULE_SETTINGS}*`]) {
            await this.subscribeStatesAsync(pattern);
        }
        await this.subscribeStatesAsync(PV_ENABLED);
        await this.subscribeStatesAsync(SCHEDULE_ENABLED);

        await wallbox.backend.start();
        await wallbox.startCounterReset();
        await schedule.resume();
    }

    private async onUnload(callback: () => void): Promise<void> {
        try {
            this.pv?.stop();
            this.schedule?.stop();
            this.wallbox?.stopCounterReset();
            await this.wallbox?.backend.stop();
            await this.setState('info.connection', false, true);
        } catch (error) {
            this.log.debug(`Error while stopping: ${formatError(error)}`);
        } finally {
            callback();
        }
    }

    /** The port was named "ocppPort" up to version 1.1.1. Returns true if the configuration was changed. */
    private async migrateConfig(): Promise<boolean> {
        const { ocppPort } = this.config;
        if (!ocppPort) {
            return false;
        }
        this.log.info(`Taking over the OCPP port ${ocppPort} into the setting "port"`);
        await this.extendForeignObjectAsync(`system.adapter.${this.namespace}`, {
            native: { port: Number(ocppPort), ocppPort: null },
        });
        return true;
    }

    /** Removes objects of earlier versions. */
    private async deleteObsoleteObjects(): Promise<void> {
        const prefix = `${this.namespace}.chargepoints.`;
        const { rows } = await this.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
        const obsolete = new Set<string>();
        for (const { id } of rows) {
            const match = id
                .slice(this.namespace.length + 1)
                .match(/^(.+\.last(?:Start|Stop)Session|.+\.connectors\.0)(?:\.|$)/);
            if (match) {
                obsolete.add(match[1]);
            }
        }
        for (const id of obsolete) {
            this.log.info(`Removing obsolete object ${id}`);
            await this.delObjectAsync(id, { recursive: true });
        }
    }

    private async onStateChange(id: string, state: ioBroker.State | null | undefined): Promise<void> {
        const { wallbox, pv, schedule } = this;
        if (!wallbox || !pv || !schedule || pv.onSourceState(id, state)) {
            return;
        }
        const ownPrefix = `${this.namespace}.`;
        if (!state || state.ack || !id.startsWith(ownPrefix)) {
            return;
        }

        const relativeId = id.slice(ownPrefix.length);
        wallbox.objects.invalidate(relativeId);
        try {
            if (relativeId === PV_ENABLED) {
                await this.setPvEnabled(Boolean(state.val), pv, schedule);
            } else if (relativeId === SCHEDULE_ENABLED) {
                await this.setScheduleEnabled(Boolean(state.val), pv, schedule);
            } else if (relativeId.startsWith(SCHEDULE_SETTINGS)) {
                await schedule.applySetting(relativeId.slice(SCHEDULE_SETTINGS.length), state.val);
            } else if (relativeId.includes('.commands.')) {
                await wallbox.objects.write(relativeId, false);
                if (state.val) {
                    await this.runCommand(relativeId, wallbox, pv, schedule);
                    await wallbox.backend.refresh();
                }
            } else {
                await wallbox.applySetting(relativeId, state.val);
                await wallbox.backend.refresh();
            }
        } catch (error) {
            this.log.warn(`Command ${relativeId} failed: ${formatError(error)}`);
        }
    }

    private async setPvEnabled(enabled: boolean, pv: PvAutomation, schedule: ScheduleAutomation): Promise<void> {
        if (!enabled) {
            await pv.disable('disabled_manually');
        } else if (schedule.isEnabled()) {
            await pv.disable('disabled_by_schedule');
        } else if (!this.config.pvAutomationEnabled) {
            this.log.warn('PV automation has to be enabled in the settings of the instance first');
            await pv.disable();
        } else {
            await pv.enable();
        }
    }

    private async setScheduleEnabled(enabled: boolean, pv: PvAutomation, schedule: ScheduleAutomation): Promise<void> {
        await schedule.setEnabled(enabled);
        if (schedule.isEnabled()) {
            await pv.disable('disabled_by_schedule');
        }
    }

    private async runCommand(
        relativeId: string,
        wallbox: Wallbox,
        pv: PvAutomation,
        schedule: ScheduleAutomation,
    ): Promise<void> {
        const { chargePointId, ref } = wallbox.resolveId(relativeId);
        const command = relativeId.slice(relativeId.lastIndexOf('.') + 1);
        if (command === 'reboot') {
            await wallbox.backend.reboot(chargePointId);
            return;
        }
        if (!ref) {
            throw new Error('Unknown command');
        }
        switch (command) {
            case 'remoteStart':
                await wallbox.remoteStart(ref);
                break;
            case 'remoteStop':
                await wallbox.backend.remoteStop(ref);
                await schedule.onManualStop(ref);
                await pv.onManualStop(ref);
                break;
            case 'enableCharging':
                await wallbox.setMode(ref, 'On');
                break;
            case 'disableCharging':
                await wallbox.setMode(ref, 'Off');
                break;
            case 'useSchedule':
                await wallbox.setMode(ref, 'Schedule');
                break;
            default:
                throw new Error('Unknown command');
        }
    }
}

if (require.main !== module) {
    // Export the constructor in compact mode
    module.exports = (options: Partial<AdapterOptions> | undefined) => new ChargeAmps(options);
} else {
    // Otherwise start the instance directly
    (() => new ChargeAmps())();
}
