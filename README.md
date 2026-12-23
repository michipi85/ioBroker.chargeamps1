![Logo](admin/chargeamps.png)

![Number of Installations](http://iobroker.live/badges/chargeamps1-installed.svg)
[![NPM version](https://img.shields.io/npm/v/iobroker.chargeamps1.svg)](https://www.npmjs.com/package/iobroker.chargeamps1)
[![Downloads](https://img.shields.io/npm/dm/iobroker.chargeamps1.svg)](https://www.npmjs.com/package/iobroker.chargeamps1)

[![NPM](https://nodei.co/npm/iobroker.chargeamps1.svg?data=d,s)](https://nodei.co/npm/iobroker.chargeamps1/)

**Tests:** ![Test and Release](https://github.com/michipi85/ioBroker.chargeamps1/workflows/Test%20and%20Release/badge.svg)

# Charge Amps for ioBroker

### ioBroker adapter for Charge Amps Halo wallboxes via the Charge Amps External REST API.

This adapter uses the official Charge Amps External API at https://eapi.charge.space. You need a Charge Amps account and an External API key. Charge Amps documents the API at https://eapi.charge.space/swagger/index.html; according to the public Python reference client, the current API version used here is v5.

## Features

- Login with email, password and External API key
- Poll owned charge points and connector status
- Expose current, voltage, total consumption, session and wallbox metadata
- Change wallbox settings: dimmer and down light
- Change connector settings: mode, RFID lock, cable lock and maximum current
- Commands for remote start, remote stop and reboot
- Convenience commands for connector mode: switch wallbox on, set wallbox to standby and use schedule
- Optional PV surplus automation for connector mode and maximum current

## Configuration

Create an instance of the adapter and configure:

- email: Charge Amps account email
- password: Charge Amps account password
- apiKey: External API key from Charge Amps
- pollInterval: polling interval in seconds, minimum 30

- rfid, rfidFormat, rfidLength: optional values used for remoteStart.
  For HEX RFID values, rfidLength is the byte length, not the number of HEX characters. Example: 8 HEX characters are 4 bytes. Set rfidLength to 0 to calculate it automatically.

### PV automation

The PV automation is optional and disabled by default. It controls the configured connector by writing `maxCurrent` and by using `remoteStart` / `remoteStop`. When the automation is active, the adapter first switches the connector mode to `On` if the wallbox is in standby. It does not use `mode = Off` for normal PV pauses.

- `pvAutomationEnabled`: enables the feature in the adapter configuration
- `automation.pv.enabled`: runtime switch in the object tree. Disabling this switch manually only stops the automation and does not switch the wallbox to standby.
- `pvGridPowerState`: external state with grid power in W
- `pvGridPowerExportIsNegative`: enabled when negative grid power means feed-in/export
- `pvBatterySocState`: optional external state with battery SOC in %
- `pvMinBatterySoc`: prevents PV charging when battery SOC is below this value
- `pvMinCurrent` / `pvMaxCurrent`: current limits in A
- `pvVoltage` / `pvPhases`: used to calculate current from surplus power
- `pvStartSurplusOffsetWatts`: start surplus offset in W, added to the minimum charging power
- `pvStopSurplusOffsetWatts`: stop surplus offset in W, added to the minimum charging power
- `pvStartDelaySeconds` / `pvStopDelaySeconds`: debounce delays before changing mode
- `pvCompletionStandbyDelaySeconds`: delay before switching the wallbox to standby after connector status `SuspendedEV`
- `pvSunsetState`: state containing today's sunset, for example `javascript.0.variables.astro.sunset`

The effective thresholds are calculated as `pvMinCurrent × pvVoltage × pvPhases + surplus offset`. With the default values and 6 A, 230 V, and three phases, PV automation starts after stable surplus of 4340 W and pauses when surplus drops to 4140 W or less. Because Charge Amps requires RFID for `remoteStart`, configure RFID when PV automation should be able to resume charging automatically. Without RFID, the adapter can switch the wallbox to `On` and pause with `remoteStop`, but automatic resume with `remoteStart` is skipped.
When PV automation pauses charging because surplus is too low, the wallbox remains `On`. A following `Finishing` or `SuspendedEV` status is ignored as a completion signal when it follows the adapter's own `remoteStop`. Charging can resume when enough surplus returns. At sunset, the wallbox is switched to `Off` and PV automation is disabled.

When charging reaches `SuspendedEV` without a preceding automatic PV stop, the adapter treats this as a fully charged vehicle. It switches the wallbox to standby after the configured delay and disables PV automation. `Finishing` is no longer used as the completion signal.

### Schedule automation

The schedule automation is optional and disabled by default. Configure the target connector, time, weekdays and charging current in the adapter settings. Enable or disable the runtime schedule with `automation.schedule.enabled`. Enabling the schedule disables `automation.pv.enabled`; PV automation cannot be enabled while the schedule is active.

At the configured local time on the selected weekdays, the adapter sets `settings.maxCurrent`, switches the connector to `On` and sends `remoteStart`. RFID must be configured for the scheduled `remoteStart`, just like for PV automation. An optional duration in minutes and/or a fixed end time can stop the charge; if both are set, the earlier end is used. A `SuspendedEV` status is treated as the vehicle having reached its charge target and ends the scheduled session early. The selected end time is on the next day when it is earlier than or equal to the start time.

## Funktion

### Connection mode

The adapter can use either the Charge Amps cloud API or a local OCPP 1.6J connection. Select the mode in the adapter configuration and restart the adapter after changing it.

For **Local OCPP 1.6J**, configure the wallbox as an OCPP client and use `ws://<ioBroker-IP>:<OCPP-port>/<ChargePointId>` as its central-system URL. The default port is `9220`; `<ChargePointId>` is the identifier that becomes the existing `chargepoints.<ChargePointId>` object segment. No Charge Amps cloud credentials are required in this mode.

The existing `chargepoints.*` data points are kept. OCPP status notifications, transactions and meter values update the same status data points. `remoteStart`, `remoteStop`, `enableCharging`, `disableCharging`, `reboot` and `settings.maxCurrent` are translated to standard OCPP 1.6J commands. Local `remoteStart` uses the configured RFID as OCPP `idTag`, or `ioBroker` when RFID is empty. Cloud-specific light settings and RFID/cable-lock settings have no standardized OCPP equivalent and cannot be changed in local mode.

**The convenience commands change the connector mode:**

- enableCharging sets mode to On and switches the wallbox/connector on.
- disableCharging sets mode to Off and puts the wallbox/connector into standby.
- useSchedule sets mode to Schedule.

**Writable setting states:**

- settings.dimmer
- settings.downLight
- connectors.<connectorId>.settings.mode
- connectors.<connectorId>.settings.rfidLock
- connectors.<connectorId>.settings.cableLock
- connectors.<connectorId>.settings.maxCurrent

**PV automation states:**

- automation.pv.enabled
- automation.pv.active
- automation.pv.surplusPower
- automation.pv.batterySoc
- automation.pv.calculatedCurrent
- automation.pv.decision
- automation.pv.lastAction
- automation.pv.startPending
- automation.pv.stopPending
- automation.pv.pausedByAutomation
- automation.pv.sunset
- automation.pv.completionPending
- automation.schedule.enabled
- automation.schedule.active
- automation.schedule.charging
- automation.schedule.nextRun
- automation.schedule.lastRun
- automation.schedule.stopAt
- automation.schedule.stopPending
- automation.schedule.lastAction


## Changelog

### **WORK IN PROGRESS**

- Implement an option for local OCPP control
- Fix consumption counters after meter resets or source changes
- Calculate total voltage from available phase voltages
- Do not create a physical connector for OCPP connector ID 0
- Hide cloud credentials and API settings in local OCPP mode
- Set connection state when an OCPP charge point connects
- Restore OCPP transaction IDs for remote stop and reset command buttons immediately
- Improve diagnostics for rejected OCPP remote starts
- Restore OCPP transaction IDs for active charging-profile changes
- Synchronize OCPP default and active charging profiles when changing current
- Skip OCPP remote starts while the connector is already charging
- Add duration and fixed end-time limits to scheduled charging

### 1.1.1 (2026-11-08)

- bug fix schedule

### 1.1.0 (2026-11-05)

- start/stop surplus offset

### 1.0.0 (2026-11-02)

- bug fixes
- updated-dependencies

### 1.0.0-beta.0 (2026-07-04)

- fix ESLint config dependency for CI
- improve PV pause handling after automatic remoteStop
- handle Finishing at sunset during PV automation

### v0.4.1 (2026-06-20)

- add pvSunsetState
- bug fixes

### v0.4.0 (2026-06-11)

- add schedule function

### v0.3.0 (2026-06-04)

- add dailyConsumptionKwh / monthlyConsumptionKwh
- bug fixes

### v0.2.7 (2026-06-04)

- fix translation

### v0.2.4 (2026-06-02)

- update translation

### v0.2.4 (2026-06-02)

- bug fix PV surplus
- adapt jsonConfig

### v0.2.0 (2026-05-31)

- implement PV surplus

### v0.1.8 (2026-05-17)

- stable release

### v0.1.0 (2026-05-16)

- complete change from js to ts

### v0.0.1 (2025-05-07)

- initial release

## License

MIT License
