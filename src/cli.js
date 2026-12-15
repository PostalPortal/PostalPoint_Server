/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

import {getSetting, setSetting, loadSettingsFromFile, saveSettingsToFile} from "./settings.js";
import {delay} from "./util.js";
import net from "node:net";
import readline from "node:readline";

await loadSettingsFromFile();

var serverUnixSocket = getSetting("server.socket", "/tmp/postalpoint-server.socket");

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout
});

const client = new net.Socket();


async function connectClient() {
    return new Promise((resolve, reject) => {
        try {
            client.connect(serverUnixSocket, () => {
                console.log('Connected to server');
                resolve();
            });
        } catch (ex) {
            console.error(ex);
            reject(ex);
        }
    });
}

client.on('error', (ex) => {
    console.error("\n\nCan't connect to server: " + ex.message + "\n");
    shutdown(5);
});

client.on('data', (data) => {
    const response = JSON.parse(data.toString());
    if (response.status && response.status == "ERROR") {
        if (response.message) {
            console.error("Error from server: " + response.message);
        } else {
            console.error("Error from server: " + JSON.stringify(response));
        }
        shutdown(2);
        return;
    }
    switch (response.responseTo) {
        case "getpairingrequest":
            if (response.info == null) {
                return;
            }
            console.log("Got pairing request: Pairing code \"" + response.info.code + "\", Network ID: \"" + response.info.networkid + "\"");
            pairModeLoopActive = false;
            rl.question("Approve (Y) or Deny (N) (Y/N/A/D)?", (answer) => {
                switch (answer.toUpperCase().substring(0, 1)) {
                    case "Y":
                    case "A":
                        approveDenyPairing(response.info.code, true);
                        break;
                    case "N":
                    case "D":
                        approveDenyPairing(response.info.code, false);
                        break;
                    default:
                        console.log("Unrecognized input value.");
                        shutdown(1);
                }
            });
            break;
        case "approvedenypairing":
            console.log(response.message);
            shutdown();
            break;
        case "alert":
            console.log(response.message);
            shutdown();
            break;
        default:
            console.error("Got unknown message from server: " + JSON.stringify(response));
            shutdown(2);
            break;
    }
});

client.on('end', () => {
    console.log('Disconnected from server');
    shutdown(0);
});

async function shutdown(exitCode = 0) {
    await client.end();
    setTimeout(() => {
        process.exit(exitCode);
    }, 200);
}

process.on('SIGTERM', () => {
    shutdown();
});

process.on('SIGINT', () => {
    shutdown();
});

function approveDenyPairing(code, approved = false) {
    client.write(JSON.stringify({
        cmd: "approvedenypairing",
        approved: approved,
        code: code
    }));
}

/**
 * Report a problem to the server, which logs it and forwards it to Sentry.
 * Used by system services such as the embedded SD card backup.
 *   postalpoint-cli alert <severity> <message> [detail] [--source=NAME] [--key=KEY]
 */
async function sendAlert(args) {
    const opts = {source: "system", key: ""};
    const positional = [];
    for (const a of args) {
        const m = /^--(source|key)=(.*)$/.exec(a);
        if (m) {
            opts[m[1]] = m[2];
        } else {
            positional.push(a);
        }
    }
    const [severity, message, detail = ""] = positional;
    if (!severity || !message) {
        console.log(`Usage: ${process.argv[1]} alert <critical|warning|info> <message> [detail] [--source=NAME] [--key=KEY]\n`);
        shutdown(4);
        return;
    }
    await connectClient();
    client.write(JSON.stringify({
        cmd: "alert",
        severity: severity,
        message: message,
        detail: detail,
        source: opts.source,
        key: opts.key
    }));
}

var pairModeLoopActive = true;

async function pairMode() {
    await connectClient();
    console.log("Waiting for incoming pairing requests...");

    while (pairModeLoopActive) {
        const message = {cmd: "getpairingrequest"};
        client.write(JSON.stringify(message));
        await delay(1000);
    }
}

console.log("");
console.log("-= PostalPoint Server CLI =-");
console.log("");

switch (process.argv[2]) {
    case "pair":
        pairMode();
        break;
    case "alert":
        sendAlert(process.argv.slice(3));
        break;
    default:
        console.log(`Usage: ${process.argv[1]} [pair|alert]\n`);
        console.log(`Note: You probably need to run this as root (sudo ${process.argv[1]}) for it to work.\n\n`);
        shutdown(4);
        break;
}
