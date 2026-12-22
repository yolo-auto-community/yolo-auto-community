import type { DatabaseSync } from 'node:sqlite';

export type Plan = {
  id: string;
  name: string;
  price: string;
  dailyTokens: number;
  requestsPerMinute: number;
  concurrency: number;
  context: number;
};
export type GlobalLimits = {
  concurrency: number;
  requestsPerMinute: number;
  maxSignupsPerIpHour: number;
  maxSignupsGlobalHour: number;
};
export type EmergencyControls = {
  inferencePaused: boolean;
  communityPaused: boolean;
  readOnlyMode: boolean;
  reason: string;
  updatedAt: number;
};
export type User = {
  id: string;
  email: string;
  admin: boolean;
  handle?: string;
  publisherHandle: string;
  hasPassword: boolean;
  oauthProvider: string | null;
  enabled: boolean;
  plan: string;
  mfaEnabled: boolean;
  verifiedPublisher: boolean;
  communityConsentAt: number | null;
  claimed: boolean;
};
export type SessionInfo = {
  user: User;
  tokenHash: string;
  mfaVerified: boolean;
  reauthAt: number;
};
export type Provider = { url: string; key?: string };
export type Model = {
  id: string;
  provider: string;
  upstream: string;
  profile: 'openai' | 'qwen' | 'deepseek';
  context: number;
  plans: string[];
  enabled: boolean;
};
export type Endpoint = {
  id: string;
  ownerId: string;
  owner?: string;
  verifiedPublisher?: boolean;
  model: string;
  upstream: string;
  revision: string | null;
  profile: Model['profile'];
  context: number;
  visibility: 'public' | 'private';
  enabled: boolean;
  suspended: boolean;
  suspendedReason: string;
  routingVersion: number;
  createdAt: number;
};
export type WorkerLocalPolicy = {
  maxConcurrency: number;
  maxRequestBytes: number;
  maxTokens: number | null;
  maxRpm: number;
  requestTimeoutMs: number;
  allowTools: boolean;
  allowImages: boolean;
  pinnedModel: string | null;
};
export type Worker = {
  id: string;
  endpointId: string;
  ownerId: string;
  name: string;
  capacity: number;
  draining: boolean;
  online: boolean;
  active: number;
  createdAt: number;
  connectorVersion?: string;
  verifiedModel?: boolean;
  localPolicy?: WorkerLocalPolicy | null;
};
export type TrustScope = 'operator' | 'community' | 'all';
export type Usage = { inputTokens: number; cacheHitTokens: number; outputTokens: number; totalTokens: number };
export type Context = {
  db: DatabaseSync;
  origin: string;
  env: NodeJS.ProcessEnv;
  plans: Plan[];
  providers: Map<string, Provider>;
  fetch: typeof fetch;
  globalLimits: GlobalLimits;
};
