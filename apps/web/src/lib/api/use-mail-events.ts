'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { MailListItem, SystemFolder } from '@/lib/contracts';

export type SseConnectionState = 'connecting' | 'connected' | 'reconnecting' | 'polling';

export interface UseMailEventsOptions {
  enabled: boolean;
  onEmailCreated?: (payload: {
    message: MailListItem;
    unreadDelta: number;
    mailboxId: string;
    domainId: string;
  }) => void;
  onEmailUpdated?: (payload: {
    id: string;
    mailboxId: string;
    isUnread?: boolean;
    isStarred?: boolean;
    folder?: SystemFolder;
    deleted?: boolean;
  }) => void;
  onPollingTick?: () => void;
}

const BACKOFF_SCHEDULE_MS = [2_000, 5_000, 15_000, 30_000];
const HEARTBEAT_TIMEOUT_MS = 50_000;
const POLLING_INTERVAL_MS = 30_000;
const MAX_RETRIES_BEFORE_POLLING = 5;

export function useMailEvents(options: UseMailEventsOptions): {
  status: SseConnectionState;
  connectedMailboxes: number;
  reconnect: () => void;
} {
  const [status, setStatus] = useState<SseConnectionState>('connecting');
  const [connectedMailboxes, setConnectedMailboxes] = useState(0);
  const [reconnectNonce, setReconnectNonce] = useState(0);

  const callbacksRef = useRef(options);
  callbacksRef.current = options;

  const reconnect = useCallback(() => {
    setReconnectNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!options.enabled || typeof window === 'undefined' || typeof EventSource === 'undefined') {
      return;
    }

    let disposed = false;
    let source: EventSource | null = null;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    let watchdogTimer: ReturnType<typeof setInterval> | null = null;
    let pollingTimer: ReturnType<typeof setInterval> | null = null;
    let failureCount = 0;
    let lastActivityAt = Date.now();

    const clearTimers = () => {
      if (retryTimer) clearTimeout(retryTimer);
      if (watchdogTimer) clearInterval(watchdogTimer);
      if (pollingTimer) clearInterval(pollingTimer);
      retryTimer = null;
      watchdogTimer = null;
      pollingTimer = null;
    };

    const closeSource = () => {
      if (source) {
        source.close();
        source = null;
      }
    };

    const startPollingFallback = () => {
      setStatus('polling');
      if (pollingTimer) return;
      pollingTimer = setInterval(() => {
        if (!disposed) {
          callbacksRef.current.onPollingTick?.();
        }
      }, POLLING_INTERVAL_MS);
    };

    const scheduleReconnect = () => {
      closeSource();
      if (disposed) return;
      failureCount += 1;

      if (failureCount >= MAX_RETRIES_BEFORE_POLLING) {
        startPollingFallback();
        return;
      }

      setStatus('reconnecting');
      const delay = BACKOFF_SCHEDULE_MS[Math.min(failureCount - 1, BACKOFF_SCHEDULE_MS.length - 1)]!;
      retryTimer = setTimeout(() => {
        if (!disposed) connect();
      }, delay);
    };

    const connect = () => {
      if (disposed) return;
      clearTimers();
      closeSource();
      setStatus(failureCount > 0 ? 'reconnecting' : 'connecting');

      const es = new EventSource('/api/mail/events', { withCredentials: true });
      source = es;
      lastActivityAt = Date.now();

      es.addEventListener('hello', (evt) => {
        lastActivityAt = Date.now();
        failureCount = 0;
        setStatus('connected');
        try {
          const data = JSON.parse((evt as MessageEvent).data) as {
            connectedMailboxes?: number;
          };
          if (typeof data.connectedMailboxes === 'number') {
            setConnectedMailboxes(data.connectedMailboxes);
          }
        } catch {
          // ignore
        }
      });

      es.addEventListener('heartbeat', () => {
        lastActivityAt = Date.now();
        setStatus('connected');
      });

      es.addEventListener('email.created', (evt) => {
        lastActivityAt = Date.now();
        try {
          const data = JSON.parse((evt as MessageEvent).data);
          callbacksRef.current.onEmailCreated?.(data);
        } catch {
          // ignore
        }
      });

      es.addEventListener('email.updated', (evt) => {
        lastActivityAt = Date.now();
        try {
          const data = JSON.parse((evt as MessageEvent).data);
          callbacksRef.current.onEmailUpdated?.(data);
        } catch {
          // ignore
        }
      });

      es.onerror = () => {
        scheduleReconnect();
      };

      watchdogTimer = setInterval(() => {
        if (Date.now() - lastActivityAt > HEARTBEAT_TIMEOUT_MS) {
          scheduleReconnect();
        }
      }, 15_000);
    };

    connect();

    return () => {
      disposed = true;
      clearTimers();
      closeSource();
    };
  }, [options.enabled, reconnectNonce]);

  return { status, connectedMailboxes, reconnect };
}
