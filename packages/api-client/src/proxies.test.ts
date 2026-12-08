import { describe, expect, test } from 'bun:test';
import { ApiClient } from './client';
import {
  createProxy,
  deleteProxy,
  fetchProxies,
  testProxyConnection,
  updateProxy,
} from './proxies';

class StubApiClient extends ApiClient {
  calls: Array<{ path: string; init?: RequestInit }> = [];
  constructor(responses: Response[]) {
    super('', async (url, init) => {
      this.calls.push({ path: url, init });
      return responses.shift() ?? new Response('{}', { status: 200 });
    });
  }
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

describe('proxies api-client', () => {
  test('fetchProxies / createProxy / updateProxy / deleteProxy / testProxyConnection', async () => {
    const proxy = {
      id: 'p1',
      name: 'SOCKS',
      type: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      hasPassword: false,
      createdAt: '',
      updatedAt: '',
    };
    const client = new StubApiClient([
      jsonResponse({ proxies: [proxy] }),
      jsonResponse({ proxy }, 201),
      jsonResponse({ proxy: { ...proxy, port: 1081 } }),
      jsonResponse({ success: true, message: 'ok' }),
      jsonResponse({ success: true }),
    ]);

    const list = await fetchProxies(client);
    expect(list.proxies).toHaveLength(1);
    expect(client.calls[0]?.path).toBe('/api/proxies');

    const created = await createProxy(
      { name: 'SOCKS', type: 'socks5', host: '127.0.0.1', port: 1080 },
      undefined,
      client
    );
    expect(created.id).toBe('p1');
    expect(client.calls[1]?.init?.method).toBe('POST');

    const updated = await updateProxy('p1', { port: 1081 }, undefined, client);
    expect(updated.port).toBe(1081);
    expect(client.calls[2]?.path).toBe('/api/proxies/p1');

    const tested = await testProxyConnection('p1', undefined, client);
    expect(tested.success).toBe(true);
    expect(client.calls[3]?.path).toBe('/api/proxies/p1/test');

    await deleteProxy('p1', undefined, client);
    expect(client.calls[4]?.init?.method).toBe('DELETE');
  });

  test('deleteProxy surfaces 409 server error message', async () => {
    const client = new StubApiClient([jsonResponse({ error: 'Proxy in use' }, 409)]);
    await expect(deleteProxy('p1', 'fallback', client)).rejects.toThrow('Proxy in use');
  });
});
