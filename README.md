# PostalPoint Server

This is a simple, lightweight database API server for PostalPoint Retail, using the same protocol
as the embedded server built-in to PostalPoint.

When normally using PostalPoint in a multi-system environment, one computer must be designated as
the "Host PC" and all other systems connect to its embedded web/API server. This has the drawback
of needing the Host PC to always be on and running PostalPoint.

This server fills the role of the Host PC in a headless server environment.

## Database backups

The server snapshots its database into `[backup] folder` every `interval` hours using
`VACUUM INTO`, writing each snapshot under a temporary name and renaming it into place.
A snapshot identical to the previous one is discarded, and the newest `keep` snapshots
are retained.

## Embedded appliance: SD card backup

On the ODROID M1S appliance, `postalpoint-server-embedded` also copies the newest
snapshot to the microSD card every hour, so the database can be recovered by pulling the
card and reading it on any Windows or Mac computer.

* The card is found through `/dev/ppbackupsd`, created by
  `/etc/udev/rules.d/71-postalpoint-sd-backup.rules` for the SD-type MMC device. On the
  M1S, `/dev/mmcblk0` is the onboard eMMC; the SD slot is `/dev/mmcblk1`.
* A blank card is formatted exFAT (label `POSTALPOINT`) automatically. A card that already
  holds data is never wiped; the service raises an alert instead. To reuse such a card:
  `SBS_CONFIRM=yes postalpoint-sd-backup --force-format`.
* Copies identical to one already on the card are skipped. When the card is low on space
  the oldest copies are pruned; the newest copy is never pruned.
* The card is mounted only while copying, inside the unit's private mount namespace, so it
  is not reachable from the rest of the system between runs.
* A `READ-ME-FIRST-restore-instructions.txt` at the card root tells whoever pulls the card
  which file to take and how to check it.
* Card health is read with [sdmon](https://github.com/Ognian/sdmon), bundled in the package.
* Problems are sent to the server (`postalpoint-cli alert`), which logs them and reports
  them to Sentry. The front panel shows `/!\ Backup card` while the last run reported a
  problem or no run has completed for three hours.

Configuration: `/etc/postalpoint-server-embedded/sd-backup.json`.

```sh
postalpoint-sd-backup --status            # read-only inventory of the card
postalpoint-sd-backup --dry-run --verbose # what the next run would do
systemctl start postalpoint-sd-backup     # run now
journalctl -u postalpoint-sd-backup -n 50
udevadm info -q symlink -n /dev/mmcblk1   # should list ppbackupsd
```
