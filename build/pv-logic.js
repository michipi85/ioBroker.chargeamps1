"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.pvLimits = pvLimits;
exports.pvCurrent = pvCurrent;
exports.chargingPower = chargingPower;
const utils_1 = require("./utils");
/** Part of one ampere that has to be available additionally before the current is raised. */
const RAISE_HYSTERESIS = 0.2;
function pvLimits(config) {
    const minCurrent = (0, utils_1.clamp)(Math.ceil((0, utils_1.configNumber)(config.pvMinCurrent, 6)), utils_1.MIN_CURRENT, utils_1.MAX_CURRENT);
    const maxCurrent = (0, utils_1.clamp)(Math.floor((0, utils_1.configNumber)(config.pvMaxCurrent, 16)), minCurrent, utils_1.MAX_CURRENT);
    const wattsPerAmp = Math.max(1, (0, utils_1.configNumber)(config.pvVoltage, 230) * (0, utils_1.configNumber)(config.pvPhases, 3));
    const minPower = minCurrent * wattsPerAmp;
    return {
        minCurrent,
        maxCurrent,
        wattsPerAmp,
        startSurplus: minPower + (0, utils_1.configNumber)(config.pvStartSurplusOffsetWatts, 200),
        stopSurplus: minPower + (0, utils_1.configNumber)(config.pvStopSurplusOffsetWatts, 0),
    };
}
/** Current for a surplus. It is lowered immediately, but raised only with a small reserve. */
function pvCurrent(surplus, limits, present) {
    const amps = surplus / limits.wattsPerAmp;
    const target = (0, utils_1.clamp)(Math.floor(amps), limits.minCurrent, limits.maxCurrent);
    if (present && target > present) {
        return Math.max((0, utils_1.clamp)(present, limits.minCurrent, limits.maxCurrent), (0, utils_1.clamp)(Math.floor(amps - RAISE_HYSTERESIS), limits.minCurrent, limits.maxCurrent));
    }
    return target;
}
/** Power that the vehicle takes at the moment, estimated from the current limit without measurements. */
function chargingPower(status, fallbackCurrent, wattsPerAmp, isMeasurementUsable) {
    if (status?.status !== 'Charging') {
        return 0;
    }
    if (isMeasurementUsable) {
        const all = status.measurements || [];
        // Some charge points send the phases and additionally their total
        const phases = all.filter(({ phase, current }) => /^L[1-3]/i.test(phase) && current > 0);
        const measured = (phases.length ? phases : all).reduce((sum, { current, voltage }) => (current > 0 && voltage > 0 ? sum + current * voltage : sum), 0);
        if (measured > 0) {
            return measured;
        }
    }
    return Math.max(0, fallbackCurrent || 0) * wattsPerAmp;
}
//# sourceMappingURL=pv-logic.js.map