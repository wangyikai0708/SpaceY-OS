import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}

export interface DomainColorMeta {
  key: string;
  label: string;
  dotHex: string;
  tintedLightBg: string;
  tintedLightFg: string;
  tintedLightBorder: string;
}

export const DOMAIN_COLOR_PRESETS: DomainColorMeta[] = [
  {
    key: 'violet',
    label: '品牌紫',
    dotHex: '#7C3AED',
    tintedLightBg: '#F3E8FF',
    tintedLightFg: '#6D28D9',
    tintedLightBorder: '#DDD6FE',
  },
  {
    key: 'sky',
    label: '晴空蓝',
    dotHex: '#0284C7',
    tintedLightBg: '#E0F2FE',
    tintedLightFg: '#0369A1',
    tintedLightBorder: '#BAE6FD',
  },
  {
    key: 'emerald',
    label: '翡翠绿',
    dotHex: '#059669',
    tintedLightBg: '#D1FAE5',
    tintedLightFg: '#047857',
    tintedLightBorder: '#A7F3D0',
  },
  {
    key: 'amber',
    label: '琥珀金',
    dotHex: '#D97706',
    tintedLightBg: '#FEF3C7',
    tintedLightFg: '#B45309',
    tintedLightBorder: '#FDE68A',
  },
  {
    key: 'rose',
    label: '珊瑚玫红',
    dotHex: '#E11D48',
    tintedLightBg: '#FFE4E6',
    tintedLightFg: '#BE123C',
    tintedLightBorder: '#FECDD3',
  },
  {
    key: 'teal',
    label: '青瓷青',
    dotHex: '#0D9488',
    tintedLightBg: '#CCFBF1',
    tintedLightFg: '#0F766E',
    tintedLightBorder: '#99F6E4',
  },
  {
    key: 'orange',
    label: '活力橙',
    dotHex: '#EA580C',
    tintedLightBg: '#FFEDD5',
    tintedLightFg: '#C2410C',
    tintedLightBorder: '#FED7AA',
  },
  {
    key: 'obsidian',
    label: '纯黑单色',
    dotHex: '#141517',
    tintedLightBg: '#F1F5F9',
    tintedLightFg: '#141517',
    tintedLightBorder: '#CBD5E1',
  },
  {
    key: 'slate',
    label: '冷岩灰',
    dotHex: '#475569',
    tintedLightBg: '#F1F5F9',
    tintedLightFg: '#334155',
    tintedLightBorder: '#CBD5E1',
  },
];

export function resolveDomainColor(colorKey: string): DomainColorMeta {
  const found = DOMAIN_COLOR_PRESETS.find((p) => p.key === colorKey);
  if (found) return found;
  if (/^#[0-9a-fA-F]{6}$/.test(colorKey)) {
    return {
      key: colorKey,
      label: colorKey,
      dotHex: colorKey,
      tintedLightBg: '#F3F4F6',
      tintedLightFg: '#141517',
      tintedLightBorder: '#E5E7EB',
    };
  }
  return DOMAIN_COLOR_PRESETS[0]!;
}

export function formatBytes(bytes: number): string {
  if (bytes === 0) return '不限';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx += 1;
  }
  return `${val >= 10 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatUsedBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  return formatBytes(bytes);
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '—';
  try {
    return new Intl.DateTimeFormat('zh-CN', {
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hour12: false,
    }).format(new Date(iso));
  } catch {
    return iso;
  }
}

export function formatDuration(seconds: number | null | undefined): string {
  if (seconds === null || seconds === undefined) return '0s';
  if (seconds < 60) return `${Math.floor(seconds)}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${Math.floor(seconds % 60)}s`;
  const hours = Math.floor(seconds / 3600);
  const mins = Math.floor((seconds % 3600) / 60);
  return `${hours}h ${mins}m`;
}
