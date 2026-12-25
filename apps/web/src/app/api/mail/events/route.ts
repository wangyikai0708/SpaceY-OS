import type { NextRequest } from 'next/server';
import { requireActiveSession } from '@/lib/server/auth';
import { getServerEnv } from '@/lib/server/env';
import { handleRouteError } from '@/lib/server/http';
import { createMailProvider } from '@/lib/server/jmap';
import { loadAuthorizedMailboxesForUser } from '@/lib/server/services/mail-service';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

function formatSseFrame(event: string, data: unknown): string {
  return `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

export async function GET(req: NextRequest) {
  try {
    const session = await requireActiveSession(req);
    const authorized = await loadAuthorizedMailboxesForUser(session.user.id);
    const provider = createMailProvider();
    const env = getServerEnv();
    const encoder = new TextEncoder();

    const stream = new ReadableStream<Uint8Array>({
      async start(controller) {
        let closed = false;
        let unsubscribe: (() => void) | null = null;
        let heartbeatTimer: ReturnType<typeof setInterval> | null = null;

        const safeEnqueue = (event: string, data: unknown) => {
          if (closed) return;
          try {
            controller.enqueue(encoder.encode(formatSseFrame(event, data)));
          } catch {
            cleanup();
          }
        };

        const cleanup = () => {
          if (closed) return;
          closed = true;
          if (heartbeatTimer) {
            clearInterval(heartbeatTimer);
            heartbeatTimer = null;
          }
          if (unsubscribe) {
            try {
              unsubscribe();
            } catch {
              // ignore
            }
            unsubscribe = null;
          }
          try {
            controller.close();
          } catch {
            // already closed
          }
        };

        req.signal.addEventListener('abort', cleanup, { once: true });

        // 1. Send initial hello event immediately
        safeEnqueue('hello', {
          serverTime: new Date().toISOString(),
          connectedMailboxes: authorized.length,
          mode: provider.mode,
        });

        // 2. Subscribe to upstream JMAP EventSource / Mock event bus for all authorized mailboxes
        try {
          unsubscribe = await provider.subscribe(authorized, req.signal, (ev) => {
            safeEnqueue(ev.event, ev.data);
          });
        } catch {
          // Stream stays alive with heartbeats so client can observe connectivity
        }

        // 3. Periodic heartbeat to keep reverse proxy (Caddy/WireGuard) tunnel alive
        heartbeatTimer = setInterval(() => {
          safeEnqueue('heartbeat', { ts: Math.floor(Date.now() / 1000) });
        }, env.mailSseHeartbeatMs);
      },
      cancel() {
        // Triggered when consumer closes the connection
      },
    });

    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  } catch (err) {
    return handleRouteError(err);
  }
}
