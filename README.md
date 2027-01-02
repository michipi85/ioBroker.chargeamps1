![Logo](admin/chargeamps.png)

![Number of Installations](http://iobroker.live/badges/chargeamps1-installed.svg)
[![NPM version](https://img.shields.io/npm/v/iobroker.chargeamps1.svg)](https://www.npmjs.com/package/iobroker.chargeamps1)
[![Downloads](https://img.shields.io/npm/dm/iobroker.chargeamps1.svg)](https://www.npmjs.com/package/iobroker.chargeamps1)

[![NPM](https://nodei.co/npm/iobroker.chargeamps1.svg?data=d,s)](https://nodei.co/npm/iobroker.chargeamps1/)

**Tests:** ![Test and Release](https://github.com/michipi85/ioBroker.chargeamps1/workflows/Test%20and%20Release/badge.svg)

# Charge Amps for ioBroker

This adapter connects [Charge Amps](https://www.chargeamps.com/) Halo wallboxes to ioBroker. You can see what your wallbox is doing, control it, charge with surplus solar power and start charging at fixed times.

## What you can do

- See status, current, voltage and consumed energy, including daily and monthly totals
- Start and stop charging, set the charging current, switch the wallbox to standby
- Charge automatically with the surplus of your PV system
- Charge automatically at chosen times
- Connect through the Charge Amps cloud or locally without the cloud (OCPP 1.6J)

## Requirements

- Node.js 22, js-controller 6.0.11 and admin 7.6.20 or newer
- For the cloud: a Charge Amps account and an API key. Ask Charge Amps support for the key.
- For the local connection: a wallbox that you can point to your own OCPP server

## Getting started

Install the adapter, create an instance and open its settings. Choose one of the two connection modes on the tab **Connection**.

### Option 1: Charge Amps cloud

1. Set **Connection mode** to **Charge Amps cloud API**.
2. Enter the email address and password of your Charge Amps account and the **External API key**.
3. Enter the number of your RFID card under **RFID for remote start**. The cloud needs it to start charging. Without it, ioBroker can stop charging but not start it.
4. Save. Your wallbox appears in the object tree under `chargepoints`.

New values are fetched every 60 seconds. You can change this with **Poll interval in seconds**, the minimum is 30.

### Option 2: local connection (OCPP 1.6J)

1. Set **Connection mode** to **Local OCPP 1.6J** and save.
2. Enter this address as OCPP server in the configuration of your wallbox: `ws://<IP address of ioBroker>:9220/<name of the wallbox>`. You can choose the name, for example `garage`.
3. After the wallbox has connected, it appears in the object tree under `chargepoints`.

By default, every device in your network may connect as a wallbox and every RFID card may charge. To restrict this, fill in **Allowed charge point IDs** (the name from step 2) and **Allowed RFID tags**. Press Enter after each tag. The first tag is also used when ioBroker starts charging. You can also set a password. The user name is then the name of the wallbox.

The light settings, the RFID lock and the cable lock can only be changed through the cloud.

## Controlling the wallbox

You find these data points under `chargepoints.<wallbox>.connectors.<number>`:

| Data point                                                   | Meaning                                             |
| ------------------------------------------------------------ | --------------------------------------------------- |
| `commands.remoteStart`                                       | Start charging                                      |
| `commands.remoteStop`                                        | Stop charging                                       |
| `commands.enableCharging`                                    | Switch the wallbox on                               |
| `commands.disableCharging`                                   | Switch the wallbox to standby                       |
| `commands.useSchedule`                                       | Use the schedule stored in the wallbox (cloud only) |
| `settings.maxCurrent`                                        | Charging current, 6 to 32 A                         |
| `settings.mode`                                              | `On`, `Off` (standby) or `Schedule`                 |
| `settings.rfidLock`, `settings.cableLock`                    | RFID lock and cable lock (cloud only)               |
| `status.status`                                              | State of the wallbox, for example `Charging`        |
| `status.totalConsumptionKwh`                                 | Consumed energy as reported by the wallbox          |
| `status.dailyConsumptionKwh`, `status.monthlyConsumptionKwh` | Consumed energy of the current day and month        |
| `status.measurements`                                        | Current and voltage of each phase                   |

The daily consumption is reset every day at 0:00, the monthly consumption on the first day of the month at 0:00 (local time of the ioBroker server).

With the local connection, `status.measurements.total` contains the average current and voltage of the phases, so you can compare the current directly with `settings.maxCurrent`. Phases that the car does not use are ignored for the current. If the wallbox reports its own total, that value is shown instead.

Directly under `chargepoints.<wallbox>` you also find `commands.reboot` to restart the wallbox, and `settings.dimmer` and `settings.downLight` for its lights (cloud only).

## Charging with solar power

The adapter adjusts the charging current to your PV surplus. It starts when there is enough power and pauses when there is too little.

### Setup

1. Open the tab **PV automation** and tick **Enable PV automation**.
2. Under **Grid power state ID in W**, select the data point of your electricity meter that shows the current grid power.
3. Check the sign: leave **Negative grid power means feed-in** ticked if the value is negative while you feed power into the grid.
4. Enter the number of phases your car uses for charging and the smallest and largest current.
5. Optional: select the charge level of your home battery. The car is then only charged when the battery has reached the minimum level.
6. Optional: select a data point with the time of today's sunset.

### When does charging start and stop?

Charging starts at: smallest current × voltage × phases + **Start surplus offset in W**. It pauses at the same value with **Stop surplus offset in W**. With the default values, that means:

| Phases | Start from | Pause at |
| ------ | ---------- | -------- |
| 3      | 4340 W     | 4140 W   |
| 1      | 1580 W     | 1380 W   |

The surplus has to last for 2 minutes before charging starts, and has to be missing for 90 seconds before it pauses. Both times can be changed.

### Good to know

- After each change, the adapter waits for new values from the wallbox. The current therefore follows the sun with a short delay.
- If the meter has not delivered a value for 10 minutes, charging is paused.
- When the car is full or the sun has set during a pause, the wallbox goes to standby and the automation switches itself off. Switch it on again with `automation.pv.enabled`. It is also switched on whenever the adapter starts.
- If you stop charging with `remoteStop`, the automation is switched off as well.

## Charging at fixed times

1. Open the tab **Schedule automation** and tick **Enable schedule automation**.
2. Enter the start time, the charging current and the weekdays.
3. Optional: limit charging with a duration in minutes, an end time or both. If both are set, the earlier one counts. An end time before the start time means the next day.

Charging also ends when the car has been reporting for five minutes that it does not need any more power. You can switch the schedule on and off with `automation.schedule.enabled`, and `automation.schedule.nextRun` shows the next start.

### Changing the schedule in your visualization

Once the schedule automation is enabled in the settings, you can change the schedule with these data points under `automation.schedule.settings`:

| Data point               | Meaning                                                 |
| ------------------------ | ------------------------------------------------------- |
| `startTime`              | Start time, for example `22:30`                         |
| `endTime`                | End time, empty for none                                |
| `durationMinutes`        | Maximum duration in minutes, 0 for none                 |
| `current`                | Charging current, 6 to 32 A                             |
| `monday` up to `sunday`  | Weekdays on which charging starts (`true` or `false`)   |

Changes apply from the next start, a charge that is already running is not affected. The values are kept when the adapter restarts. They are not copied to the settings page: if you change the schedule there and save, the values of the settings page replace the data points.

PV automation and schedule cannot run at the same time. The schedule has priority.

## Problems and solutions

| Problem                                 | Solution                                                                                                                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `info.connection` stays `false` (cloud) | Check email, password and API key. The log shows the reason. After several failed attempts the adapter waits longer before it tries again, so restart the instance after a correction. |
| `info.connection` stays `false` (local) | Check the address in the wallbox and whether port 9220 is blocked by a firewall. In Docker, the port has to be published.                                                              |
| Charging does not start (cloud)         | Enter the RFID card in the settings.                                                                                                                                                   |
| A new current is not accepted           | Only values from 6 to 32 A are allowed.                                                                                                                                                |
| PV automation does nothing              | `automation.pv.decision` shows what the automation is waiting for.                                                                                                                     |
| The wallbox rejects a hexadecimal RFID  | Leave **RFID length** at 0. Otherwise enter the number of bytes, for example 4 for 8 characters.                                                                                       |

## For your own scripts

`decision` and `lastAction` under `automation.pv` and `automation.schedule` contain fixed codes that do not depend on the language. Details such as the current are in `lastActionDetail`.

| `automation.pv.decision`        | Meaning                                       |
| ------------------------------- | --------------------------------------------- |
| `disabled`                      | Automation is switched off                    |
| `missing_grid_power`            | No data point for the grid power selected     |
| `grid_power_invalid`            | Grid power value is missing or too old        |
| `connector_not_ready`           | Wallbox not found or not connected yet        |
| `waiting_vehicle`               | No car connected                              |
| `waiting_surplus`               | Not enough surplus                            |
| `waiting_battery_soc`           | Home battery below the minimum level          |
| `waiting_measurement`           | Waiting for new values from the wallbox       |
| `start_pending`, `stop_pending` | Charging starts or pauses soon                |
| `charging`                      | Charging with surplus                         |
| `between_thresholds`            | Surplus between the start and the pause value |
| `paused`                        | Paused until there is enough surplus          |
| `completion_pending`            | Car is full, standby follows                  |
| `completed`                     | Finished, automation switched off             |
| `error`                         | See the log                                   |

## Changelog
### **WORK IN PROGRESS**

- The schedule can be changed with data points, for example in a visualization

### 2.0.1 (2027-01-01)

- Daily and monthly consumption are reset at midnight, even if the wallbox does not report anything

### 2.0.0 (2026-12-24)

- **Breaking:** Node.js 22, js-controller 6.0.11 and admin 7.6.20 or newer are required
- **Breaking:** `decision` and `lastAction` of the automations contain fixed codes instead of translated texts
- Local control via OCPP 1.6J without the cloud, optionally restricted by charge point ID, password and RFID tag
- PV automation regulates more steadily and pauses charging if the grid power value is missing or outdated
- Scheduled charging can be limited by duration and end time
- More stable connections, checked setting values and far fewer write operations
- Clearer settings page and rewritten README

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
