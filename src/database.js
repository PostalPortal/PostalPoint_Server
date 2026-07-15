/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

import sqlite3 from 'sqlite3';
import {open as sqliteOpen} from 'sqlite';

import {getSetting} from "./settings.js";
import {fileExists, delay} from "./util.js";


var databaseLock = false;

/**
 * Waits for database upgrade to finish, if it's in progress.
 * @returns {undefined}
 */
export async function waitForLockRelease() {
    if (databaseLock === false) {
        return;
    }
    var i = 0;
    // Wait for the schema upgrade to complete, or return after 30 seconds anyway
    while (databaseLock !== false && i < 30 * 10) {
        await delay(100);
        i++;
    }
    if (i > 29 * 10) {
        throw new Error("Database locked");
    }
}

/**
 *
 * @param {boolean|string} lock false if no upgrade in progress, or the Network ID of the client who has the lock
 * @returns {undefined}
 */
export function setDatabaseLock(lock = false) {
    databaseLock = lock;
}

export function getDatabaseLockStatus() {
    return databaseLock;
}

var databasePath = "";

export function getSQLiteDatabasePath() {
    if (databasePath == "") {
        var folder = getSetting("database.folder", "");
        var file = getSetting("database.filename", "");
        if (folder != "" && file != "" && fileExists(folder)) {
            databasePath = `${folder}/${file}`;
        } else {
            databasePath = getSetting("database.path", "./postalpoint.db");
        }
    }
    return databasePath;
}

export async function getDatabaseConnection() {
    const db = await sqliteOpen({
        filename: getSQLiteDatabasePath(),
        driver: sqlite3.cached.Database
    });
    var adapter = new SQLiteAdapter(db);
    return adapter;
}

export default getDatabaseConnection;

/**
 * Local SQLite connection adapter
 */
export class SQLiteAdapter {
    constructor(db) {
        this.isRemote = false;
        this.type = "sqlite";
        this.db = db;
    }

    async query(query, replace = []) {
        if (global.devMode) {
            console.info(query, replace);
        }
        return await this.db.all(query, replace);
    }

    async run(statement, replace = []) {
        if (global.devMode) {
            console.info(statement, replace);
        }
        return await this.db.run(statement, replace);
    }

    async exec(statement) {
        if (global.devMode) {
            console.info(statement);
        }
        return await this.db.exec(statement);
    }

    async exists(table, where, replace = []) {
        const q = await this.db.all("SELECT EXISTS(SELECT 1 FROM " + table + " WHERE " + where + ") as n", replace);
        if (q[0].n > 0) {
            return true;
        }
        return false;
    }

    async close() {

    }

    async tableExists(table) {
        return (await this.db.get(`SELECT count(name) AS cnt FROM sqlite_master WHERE type='table' AND name=?`, table)).cnt > 0;
    }

    /**
     * Get the version code set in the database by setSchemaVersion().
     */
    async getSchemaVersion() {
        var res = await this.db.all(`PRAGMA user_version`);
        return res[0].user_version;
    }

    /**
     * Set the database version, using PRAGMA user_version.  Must be an integer.
     */
    async setSchemaVersion(version) {
        await this.db.exec(`PRAGMA user_version = ${version}`);
    }

}