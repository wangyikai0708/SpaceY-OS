import * as React from 'react';
import { cva, type VariantProps } from 'class-variance-authority';
import { cn } from '@/lib/utils';

const badgeVariants = cva(
  'inline-flex items-center gap-1.5 rounded-pill border px-2.5 py-0.5 text-[11px] font-semibold whitespace-nowrap',
  {
    variants: {
      variant: {
        neutral: 'border-border bg-background text-foreground/80',
        primary: 'border-transparent bg-primary text-primary-foreground',
        success: 'border-status-success-fg/20 bg-status-success-bg text-status-success-fg',
        warning: 'border-status-warning-fg/25 bg-status-warning-bg text-status-warning-fg',
        danger: 'border-status-danger-fg/20 bg-status-danger-bg text-status-danger-fg',
      },
    },
    defaultVariants: {
      variant: 'neutral',
    },
  },
);

export interface BadgeProps
  extends React.HTMLAttributes<HTMLSpanElement>,
    VariantProps<typeof badgeVariants> {}

export function Badge({ className, variant, ...props }: BadgeProps) {
  return <span className={cn(badgeVariants({ variant }), className)} {...props} />;
}
