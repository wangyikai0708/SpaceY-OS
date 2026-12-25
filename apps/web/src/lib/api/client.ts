import type { ApiErrorResponse, ApiResponse } from '@/lib/contracts';

export class BffClientError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(status: number, code: string, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'BffClientError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export async function bffRequest<T>(
  path: string,
  init?: RequestInit,
): Promise<ApiResponse<T>> {
  const res = await fetch(path, {
    credentials: 'same-origin',
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
    ...init,
  });

  const text = await res.text();
  let json: unknown = null;
  if (text.trim()) {
    try {
      json = JSON.parse(text);
    } catch {
      throw new BffClientError(res.status, 'INTERNAL_ERROR', `服务端返回了非 JSON 响应（HTTP ${res.status}）`);
    }
  }

  if (!res.ok) {
    const errPayload = json as ApiErrorResponse | null;
    throw new BffClientError(
      res.status,
      errPayload?.error?.code ?? 'INTERNAL_ERROR',
      errPayload?.error?.message ?? `请求失败（HTTP ${res.status}）`,
      errPayload?.error?.details,
    );
  }

  return json as ApiResponse<T>;
}
