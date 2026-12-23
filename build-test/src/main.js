"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const adapter_core_1 = require("@iobroker/adapter-core");
const path_1 = require("path");
const chargeamps_api_1 = require("./chargeamps-api");
const ocpp_server_1 = require("./ocpp-server");
const schedule_1 = require("./schedule");
const DIMMER_VALUES = ["off", "low", "medium", "high"];
class ChargeampsHalo extends adapter_core_1.Adapter {
    api;
    ocppServer;
    nextOcppTransactionId = 1;
    ocppTransactions = new Map();
    pollTimer;
    pvStartTimer;
    pvStopTimer;
    pvCompletionTimer;
    scheduleTimer;
    scheduleStopTimer;
    scheduleChargeActive = false;
    chargePointIds = new Map();
    connectorIds = new Map();
    chargePointSettings = new Map();
    connectorSettings = new Map();
    connectorStatuses = new Map();
    polling = false;
    pvEvaluating = false;
    constructor(options = {}) {
        super({
            ...options,
            name: "chargeamps1",
        });
        this.on("ready", this.onReady.bind(this));
        this.on("stateChange", this.onStateChange.bind(this));
        this.on("unload", this.onUnload.bind(this));
    }
    async onReady() {
        // __dirname is /build, we need to go to /admin for i18n files
        const adminDir = (0, path_1.join)(__dirname, '..', 'admin');
        await adapter_core_1.I18n.init(adminDir, this);
        await this.ensureBaseObjects();
        await this.deleteObsoleteSessionObjects();
        await this.setState("info.connection", false, true);
        this.scheduleChargeActive = Boolean((await this.getStateAsync("automation.schedule.charging"))?.val);
        const scheduleEnabled = Boolean(this.config.scheduleAutomationEnabled);
        await this.setState("automation.pv.enabled", Boolean(this.config.pvAutomationEnabled) && !scheduleEnabled, true);
        await this.setState("automation.schedule.enabled", scheduleEnabled, true);
        await this.subscribeStatesAsync("*");
        await this.subscribePvAutomationStates();
        if (this.usesOcpp()) {
            await this.startOcppServer();
            await this.scheduleNextScheduledCharge();
            return;
        }
        if (!this.config.email || !this.config.password || !this.config.apiKey) {
            this.log.warn("Please configure email, password and API key.");
            return;
        }
        this.api = new chargeamps_api_1.ChargeAmpsApi({
            email: this.config.email,
            password: this.config.password,
            apiKey: this.config.apiKey,
            apiBaseUrl: this.config.apiBaseUrl,
        });
        await this.poll();
        await this.evaluatePvAutomation("startup");
        await this.scheduleNextScheduledCharge();
    }
    onUnload(callback) {
        try {
            if (this.pollTimer) {
                this.clearTimeout(this.pollTimer);
                this.pollTimer = undefined;
            }
            this.clearPvTimers();
            this.clearScheduleTimer();
            this.clearScheduleStopTimer();
            void this.ocppServer?.close();
            void this.setState("info.connection", false, true);
            callback();
        }
        catch {
            callback();
        }
    }
    schedulePoll() {
        if (this.pollTimer) {
            this.clearTimeout(this.pollTimer);
        }
        const intervalSeconds = Math.max(30, Number(this.config.pollInterval) || 60);
        this.pollTimer = this.setTimeout(() => void this.poll(), intervalSeconds * 1000);
    }
    async poll() {
        if (this.usesOcpp() || !this.api || this.polling) {
            return;
        }
        this.polling = true;
        try {
            const chargePoints = await this.api.getChargePoints();
            for (const chargePoint of chargePoints) {
                await this.ensureChargePointObjects(chargePoint);
                await this.updateChargePoint(chargePoint);
            }
            await this.setState("info.connection", true, true);
            await this.evaluatePvAutomation("poll");
        }
        catch (error) {
            await this.setState("info.connection", false, true);
            this.log.warn(`Charge Amps polling failed: ${formatError(error)}`);
        }
        finally {
            this.polling = false;
            this.schedulePoll();
        }
    }
    async updateChargePoint(chargePoint) {
        if (!this.api) {
            return;
        }
        const cpId = objectId(chargePoint.id);
        this.chargePointIds.set(cpId, chargePoint.id);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.name`, chargePoint.name, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.type`, chargePoint.type, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.firmwareVersion`, chargePoint.firmwareVersion, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.hardwareVersion`, chargePoint.hardwareVersion, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.isLoadbalanced`, chargePoint.isLoadbalanced, true);
        const [status, settings] = await Promise.all([
            this.api.getChargePointStatus(chargePoint.id),
            this.api.getChargePointSettings(chargePoint.id),
        ]);
        this.chargePointSettings.set(chargePoint.id, settings);
        await this.setStateChangedAsync(`chargepoints.${cpId}.status`, status.status, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.settings.dimmer`, settings.dimmer, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.settings.downLight`, settings.downLight, true);
        for (const connector of chargePoint.connectors) {
            const connectorId = objectId(String(connector.connectorId));
            this.connectorIds.set(`${cpId}.${connectorId}`, {
                chargePointId: chargePoint.id,
                connectorId: connector.connectorId,
            });
            const connectorSettings = await this.api.getConnectorSettings(chargePoint.id, connector.connectorId);
            this.connectorSettings.set(connectorKey(chargePoint.id, connector.connectorId), connectorSettings);
            const connectorStatus = status.connectorStatuses.find((item) => item.connectorId === connector.connectorId);
            if (connectorStatus) {
                this.connectorStatuses.set(connectorKey(chargePoint.id, connector.connectorId), connectorStatus);
            }
            await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorId}.info.type`, connector.type, true);
            await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorId}.settings.mode`, connectorSettings.mode, true);
            await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorId}.settings.rfidLock`, connectorSettings.rfidLock, true);
            await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorId}.settings.cableLock`, connectorSettings.cableLock, true);
            await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorId}.settings.maxCurrent`, connectorSettings.maxCurrent ?? null, true);
            if (connectorStatus) {
                const base = `chargepoints.${cpId}.connectors.${connectorId}.status`;
                await this.setStateChangedAsync(`${base}.status`, connectorStatus.status, true);
                await this.setStateChangedAsync(`${base}.totalConsumptionKwh`, connectorStatus.totalConsumptionKwh, true);
                await this.updateConsumptionCounters(base, connectorStatus);
                await this.setStateChangedAsync(`${base}.sessionId`, connectorStatus.sessionId ?? null, true);
                await this.setStateChangedAsync(`${base}.startTime`, connectorStatus.startTime ?? "", true);
                await this.setStateChangedAsync(`${base}.endTime`, connectorStatus.endTime ?? "", true);
                await this.updateMeasurements(`${base}.measurements`, connectorStatus.measurements || []);
                await this.handleScheduleConnectorStatus({ chargePointId: chargePoint.id, connectorId: connector.connectorId }, connectorStatus.status);
            }
        }
    }
    async updateMeasurements(base, measurements) {
        await this.extendObjectAsync(base, {
            type: "channel",
            common: { name: "Measurements" },
            native: {},
        });
        for (const measurement of measurements) {
            const phase = objectId(measurement.phase);
            await this.extendObjectAsync(`${base}.${phase}`, {
                type: "channel",
                common: { name: measurement.phase },
                native: {},
            });
            await this.ensureState(`${base}.${phase}.current`, "Current", "number", "value.current", "A", false);
            await this.ensureState(`${base}.${phase}.voltage`, "Voltage", "number", "value.voltage", "V", false);
            await this.setStateChangedAsync(`${base}.${phase}.current`, measurement.current, true);
            await this.setStateChangedAsync(`${base}.${phase}.voltage`, measurement.voltage, true);
        }
    }
    async updateConsumptionCounters(statusBase, status) {
        const totalConsumptionKwh = Number(status.totalConsumptionKwh);
        if (!Number.isFinite(totalConsumptionKwh) || totalConsumptionKwh < 0) {
            return;
        }
        const now = new Date();
        const dayKey = formatDayKey(now);
        const monthKey = dayKey.slice(0, 7);
        const sessionId = status.sessionId === null || status.sessionId === undefined ? "" : String(status.sessionId);
        const [storedDay, storedMonth, storedLastTotal, storedDaily, storedMonthly, storedSource] = await Promise.all([
            this.getStateAsync(`${statusBase}.counterDay`),
            this.getStateAsync(`${statusBase}.counterMonth`),
            this.getStateAsync(`${statusBase}.lastCounterTotalConsumptionKwh`),
            this.getStateAsync(`${statusBase}.dailyConsumptionKwh`),
            this.getStateAsync(`${statusBase}.monthlyConsumptionKwh`),
            this.getStateAsync(`${statusBase}.counterSource`),
        ]);
        let dailyConsumption = stateNumber(storedDaily) ?? 0;
        let monthlyConsumption = stateNumber(storedMonthly) ?? 0;
        if (storedDay?.val !== dayKey) {
            dailyConsumption = 0;
            await this.setStateChangedAsync(`${statusBase}.counterDay`, dayKey, true);
        }
        if (storedMonth?.val !== monthKey) {
            monthlyConsumption = 0;
            await this.setStateChangedAsync(`${statusBase}.counterMonth`, monthKey, true);
        }
        const previousTotal = stateNumber(storedLastTotal);
        const counterSource = this.usesOcpp() ? "ocpp" : "cloud";
        const previousSource = typeof storedSource?.val === "string" ? storedSource.val : "";
        const isFirstOcppValue = counterSource === "ocpp" && previousSource !== "ocpp";
        let delta = 0;
        if (previousTotal !== null && !isFirstOcppValue) {
            delta = totalConsumptionKwh - previousTotal;
            if (delta < 0) {
                // A lower meter value means the source was reset or replaced. It is a new baseline,
                // never consumption of the new session.
                delta = 0;
            }
        }
        // Repair the one-time jump caused by the former reset handling when upgrading to OCPP.
        const legacyJump = isFirstOcppValue
            && !previousSource
            && totalConsumptionKwh > 0.01
            && Math.abs(dailyConsumption - totalConsumptionKwh) < 0.001
            && monthlyConsumption >= totalConsumptionKwh - 0.001
            && (previousTotal === null || previousTotal >= totalConsumptionKwh - 0.001);
        if (legacyJump) {
            dailyConsumption = 0;
            monthlyConsumption = Math.max(0, monthlyConsumption - totalConsumptionKwh);
            this.log.warn(`Corrected invalid consumption-counter jump at ${statusBase}`);
        }
        if (delta > 0) {
            dailyConsumption += delta;
            monthlyConsumption += delta;
        }
        await this.setStateChangedAsync(`${statusBase}.dailyConsumptionKwh`, roundKwh(dailyConsumption), true);
        await this.setStateChangedAsync(`${statusBase}.monthlyConsumptionKwh`, roundKwh(monthlyConsumption), true);
        await this.setStateChangedAsync(`${statusBase}.lastCounterTotalConsumptionKwh`, totalConsumptionKwh, true);
        await this.setStateChangedAsync(`${statusBase}.counterSessionId`, sessionId, true);
        await this.setStateChangedAsync(`${statusBase}.counterSource`, counterSource, true);
    }
    async ensureBaseObjects() {
        await this.extendObjectAsync("info", {
            type: "channel",
            common: { name: "Information" },
            native: {},
        });
        await this.ensureState("info.connection", "Connected", "boolean", "indicator.connected", undefined, false);
        await this.extendObjectAsync("chargepoints", {
            type: "channel",
            common: { name: "Charge points" },
            native: {},
        });
        await this.extendObjectAsync("automation", {
            type: "channel",
            common: { name: "Automation" },
            native: {},
        });
        await this.extendObjectAsync("automation.pv", {
            type: "channel",
            common: { name: "PV automation" },
            native: {},
        });
        await this.ensureState("automation.pv.enabled", "PV automation enabled", "boolean", "switch", undefined, true);
        await this.ensureState("automation.pv.active", "PV automation active", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.pv.surplusPower", "Surplus power", "number", "value.power", "W", false);
        await this.ensureState("automation.pv.batterySoc", "Battery state of charge", "number", "value.battery", "%", false);
        await this.ensureState("automation.pv.calculatedCurrent", "Calculated current", "number", "value.current", "A", false);
        await this.ensureState("automation.pv.decision", "Decision", "string", "text", undefined, false);
        await this.ensureState("automation.pv.lastAction", "Last action", "string", "text", undefined, false);
        await this.ensureState("automation.pv.startPending", "Start pending", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.pv.stopPending", "Stop pending", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.pv.pausedByAutomation", "Paused by PV automation", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.pv.sunset", "Sunset", "string", "date", undefined, false);
        await this.ensureState("automation.pv.completionPending", "Completion standby pending", "boolean", "indicator", undefined, false);
        await this.extendObjectAsync("automation.schedule", {
            type: "channel",
            common: { name: "Schedule automation" },
            native: {},
        });
        await this.ensureState("automation.schedule.enabled", "Schedule automation enabled", "boolean", "switch", undefined, true);
        await this.ensureState("automation.schedule.active", "Schedule automation active", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.schedule.charging", "Scheduled charging active", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.schedule.nextRun", "Next run", "string", "date", undefined, false);
        await this.ensureState("automation.schedule.lastRun", "Last run", "string", "date", undefined, false);
        await this.ensureState("automation.schedule.stopAt", "Scheduled stop at", "string", "date", undefined, false);
        await this.ensureState("automation.schedule.stopPending", "Scheduled stop pending", "boolean", "indicator", undefined, false);
        await this.ensureState("automation.schedule.lastAction", "Last action", "string", "text", undefined, false);
    }
    async deleteObsoleteSessionObjects() {
        const objects = await this.getObjectListAsync({
            startkey: `${this.namespace}.chargepoints.`,
            endkey: `${this.namespace}.chargepoints.\u9999`,
        });
        const obsoleteChannels = new Set();
        const namespacePattern = escapeRegExp(this.namespace);
        const obsoleteSessionPattern = new RegExp(`^${namespacePattern}\\.(.+\\.last(?:Start|Stop)Session)(?:\\.|$)`);
        for (const row of objects.rows) {
            const match = row.id.match(obsoleteSessionPattern);
            if (match) {
                obsoleteChannels.add(match[1]);
            }
        }
        for (const id of [...obsoleteChannels].sort((a, b) => a.length - b.length)) {
            try {
                await this.delObjectAsync(id, { recursive: true });
                this.log.info(`Removed obsolete object ${id}`);
            }
            catch (error) {
                this.log.debug(`Could not remove obsolete object ${id}: ${formatError(error)}`);
            }
        }
    }
    async subscribePvAutomationStates() {
        const stateIds = [this.config.pvGridPowerState, this.config.pvBatterySocState, this.config.pvSunsetState]
            .map((id) => id?.trim())
            .filter((id) => Boolean(id));
        if (stateIds.length) {
            await this.subscribeForeignStatesAsync(stateIds);
        }
    }
    async ensureChargePointObjects(chargePoint) {
        const cpId = objectId(chargePoint.id);
        await this.extendObjectAsync(`chargepoints.${cpId}`, {
            type: "device",
            common: { name: chargePoint.name },
            native: { chargePointId: chargePoint.id },
        });
        await this.extendObjectAsync(`chargepoints.${cpId}.info`, {
            type: "channel",
            common: { name: "Information" },
            native: {},
        });
        await this.ensureState(`chargepoints.${cpId}.info.name`, "Name", "string", "info.name", undefined, false);
        await this.ensureState(`chargepoints.${cpId}.info.type`, "Type", "string", "info.type", undefined, false);
        await this.ensureState(`chargepoints.${cpId}.info.firmwareVersion`, "Firmware version", "string", "info.firmware", undefined, false);
        await this.ensureState(`chargepoints.${cpId}.info.hardwareVersion`, "Hardware version", "string", "info.hardware", undefined, false);
        await this.ensureState(`chargepoints.${cpId}.info.isLoadbalanced`, "Load balanced", "boolean", "indicator", undefined, false);
        await this.ensureState(`chargepoints.${cpId}.status`, "Status", "string", "value", undefined, false);
        await this.extendObjectAsync(`chargepoints.${cpId}.settings`, {
            type: "channel",
            common: { name: "Settings" },
            native: {},
        });
        await this.ensureState(`chargepoints.${cpId}.settings.dimmer`, "Dimmer", "string", "level.dimmer", undefined, true, Object.fromEntries(DIMMER_VALUES.map((value) => [value, value.charAt(0).toUpperCase() + value.slice(1)])));
        await this.ensureState(`chargepoints.${cpId}.settings.downLight`, "Down light", "boolean", "switch.light", undefined, true);
        await this.extendObjectAsync(`chargepoints.${cpId}.commands`, {
            type: "channel",
            common: { name: "Commands" },
            native: {},
        });
        await this.ensureState(`chargepoints.${cpId}.commands.reboot`, "Reboot", "boolean", "button", undefined, true);
        await this.extendObjectAsync(`chargepoints.${cpId}.connectors`, {
            type: "channel",
            common: { name: "Connectors" },
            native: {},
        });
        for (const connector of chargePoint.connectors) {
            const connectorId = objectId(String(connector.connectorId));
            const base = `chargepoints.${cpId}.connectors.${connectorId}`;
            await this.extendObjectAsync(base, {
                type: "channel",
                common: { name: `Connector ${connector.connectorId}` },
                native: { chargePointId: chargePoint.id, connectorId: connector.connectorId },
            });
            await this.extendObjectAsync(`${base}.info`, {
                type: "channel",
                common: { name: "Information" },
                native: {},
            });
            await this.ensureState(`${base}.info.type`, "Type", "string", "info.type", undefined, false);
            await this.extendObjectAsync(`${base}.status`, {
                type: "channel",
                common: { name: "Status" },
                native: {},
            });
            await this.ensureState(`${base}.status.status`, "Status", "string", "value", undefined, false);
            await this.ensureState(`${base}.status.totalConsumptionKwh`, "Total consumption", "number", "value.power.consumption", "kWh", false);
            await this.ensureState(`${base}.status.sessionId`, "Session ID", "number", "value", undefined, false);
            await this.ensureState(`${base}.status.startTime`, "Start time", "string", "date", undefined, false);
            await this.ensureState(`${base}.status.endTime`, "End time", "string", "date", undefined, false);
            await this.ensureState(`${base}.status.dailyConsumptionKwh`, "Daily consumption", "number", "value.power.consumption", "kWh", false);
            await this.ensureState(`${base}.status.monthlyConsumptionKwh`, "Monthly consumption", "number", "value.power.consumption", "kWh", false);
            await this.ensureState(`${base}.status.lastCounterTotalConsumptionKwh`, "Last counter total consumption", "number", "value.power.consumption", "kWh", false);
            await this.ensureState(`${base}.status.counterDay`, "Counter day", "string", "value", undefined, false);
            await this.ensureState(`${base}.status.counterMonth`, "Counter month", "string", "value", undefined, false);
            await this.ensureState(`${base}.status.counterSessionId`, "Counter session ID", "string", "value", undefined, false);
            await this.ensureState(`${base}.status.counterSource`, "Counter source", "string", "value", undefined, false);
            await this.extendObjectAsync(`${base}.settings`, {
                type: "channel",
                common: { name: "Settings" },
                native: {},
            });
            await this.ensureState(`${base}.settings.mode`, "Mode", "string", "value", undefined, true);
            await this.ensureState(`${base}.settings.rfidLock`, "RFID lock", "boolean", "switch.lock", undefined, true);
            await this.ensureState(`${base}.settings.cableLock`, "Cable lock", "boolean", "switch.lock", undefined, true);
            await this.ensureState(`${base}.settings.maxCurrent`, "Maximum current", "number", "level.current", "A", true);
            await this.extendObjectAsync(`${base}.commands`, {
                type: "channel",
                common: { name: "Commands" },
                native: {},
            });
            await this.ensureState(`${base}.commands.remoteStart`, "Remote start", "boolean", "button", undefined, true);
            await this.ensureState(`${base}.commands.remoteStop`, "Remote stop", "boolean", "button", undefined, true);
            await this.ensureState(`${base}.commands.enableCharging`, "Switch wallbox on", "boolean", "button", undefined, true);
            await this.ensureState(`${base}.commands.disableCharging`, "Set wallbox to standby", "boolean", "button", undefined, true);
            await this.ensureState(`${base}.commands.useSchedule`, "Use schedule", "boolean", "button", undefined, true);
        }
    }
    async ensureState(id, name, type, role, unit, write, states) {
        await this.extendObjectAsync(id, {
            type: "state",
            common: {
                name,
                type,
                role,
                read: true,
                write,
                unit,
                states,
            },
            native: {},
        });
    }
    async onStateChange(id, state) {
        if (!state || (!this.api && !this.ocppServer)) {
            return;
        }
        const ownId = `${this.namespace}.`;
        if (!id.startsWith(ownId)) {
            if (this.isPvAutomationSourceState(id)) {
                await this.evaluatePvAutomation(`state ${id} changed`);
            }
            return;
        }
        if (state.ack) {
            return;
        }
        const relativeId = id.slice(ownId.length);
        try {
            let resetCommand = false;
            if (relativeId.includes(".commands.") && state.val === true) {
                await this.setStateAsync(relativeId, false, true);
            }
            if (relativeId.endsWith(".commands.reboot") && state.val === true) {
                resetCommand = true;
                await this.handleReboot(relativeId);
            }
            else if (relativeId.endsWith(".commands.remoteStart") && state.val === true) {
                resetCommand = true;
                await this.handleRemoteStart(relativeId);
            }
            else if (relativeId.endsWith(".commands.remoteStop") && state.val === true) {
                resetCommand = true;
                await this.handleRemoteStop(relativeId);
            }
            else if (relativeId.endsWith(".commands.enableCharging") && state.val === true) {
                resetCommand = true;
                await this.handleConnectorModeCommand(relativeId, "On");
            }
            else if (relativeId.endsWith(".commands.disableCharging") && state.val === true) {
                resetCommand = true;
                await this.handleConnectorModeCommand(relativeId, "Off");
            }
            else if (relativeId.endsWith(".commands.useSchedule") && state.val === true) {
                resetCommand = true;
                await this.handleConnectorModeCommand(relativeId, "Schedule");
            }
            else if (relativeId === "automation.pv.enabled") {
                await this.handlePvAutomationEnabledChange(Boolean(state.val));
                return;
            }
            else if (relativeId === "automation.schedule.enabled") {
                await this.handleScheduleAutomationEnabledChange(Boolean(state.val));
                return;
            }
            else if (relativeId.includes(".settings.")) {
                await this.handleSetting(relativeId, state.val);
            }
            await this.setStateAsync(relativeId, resetCommand ? false : state.val, true);
            await this.poll();
        }
        catch (error) {
            this.log.warn(`Command ${relativeId} failed: ${formatError(error)}`);
            if (relativeId.includes(".commands.") && state.val === true) {
                await this.setStateAsync(relativeId, false, true);
            }
        }
    }
    async handleReboot(relativeId) {
        const [, cpId] = relativeId.split(".");
        const chargePointId = this.chargePointIds.get(cpId);
        if (chargePointId) {
            if (this.usesOcpp()) {
                await this.sendOcppCommand(chargePointId, "Reset", { type: "Soft" });
            }
            else {
                await this.api?.reboot(chargePointId);
            }
        }
    }
    async handlePvAutomationEnabledChange(enabled) {
        await this.setStateAsync("automation.pv.enabled", enabled, true);
        if (enabled) {
            if (await this.isScheduleAutomationEnabled()) {
                await this.setStateAsync("automation.pv.enabled", false, true);
                await this.disablePvAutomation(adapter_core_1.I18n.t("PV automation disabled because schedule automation is enabled"));
                return;
            }
            await this.evaluatePvAutomation("enabled changed");
            return;
        }
        await this.disablePvAutomation(adapter_core_1.I18n.t("PV automation disabled manually"));
    }
    async disablePvAutomation(lastAction) {
        this.clearPvTimers();
        await this.setStateChangedAsync("automation.pv.pausedByAutomation", false, true);
        await this.setStateChangedAsync("automation.pv.active", false, true);
        await this.setStateChangedAsync("automation.pv.decision", adapter_core_1.I18n.t("disabled"), true);
        await this.setStateChangedAsync("automation.pv.lastAction", lastAction, true);
    }
    async handleScheduleAutomationEnabledChange(enabled) {
        await this.setStateAsync("automation.schedule.enabled", enabled, true);
        if (enabled) {
            await this.setStateAsync("automation.pv.enabled", false, true);
            await this.disablePvAutomation(adapter_core_1.I18n.t("PV automation disabled because schedule automation is enabled"));
            await this.scheduleNextScheduledCharge();
            return;
        }
        this.clearScheduleTimer();
        await this.setStateChangedAsync("automation.schedule.active", false, true);
        await this.setStateChangedAsync("automation.schedule.nextRun", "", true);
        await this.setStateChangedAsync("automation.schedule.lastAction", adapter_core_1.I18n.t("Schedule automation disabled manually"), true);
    }
    async isScheduleAutomationEnabled() {
        const enabledState = await this.getStateAsync("automation.schedule.enabled");
        return Boolean(enabledState?.val) && Boolean(this.config.scheduleAutomationEnabled);
    }
    async scheduleNextScheduledCharge() {
        this.clearScheduleTimer();
        const enabled = await this.isScheduleAutomationEnabled();
        if (!enabled) {
            await this.setStateChangedAsync("automation.schedule.active", false, true);
            await this.setStateChangedAsync("automation.schedule.nextRun", "", true);
            return;
        }
        const nextRun = nextScheduleRun(new Date(), this.config.scheduleTime, this.scheduleWeekdays());
        if (!nextRun) {
            await this.setStateChangedAsync("automation.schedule.active", false, true);
            await this.setStateChangedAsync("automation.schedule.nextRun", "", true);
            await this.setStateChangedAsync("automation.schedule.lastAction", adapter_core_1.I18n.t("Schedule not configured"), true);
            return;
        }
        const delay = Math.max(1, nextRun.getTime() - Date.now());
        this.scheduleTimer = this.setTimeout(() => {
            this.scheduleTimer = undefined;
            void this.executeScheduledCharge();
        }, delay);
        await this.setStateChangedAsync("automation.schedule.active", true, true);
        await this.setStateChangedAsync("automation.schedule.nextRun", formatDateTimeKey(nextRun), true);
        await this.setStateChangedAsync("automation.schedule.lastAction", `${adapter_core_1.I18n.t("Next scheduled charge")}: ${formatDateTimeKey(nextRun)}`, true);
    }
    async executeScheduledCharge() {
        try {
            const ref = this.resolveScheduleConnector();
            if (!ref) {
                await this.setStateChangedAsync("automation.schedule.active", false, true);
                await this.setStateChangedAsync("automation.schedule.lastAction", adapter_core_1.I18n.t("target connector not ready"), true);
                return;
            }
            const current = clamp(normalizeCurrent(pvNumber(this.config.scheduleCurrent, 16)), 6, 32);
            await this.applyScheduledCurrent(ref, current);
            await this.ensureConnectorOn(ref, "schedule automation");
            const started = await this.remoteStartConnector(ref, "automation.schedule.lastAction");
            const now = new Date();
            await this.setStateChangedAsync("automation.schedule.lastRun", formatDateTimeKey(now), true);
            if (started) {
                await this.setStateChangedAsync("automation.schedule.lastAction", `${adapter_core_1.I18n.t("Scheduled charge started")} (${current} A)`, true);
                await this.activateScheduledCharge(ref, now);
            }
            await this.poll();
        }
        catch (error) {
            this.log.warn(`Schedule automation failed: ${formatError(error)}`);
            await this.setStateChangedAsync("automation.schedule.lastAction", `error: ${formatError(error)}`, true);
        }
        finally {
            await this.scheduleNextScheduledCharge();
        }
    }
    async activateScheduledCharge(ref, startedAt) {
        this.scheduleChargeActive = true;
        const configuredEndTime = this.config.scheduleEndTime?.trim();
        if (configuredEndTime && !parseScheduleTime(configuredEndTime)) {
            this.log.warn(`Ignoring invalid schedule end time: ${configuredEndTime}`);
        }
        const stopAt = (0, schedule_1.scheduledChargeStopAt)(startedAt, Number(this.config.scheduleDurationMinutes) || 0, this.config.scheduleEndTime);
        await this.setStateChangedAsync("automation.schedule.charging", true, true);
        await this.setStateChangedAsync("automation.schedule.stopAt", stopAt?.toISOString() || "", true);
        await this.setStateChangedAsync("automation.schedule.stopPending", Boolean(stopAt), true);
        if (stopAt) {
            this.armScheduledChargeStop(ref, stopAt);
            await this.setStateChangedAsync("automation.schedule.lastAction", `${adapter_core_1.I18n.t("Scheduled stop planned")}: ${formatDateTimeKey(stopAt)}`, true);
        }
        else {
            this.clearScheduleStopTimer();
        }
    }
    async handleScheduleConnectorStatus(ref, status) {
        const scheduledRef = this.resolveScheduleConnector();
        if (!scheduledRef || connectorKey(scheduledRef.chargePointId, scheduledRef.connectorId) !== connectorKey(ref.chargePointId, ref.connectorId)) {
            return;
        }
        const persistedActive = Boolean((await this.getStateAsync("automation.schedule.charging"))?.val);
        if (!this.scheduleChargeActive && !persistedActive) {
            return;
        }
        this.scheduleChargeActive = true;
        if (status === "SuspendedEV") {
            await this.completeScheduledChargeByVehicle();
            return;
        }
        if (!this.scheduleStopTimer) {
            const stopAtState = await this.getStateAsync("automation.schedule.stopAt");
            const timestamp = typeof stopAtState?.val === "string" ? Date.parse(stopAtState.val) : NaN;
            if (Number.isFinite(timestamp)) {
                this.armScheduledChargeStop(ref, new Date(timestamp));
            }
        }
    }
    armScheduledChargeStop(ref, stopAt) {
        this.clearScheduleStopTimer();
        this.scheduleStopTimer = this.setTimeout(() => {
            this.scheduleStopTimer = undefined;
            void this.stopScheduledCharge(ref);
        }, Math.max(1, stopAt.getTime() - Date.now()));
    }
    async stopScheduledCharge(ref) {
        if (!this.scheduleChargeActive) {
            return;
        }
        try {
            const latestStatus = this.connectorStatuses.get(connectorKey(ref.chargePointId, ref.connectorId))?.status;
            if (latestStatus === "SuspendedEV") {
                await this.completeScheduledChargeByVehicle();
                return;
            }
            await this.remoteStopConnector(ref);
            await this.finishScheduledCharge(adapter_core_1.I18n.t("Scheduled charge stopped automatically"));
            await this.poll();
        }
        catch (error) {
            this.log.warn(`Scheduled remote stop failed: ${formatError(error)}`);
            await this.setStateChangedAsync("automation.schedule.lastAction", `error: ${formatError(error)}`, true);
            this.scheduleStopTimer = this.setTimeout(() => {
                this.scheduleStopTimer = undefined;
                void this.stopScheduledCharge(ref);
            }, 60_000);
        }
    }
    async completeScheduledChargeByVehicle() {
        await this.finishScheduledCharge(adapter_core_1.I18n.t("Scheduled charge completed by vehicle"));
    }
    async finishScheduledCharge(lastAction) {
        this.clearScheduleStopTimer();
        this.scheduleChargeActive = false;
        await this.setStateChangedAsync("automation.schedule.charging", false, true);
        await this.setStateChangedAsync("automation.schedule.stopAt", "", true);
        await this.setStateChangedAsync("automation.schedule.stopPending", false, true);
        await this.setStateChangedAsync("automation.schedule.lastAction", lastAction, true);
    }
    scheduleWeekdays() {
        const days = [];
        if (this.config.scheduleSunday) {
            days.push(0);
        }
        if (this.config.scheduleMonday) {
            days.push(1);
        }
        if (this.config.scheduleTuesday) {
            days.push(2);
        }
        if (this.config.scheduleWednesday) {
            days.push(3);
        }
        if (this.config.scheduleThursday) {
            days.push(4);
        }
        if (this.config.scheduleFriday) {
            days.push(5);
        }
        if (this.config.scheduleSaturday) {
            days.push(6);
        }
        return days;
    }
    resolveScheduleConnector() {
        const connectorId = objectId(String(Number(this.config.scheduleConnectorId) || 1));
        const configuredChargePointId = this.config.scheduleChargePointId?.trim();
        if (configuredChargePointId) {
            const cpId = objectId(configuredChargePointId);
            return this.connectorIds.get(`${cpId}.${connectorId}`);
        }
        if (this.connectorIds.size === 1) {
            return [...this.connectorIds.values()][0];
        }
        return undefined;
    }
    async handleConnectorModeCommand(relativeId, mode) {
        const ref = this.resolveConnector(relativeId);
        if (!ref) {
            return;
        }
        const parts = relativeId.split(".");
        await this.setConnectorMode(ref, mode, `command ${parts[5]}`);
    }
    async handleRemoteStart(relativeId) {
        const ref = this.resolveConnector(relativeId);
        if (!ref) {
            return;
        }
        await this.remoteStartConnector(ref);
    }
    async remoteStartConnector(ref, lastActionState = "automation.pv.lastAction") {
        if (!this.usesOcpp() && !this.config.rfid) {
            this.log.warn("Remote start was skipped because the Charge Amps API requires an RFID for this command.");
            await this.setStateChangedAsync(lastActionState, adapter_core_1.I18n.t("Remote start skipped: missing RFID"), true);
            return false;
        }
        if (this.usesOcpp() && this.connectorStatuses.get(connectorKey(ref.chargePointId, ref.connectorId))?.status === "Charging") {
            this.log.debug(`OCPP remote start skipped because connector ${ref.connectorId} is already charging`);
            await this.setStateChangedAsync(lastActionState, "OCPP remote start skipped: connector is already charging", true);
            return true;
        }
        await this.ensureConnectorOn(ref, "before remoteStart");
        if (this.usesOcpp()) {
            const idTag = this.config.rfid || "ioBroker";
            const response = await this.sendOcppCommand(ref.chargePointId, "RemoteStartTransaction", {
                connectorId: ref.connectorId,
                idTag,
            });
            if (response.status !== "Accepted") {
                const connectorStatus = this.connectorStatuses.get(connectorKey(ref.chargePointId, ref.connectorId))?.status || "unknown";
                const idTagSource = this.config.rfid ? "configured RFID" : "default idTag";
                throw new Error(`OCPP RemoteStartTransaction was ${String(response.status)} (connector status: ${connectorStatus}, ${idTagSource})`);
            }
        }
        else {
            await this.api?.remoteStart(ref.chargePointId, ref.connectorId, {
                rfid: this.config.rfid,
                rfidFormat: this.config.rfidFormat || "Hex",
                rfidLength: rfidLength(this.config.rfid, this.config.rfidFormat, Number(this.config.rfidLength)),
                externalTransactionId: `iobroker-${Date.now()}`,
            });
        }
        return true;
    }
    async handleRemoteStop(relativeId) {
        const ref = this.resolveConnector(relativeId);
        if (ref) {
            await this.remoteStopConnector(ref);
            const scheduledRef = this.resolveScheduleConnector();
            if (this.scheduleChargeActive
                && scheduledRef
                && connectorKey(scheduledRef.chargePointId, scheduledRef.connectorId) === connectorKey(ref.chargePointId, ref.connectorId)) {
                await this.finishScheduledCharge(adapter_core_1.I18n.t("Scheduled charge stopped manually"));
            }
            await this.setStateAsync("automation.pv.enabled", false, true);
            await this.disablePvAutomation(adapter_core_1.I18n.t("PV automation disabled by manual remote stop"));
        }
    }
    async remoteStopConnector(ref) {
        if (this.usesOcpp()) {
            const transactionId = await this.getOcppTransactionId(ref);
            if (transactionId === undefined) {
                throw new Error("OCPP remote stop requires an active transaction ID");
            }
            const response = await this.sendOcppCommand(ref.chargePointId, "RemoteStopTransaction", { transactionId });
            if (response.status !== "Accepted") {
                throw new Error(`OCPP RemoteStopTransaction was ${String(response.status)}`);
            }
            return;
        }
        await this.api?.remoteStop(ref.chargePointId, ref.connectorId);
    }
    async ensureConnectorOn(ref, reason) {
        const settings = this.connectorSettings.get(connectorKey(ref.chargePointId, ref.connectorId));
        if (settings?.mode === "On") {
            return;
        }
        await this.setConnectorMode(ref, "On", reason);
    }
    async setConnectorMode(ref, mode, reason) {
        const key = connectorKey(ref.chargePointId, ref.connectorId);
        const settings = this.connectorSettings.get(key);
        if (!settings) {
            throw new Error(`Connector settings for ${key} are not available yet`);
        }
        const changed = { ...settings, mode };
        await this.writeConnectorSettings(changed, settings);
        this.connectorSettings.set(key, changed);
        const ids = this.connectorObjectIds(ref);
        if (ids) {
            await this.setStateChangedAsync(`chargepoints.${ids.cpId}.connectors.${ids.connectorId}.settings.mode`, mode, true);
        }
        await this.setStateChangedAsync("automation.pv.lastAction", `${adapter_core_1.I18n.t("Set mode")} ${mode} (${reason})`, true);
    }
    isPvAutomationSourceState(id) {
        return [this.config.pvGridPowerState, this.config.pvBatterySocState, this.config.pvSunsetState]
            .map((stateId) => stateId?.trim())
            .some((stateId) => stateId === id);
    }
    async evaluatePvAutomation(reason) {
        if ((!this.api && !this.ocppServer) || this.pvEvaluating) {
            return;
        }
        this.pvEvaluating = true;
        try {
            const ref = this.resolvePvConnector();
            const state = await this.readPvAutomationState(ref);
            await this.publishPvAutomationState(state);
            if (!state.enabled) {
                this.clearPvTimers();
                await this.setStateChangedAsync("automation.pv.active", false, true);
                await this.setStateChangedAsync("automation.pv.decision", adapter_core_1.I18n.t("disabled"), true);
                return;
            }
            if (!ref) {
                this.clearPvTimers();
                await this.setStateChangedAsync("automation.pv.active", false, true);
                await this.setStateChangedAsync("automation.pv.decision", adapter_core_1.I18n.t("target connector not ready"), true);
                return;
            }
            const socOk = state.batterySoc === null || state.batterySoc >= pvNumber(this.config.pvMinBatterySoc, 20);
            const minimumChargingPower = this.minimumChargingPowerWatts();
            const startSurplus = minimumChargingPower + pvNumber(this.config.pvStartSurplusOffsetWatts, 200);
            const stopSurplus = minimumChargingPower + pvNumber(this.config.pvStopSurplusOffsetWatts, 0);
            const connectorStatus = this.connectorStatuses.get(connectorKey(ref.chargePointId, ref.connectorId));
            const isCharging = connectorStatus?.status === "Charging";
            const pausedByAutomation = Boolean((await this.getStateAsync("automation.pv.pausedByAutomation"))?.val);
            const isActivelyCharging = isCharging && !pausedByAutomation;
            if (this.isChargingComplete(connectorStatus?.status) && !pausedByAutomation) {
                this.clearPvStartTimer();
                this.clearPvStopTimer();
                this.schedulePvCompletionStandby(ref, connectorStatus?.status || "complete");
                await this.setStateChangedAsync("automation.pv.decision", `${adapter_core_1.I18n.t("completion standby pending")} (${connectorStatus?.status})`, true);
                return;
            }
            this.clearPvCompletionTimer();
            if (this.isAfterSunset(state) && (pausedByAutomation || connectorStatus?.status === "Finishing")) {
                await this.applyPvStandby(ref, "sunset reached");
                return;
            }
            await this.ensureConnectorOn(ref, "PV automation enabled");
            if (!this.isVehicleConnected(connectorStatus?.status, pausedByAutomation)) {
                this.clearPvTimers();
                await this.setStateChangedAsync("automation.pv.active", false, true);
                await this.setStateChangedAsync("automation.pv.decision", `${adapter_core_1.I18n.t("waiting for vehicle")} (${connectorStatus?.status || "unknown"})`, true);
                return;
            }
            await this.setStateChangedAsync("automation.pv.active", true, true);
            if (state.surplusPower >= startSurplus && socOk) {
                this.clearPvStopTimer();
                await this.applyPvCurrent(ref, state.calculatedCurrent, reason);
                if (!isActivelyCharging) {
                    this.schedulePvStart(ref, state.calculatedCurrent);
                    await this.setStateChangedAsync("automation.pv.decision", adapter_core_1.I18n.t("start pending"), true);
                }
                else {
                    this.clearPvStartTimer();
                    await this.setStateChangedAsync("automation.pv.decision", adapter_core_1.I18n.t("charging with PV surplus"), true);
                }
                return;
            }
            if (state.surplusPower <= stopSurplus || !socOk) {
                this.clearPvStartTimer();
                if (isActivelyCharging) {
                    this.schedulePvStop(ref, socOk ? "surplus too low" : "battery SOC too low");
                }
                else {
                    this.clearPvStopTimer();
                }
                await this.setStateChangedAsync("automation.pv.decision", pausedByAutomation
                    ? adapter_core_1.I18n.t("charging paused, waiting for surplus or sunset")
                    : socOk
                        ? adapter_core_1.I18n.t("waiting for surplus")
                        : adapter_core_1.I18n.t("waiting for battery SOC"), true);
                return;
            }
            this.clearPvStartTimer();
            if (!isActivelyCharging) {
                this.clearPvStopTimer();
            }
            await this.setStateChangedAsync("automation.pv.decision", this.pvStopTimer
                ? `${adapter_core_1.I18n.t("Stop timer scheduled")}: ${adapter_core_1.I18n.t("surplus too low")}`
                : adapter_core_1.I18n.t("surplus between start and stop thresholds"), true);
        }
        catch (error) {
            this.log.warn(`PV automation failed: ${formatError(error)}`);
            await this.setStateChangedAsync("automation.pv.decision", `error: ${formatError(error)}`, true);
        }
        finally {
            this.pvEvaluating = false;
        }
    }
    async readPvAutomationState(ref) {
        const enabledState = await this.getStateAsync("automation.pv.enabled");
        const enabled = Boolean(enabledState?.val) && Boolean(this.config.pvAutomationEnabled) && !(await this.isScheduleAutomationEnabled());
        const gridPowerStateId = this.config.pvGridPowerState?.trim();
        if (!enabled || !gridPowerStateId) {
            return {
                enabled: false,
                surplusPower: 0,
                batterySoc: null,
                calculatedCurrent: pvNumber(this.config.pvMinCurrent, 6),
                sunset: null,
                decision: gridPowerStateId ? adapter_core_1.I18n.t("disabled") : adapter_core_1.I18n.t("missing grid power state"),
            };
        }
        const gridPower = await this.readForeignNumber(gridPowerStateId);
        const exportIsNegative = this.config.pvGridPowerExportIsNegative !== false;
        const gridSurplusPower = exportIsNegative ? -gridPower : gridPower;
        const surplusPower = gridSurplusPower + this.currentChargingPowerWatts(ref);
        const batterySocStateId = this.config.pvBatterySocState?.trim();
        const batterySoc = batterySocStateId ? await this.readForeignNumber(batterySocStateId) : null;
        const calculatedCurrent = this.calculatePvCurrent(surplusPower);
        const sunsetStateId = this.config.pvSunsetState?.trim();
        const sunset = sunsetStateId ? await this.readForeignDate(sunsetStateId) : null;
        return {
            enabled,
            surplusPower,
            batterySoc,
            calculatedCurrent,
            sunset,
            decision: "evaluating",
        };
    }
    async publishPvAutomationState(state) {
        await this.setStateChangedAsync("automation.pv.surplusPower", state.surplusPower, true);
        await this.setStateChangedAsync("automation.pv.batterySoc", state.batterySoc, true);
        await this.setStateChangedAsync("automation.pv.calculatedCurrent", state.calculatedCurrent, true);
        await this.setStateChangedAsync("automation.pv.sunset", state.sunset ? formatDateTimeKey(state.sunset) : "", true);
        await this.setStateChangedAsync("automation.pv.decision", state.decision, true);
    }
    async readForeignNumber(id) {
        const state = await this.getForeignStateAsync(id);
        const value = Number(state?.val);
        if (!Number.isFinite(value)) {
            throw new Error(`State ${id} does not contain a numeric value`);
        }
        return value;
    }
    async readForeignDate(id) {
        const state = await this.getForeignStateAsync(id);
        if (state?.val === null || state?.val === undefined || state.val === "") {
            return null;
        }
        const date = parseForeignDate(state.val, new Date());
        if (!date) {
            this.log.warn(`State ${id} does not contain a valid date or time: ${String(state.val)}`);
        }
        return date;
    }
    calculatePvCurrent(surplusPower) {
        const minCurrent = pvNumber(this.config.pvMinCurrent, 6);
        const maxCurrent = Math.max(minCurrent, pvNumber(this.config.pvMaxCurrent, 16));
        return clamp(Math.floor(surplusPower / this.pvWattsPerAmp()), minCurrent, maxCurrent);
    }
    minimumChargingPowerWatts() {
        return pvNumber(this.config.pvMinCurrent, 6) * this.pvWattsPerAmp();
    }
    pvWattsPerAmp() {
        return Math.max(1, pvNumber(this.config.pvVoltage, 240) * pvNumber(this.config.pvPhases, 3));
    }
    currentChargingPowerWatts(ref) {
        if (!ref) {
            return 0;
        }
        const key = connectorKey(ref.chargePointId, ref.connectorId);
        const status = this.connectorStatuses.get(key);
        if (status?.status !== "Charging") {
            return 0;
        }
        const measuredPower = (status.measurements || []).reduce((sum, measurement) => {
            const current = Number(measurement.current);
            const voltage = Number(measurement.voltage);
            return Number.isFinite(current) && Number.isFinite(voltage) && current > 0 && voltage > 0
                ? sum + current * voltage
                : sum;
        }, 0);
        if (measuredPower > 0) {
            return measuredPower;
        }
        const settings = this.connectorSettings.get(key);
        const current = Number(settings?.maxCurrent);
        if (!Number.isFinite(current) || current <= 0) {
            return 0;
        }
        return current * pvNumber(this.config.pvVoltage, 240) * pvNumber(this.config.pvPhases, 3);
    }
    resolvePvConnector() {
        const connectorId = objectId(String(Number(this.config.pvConnectorId) || 1));
        const configuredChargePointId = this.config.pvChargePointId?.trim();
        if (configuredChargePointId) {
            const cpId = objectId(configuredChargePointId);
            return this.connectorIds.get(`${cpId}.${connectorId}`);
        }
        if (this.connectorIds.size === 1) {
            return [...this.connectorIds.values()][0];
        }
        return undefined;
    }
    schedulePvStart(ref, current) {
        if (this.pvStartTimer) {
            return;
        }
        this.pvStartTimer = this.setTimeout(() => {
            this.pvStartTimer = undefined;
            void (async () => {
                const state = await this.readPvAutomationState(ref);
                const freshRef = this.resolvePvConnector() || ref;
                const freshCurrent = state.calculatedCurrent || current;
                await this.applyPvCurrent(freshRef, freshCurrent, "PV surplus stable");
                const started = await this.remoteStartConnector(freshRef);
                await this.setStateChangedAsync("automation.pv.lastAction", started
                    ? `${adapter_core_1.I18n.t("Remote start with")} ${freshCurrent} A (${adapter_core_1.I18n.t("PV surplus stable")})`
                    : `${adapter_core_1.I18n.t("Remote start skipped with")} ${freshCurrent} A (${adapter_core_1.I18n.t("missing RFID")})`, true);
                if (started) {
                    await this.setStateChangedAsync("automation.pv.pausedByAutomation", false, true);
                }
                await this.setStateChangedAsync("automation.pv.startPending", false, true);
                await this.poll();
            })();
        }, pvNumber(this.config.pvStartDelaySeconds, 180) * 1000);
        void this.setStateChangedAsync("automation.pv.startPending", true, true);
        void this.setStateChangedAsync("automation.pv.lastAction", adapter_core_1.I18n.t("Start timer scheduled"), true);
    }
    schedulePvStop(ref, reason) {
        if (this.pvStopTimer) {
            return;
        }
        this.pvStopTimer = this.setTimeout(() => {
            this.pvStopTimer = undefined;
            void (async () => {
                await this.setStateChangedAsync("automation.pv.pausedByAutomation", true, true);
                try {
                    await this.remoteStopConnector(ref);
                    await this.setStateChangedAsync("automation.pv.lastAction", `${adapter_core_1.I18n.t("Remote stop")} (${reason})`, true);
                    await this.setStateChangedAsync("automation.pv.stopPending", false, true);
                    await this.poll();
                }
                catch (error) {
                    await this.setStateChangedAsync("automation.pv.pausedByAutomation", false, true);
                    await this.setStateChangedAsync("automation.pv.stopPending", false, true);
                    this.log.warn(`PV remote stop failed: ${formatError(error)}`);
                }
            })();
        }, pvNumber(this.config.pvStopDelaySeconds, 90) * 1000);
        void this.setStateChangedAsync("automation.pv.stopPending", true, true);
        void this.setStateChangedAsync("automation.pv.lastAction", `${adapter_core_1.I18n.t("Stop timer scheduled")}: ${reason}`, true);
    }
    schedulePvCompletionStandby(ref, status) {
        if (this.pvCompletionTimer) {
            return;
        }
        this.pvCompletionTimer = this.setTimeout(() => {
            this.pvCompletionTimer = undefined;
            void this.applyPvStandby(ref, `charging completed: ${status}`);
        }, pvNumber(this.config.pvCompletionStandbyDelaySeconds, 60) * 1000);
        void this.setStateChangedAsync("automation.pv.completionPending", true, true);
        void this.setStateChangedAsync("automation.pv.lastAction", `${adapter_core_1.I18n.t("Standby timer scheduled")}: ${status}`, true);
    }
    async applyPvCurrent(ref, current, reason) {
        const settings = this.connectorSettings.get(connectorKey(ref.chargePointId, ref.connectorId));
        if (!settings || settings.maxCurrent === current) {
            return;
        }
        const normalizedCurrent = normalizeCurrent(current);
        const changed = { ...settings, maxCurrent: normalizedCurrent };
        await this.writeConnectorSettings(changed, settings);
        this.connectorSettings.set(connectorKey(ref.chargePointId, ref.connectorId), changed);
        const ids = this.connectorObjectIds(ref);
        if (ids) {
            await this.setStateChangedAsync(`chargepoints.${ids.cpId}.connectors.${ids.connectorId}.settings.maxCurrent`, normalizedCurrent, true);
        }
        await this.setStateChangedAsync("automation.pv.lastAction", `${adapter_core_1.I18n.t("Set current to")} ${normalizedCurrent} A (${reason})`, true);
    }
    async applyScheduledCurrent(ref, current) {
        const settings = this.connectorSettings.get(connectorKey(ref.chargePointId, ref.connectorId));
        if (!settings || settings.maxCurrent === current) {
            return;
        }
        const normalizedCurrent = normalizeCurrent(current);
        const changed = { ...settings, maxCurrent: normalizedCurrent };
        await this.writeConnectorSettings(changed, settings);
        this.connectorSettings.set(connectorKey(ref.chargePointId, ref.connectorId), changed);
        const ids = this.connectorObjectIds(ref);
        if (ids) {
            await this.setStateChangedAsync(`chargepoints.${ids.cpId}.connectors.${ids.connectorId}.settings.maxCurrent`, normalizedCurrent, true);
        }
        await this.setStateChangedAsync("automation.schedule.lastAction", `${adapter_core_1.I18n.t("Set current to")} ${normalizedCurrent} A (${adapter_core_1.I18n.t("Schedule automation")})`, true);
    }
    async applyPvStandby(ref, reason) {
        const settings = this.connectorSettings.get(connectorKey(ref.chargePointId, ref.connectorId));
        if (!settings) {
            return;
        }
        const changed = { ...settings, mode: "Off" };
        await this.writeConnectorSettings(changed, settings);
        this.connectorSettings.set(connectorKey(ref.chargePointId, ref.connectorId), changed);
        const ids = this.connectorObjectIds(ref);
        if (ids) {
            await this.setStateChangedAsync(`chargepoints.${ids.cpId}.connectors.${ids.connectorId}.settings.mode`, "Off", true);
        }
        await this.setStateChangedAsync("automation.pv.completionPending", false, true);
        await this.setStateChangedAsync("automation.pv.pausedByAutomation", false, true);
        await this.setStateChangedAsync("automation.pv.lastAction", `${adapter_core_1.I18n.t("Set wallbox to standby")} (${reason})`, true);
        await this.setStateAsync("automation.pv.enabled", false, true);
        await this.setStateChangedAsync("automation.pv.active", false, true);
        await this.setStateChangedAsync("automation.pv.decision", adapter_core_1.I18n.t("charging completed, automation disabled"), true);
        this.clearPvTimers();
        await this.poll();
    }
    connectorObjectIds(ref) {
        const cpId = objectId(ref.chargePointId);
        const connectorId = objectId(String(ref.connectorId));
        return this.connectorIds.has(`${cpId}.${connectorId}`) ? { cpId, connectorId } : undefined;
    }
    clearPvTimers() {
        this.clearPvStartTimer();
        this.clearPvStopTimer();
        this.clearPvCompletionTimer();
    }
    clearScheduleTimer() {
        if (this.scheduleTimer) {
            this.clearTimeout(this.scheduleTimer);
            this.scheduleTimer = undefined;
        }
    }
    clearScheduleStopTimer() {
        if (this.scheduleStopTimer) {
            this.clearTimeout(this.scheduleStopTimer);
            this.scheduleStopTimer = undefined;
        }
    }
    clearPvStartTimer() {
        if (this.pvStartTimer) {
            this.clearTimeout(this.pvStartTimer);
            this.pvStartTimer = undefined;
        }
        void this.setStateChangedAsync("automation.pv.startPending", false, true);
    }
    clearPvStopTimer() {
        if (this.pvStopTimer) {
            this.clearTimeout(this.pvStopTimer);
            this.pvStopTimer = undefined;
        }
        void this.setStateChangedAsync("automation.pv.stopPending", false, true);
    }
    clearPvCompletionTimer() {
        if (this.pvCompletionTimer) {
            this.clearTimeout(this.pvCompletionTimer);
            this.pvCompletionTimer = undefined;
        }
        void this.setStateChangedAsync("automation.pv.completionPending", false, true);
    }
    isChargingComplete(status) {
        return status === "SuspendedEV";
    }
    isAfterSunset(state) {
        return Boolean(state.sunset && Date.now() >= state.sunset.getTime());
    }
    isVehicleConnected(status, pausedByAutomation = false) {
        return (status === "Preparing"
            || status === "Connected"
            || status === "Charging"
            || (pausedByAutomation && (status === "Finishing" || status === "SuspendedEV")));
    }
    usesOcpp() {
        return this.config.connectionMode === "ocpp";
    }
    async startOcppServer() {
        const port = Math.max(1, Math.min(65535, Number(this.config.ocppPort) || 9220));
        const server = new ocpp_server_1.OcppServer(this);
        server.onClientConnect = client => {
            this.log.info(`OCPP charge point connected: ${client.chargePointId}`);
            void this.setStateChangedAsync("info.connection", true, true);
        };
        server.onClientDisconnect = chargePointId => {
            this.log.info(`OCPP charge point disconnected: ${chargePointId}`);
            void this.setStateChangedAsync("info.connection", server.hasClients(), true);
        };
        server.onClientError = (client, action, error) => this.log.warn(`OCPP ${action || "connection"} error from ${client.chargePointId}: ${formatError(error)}`);
        server.onRequest = (client, action, payload) => this.handleOcppRequest(client, action, payload);
        await server.listen(port);
        this.ocppServer = server;
        this.log.info(`OCPP 1.6J server listening on ws://0.0.0.0:${port}/<ChargePointId>`);
    }
    async sendOcppCommand(chargePointId, action, payload) {
        const client = this.ocppServer?.getClient(chargePointId);
        if (!client) {
            throw new Error(`OCPP charge point ${chargePointId} is not connected`);
        }
        return client.sendCommand(action, payload);
    }
    async getOcppTransactionId(ref) {
        const key = connectorKey(ref.chargePointId, ref.connectorId);
        const activeTransactionId = this.ocppTransactions.get(key);
        if (activeTransactionId !== undefined) {
            return activeTransactionId;
        }
        const ids = this.connectorObjectIds(ref);
        const state = ids
            ? await this.getStateAsync(`chargepoints.${ids.cpId}.connectors.${ids.connectorId}.status.sessionId`)
            : undefined;
        const persistedTransactionId = Number(state?.val);
        if (Number.isInteger(persistedTransactionId) && persistedTransactionId > 0) {
            this.ocppTransactions.set(key, persistedTransactionId);
            return persistedTransactionId;
        }
        return undefined;
    }
    async handleOcppRequest(client, action, payload) {
        const chargePointId = client.chargePointId;
        switch (action) {
            case "BootNotification":
                await this.ensureOcppChargePoint(chargePointId, payload);
                await this.setStateChangedAsync("info.connection", true, true);
                return { status: "Accepted", currentTime: new Date().toISOString(), interval: 60 };
            case "Heartbeat":
                return { currentTime: new Date().toISOString() };
            case "Authorize":
                return { idTagInfo: { status: "Accepted" } };
            case "StatusNotification":
                await this.handleOcppStatus(chargePointId, payload);
                return {};
            case "MeterValues":
                await this.handleOcppMeterValues(chargePointId, payload);
                return {};
            case "StartTransaction":
                return this.handleOcppStartTransaction(chargePointId, payload);
            case "StopTransaction":
                await this.handleOcppStopTransaction(chargePointId, payload);
                return {};
            default:
                this.log.debug(`Ignoring unsupported OCPP action ${action} from ${chargePointId}`);
                return {};
        }
    }
    async ensureOcppConnector(chargePointId, connectorId, boot = {}) {
        const cpId = objectId(chargePointId);
        const connectorObjectId = objectId(String(connectorId));
        const chargePoint = {
            id: chargePointId,
            name: String(boot.chargePointSerialNumber || chargePointId),
            type: `${String(boot.chargePointVendor || "OCPP")} ${String(boot.chargePointModel || "1.6J")}`.trim(),
            isLoadbalanced: false,
            firmwareVersion: String(boot.firmwareVersion || ""),
            hardwareVersion: String(boot.chargePointSerialNumber || ""),
            connectors: [{ chargePointId, connectorId, type: "OCPP 1.6J" }],
        };
        await this.ensureChargePointObjects(chargePoint);
        this.chargePointIds.set(cpId, chargePointId);
        this.connectorIds.set(`${cpId}.${connectorObjectId}`, { chargePointId, connectorId });
        this.chargePointSettings.set(chargePointId, { id: chargePointId, dimmer: "off", downLight: false });
        const key = connectorKey(chargePointId, connectorId);
        if (!this.connectorSettings.has(key)) {
            this.connectorSettings.set(key, {
                chargePointId,
                connectorId,
                mode: "Off",
                rfidLock: false,
                cableLock: false,
                maxCurrent: null,
            });
        }
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.name`, chargePoint.name, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.type`, chargePoint.type, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.firmwareVersion`, chargePoint.firmwareVersion, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.hardwareVersion`, chargePoint.hardwareVersion, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.isLoadbalanced`, false, true);
        const settings = this.connectorSettings.get(key);
        await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorObjectId}.settings.mode`, settings?.mode || "Off", true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${connectorObjectId}.settings.maxCurrent`, settings?.maxCurrent ?? null, true);
    }
    async ensureOcppChargePoint(chargePointId, boot = {}) {
        const cpId = objectId(chargePointId);
        const chargePoint = {
            id: chargePointId,
            name: String(boot.chargePointSerialNumber || chargePointId),
            type: `${String(boot.chargePointVendor || "OCPP")} ${String(boot.chargePointModel || "1.6J")}`.trim(),
            isLoadbalanced: false,
            firmwareVersion: String(boot.firmwareVersion || ""),
            hardwareVersion: String(boot.chargePointSerialNumber || ""),
            connectors: [],
        };
        await this.ensureChargePointObjects(chargePoint);
        this.chargePointIds.set(cpId, chargePointId);
        this.chargePointSettings.set(chargePointId, { id: chargePointId, dimmer: "off", downLight: false });
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.name`, chargePoint.name, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.type`, chargePoint.type, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.firmwareVersion`, chargePoint.firmwareVersion, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.hardwareVersion`, chargePoint.hardwareVersion, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.info.isLoadbalanced`, false, true);
        const obsoleteConnectorId = `${cpId}.0`;
        if (this.connectorIds.has(obsoleteConnectorId)) {
            this.connectorIds.delete(obsoleteConnectorId);
        }
        await this.delObjectAsync(`chargepoints.${cpId}.connectors.0`, { recursive: true }).catch(() => undefined);
    }
    async handleOcppStatus(chargePointId, payload) {
        const connectorId = Number(payload.connectorId);
        if (!Number.isInteger(connectorId) || connectorId < 0) {
            return;
        }
        if (connectorId === 0) {
            const cpId = objectId(chargePointId);
            if (!this.chargePointIds.has(cpId)) {
                await this.ensureOcppChargePoint(chargePointId);
            }
            await this.setStateChangedAsync(`chargepoints.${cpId}.status`, String(payload.status || "Unknown"), true);
            return;
        }
        await this.ensureOcppConnector(chargePointId, connectorId);
        const status = String(payload.status || "Unknown");
        const key = connectorKey(chargePointId, connectorId);
        const previous = this.connectorStatuses.get(key);
        const connectorStatus = {
            chargePointId,
            connectorId,
            totalConsumptionKwh: previous?.totalConsumptionKwh || 0,
            status,
            measurements: previous?.measurements,
            sessionId: previous?.sessionId,
            startTime: previous?.startTime,
            endTime: previous?.endTime,
        };
        this.connectorStatuses.set(key, connectorStatus);
        const cpId = objectId(chargePointId);
        const id = objectId(String(connectorId));
        await this.setStateChangedAsync(`chargepoints.${cpId}.status`, status, true);
        await this.setStateChangedAsync(`chargepoints.${cpId}.connectors.${id}.status.status`, status, true);
        await this.handleScheduleConnectorStatus({ chargePointId, connectorId }, status);
        await this.evaluatePvAutomation("OCPP status notification");
    }
    async handleOcppMeterValues(chargePointId, payload) {
        const connectorId = Number(payload.connectorId);
        if (!Number.isInteger(connectorId) || connectorId < 0) {
            return;
        }
        if (connectorId === 0) {
            return;
        }
        await this.ensureOcppConnector(chargePointId, connectorId);
        const key = connectorKey(chargePointId, connectorId);
        const status = this.connectorStatuses.get(key) || {
            chargePointId,
            connectorId,
            totalConsumptionKwh: 0,
            status: "Unknown",
        };
        const measurements = new Map((status.measurements || []).map(item => [item.phase, { ...item }]));
        for (const meterValue of arrayValue(payload.meterValue)) {
            for (const sample of arrayValue(meterValue.sampledValue)) {
                const value = Number(sample.value);
                if (!Number.isFinite(value)) {
                    continue;
                }
                const measurand = String(sample.measurand || "Energy.Active.Import.Register");
                if (measurand === "Energy.Active.Import.Register") {
                    status.totalConsumptionKwh = String(sample.unit || "Wh").toLowerCase() === "kwh" ? value : value / 1000;
                    continue;
                }
                const phase = String(sample.phase || "total");
                const measurement = measurements.get(phase) || { phase, current: 0, voltage: 0 };
                if (measurand.startsWith("Current.")) {
                    measurement.current = value;
                }
                else if (measurand.startsWith("Voltage")) {
                    measurement.voltage = value;
                }
                else {
                    continue;
                }
                measurements.set(phase, measurement);
            }
        }
        const totalMeasurement = measurements.get("total");
        const phaseVoltages = [...measurements.values()]
            .filter(measurement => /^L[1-3]$/i.test(measurement.phase) && measurement.voltage > 0)
            .map(measurement => measurement.voltage);
        if (totalMeasurement && totalMeasurement.voltage === 0 && phaseVoltages.length) {
            totalMeasurement.voltage = phaseVoltages.reduce((sum, voltage) => sum + voltage, 0) / phaseVoltages.length;
        }
        status.measurements = [...measurements.values()];
        this.connectorStatuses.set(key, status);
        const base = `chargepoints.${objectId(chargePointId)}.connectors.${objectId(String(connectorId))}.status`;
        await this.setStateChangedAsync(`${base}.totalConsumptionKwh`, status.totalConsumptionKwh, true);
        await this.updateConsumptionCounters(base, status);
        await this.updateMeasurements(`${base}.measurements`, status.measurements);
    }
    async handleOcppStartTransaction(chargePointId, payload) {
        const connectorId = Number(payload.connectorId);
        await this.ensureOcppConnector(chargePointId, connectorId);
        const transactionId = this.nextOcppTransactionId++;
        const key = connectorKey(chargePointId, connectorId);
        this.ocppTransactions.set(key, transactionId);
        const status = this.connectorStatuses.get(key) || { chargePointId, connectorId, totalConsumptionKwh: 0, status: "Charging" };
        status.status = "Charging";
        status.sessionId = transactionId;
        status.startTime = String(payload.timestamp || new Date().toISOString());
        this.connectorStatuses.set(key, status);
        const base = `chargepoints.${objectId(chargePointId)}.connectors.${objectId(String(connectorId))}.status`;
        await this.setStateChangedAsync(`${base}.status`, "Charging", true);
        await this.setStateChangedAsync(`${base}.sessionId`, transactionId, true);
        await this.setStateChangedAsync(`${base}.startTime`, status.startTime, true);
        return { transactionId, idTagInfo: { status: "Accepted" } };
    }
    async handleOcppStopTransaction(chargePointId, payload) {
        const transactionId = Number(payload.transactionId);
        const entry = [...this.ocppTransactions.entries()].find(([key, id]) => key.startsWith(`${chargePointId}:`) && id === transactionId);
        if (!entry) {
            return;
        }
        const [key] = entry;
        this.ocppTransactions.delete(key);
        const status = this.connectorStatuses.get(key);
        if (!status) {
            return;
        }
        status.endTime = String(payload.timestamp || new Date().toISOString());
        status.sessionId = null;
        const connectorId = status.connectorId;
        const base = `chargepoints.${objectId(chargePointId)}.connectors.${objectId(String(connectorId))}.status`;
        await this.setStateChangedAsync(`${base}.endTime`, status.endTime, true);
        await this.setStateChangedAsync(`${base}.sessionId`, null, true);
    }
    async writeConnectorSettings(changed, previous) {
        if (!this.usesOcpp()) {
            await this.api?.setConnectorSettings(changed);
            return;
        }
        if (changed.rfidLock !== previous.rfidLock || changed.cableLock !== previous.cableLock) {
            throw new Error("RFID and cable lock settings are not standardized in OCPP 1.6J");
        }
        if (changed.mode !== previous.mode) {
            const response = await this.sendOcppCommand(changed.chargePointId, "ChangeAvailability", {
                connectorId: changed.connectorId,
                type: changed.mode === "Off" ? "Inoperative" : "Operative",
            });
            if (response.status !== "Accepted" && response.status !== "Scheduled") {
                throw new Error(`OCPP ChangeAvailability was ${String(response.status)}`);
            }
        }
        if (changed.maxCurrent !== previous.maxCurrent) {
            if (changed.maxCurrent === null) {
                for (const chargingProfilePurpose of ["TxDefaultProfile", "TxProfile"]) {
                    await this.sendOcppCommand(changed.chargePointId, "ClearChargingProfile", {
                        connectorId: changed.connectorId,
                        chargingProfilePurpose,
                    });
                }
            }
            else {
                const transactionId = await this.getOcppTransactionId({
                    chargePointId: changed.chargePointId,
                    connectorId: changed.connectorId,
                });
                await this.setOcppChargingProfile(changed, "TxDefaultProfile");
                if (transactionId !== undefined) {
                    await this.setOcppChargingProfile(changed, "TxProfile", transactionId);
                }
            }
        }
    }
    async setOcppChargingProfile(settings, chargingProfilePurpose, transactionId) {
        const response = await this.sendOcppCommand(settings.chargePointId, "SetChargingProfile", {
            connectorId: settings.connectorId,
            csChargingProfiles: {
                chargingProfileId: (chargingProfilePurpose === "TxDefaultProfile" ? 100 : 200) + settings.connectorId,
                transactionId,
                stackLevel: 0,
                chargingProfilePurpose,
                chargingProfileKind: "Relative",
                chargingSchedule: {
                    duration: 86400,
                    chargingRateUnit: "A",
                    chargingSchedulePeriod: [{ startPeriod: 0, limit: settings.maxCurrent, numberPhases: this.config.pvPhases }],
                },
            },
        });
        if (response.status !== "Accepted") {
            throw new Error(`OCPP SetChargingProfile (${chargingProfilePurpose}) was ${String(response.status)}`);
        }
    }
    async handleSetting(relativeId, value) {
        const parts = relativeId.split(".");
        const cpId = parts[1];
        const chargePointId = this.chargePointIds.get(cpId);
        if (!chargePointId) {
            return;
        }
        if (parts[2] === "settings") {
            const settings = this.chargePointSettings.get(chargePointId);
            if (!settings) {
                return;
            }
            const changed = { ...settings };
            if (parts[3] === "dimmer") {
                changed.dimmer = String(value);
            }
            else if (parts[3] === "downLight") {
                changed.downLight = Boolean(value);
            }
            if (this.usesOcpp()) {
                throw new Error("Charge point light settings are not supported by OCPP 1.6J");
            }
            await this.api?.setChargePointSettings(changed);
            this.chargePointSettings.set(chargePointId, changed);
            return;
        }
        const ref = this.resolveConnector(relativeId);
        if (!ref) {
            return;
        }
        const settings = this.connectorSettings.get(connectorKey(ref.chargePointId, ref.connectorId));
        if (!settings) {
            return;
        }
        const changed = { ...settings };
        const field = parts[5];
        if (field === "mode") {
            changed.mode = String(value);
        }
        else if (field === "rfidLock") {
            changed.rfidLock = Boolean(value);
        }
        else if (field === "cableLock") {
            changed.cableLock = Boolean(value);
        }
        else if (field === "maxCurrent") {
            if (value === null || value === "") {
                changed.maxCurrent = null;
            }
            else {
                const maxCurrent = Number(value);
                if (!Number.isFinite(maxCurrent)) {
                    throw new Error(`Invalid maxCurrent value: ${String(value)}`);
                }
                changed.maxCurrent = normalizeCurrent(maxCurrent);
            }
        }
        try {
            await this.writeConnectorSettings(changed, settings);
            this.connectorSettings.set(connectorKey(ref.chargePointId, ref.connectorId), changed);
        }
        catch (error) {
            const previousValue = field === "mode"
                ? settings.mode
                : field === "rfidLock"
                    ? settings.rfidLock
                    : field === "cableLock"
                        ? settings.cableLock
                        : settings.maxCurrent ?? null;
            await this.setStateAsync(relativeId, previousValue, true);
            throw error;
        }
    }
    resolveConnector(relativeId) {
        const parts = relativeId.split(".");
        return this.connectorIds.get(`${parts[1]}.${parts[3]}`);
    }
}
function objectId(value) {
    return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}
