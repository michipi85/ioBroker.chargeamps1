declare global {
    namespace ioBroker {
        interface AdapterConfig {
            email: string;
            password: string;
            apiKey: string;
            apiBaseUrl: string;
            pollInterval: number;
            connectionMode: 'cloud' | 'ocpp';
            port: number;
            bind: string;
            /** Former name of "port", only present until it has been migrated */
            ocppPort?: number | null;
            ocppPassword: string;
            ocppAllowedChargePoints: string;
            ocppAllowedIdTags: string;
            rfid: string;
            rfidFormat: string;
            rfidLength: number;
            pvAutomationEnabled: boolean;
            pvChargePointId: string;
            pvConnectorId: number;
            pvGridPowerState: string;
            pvGridPowerExportIsNegative: boolean;
            pvGridPowerMaxAgeSeconds: number;
            pvBatterySocState: string;
            pvMinBatterySoc: number;
            pvMinCurrent: number;
            pvMaxCurrent: number;
            pvVoltage: number;
            pvPhases: number;
            pvStartSurplusOffsetWatts: number;
            pvStopSurplusOffsetWatts: number;
            pvStartDelaySeconds: number;
            pvStopDelaySeconds: number;
            pvCompletionStandbyDelaySeconds: number;
            pvSunsetState: string;
            scheduleAutomationEnabled: boolean;
            scheduleChargePointId: string;
            scheduleConnectorId: number;
            scheduleTime: string;
            scheduleCurrent: number;
            scheduleDurationMinutes: number;
            scheduleEndTime: string;
            scheduleMonday: boolean;
            scheduleTuesday: boolean;
            scheduleWednesday: boolean;
            scheduleThursday: boolean;
            scheduleFriday: boolean;
            scheduleSaturday: boolean;
            scheduleSunday: boolean;
        }
    }
}

export {};
