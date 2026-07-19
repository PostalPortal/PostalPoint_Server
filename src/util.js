/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

import * as path from "node:path";
import * as os from "node:os";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";

/**
 * Run this like `await delay()` to pause an async function for a while.
 * https://stackoverflow.com/a/64654157
 * @param {number} ms
 * @returns {Promise}
 */
export async function delay(ms = 1000) {
    return new Promise(resolve => {
        setTimeout(resolve, ms);
    });
}

/**
 * Generate a UUID.
 * From https://stackoverflow.com/a/2117523
 * @returns {String}
 */
export function uuidv4() {
    return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) {
        var r = Math.random() * 16 | 0, v = c == 'x' ? r : (r & 0x3 | 0x8);
        return v.toString(16);
    });
}

export function shortuuid(length = 16) {
    var result = "";
    const characters = 'acdefhjkmnpqrtuvwxy0123456789';
    const charactersLength = characters.length;
    for (let i = 0; i < length; i++) {
        result += characters.charAt(Math.floor(Math.random() * charactersLength));
    }
    return result;
}

export function fileExists(filename) {
    return fs.existsSync(filename);
}

export function getUserHomeFolderPath(subfolder = "") {
    const homeFolder = os.homedir();
    if (!fileExists(homeFolder)) {
        // Home folder doesn't exist, bail out to something that should definitely exist
        return process.cwd();
    }
    if (subfolder) {
        const fullpath = path.join(homeFolder, subfolder);
        if (fileExists(fullpath)) {
            return fullpath;
        }
        // Home folder exists but subfolder doesn't
        return homeFolder;
    }
    return homeFolder;
}

/**
 *
 * @param {string} filename The path and filename to write to.
 * @param {(string|Buffer|ArrayBuffer|Uint8Array}} data Data to write to the file.
 * @param {(string|null)} encoding=utf8 Text encoding. Set to empty if not passing string data.
 * @param {(string|null)} flag=w+ Filesystem flag.
 * @returns {undefined}
 */
export async function writeFile(filename, data, encoding = "utf8", flag = "w+") {
    var options = {};
    if (encoding) {
        options.encoding = encoding;
    }
    if (flag) {
        options.flag = flag;
    }
    if (data instanceof ArrayBuffer || data instanceof Uint8Array) {
        data = Buffer.from(new Uint8Array(data));
    }
    await fsp.writeFile(filename, data, options);
}

/**
 *
 * @param {string} filename - The path and filename to read from.
 * @param {string} encoding=utf8 - File encoding. Set to null or empty string when reading binary data.
 * @param {string} flag=r+ - Filesystem flag.
 * @returns {Promise<(string|Buffer)>}
 */
export async function readFile(filename, encoding = "utf8", flag = "r+") {
    const filePath = path.resolve(filename);
    var options = {};
    if (encoding) {
        options.encoding = encoding;
    }
    if (flag) {
        options.flag = flag;
    }
    return await fsp.readFile(filename, options);
}

export async function postURL(url, data, responseType = "text", headers = {"Content-Type": "application/json"}, method = "POST", continueOnBadStatusCode = false, timeoutSeconds = 15) {
    var settings = {
        method: method,
        headers: headers,
        signal: AbortSignal.timeout(timeoutSeconds * 1000) // Set request/response total time limit
    };
    if (method != "GET") {
        // GET requests can't have a body
        if (typeof headers["Content-Type"] == "string" && headers["Content-Type"] == "application/x-www-form-urlencoded") {
            settings.body = new URLSearchParams(data).toString();
        } else {
            settings.body = JSON.stringify(data);
        }
    }

    try {
        var response = await fetch(url, settings);
    } catch (ex) {
        logServerHostError(url);
        throw ex;
    }

    if (response.status >= 500) {
        console.error("Bad status code " + response.status);
        logServerHostError(url);
        if (!continueOnBadStatusCode) {
            throw new Error("Invalid status code " + response.status);
        }
    }
    if (response.status == 404) {
        throw new Error("404 Not found");
    }
    if (response.status > 299 || response.status < 200) {
        console.error("Bad status code " + response.status);
        if (!continueOnBadStatusCode) {
            throw new Error("Invalid status code " + response.status);
        }
    }

    logServerHostSuccess(url);

    switch (responseType.toLowerCase()) {
        case "blob":
            return await response.blob();
        case "json":
            return await response.json();
        case "buffer":
            return await response.arrayBuffer();
        case "text":
        default:
            return await response.text();
    }
    ;
}

/**
 * Fetch a URL.
 * @param {string} url
 * @param {string} responseType "text", "blob", "json"
 * @param {number} timeout Request timeout in seconds.
 * @returns see responseType
 */
