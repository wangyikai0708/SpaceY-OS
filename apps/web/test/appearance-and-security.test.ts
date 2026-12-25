import type { NextRequest } from 'next/server';
import { describe, expect, it } from 'vitest';
import { appearancePatchSchema, mergeAppearanceConfig } from '@/lib/server/appearance';
import { assertSameOrigin } from '@/lib/server/http';

describe('Appearance Config Merging & Validation', () => {
  it('merges workspace defaults and personal overrides while preserving workspaceBrand', () => {
    const merged = mergeAppearanceConfig(
      {
        mode: 'light',
        accent: 'monochrome',
        radius: 'soft_pill',
        workspaceBrand: {
          appName: 'Skotor Mail',
          logoUrl: null,
          loginSubtitle: '安全自建多域名邮箱',
        },
      },
      {
        mode: 'dark',
        density: 'compact',
      },
    );

    expect(merged.mode).toBe('dark');
    expect(merged.density).toBe('compact');
    expect(merged.accent).toBe('monochrome');
    expect(merged.radius).toBe('soft_pill');
    expect(merged.workspaceBrand?.appName).toBe('Skotor Mail');
  });

  it('rejects invalid accent color values in appearance patch schema', () => {
    expect(
      appearancePatchSchema.safeParse({ scope: 'personal', accent: 'monochrome' }).success,
    ).toBe(true);
    expect(
      appearancePatchSchema.safeParse({ scope: 'personal', accent: '#141517' }).success,
    ).toBe(true);
    expect(
      appearancePatchSchema.safeParse({ scope: 'personal', accent: 'javascript:alert(1)' }).success,
    ).toBe(false);
  });
});

describe('CSRF Same-Origin Guard', () => {
  function fakeReq(method: string, headers: Record<string, string>): NextRequest {
    return {
      method,
      headers: new Headers(headers),
      nextUrl: new URL('https://mail.skotor.com/api/admin/domains'),
    } as unknown as NextRequest;
  }

  it('allows same-origin POST requests and rejects cross-site origins', () => {
    expect(() =>
      assertSameOrigin(
        fakeReq('POST', {
          host: 'mail.skotor.com',
          origin: 'https://mail.skotor.com',
        }),
      ),
    ).not.toThrow();

    expect(() =>
      assertSameOrigin(
        fakeReq('POST', {
          host: 'mail.skotor.com',
          origin: 'https://evil.example.net',
        }),
      ),
    ).toThrow('非法跨站请求来源');
  });

  it('skips origin check on safe GET requests', () => {
    expect(() =>
      assertSameOrigin(
        fakeReq('GET', {
          host: 'mail.skotor.com',
          origin: 'https://other.example.net',
        }),
      ),
    ).not.toThrow();
  });
});
