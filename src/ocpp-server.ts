import { randomUUID, timingSafeEqual } from 'node:crypto';
import * as http from 'node:http';
import type { Duplex } from 'node:stream';
import WebSocket from 'ws';

type OcppPayload = Record<string, unknown>;
type TimerHost = Pick<ioBroker.Adapter, 'setTimeout' | 'clearTimeout' | 'setInterval' | 'clearInterval'>;

const PING_INTERVAL_MS = 60_000;
/** A connection without any sign of life for this time is closed. */
const CONNECTION_TIMEOUT_MS = 180_000;

interface PendingCall {
    resolve: (payload: OcppPayload) => void;
    reject: (error: Error) => void;
    timeout: ioBroker.Timeout | undefined;
}

export interface OcppServerOptions {
    /** IDs that may connect. An empty list allows every ID. */
    allowedChargePoints?: string[];
    /** HTTP basic auth password; the user name is the charge point ID. */
    password?: string;
}

export class OcppClientConnection {
    private readonly pendingCalls = new Map<string, PendingCall>();
    private sendQueue: Promise<unknown> = Promise.resolve();
    private lastSeen = Date.now();

    public onRequest?: (action: string, payload: OcppPayload) => Promise<OcppPayload>;
    public onClose?: () => void;
    public onError?: (action: string | undefined, error: Error) => void;

    public constructor(
        private readonly ws: WebSocket,
        public readonly chargePointId: string,
        private readonly adapter: TimerHost,
    ) {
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

    public isOpen(): boolean {
        return this.ws.readyState === WebSocket.OPEN;
    }

    public sendCommand(action: string, payload: OcppPayload): Promise<OcppPayload> {
        const send = (): Promise<OcppPayload> => this.sendCall(action, payload);
        const task = this.sendQueue.then(send, send);
        this.sendQueue = task.catch(() => undefined);
        return task;
    }

    /** Pings the charge point and drops the connection if it is dead. */
    public checkAlive(): void {
        if (Date.now() - this.lastSeen > CONNECTION_TIMEOUT_MS) {
            this.onError?.(undefined, new Error('No sign of life, closing the connection'));
            this.terminate();
        } else if (this.isOpen()) {
            this.ws.ping();
        }
    }

    public terminate(): void {
        this.rejectPending(new Error(`OCPP connection to ${this.chargePointId} was closed by the server`));
        this.ws.terminate();
    }

    private sendCall(action: string, payload: OcppPayload): Promise<OcppPayload> {
        if (!this.isOpen()) {
            return Promise.reject(new Error(`OCPP charge point ${this.chargePointId} is offline`));
        }

        const messageId = randomUUID();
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

    private async handleMessage(data: WebSocket.Data): Promise<void> {
        let frame: unknown;
        try {
            // binaryType is "nodebuffer", so message data is always a Buffer
            frame = JSON.parse((data as Buffer).toString('utf8'));
        } catch {
            this.onError?.(undefined, new Error('Invalid OCPP JSON'));
            return;
        }
        if (!Array.isArray(frame) || frame.length < 3) {
            this.onError?.(undefined, new Error('Invalid OCPP frame'));
            return;
        }

        const messageType: unknown = frame[0];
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
            } else {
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
        } catch (error) {
            const cause = error instanceof Error ? error : new Error(String(error));
            this.onError?.(action, cause);
            this.reply([4, messageId, 'InternalError', cause.message, {}]);
        }
    }

    private reply(frame: unknown[]): void {
        if (this.isOpen()) {
            // Errors are reported by the "error" and "close" events
            this.ws.send(JSON.stringify(frame), () => undefined);
        }
    }

    private rejectPending(error: Error): void {
        for (const pending of this.pendingCalls.values()) {
            this.adapter.clearTimeout(pending.timeout);
            pending.reject(error);
        }
        this.pendingCalls.clear();
    }
}

export class OcppServer {
    private readonly clients = new Map<string, OcppClientConnection>();
    private readonly httpServer = http.createServer((_request, response) => {
        response.writeHead(426).end();
    });
    private readonly wss = new WebSocket.Server({
        noServer: true,
        maxPayload: 1024 * 1024,
        handleProtocols: () => 'ocpp1.6',
    });
    private pingTimer: ioBroker.Interval | undefined;

    public onRequest?: (client: OcppClientConnection, action: string, payload: OcppPayload) => Promise<OcppPayload>;
    public onClientConnect?: (client: OcppClientConnection) => void;
    public onClientDisconnect?: (chargePointId: string) => void;
    public onClientError?: (chargePointId: string, action: string | undefined, error: Error) => void;
    public onRejected?: (reason: string) => void;
    public onServerError?: (error: Error) => void;

    public constructor(
        private readonly adapter: TimerHost,
        private readonly options: OcppServerOptions = {},
    ) {
        this.httpServer.on('upgrade', (request, socket, head) => this.handleUpgrade(request, socket, head));
        this.httpServer.on('clientError', (_error, socket) => socket.destroy());
    }

    public getClient(chargePointId: string): OcppClientConnection | undefined {
        return this.clients.get(chargePointId);
    }

    public hasClients(): boolean {
        return this.clients.size > 0;
    }

    public async listen(port: number, bind?: string): Promise<void> {
        await new Promise<void>((resolve, reject) => {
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
    public async close(): Promise<void> {
        this.adapter.clearInterval(this.pingTimer);
        const clients = [...this.clients.values()];
        this.clients.clear();
        clients.forEach(client => client.terminate());
        this.wss.clients.forEach(ws => ws.terminate());
        await new Promise<void>(resolve => {
            this.httpServer.close(() => resolve());
            this.httpServer.closeAllConnections();
        });
    }

    private handleUpgrade(request: http.IncomingMessage, socket: Duplex, head: Buffer): void {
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

    private reject(socket: Duplex, status: string, reason: string): void {
        const challenge = status.startsWith('401') ? 'WWW-Authenticate: Basic realm="OCPP"\r\n' : '';
        socket.end(`HTTP/1.1 ${status}\r\n${challenge}Connection: close\r\nContent-Length: 0\r\n\r\n`, () =>
            socket.destroy(),
        );
        this.onRejected?.(reason);
    }
}

function readChargePointId(url: string | undefined): string | undefined {
    try {
        return decodeURIComponent((url || '').split('?')[0].replace(/^\/+/, '')) || undefined;
    } catch {
        return undefined;
    }
}

function isAuthorized(request: http.IncomingMessage, user: string, password: string): boolean {
    const [scheme, credentials] = (request.headers.authorization || '').split(' ');
    if (scheme.toLowerCase() !== 'basic' || !credentials) {
        return false;
    }
    const actual = Buffer.from(credentials, 'base64');
    const expected = Buffer.from(`${user}:${password}`);
    return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function toPayload(value: unknown): OcppPayload {
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as OcppPayload) : {};
}