export async function fetchURL(url, responseType = "text", timeout = 15) {
    try {
        var response = await fetchWithTimeout(url, timeout * 1000);
    } catch (ex) {
        logServerHostError(url);
        throw ex;
    }
    if (response.status >= 500) {
        logServerHostError(url);
        throw new Error("Invalid status code " + response.status);
    }
    if (response.status == 404) {
        throw new Error("404 Not found");
    }
    if (response.status != 200) {
        throw new Error("Invalid status code " + response.status);
    }

    logServerHostSuccess(url);

    switch (responseType.toLowerCase()) {
        case "blob":
            return await response.blob();
        case "json":
            return await response.json();
        case "buffer":
            return await response.arrayBuffer();
        case "text":
        default:
            return await response.text();
    }
    ;
}

async function fetchWithTimeout(resource, options = {}) {
    const {timeout = 15000} = options;

    const controller = new AbortController();
    const id = setTimeout(() => {
        controller.abort();
        logServerHostError(resource);
    }, timeout);

    const response = await fetch(resource, {
        ...options,
        signal: controller.signal
    });
    clearTimeout(id);

    return response;
}


/**
 * Split a string with a RegExp separator an optionally limited number of times.
 * https://stackoverflow.com/a/64296576
 * @param {string} input
 * @param {RegExp} separator
 * @param {number} [limit] - If not included, splits the maximum times
 * @returns {string[]}
 */
export function stringSplit(input, separator, limit) {
    // Ensure the separator is global
    separator = new RegExp(separator, 'g');
    // Allow the limit argument to be excluded
    limit = limit ?? -1;

    const output = [];
    let finalIndex = 0;

    while (limit--) {
        const lastIndex = separator.lastIndex;
        const search = separator.exec(input);
        if (search === null) {
            break;
        }
        finalIndex = separator.lastIndex;
        output.push(input.slice(lastIndex, search.index));
    }

    output.push(input.slice(finalIndex));

    return output;
}

/**
 * Parse a string date and return UNIX timestamp (in seconds).
 * @param {string} str
 * @returns {number}
 */
export function strtotime(str) {
    return Math.round(Date.parse(str) / 1000);
}

/**
 * Take a UNIX timestamp (seconds since Jan 1 1970) and format it.
 * (Mostly) compatible with PHP's date() function.
 * @param {String} format date format string, see https://www.php.net/manual/en/function.date.php
 * @param {number|Date} timestamp UNIX timestamp or JS Date object
 * @return {String}
 */
export function formatTimestamp(format, timestamp) {
    if (typeof timestamp == "undefined") {
        timestamp = time();
    }
    var date;
    if (timestamp instanceof Date) {
        date = timestamp;
    } else if (typeof timestamp?.getMonth === 'function') {
        date = timestamp;
    } else if (!isNaN(timestamp)) {
        date = new Date(timestamp * 1000);
    } else {
        date = new Date();
    }

    var out = "";

    var months = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
    var days = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
    for (var i = 0; i < format.length; i++) {
        var c = format.charAt(i);
        // Handle backslash-escaped characters
        if (c == "\\" && i < format.length - 1) {
            out += format.charAt(i + 1);
            i++;
            continue;
        }
        switch (c) {
            case "d":
                var d = date.getDate();
                if (d < 10) {
                    out += "0";
                }
                out += d;
                break;
            case "D":
                out += days[date.getDay()].substring(0, 3);
                break;
            case "j":
                out += date.getDate();
                break;
            case "l":
                out += days[date.getDay()];
                break;
            case "N":
                // TODO
                break;
            case "S":
                // TODO
                break;
            case "w":
                out += date.getDay();
                break;
            case "z":
                // TODO
                break;
            case "W":
                // TODO
                break;
            case "F":
                out += months[date.getMonth()];
                break;
            case "m":
                var m = date.getMonth() + 1;
                if (m < 10) {
                    out += "0";
                }
                out += m;
                break;
            case "M":
                out += months[date.getMonth()].substring(0, 3);
                break;
            case "n":
                out += date.getMonth() + 1;
                break;
            case "t":
                // TODO
                break;
            case "L":
                // TODO
                break;
            case "o":
                // TODO
                break;
            case "Y":
                out += date.getFullYear();
                break;
            case "y":
                var y = (date.getFullYear() + "");
                out += y.substring(y.length - 2);
                break;
            case "a":
                if (date.getHours() < 12) {
                    out += "am";
                } else {
                    out += "pm";
                }
                break;
            case "A":
                if (date.getHours() < 12) {
                    out += "AM";
                } else {
                    out += "PM";
                }
                break;
            case "B":
                // TODO
                break;
            case "g":
                var h = date.getHours() % 12;
                if (h == 0) {
                    h = 12;
                }
                out += h;
                break;
            case "G":
                out += date.getHours();
                break;
            case "h":
                var h = date.getHours() % 12;
                if (h == 0) {
                    h = 12;
                }
                if (h < 10) {
                    out += "0";
                }
                out += h;
                break;
            case "H":
                var h = date.getHours();
                if (h < 10) {
                    out += "0";
                }
                out += h;
                break;
            case "i":
                var ii = date.getMinutes();
                if (ii < 10) {
                    out += "0";
                }
                out += ii;
                break;
            case "s":
                var s = date.getSeconds();
                if (s < 10) {
                    out += "0";
                }
                out += s;
                break;
            case "u":
                out += date.getMilliseconds() * 1000;
                break;
            case "v":
                out += date.getMilliseconds();
                break;
            case "e":
                // TODO
                break;
            case "I":
                // TODO
                break;
            case "O":
                var off = date.getTimezoneOffset();
                var m = off % 60;
                var h = (off - m) / 60;
                if (off >= 0) {
                    out += "+";
                } else {
                    out += "-";
                }
                if (h < 10) {
                    out += "0";
                }
                out += h;
                if (m < 10) {
                    out += "0";
                }
                out += m;
                break;
            case "P":
                var off = date.getTimezoneOffset();
                var m = off % 60;
                var h = (off - m) / 60;
                if (off >= 0) {
                    out += "+";
                } else {
                    out += "-";
                }
                if (h < 10) {
                    out += "0";
                }
                out += h;
                out += ":";
                if (m < 10) {
                    out += "0";
                }
                out += m;
                break;
            case "T":
                // TODO
                break;
            case "Z":
                out += date.getTimezoneOffset() * 60;
                break;
            case "c":
                out += formatTimestamp("Y-m-d\\TH:i:sP", timestamp);
                break;
            case "r":
                out += formatTimestamp("D, j M Y G:i:s O", timestamp);
                break;
            case "U":
                out += Math.round(timestamp);
                break;
            default:
                out += c;
        }
    }

    return out;
}

