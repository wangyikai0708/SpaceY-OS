export interface KvNamespaceLike {
  get(key: string): Promise<string | null>;
}

export interface EmailMessageLike {
  readonly from: string;
  readonly to: string;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
}

export interface ExecutionContextLike {
  waitUntil?(promise: Promise<unknown>): void;
  passThroughOnException?(): void;
}

export interface WorkerEnv {
  /** Full HTTPS URL of VPS Edge Spooler ingest endpoint, e.g. https://ingest.skotor.com:8443/ingest */
  EDGE_INGEST_URL: string;
  /** Shared HMAC-SHA256 secret (injected via `wrangler secret put EDGE_HMAC_SECRET`) */
  EDGE_HMAC_SECRET: string;
  /** Optional Cloudflare KV namespace holding `rcpt:<email>` entries */
  RECIPIENT_WHITELIST_KV?: KvNamespaceLike;
  /** Optional comma-separated static allowlist for MVP/testing */
  ALLOWED_RECIPIENTS?: string;
  /** auto | local | remote (default: auto) */
  WHITELIST_MODE?: string;
  /** Enable RFC 5233 `+tag` subaddressing matching (default: true) */
  ALLOW_SUBADDRESSING?: string;
  /** Maximum accepted message size in bytes (default: 26214400 = 25 MiB) */
  MAX_MESSAGE_BYTES?: string;
}
