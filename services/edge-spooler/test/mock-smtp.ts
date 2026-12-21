import net from 'node:net';

export interface ReceivedSmtpMessage {
  helo: string;
  mailFrom: string;
  rcptTo: string[];
  data: string;
}

export type MockSmtpMode =
  | { type: 'accept' }
  | { type: 'temp_fail_rcpt'; code?: number; message?: string }
  | { type: 'perm_fail_rcpt'; code?: number; message?: string }
  | { type: 'temp_fail_data'; code?: number; message?: string }
  | { type: 'perm_fail_data'; code?: number; message?: string };

/**
 * Minimal real TCP RFC 5321 mock SMTP server (mimics Stalwart internal SMTP 2525)
 * for automated unit, integration, and outage-recovery tests.
 */
export class MockSmtpServer {
  private server: net.Server | null = null;
  private sockets = new Set<net.Socket>();
  public port = 0;
  public mode: MockSmtpMode = { type: 'accept' };
  public readonly received: ReceivedSmtpMessage[] = [];

  async start(port = 0, host = '127.0.0.1'): Promise<number> {
    if (this.server) {
      return this.port;
    }
    this.server = net.createServer((socket) => {
      this.sockets.add(socket);
      socket.on('close', () => this.sockets.delete(socket));
      this.handleConnection(socket);
    });

    await new Promise<void>((resolve, reject) => {
      this.server!.once('error', reject);
      this.server!.listen(port, host, () => {
        this.server!.off('error', reject);
        const addr = this.server!.address() as net.AddressInfo;
        this.port = addr.port;
        resolve();
      });
    });

    return this.port;
  }

  async stop(): Promise<void> {
    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();
    if (!this.server) return;
    const srv = this.server;
    this.server = null;
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  private handleConnection(socket: net.Socket): void {
    socket.write('220 stalwart.mock.local ESMTP Ready\r\n');

    let buffer = '';
    let inData = false;
    let dataLines: string[] = [];
    let helo = '';
    let mailFrom = '';
    let rcptTo: string[] = [];

    socket.on('data', (chunk) => {
      buffer += chunk.toString('utf8');

      while (true) {
        const idx = buffer.indexOf('\r\n');
        if (idx === -1) break;
        const line = buffer.slice(0, idx);
        buffer = buffer.slice(idx + 2);

        if (inData) {
          if (line === '.') {
            inData = false;
            const rawData = dataLines.join('\r\n');
            dataLines = [];

            if (this.mode.type === 'temp_fail_data') {
              socket.write(`${this.mode.code ?? 451} ${this.mode.message ?? 'Temporary local problem'}\r\n`);
            } else if (this.mode.type === 'perm_fail_data') {
              socket.write(`${this.mode.code ?? 554} ${this.mode.message ?? 'Message rejected as spam'}\r\n`);
            } else {
              this.received.push({
                helo,
                mailFrom,
                rcptTo: [...rcptTo],
                data: rawData,
              });
              socket.write('250 2.0.0 Queued by Stalwart mock\r\n');
            }
            mailFrom = '';
            rcptTo = [];
          } else {
            // Undo RFC 5321 §4.5.2 dot-stuffing
            dataLines.push(line.startsWith('..') ? line.slice(1) : line);
          }
          continue;
        }

        const upper = line.toUpperCase();
        if (upper.startsWith('EHLO ')) {
          helo = line.slice(5).trim();
          socket.write('250-stalwart.mock.local\r\n250-SIZE 26214400\r\n250 8BITMIME\r\n');
        } else if (upper.startsWith('HELO ')) {
          helo = line.slice(5).trim();
          socket.write('250 stalwart.mock.local\r\n');
        } else if (upper.startsWith('MAIL FROM:')) {
          const match = /^MAIL FROM:<([^>]*)>/i.exec(line);
          mailFrom = match ? match[1]! : line.slice('MAIL FROM:'.length).trim();
          socket.write('250 2.1.0 OK\r\n');
        } else if (upper.startsWith('RCPT TO:')) {
          if (this.mode.type === 'temp_fail_rcpt') {
            socket.write(`${this.mode.code ?? 450} ${this.mode.message ?? 'Mailbox temporarily unavailable'}\r\n`);
          } else if (this.mode.type === 'perm_fail_rcpt') {
            socket.write(`${this.mode.code ?? 550} ${this.mode.message ?? '5.1.1 User unknown'}\r\n`);
          } else {
            const match = /^RCPT TO:<([^>]*)>/i.exec(line);
            rcptTo.push(match ? match[1]! : line.slice('RCPT TO:'.length).trim());
            socket.write('250 2.1.5 OK\r\n');
          }
        } else if (upper === 'DATA') {
          inData = true;
          dataLines = [];
          socket.write('354 End data with <CR><LF>.<CR><LF>\r\n');
        } else if (upper === 'RSET') {
          mailFrom = '';
          rcptTo = [];
          socket.write('250 OK\r\n');
        } else if (upper === 'QUIT') {
          socket.write('221 2.0.0 Bye\r\n');
          socket.end();
        } else {
          socket.write('500 Command unrecognized\r\n');
        }
      }
    });
  }
}