function connectorKey(chargePointId, connectorId) {
    return `${chargePointId}:${connectorId}`;
}
function arrayValue(value) {
    return Array.isArray(value)
        ? value.filter((item) => Boolean(item) && typeof item === "object")
        : [];
}
function escapeRegExp(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function pvNumber(value, fallback) {
    const number = Number(value);
    return Number.isFinite(number) ? number : fallback;
}
function clamp(value, min, max) {
    return Math.min(Math.max(value, min), max);
}
function normalizeCurrent(value) {
    if (!Number.isFinite(value)) {
        throw new Error(`Invalid maxCurrent value: ${String(value)}`);
    }
    return Math.trunc(value);
}
function stateNumber(state) {
    const value = Number(state?.val);
    return Number.isFinite(value) ? value : null;
}
function roundKwh(value) {
    return Math.round(value * 1000) / 1000;
}
function formatDayKey(date) {
    const year = date.getFullYear();
    const month = String(date.getMonth() + 1).padStart(2, "0");
    const day = String(date.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
}
function formatDateTimeKey(date) {
    const hours = String(date.getHours()).padStart(2, "0");
    const minutes = String(date.getMinutes()).padStart(2, "0");
    return `${formatDayKey(date)} ${hours}:${minutes}`;
}
function parseForeignDate(value, reference) {
    if (typeof value === "number") {
        const timestamp = value < 100_000_000_000 ? value * 1000 : value;
        const date = new Date(timestamp);
        return Number.isNaN(date.getTime()) ? null : date;
    }
    if (typeof value !== "string") {
        return null;
    }
    const trimmed = value.trim();
    if (!trimmed) {
        return null;
    }
    if (/^\d+$/.test(trimmed)) {
        const timestamp = Number(trimmed);
        return parseForeignDate(timestamp, reference);
    }
    const time = parseClockTime(trimmed);
    if (time) {
        const date = new Date(reference);
        date.setHours(time.hours, time.minutes, time.seconds, 0);
        return date;
    }
    const localDate = parseLocalDateTime(trimmed);
    if (localDate) {
        return localDate;
    }
    const timestamp = Date.parse(trimmed);
    if (!Number.isFinite(timestamp)) {
        return null;
    }
    return new Date(timestamp);
}
function nextScheduleRun(now, time, weekdays) {
    const parsedTime = parseScheduleTime(time);
    if (!parsedTime || !weekdays.length) {
        return undefined;
    }
    for (let dayOffset = 0; dayOffset <= 7; dayOffset++) {
        const candidate = new Date(now);
        candidate.setDate(now.getDate() + dayOffset);
        candidate.setHours(parsedTime.hours, parsedTime.minutes, 0, 0);
        if (candidate.getTime() <= now.getTime()) {
            continue;
        }
        if (weekdays.includes(candidate.getDay())) {
            return candidate;
        }
    }
    return undefined;
}
function parseScheduleTime(value) {
    const time = parseClockTime((value || "").trim());
    if (!time) {
        return undefined;
    }
    return {
        hours: time.hours,
        minutes: time.minutes,
    };
}
function parseClockTime(value) {
    const match = value.match(/^([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
    if (!match) {
        return undefined;
    }
    return {
        hours: Number(match[1]),
        minutes: Number(match[2]),
        seconds: Number(match[3] || 0),
    };
}
function parseLocalDateTime(value) {
    const match = value.match(/^(\d{1,4})[.-](\d{1,2})[.-](\d{1,4}),?\s+([01]?\d|2[0-3]):([0-5]\d)(?::([0-5]\d))?$/);
    if (!match) {
        return null;
    }
    const first = Number(match[1]);
    const second = Number(match[2]);
    const third = Number(match[3]);
    const year = match[1].length === 4 ? first : third;
    const month = second;
    const day = match[1].length === 4 ? third : first;
    const date = new Date(year, month - 1, day, Number(match[4]), Number(match[5]), Number(match[6] || 0), 0);
    if (date.getFullYear() !== year
        || date.getMonth() !== month - 1
        || date.getDate() !== day) {
        return null;
    }
    return date;
}
function rfidLength(rfid, format, configuredLength) {
    const normalizedFormat = (format || "Hex").toLowerCase();
    const hex = rfid.replace(/[^a-fA-F0-9]/g, "");
    if (normalizedFormat === "hex" && Number.isFinite(configuredLength) && configuredLength > 0) {
        return configuredLength === hex.length && hex.length % 2 === 0 ? hex.length / 2 : configuredLength;
    }
    if (Number.isFinite(configuredLength) && configuredLength > 0) {
        return configuredLength;
    }
    return normalizedFormat === "hex" ? Math.ceil(hex.length / 2) : rfid.length;
}
function formatError(error) {
    if (error instanceof chargeamps_api_1.ChargeAmpsApiError) {
        const body = error.body ? `: ${error.body.slice(0, 500)}` : "";
        return `${error.message}${body}`;
    }
    return error instanceof Error ? error.message : String(error);
}
if (require.main !== module) {
    module.exports = (options) => new ChargeampsHalo(options);
}
else {
    (() => new ChargeampsHalo())();
}
//# sourceMappingURL=main.js.map