import crypto from 'node:crypto';
import { NextResponse, type NextRequest } from 'next/server';
import type { ApiErrorCode, ApiErrorResponse, ApiResponse } from '@/lib/contracts';
import { getServerEnv } from './env';

export class AppError extends Error {
  readonly status: number;
  readonly code: ApiErrorCode;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: ApiErrorCode,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function ok<T>(
  data: T,
  options?: {
    status?: number;
    meta?: Omit<NonNullable<ApiResponse<T>['meta']>, 'requestId'>;
  },
): NextResponse<ApiResponse<T>> {
  const payload: ApiResponse<T> = {
    data,
    meta: {
      requestId: crypto.randomUUID(),
      ...options?.meta,
    },
  };
  return NextResponse.json(payload, { status: options?.status ?? 200 });
}

export function fail(
  status: number,
  code: ApiErrorCode,
  message: string,
  details?: Record<string, unknown>,
): NextResponse<ApiErrorResponse> {
  const payload: ApiErrorResponse = {
    error: {
      code,
      message,
      ...(details ? { details } : {}),
    },
  };
  return NextResponse.json(payload, { status });
}

export function handleRouteError(err: unknown): NextResponse<ApiErrorResponse> {
  if (err instanceof AppError) {
    return fail(err.status, err.code, err.message, err.details);
  }
  console.error('[BFF] Unhandled route error:', err);
  return fail(500, 'INTERNAL_ERROR', '服务内部异常，请稍后重试或检查服务端日志');
}

export function getClientIp(req: NextRequest): string | null {
  const xff = req.headers.get('x-forwarded-for');
  if (xff) {
    const first = xff.split(',')[0]?.trim();
    if (first) return first;
  }
  const realIp = req.headers.get('x-real-ip')?.trim();
  return realIp || null;
}

/**
 * Validates Origin/Referer on state-changing requests (POST/PUT/PATCH/DELETE)
 * to prevent cross-site request forgery alongside SameSite=Lax cookies.
 */
export function assertSameOrigin(req: NextRequest): void {
  const method = req.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') {
    return;
  }

  const origin = req.headers.get('origin');
  const referer = req.headers.get('referer');
  const env = getServerEnv();

  const allowedOrigins = new Set<string>();
  const host = req.headers.get('x-forwarded-host') ?? req.headers.get('host');
  const proto = req.headers.get('x-forwarded-proto') ?? req.nextUrl.protocol.replace(':', '');
  if (host) {
    allowedOrigins.add(`${proto}://${host}`);
    allowedOrigins.add(`http://${host}`);
    allowedOrigins.add(`https://${host}`);
  }
  if (env.appOrigin) {
    allowedOrigins.add(env.appOrigin.replace(/\/+$/, ''));
  }

  if (origin) {
    const normalized = origin.replace(/\/+$/, '');
    if (!allowedOrigins.has(normalized)) {
      throw new AppError(403, 'FORBIDDEN', '非法跨站请求来源（Origin 校验失败）');
    }
    return;
  }

  if (referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!allowedOrigins.has(refOrigin)) {
        throw new AppError(403, 'FORBIDDEN', '非法跨站请求来源（Referer 校验失败）');
      }
    } catch (err) {
      if (err instanceof AppError) throw err;
      throw new AppError(403, 'FORBIDDEN', '无效的 Referer 请求头');
    }
  }
}
