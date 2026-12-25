'use client';

import React, { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { DEFAULT_APPEARANCE_CONFIG, type AppearanceConfig } from '@/lib/contracts';

interface ThemeContextValue {
  appearance: AppearanceConfig;
  resolvedTheme: 'light' | 'dark';
  setAppearance: (next: AppearanceConfig) => void;
  toggleMode: () => void;
}

const ThemeContext = createContext<ThemeContextValue>({
  appearance: DEFAULT_APPEARANCE_CONFIG,
  resolvedTheme: 'light',
  setAppearance: () => {},
  toggleMode: () => {},
});

function hexToHslString(hex: string): string | null {
  const clean = hex.replace('#', '');
  if (clean.length !== 6) return null;
  const r = parseInt(clean.slice(0, 2), 16) / 255;
  const g = parseInt(clean.slice(2, 4), 16) / 255;
  const b = parseInt(clean.slice(4, 6), 16) / 255;

  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  let h = 0;
  let s = 0;
  const l = (max + min) / 2;

  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    switch (max) {
      case r:
        h = (g - b) / d + (g < b ? 6 : 0);
        break;
      case g:
        h = (b - r) / d + 2;
        break;
      default:
        h = (r - g) / d + 4;
        break;
    }
    h /= 6;
  }

  return `${Math.round(h * 360)} ${Math.round(s * 100)}% ${Math.round(l * 100)}%`;
}

function applyAppearanceToDocument(config: AppearanceConfig, resolvedTheme: 'light' | 'dark'): void {
  const root = document.documentElement;
  root.setAttribute('data-theme', resolvedTheme);
  root.setAttribute('data-density', config.density);
  root.setAttribute('data-radius', config.radius);
  root.setAttribute('data-badge', config.domainBadgeStyle);

  const presets = new Set(['monochrome', 'indigo', 'emerald', 'amber']);
  if (presets.has(config.accent)) {
    root.setAttribute('data-accent', config.accent);
    root.style.removeProperty('--primary');
    root.style.removeProperty('--primary-foreground');
  } else if (/^#[0-9a-fA-F]{6}$/.test(config.accent)) {
    root.setAttribute('data-accent', 'custom');
    const hsl = hexToHslString(config.accent);
    if (hsl) {
      root.style.setProperty('--primary', hsl);
      root.style.setProperty('--primary-foreground', '0 0% 100%');
    }
  } else {
    root.setAttribute('data-accent', 'monochrome');
    root.style.removeProperty('--primary');
    root.style.removeProperty('--primary-foreground');
  }
}

export function ThemeProvider({
  initialAppearance,
  children,
}: {
  initialAppearance: AppearanceConfig;
  children: React.ReactNode;
}) {
  const [appearance, setAppearanceState] = useState<AppearanceConfig>(initialAppearance);
  const [systemDark, setSystemDark] = useState(false);

  useEffect(() => {
    const mq = window.matchMedia('(prefers-color-scheme: dark)');
    setSystemDark(mq.matches);
    const handler = (e: MediaQueryListEvent) => setSystemDark(e.matches);
    mq.addEventListener('change', handler);
    return () => mq.removeEventListener('change', handler);
  }, []);

  const resolvedTheme: 'light' | 'dark' =
    appearance.mode === 'system' ? (systemDark ? 'dark' : 'light') : appearance.mode;

  useEffect(() => {
    applyAppearanceToDocument(appearance, resolvedTheme);
  }, [appearance, resolvedTheme]);

  const setAppearance = useCallback((next: AppearanceConfig) => {
    setAppearanceState(next);
  }, []);

  const toggleMode = useCallback(() => {
    setAppearanceState((prev) => {
      const nextMode =
        prev.mode === 'dark' || (prev.mode === 'system' && systemDark) ? 'light' : 'dark';
      return { ...prev, mode: nextMode };
    });
  }, [systemDark]);

  return (
    <ThemeContext.Provider value={{ appearance, resolvedTheme, setAppearance, toggleMode }}>
      {children}
    </ThemeContext.Provider>
  );
}

export function useTheme() {
  return useContext(ThemeContext);
}
