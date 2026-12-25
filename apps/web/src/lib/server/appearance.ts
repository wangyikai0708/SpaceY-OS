import { z } from 'zod';
import {
  DEFAULT_APPEARANCE_CONFIG,
  type AppearanceConfig,
  type WorkspaceBrandConfig,
} from '@/lib/contracts';
import type { DbRunner } from './db';
import { query } from './db';

export const workspaceBrandSchema = z.object({
  appName: z.string().trim().min(1, '工作区名称不能为空').max(48),
  logoUrl: z
    .string()
    .trim()
    .max(512)
    .refine(
      (v) => v === '' || v.startsWith('https://') || v.startsWith('http://') || v.startsWith('/') || v.startsWith('data:image/'),
      'Logo URL 格式无效',
    )
    .nullable()
    .optional(),
  loginSubtitle: z.string().trim().max(120).optional(),
});

export const appearancePatchSchema = z.object({
  scope: z.enum(['personal', 'workspace']).default('personal'),
  mode: z.enum(['system', 'light', 'dark']).optional(),
  accent: z
    .string()
    .trim()
    .refine(
      (v) =>
        ['monochrome', 'indigo', 'emerald', 'amber'].includes(v) ||
        /^#[0-9a-fA-F]{6}$/.test(v),
      '不支持的强调色格式',
    )
    .optional(),
  domainBadgeStyle: z.enum(['mono_dot', 'tinted_pill']).optional(),
  layout: z.enum(['three_pane', 'minimal_list']).optional(),
  density: z.enum(['compact', 'comfortable', 'spacious']).optional(),
  radius: z.enum(['soft_pill', 'balanced', 'sharp']).optional(),
  workspaceBrand: workspaceBrandSchema.optional(),
});

export function mergeAppearanceConfig(
  workspaceConfig?: Partial<AppearanceConfig> | null,
  userOverride?: Partial<AppearanceConfig> | null,
): AppearanceConfig {
  const brand: WorkspaceBrandConfig = {
    appName:
      workspaceConfig?.workspaceBrand?.appName ||
      DEFAULT_APPEARANCE_CONFIG.workspaceBrand!.appName,
    logoUrl:
      workspaceConfig?.workspaceBrand?.logoUrl !== undefined
        ? workspaceConfig.workspaceBrand.logoUrl
        : DEFAULT_APPEARANCE_CONFIG.workspaceBrand!.logoUrl,
    loginSubtitle:
      workspaceConfig?.workspaceBrand?.loginSubtitle ??
      DEFAULT_APPEARANCE_CONFIG.workspaceBrand!.loginSubtitle,
  };

  return {
    mode: userOverride?.mode ?? workspaceConfig?.mode ?? DEFAULT_APPEARANCE_CONFIG.mode,
    accent: userOverride?.accent ?? workspaceConfig?.accent ?? DEFAULT_APPEARANCE_CONFIG.accent,
    domainBadgeStyle:
      userOverride?.domainBadgeStyle ??
      workspaceConfig?.domainBadgeStyle ??
      DEFAULT_APPEARANCE_CONFIG.domainBadgeStyle,
    layout: userOverride?.layout ?? workspaceConfig?.layout ?? DEFAULT_APPEARANCE_CONFIG.layout,
    density: userOverride?.density ?? workspaceConfig?.density ?? DEFAULT_APPEARANCE_CONFIG.density,
    radius: userOverride?.radius ?? workspaceConfig?.radius ?? DEFAULT_APPEARANCE_CONFIG.radius,
    workspaceBrand: brand,
  };
}

export async function getWorkspaceAppearance(
  db: DbRunner = { query },
): Promise<AppearanceConfig> {
  try {
    const res = await db.query<{ appearance_config: Partial<AppearanceConfig> }>(
      'SELECT appearance_config FROM workspace_settings WHERE id = 1',
    );
    return mergeAppearanceConfig(res.rows[0]?.appearance_config ?? null, null);
  } catch {
    return DEFAULT_APPEARANCE_CONFIG;
  }
}

export async function updateWorkspaceAppearance(
  patch: Partial<AppearanceConfig>,
  db: DbRunner = { query },
): Promise<AppearanceConfig> {
  const current = await getWorkspaceAppearance(db);
  const next: AppearanceConfig = {
    ...current,
    ...(patch.mode !== undefined ? { mode: patch.mode } : {}),
    ...(patch.accent !== undefined ? { accent: patch.accent } : {}),
    ...(patch.domainBadgeStyle !== undefined ? { domainBadgeStyle: patch.domainBadgeStyle } : {}),
    ...(patch.layout !== undefined ? { layout: patch.layout } : {}),
    ...(patch.density !== undefined ? { density: patch.density } : {}),
    ...(patch.radius !== undefined ? { radius: patch.radius } : {}),
    ...(patch.workspaceBrand !== undefined
      ? {
          workspaceBrand: {
            appName: patch.workspaceBrand.appName,
            logoUrl: patch.workspaceBrand.logoUrl || null,
            loginSubtitle: patch.workspaceBrand.loginSubtitle ?? '',
          },
        }
      : {}),
  };

  await db.query(
    `INSERT INTO workspace_settings (id, appearance_config, updated_at)
     VALUES (1, $1::jsonb, NOW())
     ON CONFLICT (id) DO UPDATE
     SET appearance_config = EXCLUDED.appearance_config, updated_at = NOW()`,
    [JSON.stringify(next)],
  );

  return next;
}
