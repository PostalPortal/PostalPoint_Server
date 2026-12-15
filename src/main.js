/*
 Copyright 2024-2026 PostalPortal LLC. All rights reserved.
 */

global.appVersionCode = "000001";

console.log(`Starting PostalPoint Server version ${global.appVersionCode}`);

const POSTALPOINT_DEFAULT_PORT = 7678; // POST on phone keypad

import {getDatabaseConnection, getDatabaseLockStatus, setDatabaseLock, waitForLockRelease} from "./database.js";
import {shortuuid, readFile} from "./util.js";
import {getSetting, setSetting, loadSettingsFromFile, saveSettingsToFile} from "./settings.js";
import {getPage} from "./pages.js";
import {setDisplay, sendHeartbeat, waitForButtonPress, setIdleDisplay} from "./hardware.js";
import {startBackupSchedule} from "./backup.js";
import * as Sentry from "@sentry/node";

import Bonjour from 'bonjour-service';
import * as http from 'http';
import net from "net";
import * as fs from "node:fs";

setInterval(sendHeartbeat, 5000);
sendHeartbeat();

await setDisplay("Starting Up...", 50);

await loadSettingsFromFile();

var serverName = getSetting("server.name", "");
var serverUnixSocket = getSetting("server.socket", "/tmp/postalpoint-server.socket");
var serverPort = getSetting("server.port", POSTALPOINT_DEFAULT_PORT) * 1;
if (serverPort == 0 || isNaN(serverPort)) {
    serverPort = POSTALPOINT_DEFAULT_PORT;
}
var serverNetworkID = getSetting("server.id", "");
var bindAddress = getSetting("server.address", "0.0.0.0");
var authorizedKeys = getSetting("server.authorized_keys", "").split("\n");
try {
    for (var i = 0; i < authorizedKeys.length; i++) {
        authorizedKeys[i] = authorizedKeys[i].trim();
        if (authorizedKeys[i] == "") {
            authorizedKeys.splice(i, 1);
        }
    }
} catch (ex) {
    console.error("Error parsing authorized_keys: " + ex.message);
    Sentry.captureException(ex);
}

var server = null;
var socketServer = null;
const bonjour = new Bonjour();
var clientIPBlacklist = {};

/**
 * While true, the idle screen text won't be sent to the IO board.
 * @type Boolean
 */
var messageDisplayed = false;


try {
    var db = await getDatabaseConnection();
} catch (ex) {
    console.error("Got error when opening database:", ex.message, ex);
    process.exit(1);
}

/**
 * Graceful shutdown
 * @returns {undefined}
 */
async function shutdown(exitCode = 0) {
    await setDisplay(`Shutting down...`);
    bonjour.unpublishAll();
    await saveSettingsToFile();
    await db.close();
    await setDisplay(`System Offline.`);
    await (async () => {
        return new Promise((resolve) => {
            for (var i in socketClients) {
                socketClients[i].destroy();
            }
            socketServer.close(() => {
                resolve();
            });
        });
    });
    try {
        fs.rmSync(serverUnixSocket);
    } catch (ex) {
        console.error(ex);
    }
    setTimeout(() => {
        // Give setDisplay time to finish
        process.exit(exitCode);
    }, 100);
}

process.on('SIGTERM', () => {
    console.log('SIGTERM signal received, shutting down.');
    shutdown();
});

process.on('SIGINT', () => {
    console.log('SIGINT signal received, shutting down.');
    shutdown();
});

var pairingRequestInfo = null;

function setPairingRequestInfo(info) {
    pairingRequestInfo = info;
}

function getPairingRequestInfo() {
    return pairingRequestInfo;
}

var socketClients = [];

