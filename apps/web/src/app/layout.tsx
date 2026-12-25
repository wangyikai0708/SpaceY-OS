import type { Metadata } from 'next';
import { ThemeProvider } from '@/components/theme/theme-provider';
import { DEFAULT_APPEARANCE_CONFIG } from '@/lib/contracts';
import { getWorkspaceAppearance } from '@/lib/server/appearance';
import './globals.css';

export const metadata: Metadata = {
  title: 'SpaceY Mail · 多域名自建邮箱管理系统',
  description: '极简黑白灰单色系多域名自建邮箱工作台与管理中心',
};

export default async function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  let appearance = DEFAULT_APPEARANCE_CONFIG;
  try {
    appearance = await getWorkspaceAppearance();
  } catch {
    appearance = DEFAULT_APPEARANCE_CONFIG;
  }

  const initialTheme = appearance.mode === 'dark' ? 'dark' : 'light';

  return (
    <html
      lang="zh-CN"
      data-theme={initialTheme}
      data-accent={appearance.accent}
      data-density={appearance.density}
      data-radius={appearance.radius}
      data-badge={appearance.domainBadgeStyle}
      suppressHydrationWarning
    >
      <body className="min-h-screen bg-canvas text-foreground antialiased">
        <ThemeProvider initialAppearance={appearance}>{children}</ThemeProvider>
      </body>
    </html>
  );
}
