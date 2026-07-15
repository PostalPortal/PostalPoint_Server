/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

import * as TOML from 'toml-patch';
import {time, readFile, writeFile} from "./util.js";
import {existsSync} from "fs";

var settings = {};

var settingsPath = "";
const SETTINGS_FILE_LOCATIONS = [
    "/etc/postalpoint-server/config.toml",
    `${process.cwd()}/config.toml`,
    `${import.meta.dirname}/config.toml`
];

function getSettingsFilePath() {
    if (settingsPath == "") {
        console.info("Searching for config file:");
        for (var i = 0; i < SETTINGS_FILE_LOCATIONS.length; i++) {
            console.info(`  at ${SETTINGS_FILE_LOCATIONS[i]}`);
            if (existsSync(SETTINGS_FILE_LOCATIONS[i])) {
                console.info(`Config found at ${SETTINGS_FILE_LOCATIONS[i]}`);
                settingsPath = SETTINGS_FILE_LOCATIONS[i];
                break;
            }
        }
    }
    return settingsPath;
}

export async function loadSettingsFromFile() {
    var p = getSettingsFilePath();
    if (p == "") {
        console.warn("Unable to load configuration: no config.toml file could be found! Using defaults.");
        return settings;
    }
    settings = TOML.parse(await readFile(p, "utf8"));
    return settings;
}

export async function saveSettingsToFile() {
    var p = getSettingsFilePath();
    if (p == "") {
        console.warn("Unable to save configuration to disk: no config.toml file could be found!");
        return;
    }
    var diskSettingsFile = await readFile(p, "utf8");
    await writeFile(getSettingsFilePath(), TOML.patch(diskSettingsFile, settings), "utf8");
}

export function getSetting(name, defaultValue) {
    var n = name.split(".");
    var val = defaultValue;
    if (n.length == 1) {
        val = settings[n[0]] ?? defaultValue;
    } else if (n.length == 2) {
        val = settings[n[0]][n[1]] ?? defaultValue;
    }
    if (typeof defaultValue != "undefined" && typeof val == "undefined") {
        return defaultValue;
    }
    return val;
}

export function setSetting(name, value) {
    var n = name.split(".");
    if (n.length == 1) {
        settings[n[0]] = value;
    } else if (n.length == 2) {
        settings[n[0]][n[1]] = value;
    }
}