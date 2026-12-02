# releases/2.4-arcgis

**Frozen 23 November 2026.** This is the ArcGIS-upload build, kept as the
fall-back for any unit. Nothing in this folder is ever edited — to change the
firmware, work in `firmware/ecosync_field/` and freeze a new release folder.

## What this is

| | |
|---|---|
| Build string | `20261120-d ignore stuck-pad release` |
| Source | `ecosync_field.ino` (275,551 bytes, sha256 `536d7cec…`) |
| Binary | `ecosync_field.ino.bin` (1,402,544 bytes, sha256 `96429892…`) |
| Board | `esp32:esp32:esp32thing_plus_c` |
| Upload target | ArcGIS feature services (`services2.arcgis.com/2qaBxVgMaOYvQXaU/…`) |

The binary was verified against the source before freezing: the string
`20261120-d ignore stuck-pad release` appears in the `.bin`, and no other build
string does. They are the same build.

## Naming — read this before comparing against the sync spec

`claude/ecosync_unit_sync_spec.md` says to freeze
`MSA_Weed_Tracker_prod_20260827.ino`. **That file does not exist.** The archive
stops at `MSA_Weed_Tracker_prod_20260826.ino` (August 2026), and the sketch was
renamed to `firmware/ecosync_field/ecosync_field.ino` well before November. The
August files are history, not what any unit runs.

There is also no version `2.4` inside the firmware. It has always used
date-stamped build strings (`FIRMWARE_BUILD`). `2.4-arcgis` is a label applied
to this folder by the sync spec, not something the code reports. If the platform
is going to key off a semantic version, the firmware has to start sending one —
see the open questions in the handover note.

## What was on each unit when this was frozen

| Unit | Holder | Running |
|---|---|---|
| 003 | Jayme, Kimba | this build (`-d`), flashed 22 Nov |
| 002 | EP LB trial | **an earlier build** — handed over 19 Nov, before `-d`. Not verified. |
| 001 | Calvin | **not verified** |

002 and 001 were not checked when this folder was made. If the point of the
freeze is "the exact thing the field units run", then for 002 that is not this
binary. Read `Firmware build:` from the boot block or the dashboard on each unit
and record it here.

## Restoring a unit to this build

Everything needed is in this folder. From a machine with arduino-cli:

```
arduino-cli upload --fqbn esp32:esp32:esp32thing_plus_c --port COM3 --input-dir .
```

`flash_args` records the offsets, and `boot_app0.bin`, the bootloader and the
partition table are all here, so this does not depend on anything being left in
`firmware/ecosync_field/build/`.

## What is in this build

The November work, in order: offline basemap from SD card tiles, tile bounds and
the tappable coverage line, the map layer-order fix, the dashboard `LOG POINT`
button, the stuck-trigger warning, refused presses shown on screen, the trigger
hold default measured and set to 80 ms, and the upper bound that stops a stuck
pad's release logging a point.

Known open hardware fault at freeze time: 003's trigger line is intermittent at
the GPIO 14 joint and was due to be resoldered. That is hardware, not this
build — but it means any trigger oddity seen on 003 should be checked against
the solder joint before it is blamed on firmware.
