![Logo](admin/chargeamps.png)

![Number of Installations](http://iobroker.live/badges/chargeamps1-installed.svg)
[![NPM version](https://img.shields.io/npm/v/iobroker.chargeamps1.svg)](https://www.npmjs.com/package/iobroker.chargeamps1)
[![Downloads](https://img.shields.io/npm/dm/iobroker.chargeamps1.svg)](https://www.npmjs.com/package/iobroker.chargeamps1)

[![NPM](https://nodei.co/npm/iobroker.chargeamps1.svg?data=d,s)](https://nodei.co/npm/iobroker.chargeamps1/)

**Tests:** ![Test and Release](https://github.com/michipi85/ioBroker.chargeamps1/workflows/Test%20and%20Release/badge.svg)

# Charge Amps for ioBroker

Controls [Charge Amps](https://www.chargeamps.com/) Halo wallboxes via the Charge Amps External REST API or locally via OCPP 1.6J.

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
- Optional local connection via OCPP 1.6J without the cloud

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
- `pvGridPowerMaxAgeSeconds`: charging is paused if the grid power value is older than this, 0 disables the check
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

When charging reaches `SuspendedEV` without a preceding automatic PV stop, the adapter treats this as a fully charged vehicle. It switches the wallbox to standby after the configured delay and disables PV automation.

After every change of the current or a start or stop command, the automation waits for a new measurement of the wallbox before it calculates the surplus again. The current is changed at most every 30 seconds. `Finishing` is no longer used as the completion signal.

### Schedule automation

The schedule automation is optional and disabled by default. Configure the target connector, time, weekdays and charging current in the adapter settings. Enable or disable the runtime schedule with `automation.schedule.enabled`. Enabling the schedule disables `automation.pv.enabled`; PV automation cannot be enabled while the schedule is active.

At the configured local time on the selected weekdays, the adapter sets `settings.maxCurrent`, switches the connector to `On` and sends `remoteStart`. RFID must be configured for the scheduled `remoteStart`, just like for PV automation. An optional duration in minutes and/or a fixed end time can stop the charge; if both are set, the earlier end is used. A `SuspendedEV` status that lasts for five minutes is treated as the vehicle having reached its charge target and ends the scheduled session early. The selected end time is on the next day when it is earlier than or equal to the start time.

## Functions

### Connection mode

The adapter can use either the Charge Amps cloud API or a local OCPP 1.6J connection. Select the mode in the adapter configuration and restart the adapter after changing it.

For **Local OCPP 1.6J**, configure the wallbox as an OCPP client and use `ws://<ioBroker-IP>:<OCPP-port>/<ChargePointId>` as its central-system URL. The default port is `9220`; `<ChargePointId>` is the identifier that becomes the existing `chargepoints.<ChargePointId>` object segment. No Charge Amps cloud credentials are required in this mode.

Settings of the local mode:

- `port` and `bind`: port and IP address the adapter listens on; `0.0.0.0` means all addresses
- `ocppAllowedChargePoints`: IDs of the charge points that may connect; empty allows all
- `ocppAllowedIdTags`: RFID tags that may charge; empty allows all. The RFID for remote start is always allowed.
- `ocppPassword`: optional password for HTTP basic authentication; the user name is the charge point ID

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
- connectors.<connectorId>.settings.maxCurrent (6 to 32 A)

Invalid values are rejected with a warning and the state is reset to the value the wallbox uses.

**PV automation states:**

- automation.pv.enabled
- automation.pv.active
- automation.pv.surplusPower
- automation.pv.batterySoc
- automation.pv.calculatedCurrent
- automation.pv.decision
- automation.pv.lastAction
- automation.pv.lastActionDetail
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
- automation.schedule.lastActionDetail

`decision` and `lastAction` contain fixed codes that do not depend on the system language, so scripts can compare them. The translated texts are part of the objects (`common.states`).

Values of `automation.pv.decision`: `disabled`, `missing_grid_power`, `grid_power_invalid`, `connector_not_ready`, `waiting_vehicle`, `waiting_surplus`, `waiting_battery_soc`, `waiting_measurement`, `start_pending`, `stop_pending`, `charging`, `between_thresholds`, `paused`, `completion_pending`, `completed`, `error`


## Changelog

### **WORK IN PROGRESS**

- **Breaking:** Node.js 22, js-controller 6.0.11 and admin 7.6.20 or newer are required
- **Breaking:** `decision` and `lastAction` of the automations contain fixed codes instead of translated texts
- Local control via OCPP 1.6J without the cloud, optionally restricted by charge point ID, password and RFID tag
- PV automation regulates more steadily and pauses charging if the grid power value is missing or outdated
- Scheduled charging can be limited by duration and end time
- More stable connections, checked setting values and far fewer write operations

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

Older entries: [CHANGELOG_OLD.md](CHANGELOG_OLD.md)

## License

MIT License

Copyright (c) 2025-2026 michipi85 <sammer.michael.ms@gmail.com>

See [LICENSE](LICENSE) for the full license text.
