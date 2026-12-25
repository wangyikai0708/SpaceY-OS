import fs from 'node:fs';
import net from 'node:net';
import { Transform, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import tls from 'node:tls';
import type { StartTlsMode } from './config.js';

export interface SmtpDeliveryOptions {
  host: string;
  port: number;
  heloDomain: string;
  startTls: StartTlsMode;
  tlsRejectUnauthorized: boolean;
  connectTimeoutMs: number;
  commandTimeoutMs: number;
  envelopeFrom: string;
  envelopeTo: string;
  blobPath: string;
}

export interface SmtpDeliveryResult {
  code: number;
  message: string;
}

export class SmtpDeliveryError extends Error {
  readonly smtpCode: number | null;
  readonly permanent: boolean;

  constructor(message: string, opts: { smtpCode?: number | null; permanent: boolean }) {
    super(message);
    this.name = 'SmtpDeliveryError';
    this.smtpCode = opts.smtpCode ?? null;
    this.permanent = opts.permanent;
  }
}

interface SmtpResponse {
  code: number;
  lines: string[];
  raw: string;
}

/**
 * Streaming RFC 5321 §4.5.2 DATA encoder:
 * - Normalizes bare LF (`\n`) to CRLF (`\r\n`)
 * - Performs dot-stuffing (lines beginning with `.` get an extra leading `.`)
 * - Ensures final CRLF before terminating `.\r\n`
 */
export class SmtpDotStuffTransform extends Transform {
  private atLineStart = true;
  private prevWasCr = false;

  override _transform(chunk: Buffer, _encoding: BufferEncoding, callback: TransformCallback): void {
    const out: number[] = [];
    for (let i = 0; i < chunk.length; i += 1) {
      const byte = chunk[i]!;
      if (byte === 0x0a) {
        // LF
        if (!this.prevWasCr) {
          out.push(0x0d); // insert CR before bare LF
        }
        out.push(0x0a);
        this.atLineStart = true;
        this.prevWasCr = false;
      } else if (byte === 0x0d) {
        // CR
        out.push(0x0d);
        this.prevWasCr = true;
        this.atLineStart = false;
      } else {
        if (this.atLineStart && byte === 0x2e) {
          // Leading '.' -> dot-stuff '..'
          out.push(0x2e);
        }
        out.push(byte);
        this.atLineStart = false;
        this.prevWasCr = false;
      }
    }
    callback(null, Buffer.from(out));
  }

  override _flush(callback: TransformCallback): void {
    if (!this.atLineStart) {
      this.push(Buffer.from('\r\n.\r\n', 'ascii'));
    } else {
      this.push(Buffer.from('.\r\n', 'ascii'));
    }
    callback();
  }
}

class SmtpSession {
  private socket: net.Socket | tls.TLSSocket;
  private buffer = '';
  private closed = false;
  private readonly commandTimeoutMs: number;
  private pendingResolve: ((res: SmtpResponse) => void) | null = null;
  private pendingReject: ((err: Error) => void) | null = null;
  private pendingTimer: NodeJS.Timeout | null = null;
  private responseLines: string[] = [];
  private queuedResponses: SmtpResponse[] = [];
  private fatalError: Error | null = null;

  constructor(socket: net.Socket, commandTimeoutMs: number) {
    this.socket = socket;
    this.commandTimeoutMs = commandTimeoutMs;
    this.attachListeners(socket);
  }

  private attachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.on('data', this.onData);
    sock.on('error', this.onError);
    sock.on('close', this.onClose);
  }

  private detachListeners(sock: net.Socket | tls.TLSSocket): void {
    sock.off('data', this.onData);
    sock.off('error', this.onError);
    sock.off('close', this.onClose);
  }

  private readonly onData = (chunk: Buffer): void => {
    this.buffer += chunk.toString('utf8');
    let newlineIdx = this.buffer.indexOf('\n');
    while (newlineIdx !== -1) {
      const rawLine = this.buffer.slice(0, newlineIdx).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newlineIdx + 1);
      this.responseLines.push(rawLine);

      // RFC 5321 multiline reply: "250-..." continues, "250 ..." or "250" terminates
      const match = /^(\d{3})([ -]|$)/.exec(rawLine);
      if (match && match[2] !== '-') {
        const code = Number(match[1]);
        const lines = this.responseLines;
        this.responseLines = [];
        const response: SmtpResponse = {
          code,
          lines,
          raw: lines.join('\n'),
        };
        if (this.pendingResolve) {
          const resolve = this.pendingResolve;
          this.clearPending();
          resolve(response);
        } else {
          this.queuedResponses.push(response);
        }
      }
      newlineIdx = this.buffer.indexOf('\n');
    }
  };

  private readonly onError = (err: Error): void => {
    const wrapped = new SmtpDeliveryError(`SMTP socket error: ${err.message}`, { permanent: false });
    this.fatalError = wrapped;
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.clearPending();
      reject(wrapped);
    }
  };

  private readonly onClose = (): void => {
    this.closed = true;
    const err =
      this.fatalError ??
      new SmtpDeliveryError('SMTP connection closed unexpectedly', { permanent: false });
    if (this.pendingReject) {
      const reject = this.pendingReject;
      this.clearPending();
      reject(err);
    }
  };

  private clearPending(): void {
    this.pendingResolve = null;
    this.pendingReject = null;
    if (this.pendingTimer) {
      clearTimeout(this.pendingTimer);
      this.pendingTimer = null;
    }
  }

  readResponse(): Promise<SmtpResponse> {
    if (this.queuedResponses.length > 0) {
      return Promise.resolve(this.queuedResponses.shift()!);
    }
    if (this.fatalError) {
      return Promise.reject(this.fatalError);
    }
    if (this.closed) {
      return Promise.reject(
        new SmtpDeliveryError('SMTP socket already closed', { permanent: false }),
      );
    }
    return new Promise<SmtpResponse>((resolve, reject) => {
      this.pendingResolve = resolve;
      this.pendingReject = reject;
      this.pendingTimer = setTimeout(() => {
        const timeoutErr = new SmtpDeliveryError(
          `SMTP command response timed out after ${this.commandTimeoutMs}ms`,
          { permanent: false },
        );
        this.clearPending();
        this.destroy();
        reject(timeoutErr);
      }, this.commandTimeoutMs);
    });
  }

  async sendCommand(cmd: string): Promise<SmtpResponse> {
    if (/[\r\n]/.test(cmd)) {
      throw new SmtpDeliveryError('Invalid CR/LF in SMTP command', { permanent: true });
    }
    await this.writeAll(Buffer.from(cmd + '\r\n', 'utf8'));
    return this.readResponse();
  }

  async writeAll(data: Buffer): Promise<void> {
    if (this.closed) {
      throw new SmtpDeliveryError('Cannot write to closed SMTP socket', { permanent: false });
    }
    await new Promise<void>((resolve, reject) => {
      this.socket.write(data, (err) => {
        if (err) {
          reject(new SmtpDeliveryError(`SMTP write error: ${err.message}`, { permanent: false }));
        } else {
          resolve();
        }
      });
    });
  }

  async streamDataFromFile(blobPath: string): Promise<SmtpResponse> {
    const fileStream = fs.createReadStream(blobPath, { highWaterMark: 64 * 1024 });
    const dotStuffer = new SmtpDotStuffTransform();

    // Pause response listener safety: server won't reply until final .\r\n is received.
    // Stream into socket without ending the socket.
    await pipeline(fileStream, dotStuffer, async (source) => {
      for await (const chunk of source as AsyncIterable<Buffer>) {
        if (this.closed) {
          throw new SmtpDeliveryError('SMTP socket closed during DATA transfer', { permanent: false });
        }
        const ok = this.socket.write(chunk);
        if (!ok) {
          await new Promise<void>((resolve, reject) => {
            const onDrain = (): void => {
              cleanup();
              resolve();
            };
            const onErr = (err: Error): void => {
              cleanup();
              reject(new SmtpDeliveryError(`SMTP write error during DATA: ${err.message}`, { permanent: false }));
            };
            const onClose = (): void => {
              cleanup();
              reject(new SmtpDeliveryError('SMTP socket closed while draining DATA', { permanent: false }));
            };
            const cleanup = (): void => {
              this.socket.off('drain', onDrain);
              this.socket.off('error', onErr);
              this.socket.off('close', onClose);
            };
            this.socket.once('drain', onDrain);
            this.socket.once('error', onErr);
            this.socket.once('close', onClose);
          });
        }
      }
    });

    return this.readResponse();
  }

  async upgradeStartTls(servername: string, rejectUnauthorized: boolean): Promise<void> {
    const prevSocket = this.socket;
    this.detachListeners(prevSocket);

    const tlsSocket = await new Promise<tls.TLSSocket>((resolve, reject) => {
      const upgraded = tls.connect(
        {
          socket: prevSocket,
          servername,
          rejectUnauthorized,
        },
        () => resolve(upgraded),
      );
      upgraded.once('error', (err) => {
        reject(new SmtpDeliveryError(`STARTTLS handshake failed: ${err.message}`, { permanent: false }));
      });
    });

    this.socket = tlsSocket;
    this.attachListeners(tlsSocket);
  }

  destroy(): void {
    this.clearPending();
    if (!this.socket.destroyed) {
      this.socket.destroy();
    }
  }
}

