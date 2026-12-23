import type { ConnectorStatus } from './chargeamps-api';
import { clamp, configNumber, MAX_CURRENT, MIN_CURRENT } from './utils';

/** Part of one ampere that has to be available additionally before the current is raised. */
const RAISE_HYSTERESIS = 0.2;

export interface PvLimits {
    minCurrent: number;
    maxCurrent: number;
    wattsPerAmp: number;
    startSurplus: number;
    stopSurplus: number;
}

type PvConfig = Pick<
    ioBroker.AdapterConfig,
    | 'pvMinCurrent'
    | 'pvMaxCurrent'
    | 'pvVoltage'
    | 'pvPhases'
    | 'pvStartSurplusOffsetWatts'
    | 'pvStopSurplusOffsetWatts'
>;

export function pvLimits(config: PvConfig): PvLimits {
    const minCurrent = clamp(Math.ceil(configNumber(config.pvMinCurrent, 6)), MIN_CURRENT, MAX_CURRENT);
    const maxCurrent = clamp(Math.floor(configNumber(config.pvMaxCurrent, 16)), minCurrent, MAX_CURRENT);
    const wattsPerAmp = Math.max(1, configNumber(config.pvVoltage, 230) * configNumber(config.pvPhases, 3));
    const minPower = minCurrent * wattsPerAmp;
    return {
        minCurrent,
        maxCurrent,
        wattsPerAmp,
        startSurplus: minPower + configNumber(config.pvStartSurplusOffsetWatts, 200),
        stopSurplus: minPower + configNumber(config.pvStopSurplusOffsetWatts, 0),
    };
}

/** Current for a surplus. It is lowered immediately, but raised only with a small reserve. */
export function pvCurrent(surplus: number, limits: PvLimits, present?: number | null): number {
    const amps = surplus / limits.wattsPerAmp;
    const target = clamp(Math.floor(amps), limits.minCurrent, limits.maxCurrent);
    if (present && target > present) {
        return Math.max(
            clamp(present, limits.minCurrent, limits.maxCurrent),
            clamp(Math.floor(amps - RAISE_HYSTERESIS), limits.minCurrent, limits.maxCurrent),
        );
    }
    return target;
}

/** Power that the vehicle takes at the moment, estimated from the current limit without measurements. */
export function chargingPower(
    status: ConnectorStatus | undefined,
    fallbackCurrent: number | null | undefined,
    wattsPerAmp: number,
    isMeasurementUsable: boolean,
): number {
    if (status?.status !== 'Charging') {
        return 0;
    }
    if (isMeasurementUsable) {
        const all = status.measurements || [];
        // Some charge points send the phases and additionally their total
        const phases = all.filter(({ phase, current }) => /^L[1-3]/i.test(phase) && current > 0);
        const measured = (phases.length ? phases : all).reduce(
            (sum, { current, voltage }) => (current > 0 && voltage > 0 ? sum + current * voltage : sum),
            0,
        );
        if (measured > 0) {
            return measured;
        }
    }
    return Math.max(0, fallbackCurrent || 0) * wattsPerAmp;
}
