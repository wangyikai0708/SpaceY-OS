import { getServerEnv } from '@/lib/server/env';
import { StalwartJmapClient } from './client';
import { getSingletonMockJmapProvider } from './mock-provider';
import type { MailProvider } from './types';

export * from './types';
export * from './body-resolver';
export { StalwartJmapClient, parseAuthenticationResults, parseSearchQueryText } from './client';
export { MockJmapProvider, getSingletonMockJmapProvider } from './mock-provider';

export function createMailProvider(): MailProvider {
  const env = getServerEnv();
  if (env.stalwartJmapMode === 'mock') {
    return getSingletonMockJmapProvider();
  }
  return new StalwartJmapClient({
    baseUrl: env.stalwartApiUrl,
    authMode: env.stalwartJmapAuthMode,
    masterUser: env.stalwartJmapMasterUser,
    masterPassword: env.stalwartJmapMasterPassword,
    adminUser: env.stalwartAdminUser,
    adminPassword: env.stalwartAdminPassword,
  });
}