/**
 * Convert a time duration in seconds to a human-friendly string.
 * @param {Number} ts
 * @param {Boolean} includeSeconds
 * @returns {String}
 */
export function durationToString(ts, includeSeconds = true) {
    if (ts == 0) {
        return "0:00" + (includeSeconds ? ":00" : "");
    }
    var secondTime = ts;
    var minuteTime = Math.floor(ts / 60);
    var hourTime = Math.floor(minuteTime / 60);
    var dayCount = Math.floor(hourTime / 24);

    secondTime %= 60;
    minuteTime %= 60;
    hourTime %= 24;

    return `${dayCount > 0 ? dayCount + " days " : ""}${hourTime}:${minuteTime.toString().padStart(2, "0")}` + (includeSeconds ? `:${secondTime.toString().padStart(2, "0")}` : "");
}

export function timestampToDateTimeString(timestamp) {
    return timestampToDateString(timestamp) + " " + timestampToTimeString(timestamp);
}

export function timestampToDateString(timestamp) {
    var date = new Date(timestamp * 1000);

    return date.toLocaleDateString();
}

export function timestampToTimeString(timestamp) {
    var date = new Date(timestamp * 1000);

    var pm = date.getHours() >= 12;
    var hours = date.getHours() > 12 ? date.getHours() - 12 : date.getHours();
    hours = (hours == 0 ? 12 : hours);
    var minutes = date.getMinutes();
    var time = hours + ":" + (minutes < 10 ? "0" + minutes : minutes) + " " + (pm ? "PM" : "AM");

    return time;
}

/**
 * Get the current UNIX timestamp in seconds.
 * @returns {Number}
 */
export function time() {
    return Math.round(Date.now() / 1000);
}

/**
 * Get the number of seconds between now and the given timestamp.
 * @param {Number|Date} compareto
 * @returns {Number}
 */
export function timeDiff(compareto) {
    if (compareto instanceof Date) {
        compareto = Math.floor(compareto.getTime() / 1000);
    }
    return time() - compareto;
}

export function chunkString(str, chunksize) {
    return [].concat.apply([],
            str.split('').map(function (x, i) {
        return i % chunksize ? [] : str.slice(i, i + chunksize)
    }, str)
            );
}

/**
 * Test if two objects are equal.
 * Credit: Ebrahim Byagowi on StackOverflow: https://stackoverflow.com/a/16788517
 * @param {type} x
 * @param {type} y
 * @returns {Boolean}
 */
export function objectEquals(x, y) {
    if (x === null || x === undefined || y === null || y === undefined) {
        return x === y;
    }
    // after this just checking type of one would be enough
    if (x.constructor !== y.constructor) {
        return false;
    }
    // if they are functions, they should exactly refer to same one (because of closures)
    if (x instanceof Function) {
        return x === y;
    }
    // if they are regexps, they should exactly refer to same one (it is hard to better equality check on current ES)
    if (x instanceof RegExp) {
        return x === y;
    }
    if (x === y || x.valueOf() === y.valueOf()) {
        return true;
    }
    if (Array.isArray(x) && x.length !== y.length) {
        return false;
    }

    // if they are dates, they must had equal valueOf
    if (x instanceof Date) {
        return false;
    }

    // if they are strictly equal, they both need to be object at least
    if (!(x instanceof Object)) {
        return false;
    }
    if (!(y instanceof Object)) {
        return false;
    }

    // recursive object equality check
    var p = Object.keys(x);
    return Object.keys(y).every(function (i) {
        return p.indexOf(i) !== -1;
    }) &&
            p.every(function (i) {
                return objectEquals(x[i], y[i]);
            });
}