function initSocketControlServer() {
    socketServer = net.createServer();

    socketServer.on('connection', (socket) => {
        socketClients.push(socket);
        console.log('CLI client connected');

        socket.on('data', (data) => {
                        var message;
            try {
                message = JSON.parse(data.toString());
            } catch (ex) {
                socket.write(JSON.stringify({status: "ERROR", message: "Malformed request"}));
                return;
            }

            var response = {status: "ERROR", responseTo: message.cmd};

            switch (message.cmd) {
                case "getpairingrequest":
                    response.info = getPairingRequestInfo();
                    response.status = "OK";
                    break;
                case "approvedenypairing":
                    //pairingRequestInfo = {code: data.confirmCode, networkid: data["postalpoint-lan-key"], approved: null};
                    let pi = getPairingRequestInfo();
                    if (pi != null) {
                        if (pi.code == message.code && typeof message.approved == "boolean") {
                            pi.approved = message.approved;
                            response.status = "OK";
                            response.message = message.approved ? "Pairing approved" : "Pairing rejected";
                        } else if (pi.code != message.code) {
                            response.message = "Pairing code mismatch! Try pairing again. (Did two devices try to pair at the same time?)";
                        }
                    } else {
                        response.message = "No device to pair to! Did the pairing request time out?";
                    }
                    break;
                case "alert":
                    // Problem report from a local system service, e.g. the embedded SD card backup.
                    if (typeof message.message != "string" || message.message.trim() == "") {
                        response.message = "Alert message is required";
                        break;
                    }
                    let source = String(message.source || "system");
                    let severity = String(message.severity || "warning");
                    let detail = String(message.detail || "");
                    let level = {critical: "error", error: "error", warning: "warning", info: "info"}[severity] ?? "warning";
                    console.warn(`Alert from ${source} [${severity}]: ${message.message}${detail ? " (" + detail + ")" : ""}`);
                    Sentry.captureMessage(`${source}: ${message.message}`, {
                        level: level,
                        tags: {alert_source: source, alert_key: String(message.key || "")},
                        extra: {detail: detail},
                        fingerprint: [source, String(message.key || message.message)]
                    });
                    response.status = "OK";
                    response.message = "Alert recorded";
                    break;
            }
            socket.write(JSON.stringify(response));
        });

        socket.on('close', () => {
            console.log('CLI client disconnected');
            socketClients.splice(socketClients.indexOf(socket), 1);
        });

        socket.on('end', () => {

        });

        socket.on('error', (ex) => {
            // One misbehaving client (killed mid-write, etc.) must not take the server down.
            console.error("Error with Unix control socket client: " + ex.message);
            socket.destroy();
        });
    });

    socketServer.listen(serverUnixSocket, () => {
        fs.chmodSync(serverUnixSocket, 0o660);
        console.log('Control socket listening on', serverUnixSocket);
    });
}

