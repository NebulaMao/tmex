import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import net from 'node:net';
import { resolve } from 'node:path';
import type { CustomProxy, Device, TestProxyResult } from '@tmex/shared';
import type { Server } from 'bun';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { getDb as getOrmDb } from '../db/client';
import { handleApiRequest } from './index';

const fakeServer = {} as Server<unknown>;
const mockServers: net.Server[] = [];

beforeAll(() => {
  migrate(getOrmDb(), { migrationsFolder: resolve(import.meta.dir, '../../drizzle') });
});

afterEach(async () => {
  while (mockServers.length > 0) {
    const srv = mockServers.pop();
    if (!srv) continue;
    await new Promise<void>((resolveClose) => srv.close(() => resolveClose()));
  }
});

async function apiJson<T>(
  path: string,
  init: RequestInit = {}
): Promise<{ status: number; body: T }> {
  const req = new Request(`http://localhost:19883${path}`, {
    ...init,
    headers: {
      'Content-Type': 'application/json',
      ...(init.headers ?? {}),
    },
  });
  const res = await handleApiRequest(req, fakeServer);
  const body = (await res.json()) as T;
  return { status: res.status, body };
}

describe('proxies & device jump/proxy API', () => {
  test('CRUD /api/proxies with validation and password clearing', async () => {
    const bad = await apiJson<{ error: string }>('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({ name: '', type: 'socks5', host: '127.0.0.1', port: 1080 }),
    });
    expect(bad.status).toBe(400);

    const badType = await apiJson<{ error: string }>('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({ name: 'Bad', type: 'ftp', host: '127.0.0.1', port: 1080 }),
    });
    expect(badType.status).toBe(400);

    const created = await apiJson<{ proxy: CustomProxy }>('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Office SOCKS',
        type: 'socks5',
        host: '127.0.0.1',
        port: 1080,
        username: 'u1',
        password: 'p1',
      }),
    });
    expect(created.status).toBe(201);
    expect(created.body.proxy.hasPassword).toBe(true);
    expect((created.body.proxy as unknown as Record<string, unknown>).passwordEnc).toBeUndefined();
    const proxyId = created.body.proxy.id;

    const listed = await apiJson<{ proxies: CustomProxy[] }>('/api/proxies');
    expect(listed.status).toBe(200);
    expect(listed.body.proxies.some((p) => p.id === proxyId)).toBe(true);

    const updated = await apiJson<{ proxy: CustomProxy }>(`/api/proxies/${proxyId}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: 'Office HTTP', type: 'http', port: 8080, clearPassword: true }),
    });
    expect(updated.status).toBe(200);
    expect(updated.body.proxy.name).toBe('Office HTTP');
    expect(updated.body.proxy.type).toBe('http');
    expect(updated.body.proxy.port).toBe(8080);
    expect(updated.body.proxy.hasPassword).toBe(false);

    const deleted = await apiJson<{ success: boolean }>(`/api/proxies/${proxyId}`, {
      method: 'DELETE',
    });
    expect(deleted.status).toBe(200);
    expect(deleted.body.success).toBe(true);
  });

  test('POST /api/proxies/:id/test verifies real SOCKS5 proxy handshake', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write(Buffer.from([0x05, 0x00]));
      });
    });
    mockServers.push(server);
    const port = await new Promise<number>((resolvePort, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        resolvePort(typeof addr === 'object' && addr ? addr.port : 0);
      });
    });

    const created = await apiJson<{ proxy: CustomProxy }>('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Local Test SOCKS5',
        type: 'socks5',
        host: '127.0.0.1',
        port,
      }),
    });
    const proxyId = created.body.proxy.id;

    const tested = await apiJson<TestProxyResult>(`/api/proxies/${proxyId}/test`, {
      method: 'POST',
    });
    expect(tested.status).toBe(200);
    expect(tested.body.success).toBe(true);

    await apiJson(`/api/proxies/${proxyId}`, { method: 'DELETE' });
  });

  test('device jump/proxy validation, cycle detection, and 409 delete protection', async () => {
    const proxyRes = await apiJson<{ proxy: CustomProxy }>('/api/proxies', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Edge Proxy',
        type: 'socks5',
        host: '127.0.0.1',
        port: 1081,
      }),
    });
    const proxyId = proxyRes.body.proxy.id;

    const bastionRes = await apiJson<{ device: Device }>('/api/devices', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Bastion',
        type: 'ssh',
        host: '10.0.0.1',
        port: 22,
        username: 'ops',
        authMode: 'agent',
        proxyMode: 'customProxy',
        proxyId,
      }),
    });
    expect(bastionRes.status).toBe(201);
    const bastionId = bastionRes.body.device.id;
    expect(bastionRes.body.device.proxyMode).toBe('customProxy');
    expect(bastionRes.body.device.proxyId).toBe(proxyId);

    const targetRes = await apiJson<{ device: Device }>('/api/devices', {
      method: 'POST',
      body: JSON.stringify({
        name: 'Inner DB',
        type: 'ssh',
        host: '10.0.1.5',
        port: 22,
        username: 'db',
        authMode: 'agent',
        proxyMode: 'jumpDevice',
        jumpDeviceId: bastionId,
      }),
    });
    expect(targetRes.status).toBe(201);
    const targetId = targetRes.body.device.id;

    // 尝试将 Bastion 的跳板机设为 Inner DB（成环）→ 400
    const cycleRes = await apiJson<{ error: string }>(`/api/devices/${bastionId}`, {
      method: 'PATCH',
      body: JSON.stringify({
        proxyMode: 'jumpDevice',
        jumpDeviceId: targetId,
      }),
    });
    expect(cycleRes.status).toBe(400);

    // 删除被 Bastion 引用的代理 → 409
    const delProxyConflict = await apiJson<{ error: string }>(`/api/proxies/${proxyId}`, {
      method: 'DELETE',
    });
    expect(delProxyConflict.status).toBe(409);
    expect(delProxyConflict.body.error).toContain('Bastion');

    // 删除被 Inner DB 引用的跳板机 → 409
    const delJumpConflict = await apiJson<{ error: string }>(`/api/devices/${bastionId}`, {
      method: 'DELETE',
    });
    expect(delJumpConflict.status).toBe(409);
    expect(delJumpConflict.body.error).toContain('Inner DB');

    // 按依赖顺序清理
    expect((await apiJson(`/api/devices/${targetId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await apiJson(`/api/devices/${bastionId}`, { method: 'DELETE' })).status).toBe(200);
    expect((await apiJson(`/api/proxies/${proxyId}`, { method: 'DELETE' })).status).toBe(200);
  });
});
