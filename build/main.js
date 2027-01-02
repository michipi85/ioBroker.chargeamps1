"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const node_path_1 = require("node:path");
const adapter_core_1 = require("@iobroker/adapter-core");
const cloud_backend_1 = require("./cloud-backend");
const objects_1 = require("./objects");
const ocpp_backend_1 = require("./ocpp-backend");
const pv_automation_1 = require("./pv-automation");
const schedule_automation_1 = require("./schedule-automation");
const utils_1 = require("./utils");
const wallbox_1 = require("./wallbox");
const PV_ENABLED = 'automation.pv.enabled';
const SCHEDULE_ENABLED = 'automation.schedule.enabled';
const SCHEDULE_SETTINGS = 'automation.schedule.settings.';
class ChargeAmps extends adapter_core_1.Adapter {
    wallbox;
    pv;
    schedule;
    constructor(options = {}) {
        super({ ...options, name: 'chargeamps1' });
        this.on('ready', this.onReady.bind(this));
        this.on('stateChange', this.onStateChange.bind(this));
        this.on('unload', this.onUnload.bind(this));
    }
    async onReady() {
        if (await this.migrateConfig()) {
            // The changed configuration restarts the instance
            return;
        }
        const i18n = await adapter_core_1.I18n.init((0, node_path_1.join)(__dirname, '..', 'admin'), this);
        const objects = new objects_1.ObjectWriter(this, key => i18n.translate(key));
        await objects.ensureBaseObjects();
        await objects.write('info.connection', false);
        await this.deleteObsoleteObjects();
        const wallbox = new wallbox_1.Wallbox(this, objects);
        const pv = new pv_automation_1.PvAutomation(this, wallbox);
        const schedule = new schedule_automation_1.ScheduleAutomation(this, wallbox);
        const events = {
            onStatus: (ref, status) => schedule.onStatus(ref, status),
            onUpdated: () => pv.evaluate(),
        };
        const isScheduleEnabled = Boolean(this.config.scheduleAutomationEnabled);
        await schedule.start(isScheduleEnabled);
        await pv.start(Boolean(this.config.pvAutomationEnabled) && !isScheduleEnabled);
        if (this.config.connectionMode === 'ocpp') {
            wallbox.backend = new ocpp_backend_1.OcppBackend(this, wallbox, events);
        }
        else if (this.config.email && this.config.password && this.config.apiKey) {
            wallbox.backend = new cloud_backend_1.CloudBackend(this, wallbox, events);
        }
        else {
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
    async onUnload(callback) {
        try {
            this.pv?.stop();
            this.schedule?.stop();
            this.wallbox?.stopCounterReset();
            await this.wallbox?.backend.stop();
            await this.setState('info.connection', false, true);
        }
        catch (error) {
            this.log.debug(`Error while stopping: ${(0, utils_1.formatError)(error)}`);
        }
        finally {
            callback();
        }
    }
    /** The port was named "ocppPort" up to version 1.1.1. Returns true if the configuration was changed. */
    async migrateConfig() {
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
    async deleteObsoleteObjects() {
        const prefix = `${this.namespace}.chargepoints.`;
        const { rows } = await this.getObjectListAsync({ startkey: prefix, endkey: `${prefix}\u9999` });
        const obsolete = new Set();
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
    async onStateChange(id, state) {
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
            }
            else if (relativeId === SCHEDULE_ENABLED) {
                await this.setScheduleEnabled(Boolean(state.val), pv, schedule);
            }
            else if (relativeId.startsWith(SCHEDULE_SETTINGS)) {
                await schedule.applySetting(relativeId.slice(SCHEDULE_SETTINGS.length), state.val);
            }
            else if (relativeId.includes('.commands.')) {
                await wallbox.objects.write(relativeId, false);
                if (state.val) {
                    await this.runCommand(relativeId, wallbox, pv, schedule);
                    await wallbox.backend.refresh();
                }
            }
            else {
                await wallbox.applySetting(relativeId, state.val);
                await wallbox.backend.refresh();
            }
        }
        catch (error) {
            this.log.warn(`Command ${relativeId} failed: ${(0, utils_1.formatError)(error)}`);
        }
    }
    async setPvEnabled(enabled, pv, schedule) {
        if (!enabled) {
            await pv.disable('disabled_manually');
        }
        else if (schedule.isEnabled()) {
            await pv.disable('disabled_by_schedule');
        }
        else if (!this.config.pvAutomationEnabled) {
            this.log.warn('PV automation has to be enabled in the settings of the instance first');
            await pv.disable();
        }
        else {
            await pv.enable();
        }
    }
    async setScheduleEnabled(enabled, pv, schedule) {
        await schedule.setEnabled(enabled);
        if (schedule.isEnabled()) {
            await pv.disable('disabled_by_schedule');
        }
    }
    async runCommand(relativeId, wallbox, pv, schedule) {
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
    module.exports = (options) => new ChargeAmps(options);
}
else {
    // Otherwise start the instance directly
    (() => new ChargeAmps())();
}
//# sourceMappingURL=main.js.map