async function initPostalPointHTTPServer() {
    if (serverNetworkID == "") {
        // Generate and save a new Network ID
        serverNetworkID = shortuuid(24);
        console.log(`No Network ID set, generating a new one.`);
        setSetting("server.id", serverNetworkID);
    }
    console.log(`My Network ID: ${serverNetworkID}`);
    if (server == null) {
        await (new Promise((resolve) => {
            server = http.createServer(async function (request, response) {
                try {
                    console.log(`${request.socket.remoteAddress} (${request.headers["postalpoint-lan-key"] ? '"' + request.headers["postalpoint-lan-key"] + '"' : '[NO ID]'}):`, request.method, request.url);

                    if (request.method == "GET") {
                        switch (request.url) {
                            case "/":
                                response.writeHead(200, {"Content-Type": "text/html"});
                                response.write(getPage("/"));
                                break;
                            case "/favicon.png":
                                response.writeHead(200, {"Content-Type": "image/png"});
                                response.write(await readFile(`${import.meta.dirname}/res/favicon.png`, ""));
                                break;
                            default:
                                response.writeHead(404, {"Content-Type": "text/html"});
                                response.write(getPage("404"));
                        }
                        response.end();
                        return;
                    } else if (request.method == "POST") {
                        if (typeof request.headers["postalpoint-lan-key"] == "undefined") {
                            response.writeHead(401, {"Content-Type": "text/plain"});
                            response.write("401 Unauthorized - Missing header PostalPoint-LAN-Key\n");
                            response.end();
                            return;
                        }
                        // Enforce rate limit
                        if (Object.hasOwn(clientIPBlacklist, request.socket.remoteAddress)) {
                            if (clientIPBlacklist[request.socket.remoteAddress] > new Date()) {
                                console.warn(`${request.socket.remoteAddress}: 429 (banned/rate limited)`);
                                response.writeHead(429, {"Content-Type": "application/json"});
                                response.write(JSON.stringify({status: "ERR", code: 429, message: "429 Rate Limited - You've used an incorrect Network ID (PostalPoint-LAN-Key) too many times recently."}) + "\n");
                                response.end();
                                // Add five more seconds to their ban
                                let unbanDate = clientIPBlacklist[request.socket.remoteAddress];
                                unbanDate.setSeconds(unbanDate.getSeconds() + 5);
                                clientIPBlacklist[request.socket.remoteAddress] = unbanDate;
                                console.warn(`Extending ban for ${request.socket.remoteAddress} to ${clientIPBlacklist[request.socket.remoteAddress]}`);
                                return;
                            } else {
                                delete clientIPBlacklist[request.socket.remoteAddress];
                            }
                        }
                        var body = "";
                        request.on("data", function (d) {
                            body += d;
                        });
                        request.on("end", async function () {
                            var endpoint = request.url.substring(1);

                            if (endpoint != "pair" && authorizedKeys.includes(request.headers["postalpoint-lan-key"]) != true) {
                                console.warn(`${request.socket.remoteAddress}: Failed auth, banning for 2 seconds`);
                                response.writeHead(403, {"Content-Type": "application/json"});
                                response.write(JSON.stringify({status: "ERR", code: 403, message: "403 Forbidden - Your Network ID (PostalPoint-LAN-Key) is not in the server's allowed list."}) + "\n");
                                response.end();

                                // Rate limit authentication: don't allow another request for 2 seconds
                                let unbanDate = new Date();
                                unbanDate.setSeconds(unbanDate.getSeconds() + 2);
                                clientIPBlacklist[request.socket.remoteAddress] = unbanDate;
                                return;
                            } else if (endpoint == "pair") {
                                // Rate limit pairing requests
                                let unbanDate = new Date();
                                unbanDate.setSeconds(unbanDate.getSeconds() + 1);
                                clientIPBlacklist[request.socket.remoteAddress] = unbanDate;
                            }

                            var json = [];
                            try {
                                if (body.length > 0) {
                                    json = JSON.parse(body);
                                } else {
                                    json = null;
                                }
                            } catch (ex) {
                                response.writeHead(400, {"Content-Type": "text/plain"});
                                response.write("400 Bad Request - POST body must be JSON.\n");
                                response.end();
                                return;
                            }

                            if (endpoint == "pair" && json != null) {
                                json["postalpoint-lan-key"] = request.headers["postalpoint-lan-key"] ?? null;
                            }

                            try {
                                var [respdata, httpcode, contenttype] = await handleRequest(endpoint, json, request.headers["postalpoint-lan-key"] ?? null);
                                if (typeof respdata != "undefined") {
                                    if (typeof respdata == "string") {
                                        response.writeHead(httpcode ?? 200, {"Content-Type": contenttype ?? "text/plain"});
                                        response.write(respdata);
                                    } else {
                                        response.writeHead(httpcode ?? 200, {"Content-Type": "application/json"});
                                        response.write(JSON.stringify(respdata) + "\n");
                                    }
                                } else {
                                    response.writeHead(204);
                                }
                            } catch (ex) {
                                if (ex.message == "404") {
                                    response.writeHead(404, {"Content-Type": "text/plain"});
                                }
                            }

                            response.end();
                        });
                    } else {
                        response.writeHead(405, {"Content-Type": "text/plain"});
                        response.write("405 Method Not Allowed - GET and POST only please\n");
                        response.end();
                    }

                } catch (ex) {
                    console.error("Error processing HTTP request", ex.message, ex);
                    Sentry.captureException(ex);
                    if (request.method == "GET") {
                        response.writeHead(500, {"Content-Type": "text/html"});
                        response.write(getPage("500"));
                        response.end();
                    } else {
                        response.writeHead(500, {"Content-Type": "text/plain"});
                        response.write("500 Internal Server Error - " + ex.message + "\n");
                        response.end();
                    }
                }
            });


            // Start server listening
            try {
                server.listen(serverPort, bindAddress, async function () {
                    await setDisplay("Starting Up...", 80);
                    console.log(`HTTP server listening on ${bindAddress}:${serverPort}`);
                    // Advertise on local network
                    try {
                        bonjour.publish({
                            name: "PostalPoint Server",
                            type: "http",
                            port: serverPort,
                            subtypes: ["postalpoint"],
                            txt: {
                                uniqid: serverNetworkID.substring(0, 4),
                                version: global.appVersionCode,
                                id: "postalpoint"
                            }
                        });
                        await setDisplay("Starting Up...", 100);

                        setInterval(function () {
                            if (!messageDisplayed) {
                                setIdleDisplay();
                            }
                        }, 1000);
                    } catch (ex) {
                        console.error(ex);
                        Sentry.captureException(ex);
                    }
                });
            } catch (ex) {
                console.error(`HTTP server could not be started on ${bindAddress}:${serverPort}:`, ex.message);
                console.error(ex);
                Sentry.captureException(ex);
                setDisplay("/!\\ Error!\n\nDatabase server\ncouldn't start.\nContact support.");
            }
            resolve();
        }));
    }
}

