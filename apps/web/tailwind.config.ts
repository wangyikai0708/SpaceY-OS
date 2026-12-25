import type { Config } from 'tailwindcss';

const config: Config = {
  darkMode: ['selector', '[data-theme="dark"]'],
  content: [
    './src/pages/**/*.{js,ts,jsx,tsx,mdx}',
    './src/components/**/*.{js,ts,jsx,tsx,mdx}',
    './src/app/**/*.{js,ts,jsx,tsx,mdx}',
  ],
  theme: {
    extend: {
      colors: {
        canvas: 'hsl(var(--canvas))',
        background: 'hsl(var(--background))',
        foreground: 'hsl(var(--foreground))',
        'surface-panel-top': 'hsl(var(--surface-panel-top))',
        'surface-panel-bot': 'hsl(var(--surface-panel-bot))',
        'surface-subtle': 'hsl(var(--surface-subtle))',
        'surface-elevated': 'hsl(var(--surface-elevated))',
        muted: {
          DEFAULT: 'hsl(var(--muted))',
          foreground: 'hsl(var(--muted-foreground))',
        },
        border: 'hsl(var(--border))',
        'border-strong': 'hsl(var(--border-strong))',
        'tree-line': 'hsl(var(--tree-line))',
        ring: 'hsl(var(--ring))',
        primary: {
          DEFAULT: 'hsl(var(--primary))',
          foreground: 'hsl(var(--primary-foreground))',
        },
        status: {
          'success-bg': 'hsl(var(--status-success-bg))',
          'success-fg': 'hsl(var(--status-success-fg))',
          'warning-bg': 'hsl(var(--status-warning-bg))',
          'warning-fg': 'hsl(var(--status-warning-fg))',
          'danger-bg': 'hsl(var(--status-danger-bg))',
          'danger-fg': 'hsl(var(--status-danger-fg))',
        },
      },
      borderRadius: {
        panel: 'var(--radius-panel)',
        card: 'var(--radius-card)',
        control: 'var(--radius-control)',
        pill: 'var(--radius-pill)',
      },
      fontFamily: {
        sans: [
          'var(--font-jakarta)',
          'PingFang SC',
          'HarmonyOS Sans SC',
          'Hiragino Sans GB',
          'Microsoft YaHei',
          'system-ui',
          'sans-serif',
        ],
        mono: [
          'var(--font-mono)',
          'ui-monospace',
          'SFMono-Regular',
          'Menlo',
          'Consolas',
          'monospace',
        ],
      },
      boxShadow: {
        panel: 'var(--shadow-panel)',
        card: 'var(--shadow-card)',
        modal: 'var(--shadow-modal)',
      },
    },
  },
  plugins: [],
};

export default config;