function assertExpectedCode(res: SmtpResponse, expectedCodes: number[], stage: string): void {
  if (expectedCodes.includes(res.code)) {
    return;
  }
  const permanent = res.code >= 500 && res.code < 600;
  throw new SmtpDeliveryError(`SMTP ${stage} failed (${res.code}): ${res.raw}`, {
    smtpCode: res.code,
    permanent,
  });
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise<net.Socket>((resolve, reject) => {
    const socket = net.createConnection({ host, port });
    const timer = setTimeout(() => {
      socket.destroy();
      reject(new SmtpDeliveryError(`SMTP connect to ${host}:${port} timed out after ${timeoutMs}ms`, { permanent: false }));
    }, timeoutMs);

    socket.once('connect', () => {
      clearTimeout(timer);
      resolve(socket);
    });

    socket.once('error', (err) => {
      clearTimeout(timer);
      reject(new SmtpDeliveryError(`SMTP connect to ${host}:${port} failed: ${err.message}`, { permanent: false }));
    });
  });
}

export async function deliverViaSmtp(opts: SmtpDeliveryOptions): Promise<SmtpDeliveryResult> {
  if (!fs.existsSync(opts.blobPath)) {
    throw new SmtpDeliveryError(`Spool blob missing on disk: ${opts.blobPath}`, { permanent: true });
  }

  const socket = await connectTcp(opts.host, opts.port, opts.connectTimeoutMs);
  const session = new SmtpSession(socket, opts.commandTimeoutMs);

  try {
    // 1. Server greeting (220)
    const greeting = await session.readResponse();
    assertExpectedCode(greeting, [220], 'GREETING');

    // 2. EHLO (fallback HELO)
    let ehloRes = await session.sendCommand(`EHLO ${opts.heloDomain}`);
    let capabilities: string[] = [];
    if (ehloRes.code === 250) {
      capabilities = ehloRes.lines.slice(1).map((l) => l.replace(/^\d{3}[ -]/, '').toUpperCase());
    } else if (ehloRes.code === 500 || ehloRes.code === 502) {
      ehloRes = await session.sendCommand(`HELO ${opts.heloDomain}`);
      assertExpectedCode(ehloRes, [250], 'HELO');
    } else {
      assertExpectedCode(ehloRes, [250], 'EHLO');
    }

    // 3. Optional STARTTLS
    const supportsStartTls = capabilities.some((c) => c === 'STARTTLS' || c.startsWith('STARTTLS '));
    if (opts.startTls === 'required' && !supportsStartTls) {
      throw new SmtpDeliveryError('SMTP server does not advertise STARTTLS (required by config)', {
        permanent: false,
      });
    }
    if ((opts.startTls === 'required' || (opts.startTls === 'auto' && supportsStartTls))) {
      const tlsRes = await session.sendCommand('STARTTLS');
      assertExpectedCode(tlsRes, [220], 'STARTTLS');
      await session.upgradeStartTls(opts.host, opts.tlsRejectUnauthorized);
      const postTlsEhlo = await session.sendCommand(`EHLO ${opts.heloDomain}`);
      assertExpectedCode(postTlsEhlo, [250], 'EHLO(post-TLS)');
    }

    // 4. MAIL FROM (supports empty bounce sender <>)
    const mailFromCmd = `MAIL FROM:<${opts.envelopeFrom}>`;
    const mailFromRes = await session.sendCommand(mailFromCmd);
    assertExpectedCode(mailFromRes, [250], 'MAIL FROM');

    // 5. RCPT TO
    const rcptToCmd = `RCPT TO:<${opts.envelopeTo}>`;
    const rcptToRes = await session.sendCommand(rcptToCmd);
    assertExpectedCode(rcptToRes, [250, 251], 'RCPT TO');

    // 6. DATA
    const dataInitRes = await session.sendCommand('DATA');
    assertExpectedCode(dataInitRes, [354], 'DATA');

    const dataDoneRes = await session.streamDataFromFile(opts.blobPath);
    assertExpectedCode(dataDoneRes, [250], 'DATA-END');

    // 7. Best-effort QUIT
    try {
      await session.sendCommand('QUIT');
    } catch {
      // Delivery already committed at 250 OK; ignore QUIT close errors
    }

    return {
      code: dataDoneRes.code,
      message: dataDoneRes.raw,
    };
  } finally {
    session.destroy();
  }
}
