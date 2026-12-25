'use client';

import React from 'react';
import { useTheme } from '@/components/theme/theme-provider';
import { cn, resolveDomainColor } from '@/lib/utils';

export function DomainBadge({
  domainName,
  badgeColor,
  className,
  title,
}: {
  domainName: string;
  badgeColor: string;
  className?: string;
  title?: string;
}) {
  const { appearance, resolvedTheme } = useTheme();
  const colorMeta = resolveDomainColor(badgeColor);
  const isTinted = appearance.domainBadgeStyle === 'tinted_pill';

  const tintedStyle: React.CSSProperties | undefined = isTinted
    ? resolvedTheme === 'dark'
      ? {
          backgroundColor: `${colorMeta.dotHex}28`,
          color: '#F3F4F6',
          borderColor: `${colorMeta.dotHex}55`,
        }
      : {
          backgroundColor: colorMeta.tintedLightBg,
          color: colorMeta.tintedLightFg,
          borderColor: colorMeta.tintedLightBorder,
        }
    : undefined;

  return (
    <span
      title={title ?? domainName}
      style={tintedStyle}
      className={cn(
        'inline-flex items-center gap-1.5 rounded-pill border border-border bg-background px-2.5 py-0.5 text-[11px] font-semibold text-foreground/85 whitespace-nowrap',
        className,
      )}
    >
      <span
        className="h-1.5 w-1.5 shrink-0 rounded-full"
        style={{ backgroundColor: colorMeta.dotHex }}
      />
      <span>{domainName}</span>
    </span>
  );
}
