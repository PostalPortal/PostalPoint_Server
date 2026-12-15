/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

/*
 * Periodic snapshots of the SQLite database into [backup].folder.
 *
 * Snapshots are taken with VACUUM INTO, which produces a consistent,
 * self-contained copy without stopping the server. Each snapshot is written
 * under a hidden ".tmp" name and renamed into place, so anything watching the
 * folder (the embedded SD card backup service, rsync, ...) never sees a
 * partial file.
 *
 * A snapshot identical to the newest existing one is discarded, so the folder
 * only grows when the data actually changes.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import * as crypto from "node:crypto";
import * as Sentry from "@sentry/node";

import {getSetting} from "./settings.js";
import {getDatabaseConnection, getSQLiteDatabasePath, waitForLockRelease} from "./database.js";

const FIRST_BACKUP_DELAY_MS = 5 * 60 * 1000;

var backupFolder = null;
var backupRunning = false;

function pad(n) {
    return String(n).padStart(2, "0");
}

/**
 * UTC timestamp that sorts as text and is legal on FAT/exFAT/NTFS: 2026-12-14_080502Z
 */
function stamp(d = new Date()) {
    return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}_`
            + `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}Z`;
}

function snapshotBaseName() {
    const db = path.basename(getSQLiteDatabasePath());
    return db.replace(/\.[^.]*$/, "") || "postalpoint";
}

function snapshotPattern(base) {
    const esc = base.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    return new RegExp(`^${esc}_\\d{4}-\\d{2}-\\d{2}_\\d{6}Z\\.db$`);
}

function hashFile(file) {
    const h = crypto.createHash("sha256");
    const fd = fs.openSync(file, "r");
    const buf = Buffer.allocUnsafe(1024 * 1024);
    try {
        let n;
        while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
            h.update(buf.subarray(0, n));
        }
    } finally {
        fs.closeSync(fd);
    }
    return h.digest("hex");
}

/**
 * Resolve and create the backup folder. Falls back to ./backups (relative to
 * the working directory, like database.path) when the configured folder
 * cannot be created, e.g. /srv/postalpoint on a generic Linux install.
 */
function resolveBackupFolder() {
    if (backupFolder !== null) {
        return backupFolder;
    }
    const candidates = [getSetting("backup.folder", ""), path.join(process.cwd(), "backups")].filter((f) => f);
    for (const folder of candidates) {
        try {
            fs.mkdirSync(folder, {recursive: true});
            fs.accessSync(folder, fs.constants.W_OK);
            backupFolder = folder;
            console.log(`Database backups will be written to ${folder}`);
            return folder;
        } catch (ex) {
            console.warn(`Backup folder ${folder} is not usable: ${ex.message}`);
        }
    }
    backupFolder = "";
    return backupFolder;
}

/**
 * List existing snapshots, oldest first.
 */
function listSnapshots(folder, base) {
    const re = snapshotPattern(base);
    return fs.readdirSync(folder)
            .filter((f) => re.test(f))
            .sort()
            .map((f) => path.join(folder, f));
}

/**
 * Take one snapshot now.
 * @returns {Promise<string|null>} path of the new snapshot, or null if skipped
 */
export async function backupDatabase() {
    if (backupRunning) {
        return null;
    }
    const folder = resolveBackupFolder();
    if (folder === "") {
        return null;
    }
    backupRunning = true;
    const base = snapshotBaseName();
    const name = `${base}_${stamp()}.db`;
    const tmp = path.join(folder, `.${name}.tmp`);
    const dest = path.join(folder, name);
    try {
        // Don't snapshot halfway through a client-driven schema upgrade.
        await waitForLockRelease();

        try {
            fs.rmSync(tmp, {force: true});
        } catch (ex) {
        }

        const db = await getDatabaseConnection();
        await db.run("VACUUM INTO ?", [tmp]);

        const fd = fs.openSync(tmp, "r");
        fs.fsyncSync(fd);
        fs.closeSync(fd);

        const existing = listSnapshots(folder, base);
        const newest = existing[existing.length - 1];
        if (newest && hashFile(newest) === hashFile(tmp)) {
            fs.rmSync(tmp, {force: true});
            console.log(`Database unchanged since ${path.basename(newest)}; no new backup needed`);
            return null;
        }

        fs.renameSync(tmp, dest);
        console.log(`Database backed up to ${dest}`);
        pruneSnapshots(folder, base);
        return dest;
    } catch (ex) {
        console.error("Database backup failed:", ex.message);
        Sentry.captureException(ex);
        try {
            fs.rmSync(tmp, {force: true});
        } catch (e) {
        }
        return null;
    } finally {
        backupRunning = false;
    }
}

/**
 * Keep the newest [backup].keep snapshots. 0 keeps everything.
 */
function pruneSnapshots(folder, base) {
    const keep = parseInt(getSetting("backup.keep", 30));
    if (!(keep > 0)) {
        return;
    }
    const all = listSnapshots(folder, base);
    for (const old of all.slice(0, Math.max(0, all.length - keep))) {
        try {
            fs.rmSync(old);
            console.log(`Removed old backup ${path.basename(old)}`);
        } catch (ex) {
            console.warn(`Could not remove old backup ${old}: ${ex.message}`);
        }
    }
}

/**
 * Start periodic backups every [backup].interval hours (0 disables).
 * The first backup runs a few minutes after startup.
 */
export function startBackupSchedule() {
    const hours = parseFloat(getSetting("backup.interval", 8));
    if (!(hours > 0)) {
        console.log("Automatic database backups are disabled ([backup] interval = 0)");
        return;
    }
    if (resolveBackupFolder() === "") {
        console.warn("Automatic database backups are disabled: no writable backup folder");
        return;
    }
    console.log(`Automatic database backups every ${hours} hour(s)`);
    setTimeout(backupDatabase, FIRST_BACKUP_DELAY_MS).unref();
    setInterval(backupDatabase, hours * 3600 * 1000).unref();
}
