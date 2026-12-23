"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.OcppServer = exports.OcppClientConnection = void 0;
const node_crypto_1 = require("node:crypto");
const http = __importStar(require("node:http"));
const ws_1 = __importDefault(require("ws"));
const PING_INTERVAL_MS = 60_000;
/** A connection without any sign of life for this time is closed. */
const CONNECTION_TIMEOUT_MS = 180_000;
class OcppClientConnection {
    ws;
    chargePointId;
    adapter;
    pendingCalls = new Map();
    sendQueue = Promise.resolve();
    lastSeen = Date.now();
    onRequest;
    onClose;
    onError;
    constructor(ws, chargePointId, adapter) {
        this.ws = ws;
        this.chargePointId = chargePointId;
        this.adapter = adapter;
        ws.on('message', data => {
            this.lastSeen = Date.now();
            void this.handleMessage(data);
        });
        ws.on('pong', () => (this.lastSeen = Date.now()));
        ws.on('error', error => this.onError?.(undefined, error));
        ws.on('close', () => {
            this.rejectPending(new Error(`OCPP connection to ${chargePointId} was closed`));
            this.onClose?.();
        });
    }
    isOpen() {
        return this.ws.readyState === ws_1.default.OPEN;
    }
    sendCommand(action, payload) {
        const send = () => this.sendCall(action, payload);
        const task = this.sendQueue.then(send, send);
        this.sendQueue = task.catch(() => undefined);
        return task;
    }
    /** Pings the charge point and drops the connection if it is dead. */
    checkAlive() {
        if (Date.now() - this.lastSeen > CONNECTION_TIMEOUT_MS) {
            this.onError?.(undefined, new Error('No sign of life, closing the connection'));
            this.terminate();
        }
        else if (this.isOpen()) {
            this.ws.ping();
        }
    }
    terminate() {
        this.rejectPending(new Error(`OCPP connection to ${this.chargePointId} was closed by the server`));
        this.ws.terminate();
    }
    sendCall(action, payload) {
        if (!this.isOpen()) {
            return Promise.reject(new Error(`OCPP charge point ${this.chargePointId} is offline`));
        }
        const messageId = (0, node_crypto_1.randomUUID)();
        return new Promise((resolve, reject) => {
            const timeout = this.adapter.setTimeout(() => {
                this.pendingCalls.delete(messageId);
                reject(new Error(`Timeout waiting for OCPP ${action} response from ${this.chargePointId}`));
            }, 30_000);
            this.pendingCalls.set(messageId, { resolve, reject, timeout });
            this.ws.send(JSON.stringify([2, messageId, action, payload]), error => {
                if (error) {
                    this.adapter.clearTimeout(timeout);
                    this.pendingCalls.delete(messageId);
                    reject(error);
                }
            });
        });
    }
    async handleMessage(data) {
        let frame;
        try {
            // binaryType is "nodebuffer", so message data is always a Buffer
            frame = JSON.parse(data.toString('utf8'));
        }
        catch {
            this.onError?.(undefined, new Error('Invalid OCPP JSON'));
            return;
        }
        if (!Array.isArray(frame) || frame.length < 3) {
            this.onError?.(undefined, new Error('Invalid OCPP frame'));
            return;
        }
        const messageType = frame[0];
        const messageId = String(frame[1]);
        if (messageType === 3 || messageType === 4) {
            const pending = this.pendingCalls.get(messageId);
            if (!pending) {
                return;
            }
            this.adapter.clearTimeout(pending.timeout);
            this.pendingCalls.delete(messageId);
            if (messageType === 3) {
                pending.resolve(toPayload(frame[2]));
            }
            else {
                pending.reject(new Error(`${String(frame[2])}: ${String(frame[3] || 'OCPP command rejected')}`));
            }
            return;
        }
        if (messageType !== 2) {
            this.onError?.(undefined, new Error('Unsupported OCPP message type'));
            return;
        }
        const action = String(frame[2]);
        try {
            const response = (await this.onRequest?.(action, toPayload(frame[3]))) || {};
            this.reply([3, messageId, response]);
        }
        catch (error) {
            const cause = error instanceof Error ? error : new Error(String(error));
            this.onError?.(action, cause);
            this.reply([4, messageId, 'InternalError', cause.message, {}]);
        }
    }
    reply(frame) {
        if (this.isOpen()) {
            // Errors are reported by the "error" and "close" events
            this.ws.send(JSON.stringify(frame), () => undefined);
        }
    }
    rejectPending(error) {
        for (const pending of this.pendingCalls.values()) {
            this.adapter.clearTimeout(pending.timeout);
            pending.reject(error);
        }
        this.pendingCalls.clear();
    }
}
exports.OcppClientConnection = OcppClientConnection;
class OcppServer {
    adapter;
    options;
    clients = new Map();
    httpServer = http.createServer((_request, response) => {
        response.writeHead(426).end();
    });
    wss = new ws_1.default.Server({
        noServer: true,
        maxPayload: 1024 * 1024,
        handleProtocols: () => 'ocpp1.6',
    });
    pingTimer;
    onRequest;
    onClientConnect;
    onClientDisconnect;
    onClientError;
    onRejected;
    onServerError;
    constructor(adapter, options = {}) {
        this.adapter = adapter;
        this.options = options;
        this.httpServer.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket, head));
        this.httpServer.on('clientError', (_error, socket) => socket.destroy());
    }
    getClient(chargePointId) {
        return this.clients.get(chargePointId);
    }
    hasClients() {
        return this.clients.size > 0;
    }
    async listen(port, bind) {
        await new Promise((resolve, reject) => {
            this.httpServer.once('error', reject);
            this.httpServer.listen(port, bind || '0.0.0.0', () => {
                this.httpServer.removeListener('error', reject);
                this.httpServer.on('error', error => this.onServerError?.(error));
                resolve();
            });
        });
        this.pingTimer = this.adapter.setInterval(() => {
            for (const client of this.clients.values()) {
                client.checkAlive();
            }
        }, PING_INTERVAL_MS);
    }
    /** Drops all connections and resolves as soon as the port is free again. */
    async close() {
        this.adapter.clearInterval(this.pingTimer);
        const clients = [...this.clients.values()];
        this.clients.clear();
        clients.forEach(client => client.terminate());
        this.wss.clients.forEach(ws => ws.terminate());
        await new Promise(resolve => {
            this.httpServer.close(() => resolve());
            this.httpServer.closeAllConnections();
        });
    }
    handleUpgrade(request, socket, head) {
        socket.on('error', () => socket.destroy());
        const chargePointId = readChargePointId(request.url);
        if (!chargePointId) {
            this.reject(socket, '400 Bad Request', `Invalid path ${request.url?.slice(0, 100)}`);
            return;
        }
        const allowed = this.options.allowedChargePoints || [];
        if (allowed.length && !allowed.includes(chargePointId)) {
            this.reject(socket, '404 Not Found', `Charge point ${chargePointId.slice(0, 100)} is not allowed`);
            return;
        }
        if (this.options.password && !isAuthorized(request, chargePointId, this.options.password)) {
            this.reject(socket, '401 Unauthorized', `Wrong password for charge point ${chargePointId.slice(0, 100)}`);
            return;
        }
        this.wss.handleUpgrade(request, socket, head, ws => {
            const client = new OcppClientConnection(ws, chargePointId, this.adapter);
            client.onRequest = (action, payload) => this.onRequest?.(client, action, payload) || Promise.resolve({});
            client.onError = (action, error) => this.onClientError?.(chargePointId, action, error);
            client.onClose = () => {
                if (this.clients.get(chargePointId) === client) {
                    this.clients.delete(chargePointId);
                    this.onClientDisconnect?.(chargePointId);
                }
            };
            const oldClient = this.clients.get(chargePointId);
            this.clients.set(chargePointId, client);
            oldClient?.terminate();
            this.onClientConnect?.(client);
        });
    }
    reject(socket, status, reason) {
        const challenge = status.startsWith('401') ? 'WWW-Authenticate: Basic realm="OCPP"\r\n' : '';
        socket.end(`HTTP/1.1 ${status}\r\n${challenge}Connection: close\r\nContent-Length: 0\r\n\r\n`, () => socket.destroy());
        this.onRejected?.(reason);
    }
}
exports.OcppServer = OcppServer;
function readChargePointId(url) {
    try {
        return decodeURIComponent((url || '').split('?')[0].replace(/^\/+/, '')) || undefined;
    }
    catch {
        return undefined;
    }
}
function isAuthorized(request, user, password) {
    const [scheme, credentials] = (request.headers.authorization || '').split(' ');
    if (scheme.toLowerCase() !== 'basic' || !credentials) {
        return false;
    }
    const actual = Buffer.from(credentials, 'base64');
    const expected = Buffer.from(`${user}:${password}`);
    return actual.length === expected.length && (0, node_crypto_1.timingSafeEqual)(actual, expected);
}
function toPayload(value) {
    return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}
//# sourceMappingURL=ocpp-server.js.map