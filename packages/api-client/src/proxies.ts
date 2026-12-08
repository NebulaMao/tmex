// 自定义代理管理 REST 端点

import type {
  CreateProxyRequest,
  CustomProxy,
  TestProxyResult,
  UpdateProxyRequest,
} from '@tmex/shared';
import { type ApiClient, defaultApiClient, parseApiError } from './client';

export const proxiesQueryKey = ['proxies'] as const;

export interface ProxiesResponse {
  proxies: CustomProxy[];
}

export async function fetchProxies(client: ApiClient = defaultApiClient): Promise<ProxiesResponse> {
  const res = await client.fetch('/api/proxies');
  if (!res.ok) {
    throw new Error(await parseApiError(res, 'Failed to load proxies'));
  }
  return (await res.json()) as ProxiesResponse;
}

export async function createProxy(
  body: CreateProxyRequest,
  errorFallback = 'Failed to create proxy',
  client: ApiClient = defaultApiClient
): Promise<CustomProxy> {
  const res = await client.fetch('/api/proxies', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await parseApiError(res, errorFallback));
  }
  const payload = (await res.json()) as { proxy: CustomProxy };
  return payload.proxy;
}

export async function updateProxy(
  proxyId: string,
  body: UpdateProxyRequest,
  errorFallback = 'Failed to update proxy',
  client: ApiClient = defaultApiClient
): Promise<CustomProxy> {
  const res = await client.fetch(`/api/proxies/${proxyId}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  if (!res.ok) {
    throw new Error(await parseApiError(res, errorFallback));
  }
  const payload = (await res.json()) as { proxy: CustomProxy };
  return payload.proxy;
}

export async function deleteProxy(
  proxyId: string,
  errorFallback = 'Failed to delete proxy',
  client: ApiClient = defaultApiClient
): Promise<void> {
  const res = await client.fetch(`/api/proxies/${proxyId}`, { method: 'DELETE' });
  if (!res.ok) {
    throw new Error(await parseApiError(res, errorFallback));
  }
}

export async function testProxyConnection(
  proxyId: string,
  errorFallback = 'Proxy connection test failed',
  client: ApiClient = defaultApiClient
): Promise<TestProxyResult> {
  const res = await client.fetch(`/api/proxies/${proxyId}/test`, { method: 'POST' });
  if (!res.ok) {
    throw new Error(await parseApiError(res, errorFallback));
  }
  return (await res.json()) as TestProxyResult;
}