/**
 * Handle a request from the API server.
 * @param {string} requestType
 * @param {Object} data
 * @param {string} clientNetworkID
 * @returns {Object} response data
 */
async function handleRequest(requestType, data, clientNetworkID) {
    switch (requestType) {
        case "ping":
            return [{status: "OK"}, 200, "application/json"];
            break;
        case "pair":
            if (typeof data["postalpoint-lan-key"] == "string") {
                if (authorizedKeys.includes(data["postalpoint-lan-key"])) {
                    console.log("Accepting pairing request, device is already paired.");
                    return [{status: "OK", paired: true, response: "ALREADY_PAIRED", hostkey: serverNetworkID}, 200, "application/json"];
                }
                if (getSetting("server.block_pairing", "") == true) {
                    console.log("Rejecting pairing request, block_pairing is enabled in config.");
                    return [{status: "ERR", paired: false, response: "PAIRING_BLOCKED"}, 200, "application/json"];
                }
                var approved;
                try {
                    messageDisplayed = true;
                    console.log(`Starting pairing process with Network ID ${data["postalpoint-lan-key"]} using confirmation code ${data.confirmCode}`);
                    setPairingRequestInfo({code: data.confirmCode, networkid: data["postalpoint-lan-key"], approved: null});
                    await setDisplay(`\n${data.confirmCode}\n\nPress button if\ncode matches on\nboth devices.`);
                    approved = await waitForButtonPress(60, undefined, () => {
                        // This function is polled by waitForButtonPress, which is looking for a boolean result to accept/reject the pairing.
                        return getPairingRequestInfo().approved;
                    });
                    console.log("Pairing approval flow completed, approved: ", approved);
                } catch (ex) {
                    if (ex.code != "ETIMEDOUT") {
                        pairingRequestInfo = null;
                        console.error("Error during pairing process: " + ex.message);
                        console.error(ex);
                        return [{status: "ERR", paired: false, response: "PAIRING_FAILED"}, 200, "application/json"];
                    }
                    approved = null;
                } finally {
                    messageDisplayed = false;
                    pairingRequestInfo = null;
                }
                if (approved === true) {
                    // Handle setting being an empty string
                    if (authorizedKeys.length == 1 && authorizedKeys[0].trim() == "") {
                        authorizedKeys = [];
                    }
                    messageDisplayed = true;
                    await setDisplay(`Pairing\nComplete!`);
                    setTimeout(() => {
                        messageDisplayed = false;
                    }, 5000);
                    console.log(`Pairing approved, adding ${data["postalpoint-lan-key"]} to authorized_keys.`);
                    authorizedKeys.push(data["postalpoint-lan-key"]);
                    setSetting("server.authorized_keys", authorizedKeys.join("\n").trim());
                    return [{status: "OK", paired: true, response: "PAIRING_COMPLETE", hostkey: serverNetworkID}, 200, "application/json"];
                } else if (approved === false) {
                    console.log("Pairing failed (rejected)");
                    return [{status: "ERR", paired: false, response: "PAIRING_REJECTED"}, 200, "application/json"];
                } else {
                    console.log("Pairing failed (timeout)");
                    return [{status: "ERR", paired: false, response: "PAIRING_TIMEOUT"}, 200, "application/json"];
                }
            }
            console.log("Pairing failed (unknown failure)");
            return [{status: "ERR", paired: false, response: "PAIRING_FAILED"}, 200, "application/json"];
            break;
        case "database":
            // Handle database operation from remote installation
            if (typeof data.type == "string" && ["query", "run", "exec", "exists", "tableExists", "getSchemaVersion", "setSchemaVersion", "getDatabaseType", "isHeadless", "getSchemaUpgradeLock", "releaseSchemaUpgradeLock"].includes(data.type)) {
                if (typeof data.query != "string" && ["query", "run", "exec"].includes(data.type)) {
                    return [{status: "ERR", message: "Invalid database query string."}, 200, "application/json"];
                }

                console.log(`  |- ${JSON.stringify(data)}`);

                var rejectIfLocked = async function () {
                    var lock = getDatabaseLockStatus();
                    if (lock !== false && clientNetworkID != lock) {
                        await waitForLockRelease();
                    }
                };

                var result = null;
                try {
                    switch (data.type) {
                        case "query":
                            await rejectIfLocked();
                            result = await db.query(data.query, data.replace ?? []);
                            break;
                        case "run":
                            await rejectIfLocked();
                            result = await db.run(data.query, data.replace ?? []);
                            break;
                        case "exec":
                            await rejectIfLocked();
                            result = await db.exec(data.query);
                            break;
                        case "exists":
                            await rejectIfLocked();
                            result = await db.exists(data.table, data.where, data.replace ?? []);
                            break;
                        case "tableExists":
                            await rejectIfLocked();
                            result = await db.tableExists(data.table);
                            break;
                        case "getSchemaVersion":
                            await rejectIfLocked();
                            result = await db.getSchemaVersion();
                            break;
                        case "setSchemaVersion":
                            await rejectIfLocked();
                            result = await db.setSchemaVersion(data.version);
                            break;
                        case "isHeadless":
                            result = true;
                            break;
                        case "getSchemaUpgradeLock":
                            console.log(`Database lock requested by "${clientNetworkID}"`);
                            try {
                                await rejectIfLocked();
                                setDatabaseLock(clientNetworkID);
                                console.log(`Database lock granted to "${clientNetworkID}"`);
                                result = true;
                            } catch (ex) {
                                result = false;
                            }
                            break;
                        case "releaseSchemaUpgradeLock":
                            console.log(`Database lock release requested by "${clientNetworkID}"`);
                            try {
                                await rejectIfLocked();
                                setDatabaseLock(false);
                                console.log(`Database lock released by "${clientNetworkID}"`);
                                result = true;
                            } catch (ex) {
                                result = false;
                            }
                            break;
                        case "getDatabaseType":
                            result = db.type;
                            break;
                    }
                } catch (ex) {
                    console.error("Got error when handling database operation:", ex.message, ex);
                    return [{status: "ERR", message: "Database error: " + ex.message}, 200, "application/json"];
                }

                return [{status: "OK", result: result}, 200, "application/json"];
            } else {
                return [{status: "ERR", message: "Invalid database operation request."}, 200, "application/json"];
            }
            break;
    }

    throw new Error("404");
}

initSocketControlServer();
await initPostalPointHTTPServer();
startBackupSchedule();