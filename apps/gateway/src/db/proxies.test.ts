import { beforeAll, describe, expect, test } from 'bun:test';
import { resolve } from 'node:path';
import type { Device } from '@tmex/shared';
import { migrate } from 'drizzle-orm/bun-sqlite/migrator';
import { getDb as getOrmDb } from './client';
import {
  createDevice,
  createProxy,
  deleteProxy,
  getAllProxies,
  getDeviceById,
  getDevicesByJumpDeviceId,
  getDevicesByProxyId,
  getDownstreamDeviceIds,
  getProxyById,
  getProxyRecordById,
  updateDevice,
  updateProxy,
} from './index';

beforeAll(() => {
  migrate(getOrmDb(), { migrationsFolder: resolve(import.meta.dir, '../../drizzle') });
});

function makeSshDevice(id: string, name: string, extra: Partial<Device> = {}): Device {
  const now = new Date().toISOString();
  return {
    id,
    name,
    type: 'ssh',
    host: `${id}.internal`,
    port: 22,
    username: 'root',
    session: 'tmex',
    authMode: 'agent',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

describe('proxies and device proxy/jump persistence', () => {
  test('CRUD proxies with password masking and clearing', () => {
    const now = new Date().toISOString();
    createProxy({
      id: 'px-1',
      name: 'Office SOCKS5',
      type: 'socks5',
      host: '127.0.0.1',
      port: 1080,
      username: 'alice',
      passwordEnc: 'enc-secret',
      createdAt: now,
      updatedAt: now,
    });

    const pub = getProxyById('px-1');
    expect(pub).not.toBeNull();
    expect(pub?.name).toBe('Office SOCKS5');
    expect(pub?.type).toBe('socks5');
    expect(pub?.host).toBe('127.0.0.1');
    expect(pub?.port).toBe(1080);
    expect(pub?.username).toBe('alice');
    expect(pub?.hasPassword).toBe(true);
    expect((pub as unknown as Record<string, unknown>).passwordEnc).toBeUndefined();

    const rec = getProxyRecordById('px-1');
    expect(rec?.passwordEnc).toBe('enc-secret');

    expect(getAllProxies().some((p) => p.id === 'px-1')).toBe(true);

    updateProxy('px-1', {
      name: 'Office HTTP',
      type: 'http',
      port: 8080,
      passwordEnc: null,
    });
    const updated = getProxyById('px-1');
    expect(updated?.name).toBe('Office HTTP');
    expect(updated?.type).toBe('http');
    expect(updated?.port).toBe(8080);
    expect(updated?.hasPassword).toBe(false);

    deleteProxy('px-1');
    expect(getProxyById('px-1')).toBeNull();
  });

  test('device proxyMode / jumpDeviceId / proxyId persistence and downstream lookup', () => {
    const now = new Date().toISOString();
    createProxy({
      id: 'px-chain',
      name: 'Corp Proxy',
      type: 'socks5',
      host: '10.0.0.1',
      port: 1080,
      createdAt: now,
      updatedAt: now,
    });

    createDevice(
      makeSshDevice('hop-1', 'Bastion 1', {
        proxyMode: 'customProxy',
        proxyId: 'px-chain',
      })
    );
    createDevice(
      makeSshDevice('hop-2', 'Bastion 2', {
        proxyMode: 'jumpDevice',
        jumpDeviceId: 'hop-1',
      })
    );
    createDevice(
      makeSshDevice('target-1', 'App Server', {
        proxyMode: 'jumpDevice',
        jumpDeviceId: 'hop-2',
      })
    );

    const h1 = getDeviceById('hop-1');
    expect(h1?.proxyMode).toBe('customProxy');
    expect(h1?.proxyId).toBe('px-chain');
    expect(h1?.jumpDeviceId).toBeUndefined();

    const h2 = getDeviceById('hop-2');
    expect(h2?.proxyMode).toBe('jumpDevice');
    expect(h2?.jumpDeviceId).toBe('hop-1');

    expect(getDevicesByProxyId('px-chain').map((d) => d.id)).toEqual(['hop-1']);
    expect(getDevicesByJumpDeviceId('hop-1').map((d) => d.id)).toEqual(['hop-2']);

    const downstreamFromHop1 = getDownstreamDeviceIds({ jumpDeviceId: 'hop-1' }).sort();
    expect(downstreamFromHop1).toEqual(['hop-2', 'target-1']);

    const downstreamFromProxy = getDownstreamDeviceIds({ proxyId: 'px-chain' }).sort();
    expect(downstreamFromProxy).toEqual(['hop-1', 'hop-2', 'target-1']);

    updateDevice('target-1', { proxyMode: 'none', jumpDeviceId: null, proxyId: null });
    const cleared = getDeviceById('target-1');
    expect(cleared?.proxyMode).toBe('none');
    expect(cleared?.jumpDeviceId).toBeUndefined();
    expect(cleared?.proxyId).toBeUndefined();
  });
});
