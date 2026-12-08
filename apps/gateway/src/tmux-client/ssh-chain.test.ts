import { describe, expect, test } from 'bun:test';
import { EventEmitter } from 'node:events';
import net from 'node:net';
import { PassThrough } from 'node:stream';
import type { Device } from '@tmex/shared';
import type { Client, ClientChannel, ConnectConfig } from 'ssh2';
import type { CustomProxyRecord } from '../db';
import {
  DeviceProxyValidationError,
  MAX_SSH_JUMP_HOPS,
  connectSshChain,
  openTargetTcpBridge,
  resolveSshHopChain,
  validateDeviceProxyConfig,
} from './ssh-chain';

function makeDevice(id: string, extra: Partial<Device> = {}): Device {
  const now = new Date().toISOString();
  return {
    id,
    name: `dev-${id}`,
    type: 'ssh',
    host: `${id}.internal`,
    port: 22,
    username: 'root',
    session: 'tmex',
    authMode: 'agent',
    proxyMode: 'none',
    sortOrder: 0,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

function makeProxy(id: string, extra: Partial<CustomProxyRecord> = {}): CustomProxyRecord {
  const now = new Date().toISOString();
  return {
    id,
    name: `proxy-${id}`,
    type: 'socks5',
    host: '127.0.0.1',
    port: 1080,
    hasPassword: false,
    createdAt: now,
    updatedAt: now,
    ...extra,
  };
}

class FakeSshClient extends EventEmitter {
  connectConfig: ConnectConfig | null = null;
  ended = false;
  forwardCalls: Array<{ srcIP: string; srcPort: number; dstIP: string; dstPort: number }> = [];
  failConnectWith?: Error;
  failForwardWith?: Error;
  forwardChannelFactory?: () => PassThrough;

  connect(cfg: ConnectConfig): this {
    this.connectConfig = cfg;
    queueMicrotask(() => {
      if (this.failConnectWith) {
        this.emit('error', this.failConnectWith);
      } else {
        this.emit('ready');
      }
    });
    return this;
  }

  forwardOut(
    srcIP: string,
    srcPort: number,
    dstIP: string,
    dstPort: number,
    cb: (err: Error | undefined, channel: ClientChannel) => void
  ): void {
    this.forwardCalls.push({ srcIP, srcPort, dstIP, dstPort });
    queueMicrotask(() => {
      if (this.failForwardWith) {
        cb(this.failForwardWith, undefined as unknown as ClientChannel);
        return;
      }
      const ch = this.forwardChannelFactory ? this.forwardChannelFactory() : new PassThrough();
      cb(undefined, ch as unknown as ClientChannel);
    });
  }

  end(): this {
    this.ended = true;
    return this;
  }
}

describe('validateDeviceProxyConfig', () => {
  test('validates direct, customProxy, and multi-hop jumpDevice configs', () => {
    const px = makeProxy('p1');
    const hop1 = makeDevice('h1', { proxyMode: 'customProxy', proxyId: 'p1' });
    const hop2 = makeDevice('h2', { proxyMode: 'jumpDevice', jumpDeviceId: 'h1' });
    const devices = new Map<string, Device>([
      ['h1', hop1],
      ['h2', hop2],
    ]);
    const proxies = new Map<string, CustomProxyRecord>([['p1', px]]);
    const deps = {
      getDevice: (id: string) => devices.get(id) ?? null,
      getProxy: (id: string) => proxies.get(id) ?? null,
    };

    expect(
      validateDeviceProxyConfig(
        { deviceType: 'ssh', proxyMode: 'none', jumpDeviceId: 'h1', proxyId: 'p1' },
        deps
      )
    ).toEqual({ proxyMode: 'none' });

    expect(
      validateDeviceProxyConfig(
        { deviceId: 'target', deviceType: 'ssh', proxyMode: 'jumpDevice', jumpDeviceId: 'h2' },
        deps
      )
    ).toEqual({ proxyMode: 'jumpDevice', jumpDeviceId: 'h2' });

    expect(
      validateDeviceProxyConfig(
        { deviceType: 'ssh', proxyMode: 'customProxy', proxyId: 'p1' },
        deps
      )
    ).toEqual({ proxyMode: 'customProxy', proxyId: 'p1' });
  });

  test('rejects self-reference, cycles, local jump device, missing proxy, and > MAX_SSH_JUMP_HOPS', () => {
    const localDev = makeDevice('loc', { type: 'local' });
    const a = makeDevice('a', { proxyMode: 'jumpDevice', jumpDeviceId: 'b' });
    const b = makeDevice('b', { proxyMode: 'none' });
    const devices = new Map<string, Device>([
      ['loc', localDev],
      ['a', a],
      ['b', b],
    ]);
    const deps = {
      getDevice: (id: string) => devices.get(id) ?? null,
      getProxy: () => null,
    };

    expect(() =>
      validateDeviceProxyConfig(
        { deviceId: 'a', deviceType: 'ssh', proxyMode: 'jumpDevice', jumpDeviceId: 'a' },
        deps
      )
    ).toThrow(DeviceProxyValidationError);

    // b -> a 会与 a -> b 成环
    expect(() =>
      validateDeviceProxyConfig(
        { deviceId: 'b', deviceType: 'ssh', proxyMode: 'jumpDevice', jumpDeviceId: 'a' },
        deps
      )
    ).toThrow(/jump_device_cycle/);

    expect(() =>
      validateDeviceProxyConfig(
        { deviceId: 'c', deviceType: 'ssh', proxyMode: 'jumpDevice', jumpDeviceId: 'loc' },
        deps
      )
    ).toThrow(/jump_device_invalid/);

    expect(() =>
      validateDeviceProxyConfig(
        { deviceId: 'c', deviceType: 'ssh', proxyMode: 'customProxy', proxyId: 'missing' },
        deps
      )
    ).toThrow(/proxy_not_found/);

    // 超过最大跳数
    for (let i = 0; i <= MAX_SSH_JUMP_HOPS; i++) {
      devices.set(
        `chain-${i}`,
        makeDevice(
          `chain-${i}`,
          i === 0 ? {} : { proxyMode: 'jumpDevice', jumpDeviceId: `chain-${i - 1}` }
        )
      );
    }
    expect(() =>
      validateDeviceProxyConfig(
        {
          deviceId: 'too-deep',
          deviceType: 'ssh',
          proxyMode: 'jumpDevice',
          jumpDeviceId: `chain-${MAX_SSH_JUMP_HOPS}`,
        },
        deps
      )
    ).toThrow(/jump_device_too_deep/);
  });
});

describe('connectSshChain', () => {
  test('connects proxy -> jump1 -> jump2 -> target and cleans up all hops on close', async () => {
    const px = makeProxy('p1', { username: 'u', passwordEnc: 'enc-pw', hasPassword: true });
    const hop1 = makeDevice('hop1', {
      host: '10.0.0.1',
      port: 2201,
      proxyMode: 'customProxy',
      proxyId: 'p1',
    });
    const hop2 = makeDevice('hop2', {
      host: '10.0.0.2',
      port: 2202,
      proxyMode: 'jumpDevice',
      jumpDeviceId: 'hop1',
    });
    const target = makeDevice('target', {
      host: '10.0.0.3',
      port: 2203,
      proxyMode: 'jumpDevice',
      jumpDeviceId: 'hop2',
    });

    const devices = new Map([
      ['hop1', hop1],
      ['hop2', hop2],
      ['target', target],
    ]);
    const createdClients: FakeSshClient[] = [];
    const proxyStream = new PassThrough();
    const proxyCalls: Array<{ host: string; port: number; password?: string }> = [];

    const chain = await connectSshChain(target, {
      getDevice: (id) => devices.get(id) ?? null,
      getProxyRecord: (id) => (id === 'p1' ? px : null),
      decrypt: async (cipher) => `dec:${cipher}`,
      createClient: () => {
        const c = new FakeSshClient();
        createdClients.push(c);
        return c as unknown as Client;
      },
      resolveConnectConfig: async (dev) => ({
        host: dev.host,
        port: dev.port,
        username: dev.username,
      }),
      openProxyTunnel: async (proxyCfg, targetHost, targetPort) => {
        proxyCalls.push({ host: targetHost, port: targetPort, password: proxyCfg.password });
        return proxyStream;
      },
    });

    expect(proxyCalls).toEqual([{ host: '10.0.0.1', port: 2201, password: 'dec:enc-pw' }]);
    expect(createdClients).toHaveLength(3);
    expect(createdClients[0]?.connectConfig?.sock).toBe(proxyStream);
    expect(createdClients[0]?.forwardCalls).toEqual([
      { srcIP: '127.0.0.1', srcPort: 0, dstIP: '10.0.0.2', dstPort: 2202 },
    ]);
    expect(createdClients[1]?.connectConfig?.sock).toBeDefined();
    expect(createdClients[1]?.forwardCalls).toEqual([
      { srcIP: '127.0.0.1', srcPort: 0, dstIP: '10.0.0.3', dstPort: 2203 },
    ]);
    expect(createdClients[2]?.connectConfig?.sock).toBeDefined();
    expect(chain.client).toBe(createdClients[2] as unknown as Client);

    chain.close();
    expect(createdClients[0]?.ended).toBe(true);
    expect(createdClients[1]?.ended).toBe(true);
    expect(createdClients[2]?.ended).toBe(true);
    expect(proxyStream.destroyed).toBe(true);
  });

  test('cleans up earlier hops when a middle hop fails and labels error with jump_host_failed', async () => {
    const hop1 = makeDevice('hop1', { host: '10.0.0.1', name: 'Bastion A' });
    const target = makeDevice('target', {
      host: '10.0.0.2',
      proxyMode: 'jumpDevice',
      jumpDeviceId: 'hop1',
    });
    const createdClients: FakeSshClient[] = [];

    await expect(
      connectSshChain(target, {
        getDevice: (id) => (id === 'hop1' ? hop1 : id === 'target' ? target : null),
        getProxyRecord: () => null,
        decrypt: async (c) => c,
        createClient: () => {
          const c = new FakeSshClient();
          if (createdClients.length === 0) {
            c.failConnectWith = new Error('All configured authentication methods failed');
          }
          createdClients.push(c);
          return c as unknown as Client;
        },
        resolveConnectConfig: async (dev) => ({
          host: dev.host,
          port: dev.port,
          username: dev.username,
        }),
      })
    ).rejects.toThrow(/jump_host_failed.*Bastion A/);

    expect(createdClients[0]?.ended).toBe(true);
  });

  test('triggers onIntermediateClose and tears down target when a jump host drops', async () => {
    const hop1 = makeDevice('hop1', { host: '10.0.0.1' });
    const target = makeDevice('target', {
      host: '10.0.0.2',
      proxyMode: 'jumpDevice',
      jumpDeviceId: 'hop1',
    });
    const createdClients: FakeSshClient[] = [];
    let closedByHop = false;

    const chain = await connectSshChain(
      target,
      {
        getDevice: (id) => (id === 'hop1' ? hop1 : id === 'target' ? target : null),
        getProxyRecord: () => null,
        decrypt: async (c) => c,
        createClient: () => {
          const c = new FakeSshClient();
          createdClients.push(c);
          return c as unknown as Client;
        },
        resolveConnectConfig: async (dev) => ({
          host: dev.host,
          port: dev.port,
          username: dev.username,
        }),
      },
      {
        onIntermediateClose: () => {
          closedByHop = true;
        },
      }
    );

    createdClients[0]?.emit('close');
    expect(closedByHop).toBe(true);
    expect(createdClients[1]?.ended).toBe(true);
    chain.close();
  });
});

describe('openTargetTcpBridge', () => {
  test('returns null for direct ssh device', async () => {
    const direct = makeDevice('d1');
    const bridge = await openTargetTcpBridge(direct, {
      getDevice: () => direct,
      getProxyRecord: () => null,
      decrypt: async (c) => c,
      resolveConnectConfig: async (dev) => ({
        host: dev.host,
        port: dev.port,
        username: dev.username,
      }),
    });
    expect(bridge).toBeNull();
  });

  test('bridges local TCP connection through jump host forwardOut and cleans up', async () => {
    const hop1 = makeDevice('hop1', { host: '10.0.0.1' });
    const target = makeDevice('target', {
      host: '10.0.0.99',
      port: 2222,
      proxyMode: 'jumpDevice',
      jumpDeviceId: 'hop1',
    });
    const createdClients: FakeSshClient[] = [];

    const bridge = await openTargetTcpBridge(target, {
      getDevice: (id) => (id === 'hop1' ? hop1 : id === 'target' ? target : null),
      getProxyRecord: () => null,
      decrypt: async (c) => c,
      createClient: () => {
        const c = new FakeSshClient();
        c.forwardChannelFactory = () => new PassThrough();
        createdClients.push(c);
        return c as unknown as Client;
      },
      resolveConnectConfig: async (dev) => ({
        host: dev.host,
        port: dev.port,
        username: dev.username,
      }),
    });

    expect(bridge).not.toBeNull();
    if (!bridge) {
      throw new Error('expected bridge');
    }
    expect(bridge.targetHost).toBe('10.0.0.99');
    expect(bridge.targetPort).toBe(2222);

    const echoed = await new Promise<string>((resolve, reject) => {
      const sock = net.createConnection({ host: '127.0.0.1', port: bridge.localPort }, () => {
        sock.write('hello-rsync');
      });
      sock.once('data', (buf) => {
        sock.destroy();
        resolve(buf.toString('utf8'));
      });
      sock.once('error', reject);
    });

    expect(echoed).toBe('hello-rsync');
    expect(createdClients[0]?.forwardCalls).toEqual([
      { srcIP: '127.0.0.1', srcPort: 0, dstIP: '10.0.0.99', dstPort: 2222 },
    ]);

    bridge.close();
    expect(createdClients[0]?.ended).toBe(true);
  });

  test('resolveSshHopChain detects stored cycle safely', () => {
    const a = makeDevice('a', { proxyMode: 'jumpDevice', jumpDeviceId: 'b' });
    const b = makeDevice('b', { proxyMode: 'jumpDevice', jumpDeviceId: 'a' });
    expect(() =>
      resolveSshHopChain(a, {
        getDevice: (id) => (id === 'a' ? a : id === 'b' ? b : null),
        getProxyRecord: () => null,
      })
    ).toThrow(/jump_device_cycle/);
  });
});
