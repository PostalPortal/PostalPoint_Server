
import {SERVER_IS_EMBEDDED, getSetting} from "./settings.js";
import {writeFile, formatTimestamp} from "./util.js";

import {networkInterfaces, uptime} from "node:os";
import fs from 'node:fs';
import tty from 'node:tty';


/**
 * Set lines of text on the display. Max 16 chars per line.
 * @param {string} textLines "line1\nline2", etc
 * @param {number} progressPercentage number from 0-100 for how full the progress bar should be.
 */
export async function setDisplay(textLines, progressPercentage = 0, logToConsole = true) {
    if (!SERVER_IS_EMBEDDED) {
        return;
    }
    progressPercentage = Math.round(progressPercentage).toString().padStart(3, " ");
    var msg = `PMSG:${progressPercentage}:${textLines}`;
    if (logToConsole) {
        console.log("Sending to display:", msg);
    }
    try {
        await writeFile(getSetting("embedded.ioboard_tty", "/dev/ttyFRONTIOBOARD"), msg);
    } catch (ex) {
        console.error(ex);
}
}

export async function sendHeartbeat() {
    if (!SERVER_IS_EMBEDDED) {
        return;
    }
    try {
        await writeFile(getSetting("embedded.ioboard_tty", "/dev/ttyFRONTIOBOARD"), `HEART`);
    } catch (ex) {
        console.error(ex);
    }
}

const BACKUP_CARD_WARNING = "/!\\ Backup card";
const BACKUP_STATUS_STALE_MS = 3 * 3600 * 1000;
var backupCardStatus = {checked: 0, warning: false};

/**
 * Whether the SD card backup service reports a problem, or hasn't reported in
 * long enough that its hourly timer has evidently stopped. Read from the status
 * file the service writes after every run; cached for 30 seconds.
 * @returns {boolean}
 */
function backupCardNeedsAttention() {
    const file = getSetting("embedded.sd_backup_status", "/var/lib/postalpoint-sd-backup/status.json");
    if (!file) {
        return false;
    }
    const now = Date.now();
    if (now - backupCardStatus.checked < 30 * 1000) {
        return backupCardStatus.warning;
    }
    backupCardStatus.checked = now;
    try {
        const status = JSON.parse(fs.readFileSync(file, "utf8"));
        const updated = Date.parse(status.updated);
        backupCardStatus.warning = status.ok === false || !(now - updated < BACKUP_STATUS_STALE_MS);
    } catch (ex) {
        // No status file yet is normal right after first boot; only worry once
        // the hourly service has had time to run.
        backupCardStatus.warning = ex.code === "ENOENT" ? uptime() * 1000 > BACKUP_STATUS_STALE_MS : true;
    }
    return backupCardStatus.warning;
}

/**
 * Sends an idle status display message to the IO.
 * @returns {undefined}
 */
export function setIdleDisplay() {
    if (!SERVER_IS_EMBEDDED) {
        return;
    }
    const backupWarning = backupCardNeedsAttention();
    var nets = networkInterfaces();
    var ips = [];
    for (var key in nets) {
        for (var i = 0; i < nets[key].length; i++) {
            let n = nets[key][i];
            if (n.internal) {
                continue;
            }
            if (n.family != "IPv4") {
                continue;
            }
            ips.push(n.address);
        }
    }
    // The warning takes the place of a blank spacer line, so no screen grows.
    const spacer = backupWarning ? BACKUP_CARD_WARNING : "";
    if (ips.length == 0) {
        setDisplay(`No Network\nDetected\n${spacer}\nCheck Ethernet\ncable and\nrouter.`, 0, false);
    } else if (ips.length == 1) {
        setDisplay(`System Online\n${spacer}\nIP Address:\n${ips[0]}\n\n${formatTimestamp("M d H:i:s")}`, 0, false);
    } else if (ips.length > 1) {
        setDisplay(`System Online\nIP Addresses:\n${ips[0]}\n${ips[1]}\n${spacer}\n${formatTimestamp("M d H:i:s")}`, 0, false);
    }
}

/**
 * Returns a promise that resolves when the hardware button is pressed, or throws/rejects if there's a timeout.
 * @param {number} timeout=60 - seconds to wait
 * @param {string} token="BTN1" - look for this code from the IO board
 * @param {function} checkExternalApprovalFunction=null If not null, is polled, and if it returns a boolean, waitForButtonPress resolves with it.
 */
export async function waitForButtonPress(timeout = 60, token = 'BTN1', checkExternalApprovalFunction = null) {
    if (!SERVER_IS_EMBEDDED && typeof checkExternalApprovalFunction != "function") {
        const e = new Error("Not running on an embedded server system; hardware pairing button not available.");
        e.code = 'ENOIOBOARD';
        throw e;
    }

    var fd;
    const path = getSetting("embedded.ioboard_tty", "/dev/ttyFRONTIOBOARD");
    if (SERVER_IS_EMBEDDED) {
        try {
            fd = fs.openSync(
                    path,
                    fs.constants.O_RDWR | fs.constants.O_NOCTTY | fs.constants.O_NONBLOCK
                    );
        } catch (err) {
            const e = new Error(`IO board port ${path} unavailable: ${err.code || err.message}`);
            e.code = 'ENOIOBOARD';
            throw e;
        }
    }

    return new Promise((resolve, reject) => {
        let stream = null;
        let timer = null;
        let externalInterval = null;
        let settled = false;
        let buf = '';

        const finish = (err, value) => {
            if (settled) {
                return;
            }
            settled = true;
            clearTimeout(timer);
            clearInterval(externalInterval);
            if (stream) {
                stream.removeAllListeners();
                stream.destroy();       // closes fd
            } else {
                try {
                    fs.closeSync(fd);
                } catch { /* ignore */
                }
            }
            if (err) {
                reject(err);
            } else {
                resolve(value);
            }
        };

        if (SERVER_IS_EMBEDDED) {
            try {
                stream = new tty.ReadStream(fd);

                stream.on('data', (chunk) => {
                    buf += chunk.toString('latin1');
                    if (buf.includes(token)) {
                        finish(null, true);
                        return;
                    }
                    // bound the buffer, keeping enough tail to match across chunks
                    if (buf.length > 256) {
                        buf = buf.slice(-(token.length * 2));
                    }
                });

                stream.on('error', (err) => {
                    const e = new Error(`IO board read error: ${err.message}`);
                    e.code = 'EIOBOARD';
                    finish(e);
                });

                stream.on('close', () => {
                    const e = new Error('IO board port closed unexpectedly');
                    e.code = 'EIOBOARD';
                    finish(e);
                });
            } catch (err) {
                const e = new Error(`IO board port ${path} is not a tty: ${err.message}`);
                e.code = 'ENOIOBOARD';
                finish(e);
                return;
            }
        }

        timer = setTimeout(() => {
            const e = new Error('timeout');
            e.code = 'ETIMEDOUT';
            finish(e);
        }, timeout * 1000);

        externalInterval = setInterval(() => {
            if (typeof checkExternalApprovalFunction == "function") {
                let resp = checkExternalApprovalFunction();
                if (resp === true || resp === false) {
                    finish(null, resp);
                }
            }
        }, 500);
    });
}
