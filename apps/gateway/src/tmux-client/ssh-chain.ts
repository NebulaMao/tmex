import net from 'node:net';
import type { Duplex } from 'node:stream';
import type { CustomProxy, Device, DeviceProxyMode, DeviceType } from '@tmex/shared';
import { Client, type ClientChannel, type ConnectConfig } from 'ssh2';
import { decryptWithContext } from '../crypto';
import { type CustomProxyRecord, getDeviceById, getProxyRecordById } from '../db';
import { type ProxyTunnelConfig, openProxyTunnel } from './proxy-tunnel';
import { resolveSshConnectConfig } from './ssh-connect-config';

export const MAX_SSH_JUMP_HOPS = 5;

export type DeviceProxyValidationCode =
  | 'proxy_mode_invalid'
  | 'proxy_not_found'
  | 'jump_device_required'
  | 'jump_device_self'
  | 'jump_device_invalid'
  | 'jump_device_cycle'
  | 'jump_device_too_deep';

export class DeviceProxyValidationError extends Error {
  readonly code: DeviceProxyValidationCode;

  constructor(code: DeviceProxyValidationCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'DeviceProxyValidationError';
    this.code = code;
  }
}

export interface ValidateDeviceProxyInput {
  deviceId?: string;
  deviceType: DeviceType;
  proxyMode?: DeviceProxyMode | string;
  jumpDeviceId?: string | null;
  proxyId?: string | null;
}

export interface ValidateDeviceProxyDeps {
  getDevice: (id: string) => Device | null;
  getProxy: (id: string) => CustomProxy | null;
}

export interface NormalizedDeviceProxyConfig {
  proxyMode: DeviceProxyMode;
  jumpDeviceId?: string;
  proxyId?: string;
}

const VALID_PROXY_MODES = new Set<string>(['none', 'jumpDevice', 'customProxy']);

export function validateDeviceProxyConfig(
  input: ValidateDeviceProxyInput,
  deps: ValidateDeviceProxyDeps
): NormalizedDeviceProxyConfig {
  if (input.deviceType === 'local') {
    return { proxyMode: 'none' };
  }

  const rawMode = input.proxyMode ?? 'none';
  if (!VALID_PROXY_MODES.has(rawMode)) {
    throw new DeviceProxyValidationError('proxy_mode_invalid', `Unsupported proxyMode: ${rawMode}`);
  }
  const proxyMode = rawMode as DeviceProxyMode;

  if (proxyMode === 'none') {
    return { proxyMode: 'none' };
  }

  if (proxyMode === 'customProxy') {
    const proxyId = input.proxyId?.trim();
    if (!proxyId) {
      throw new DeviceProxyValidationError('proxy_not_found', 'Proxy must be selected');
    }
    const proxy = deps.getProxy(proxyId);
    if (!proxy) {
      throw new DeviceProxyValidationError('proxy_not_found', `Proxy not found: ${proxyId}`);
    }
    return { proxyMode: 'customProxy', proxyId };
  }

  const jumpDeviceId = input.jumpDeviceId?.trim();
  if (!jumpDeviceId) {
    throw new DeviceProxyValidationError('jump_device_required', 'Jump device must be selected');
  }
  if (input.deviceId && jumpDeviceId === input.deviceId) {
    throw new DeviceProxyValidationError('jump_device_self', 'Device cannot jump through itself');
  }

  const visited = new Set<string>();
  if (input.deviceId) {
    visited.add(input.deviceId);
  }

  let currentId: string | undefined = jumpDeviceId;
  let depth = 0;

  while (currentId) {
    if (visited.has(currentId)) {
      throw new DeviceProxyValidationError(
        'jump_device_cycle',
        `Jump device chain contains a cycle at ${currentId}`
      );
    }
    depth += 1;
    if (depth > MAX_SSH_JUMP_HOPS) {
      throw new DeviceProxyValidationError(
        'jump_device_too_deep',
        `Jump device chain exceeds maximum depth of ${MAX_SSH_JUMP_HOPS}`
      );
    }

    const hop = deps.getDevice(currentId);
    if (!hop || hop.type !== 'ssh') {
      throw new DeviceProxyValidationError(
        'jump_device_invalid',
        `Jump device not found or not an SSH device: ${currentId}`
      );
    }
    visited.add(currentId);

    if (hop.proxyMode === 'jumpDevice') {
      currentId = hop.jumpDeviceId?.trim() || undefined;
    } else {
      currentId = undefined;
    }
  }

  return { proxyMode: 'jumpDevice', jumpDeviceId };
}

export interface ResolvedSshHopChain {
  entryProxy?: CustomProxyRecord;
  hops: Device[];
}

export interface ResolveSshHopChainDeps {
  getDevice: (id: string) => Device | null;
  getProxyRecord: (id: string) => CustomProxyRecord | null;
}

export function resolveSshHopChain(
  targetDevice: Device,
  deps: ResolveSshHopChainDeps
): ResolvedSshHopChain {
  const reversedHops: Device[] = [targetDevice];
  const visited = new Set<string>([targetDevice.id]);
  let current: Device = targetDevice;
  let jumpCount = 0;

  while (current.proxyMode === 'jumpDevice') {
    const nextJumpId = current.jumpDeviceId?.trim();
    if (!nextJumpId) {
      throw new DeviceProxyValidationError(
        'jump_device_required',
        `Device ${current.name} is missing jumpDeviceId`
      );
    }
    if (visited.has(nextJumpId)) {
      throw new DeviceProxyValidationError(
        'jump_device_cycle',
        `Jump device chain contains a cycle at ${nextJumpId}`
      );
    }
    jumpCount += 1;
    if (jumpCount > MAX_SSH_JUMP_HOPS) {
      throw new DeviceProxyValidationError(
        'jump_device_too_deep',
        `Jump device chain exceeds maximum depth of ${MAX_SSH_JUMP_HOPS}`
      );
    }
    const hop = deps.getDevice(nextJumpId);
    if (!hop || hop.type !== 'ssh') {
      throw new DeviceProxyValidationError(
        'jump_device_invalid',
        `Jump device not found or not SSH: ${nextJumpId}`
      );
    }
    visited.add(hop.id);
    reversedHops.push(hop);
    current = hop;
  }

  const hops = reversedHops.reverse();
  const entryDevice = hops[0];
  let entryProxy: CustomProxyRecord | undefined;

  if (entryDevice?.proxyMode === 'customProxy') {
    const proxyId = entryDevice.proxyId?.trim();
    if (!proxyId) {
      throw new DeviceProxyValidationError(
        'proxy_not_found',
        `Device ${entryDevice.name} is missing proxyId`
      );
    }
    const proxyRecord = deps.getProxyRecord(proxyId);
    if (!proxyRecord) {
      throw new DeviceProxyValidationError('proxy_not_found', `Proxy not found: ${proxyId}`);
    }
    entryProxy = proxyRecord;
  }

  return { entryProxy, hops };
}

export async function resolveProxyTunnelConfig(
  proxy: CustomProxyRecord,
  decrypt: typeof decryptWithContext
): Promise<ProxyTunnelConfig> {
  let password: string | undefined;
  if (proxy.passwordEnc) {
    password = await decrypt(proxy.passwordEnc, {
      scope: 'proxy',
      entityId: proxy.id,
      field: 'password_enc',
    });
  }
  return {
    type: proxy.type,
    host: proxy.host,
    port: proxy.port,
    username: proxy.username,
    password,
    name: proxy.name,
  };
}

export interface ConnectSshChainDeps {
  getDevice: (id: string) => Device | null;
  getProxyRecord: (id: string) => CustomProxyRecord | null;
  decrypt: typeof decryptWithContext;
  createClient: () => Client;
  resolveConnectConfig: typeof resolveSshConnectConfig;
  openProxyTunnel: typeof openProxyTunnel;
}

export interface ConnectSshChainCallbacks {
  onTargetError?: (error: Error) => void;
  onTargetClose?: () => void;
  onIntermediateError?: (error: Error, hop: Device) => void;
  onIntermediateClose?: (hop: Device) => void;
}

export interface SshChainConnection {
  client: Client;
  hops: Device[];
  entryProxy?: CustomProxyRecord;
  close: () => void;
}

function defaultDeps(input: Partial<ConnectSshChainDeps> = {}): ConnectSshChainDeps {
  return {
    getDevice: input.getDevice ?? ((id) => getDeviceById(id)),
    getProxyRecord: input.getProxyRecord ?? ((id) => getProxyRecordById(id)),
    decrypt: input.decrypt ?? decryptWithContext,
    createClient: input.createClient ?? (() => new Client()),
    resolveConnectConfig: input.resolveConnectConfig ?? resolveSshConnectConfig,
    openProxyTunnel: input.openProxyTunnel ?? openProxyTunnel,
  };
}

function connectSingleClient(client: Client, authConfig: ConnectConfig): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const onReady = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve();
    };
    const onError = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error('SSH connection closed before ready'));
    };
    const cleanup = () => {
      client.off('ready', onReady);
      client.off('error', onError);
      client.off('close', onClose);
    };

    client.on('ready', onReady);
    client.on('error', onError);
    client.on('close', onClose);
    client.connect(authConfig);
  });
}

function forwardThroughClient(
  client: Client,
  targetHost: string,
  targetPort: number
): Promise<ClientChannel> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, targetHost, targetPort, (err, channel) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(channel);
    });
  });
}

function wrapHopError(err: unknown, hop: Device, isTarget: boolean): Error {
  const raw = err instanceof Error ? err : new Error(String(err));
  if (isTarget) {
    return raw;
  }
  const msg = raw.message;
  if (msg.startsWith('proxy_') || msg.startsWith('jump_host_failed')) {
    return raw;
  }
  return new Error(`jump_host_failed: [${hop.name}] ${msg}`);
}

export async function connectSshChain(
  targetDevice: Device,
  inputDeps: Partial<ConnectSshChainDeps> = {},
  callbacks: ConnectSshChainCallbacks = {}
): Promise<SshChainConnection> {
  const deps = defaultDeps(inputDeps);
  const { entryProxy, hops } = resolveSshHopChain(targetDevice, deps);
  return connectResolvedHops(hops, entryProxy, deps, callbacks);
}

async function connectResolvedHops(
  hops: Device[],
  entryProxy: CustomProxyRecord | undefined,
  deps: ConnectSshChainDeps,
  callbacks: ConnectSshChainCallbacks
): Promise<SshChainConnection> {
  const clients: Client[] = [];
  const streams: Duplex[] = [];
  let closed = false;

  const closeAll = () => {
    if (closed) return;
    closed = true;
    for (let i = clients.length - 1; i >= 0; i--) {
      try {
        clients[i]?.end();
      } catch {
        // ignore close errors
      }
    }
    for (let i = streams.length - 1; i >= 0; i--) {
      try {
        streams[i]?.destroy();
      } catch {
        // ignore stream destroy errors
      }
    }
  };

  try {
    for (let i = 0; i < hops.length; i++) {
      const hop = hops[i];
      if (!hop) continue;
      const isTarget = i === hops.length - 1;
      const hopConfig = await deps.resolveConnectConfig(hop, deps.decrypt);
      if (!hopConfig.host) {
        throw new Error(`SSH device missing host: ${hop.name}`);
      }
      const hopPort = hopConfig.port ?? 22;

      if (i === 0 && entryProxy) {
        const proxyConfig = await resolveProxyTunnelConfig(entryProxy, deps.decrypt);
        const proxySock = await deps.openProxyTunnel(proxyConfig, hopConfig.host, hopPort);
        streams.push(proxySock);
        hopConfig.sock = proxySock;
      } else if (i > 0) {
        const prevClient = clients[i - 1];
        const prevHop = hops[i - 1];
        if (!prevClient || !prevHop) {
          throw new Error('Missing previous SSH hop client');
        }
        let channel: ClientChannel;
        try {
          channel = await forwardThroughClient(prevClient, hopConfig.host, hopPort);
        } catch (err) {
          throw wrapHopError(err, prevHop, false);
        }
        streams.push(channel);
        hopConfig.sock = channel;
      }

      const client = deps.createClient();
      clients.push(client);
      try {
        await connectSingleClient(client, hopConfig);
      } catch (err) {
        throw wrapHopError(err, hop, isTarget);
      }
    }
  } catch (err) {
    closeAll();
    throw err;
  }

  const targetClient = clients[clients.length - 1];
  if (!targetClient) {
    closeAll();
    throw new Error('No SSH client established');
  }

  // 监听所有中间跳异常断开：任一跳板机断开时主动清理整条链路，避免孤儿跳板连接
  for (let i = 0; i < clients.length - 1; i++) {
    const hopClient = clients[i];
    const hopDevice = hops[i];
    if (!hopClient || !hopDevice) continue;
    hopClient.on('error', (err) => {
      if (closed) return;
      const wrapped = wrapHopError(err, hopDevice, false);
      callbacks.onIntermediateError?.(wrapped, hopDevice);
      closeAll();
    });
    hopClient.on('close', () => {
      if (closed) return;
      callbacks.onIntermediateClose?.(hopDevice);
      closeAll();
    });
  }

  targetClient.on('error', (err) => {
    if (closed) return;
    callbacks.onTargetError?.(err);
  });
  targetClient.on('close', () => {
    if (closed) return;
    callbacks.onTargetClose?.();
    closeAll();
  });

  return {
    client: targetClient,
    hops,
    entryProxy,
    close: closeAll,
  };
}

export interface TargetTcpBridge {
  localPort: number;
  targetHost: string;
  targetPort: number;
  targetConfig: ConnectConfig;
  close: () => void;
}

// 为 rsync -e ssh 提供的本地 loopback TCP 转发桥：
// 直连设备返回 null；有跳板机或自定义代理时监听 127.0.0.1:0 并将接入连接透明转发到目标机 SSH 端口。
export async function openTargetTcpBridge(
  targetDevice: Device,
  inputDeps: Partial<ConnectSshChainDeps> = {}
): Promise<TargetTcpBridge | null> {
  const deps = defaultDeps(inputDeps);
  const { entryProxy, hops } = resolveSshHopChain(targetDevice, deps);
  if (hops.length === 1 && !entryProxy) {
    return null;
  }

  const targetConfig = await deps.resolveConnectConfig(targetDevice, deps.decrypt);
  if (!targetConfig.host) {
    throw new Error(`SSH device missing host: ${targetDevice.name}`);
  }
  const targetHost = targetConfig.host;
  const targetPort = targetConfig.port ?? 22;

  let jumpChain: SshChainConnection | null = null;
  let resolvedProxy: ProxyTunnelConfig | null = null;

  if (hops.length > 1) {
    const jumpHops = hops.slice(0, -1);
    jumpChain = await connectResolvedHops(jumpHops, entryProxy, deps, {});
  } else if (entryProxy) {
    resolvedProxy = await resolveProxyTunnelConfig(entryProxy, deps.decrypt);
  }

  const activeSockets = new Set<net.Socket>();
  const activeRemoteStreams = new Set<Duplex>();

  const server = net.createServer((localSocket) => {
    activeSockets.add(localSocket);
    localSocket.on('close', () => activeSockets.delete(localSocket));

    const openRemote = async (): Promise<Duplex> => {
      if (jumpChain) {
        return forwardThroughClient(jumpChain.client, targetHost, targetPort);
      }
      if (resolvedProxy) {
        return deps.openProxyTunnel(resolvedProxy, targetHost, targetPort);
      }
      throw new Error('Bridge has neither jump chain nor proxy');
    };

    void openRemote()
      .then((remoteStream) => {
        if (localSocket.destroyed) {
          remoteStream.destroy();
          return;
        }
        activeRemoteStreams.add(remoteStream);
        const cleanupPair = () => {
          activeRemoteStreams.delete(remoteStream);
          if (!localSocket.destroyed) localSocket.destroy();
          if (!remoteStream.destroyed) remoteStream.destroy();
        };
        localSocket.pipe(remoteStream);
        remoteStream.pipe(localSocket);
        localSocket.on('error', cleanupPair);
        localSocket.on('close', cleanupPair);
        remoteStream.on('error', cleanupPair);
        remoteStream.on('close', cleanupPair);
      })
      .catch(() => {
        localSocket.destroy();
      });
  });

  let localPort: number;
  try {
    localPort = await new Promise<number>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          reject(new Error('Failed to bind local loopback bridge'));
          return;
        }
        resolve(addr.port);
      });
    });
  } catch (err) {
    jumpChain?.close();
    throw err;
  }

  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    for (const sock of activeSockets) {
      sock.destroy();
    }
    activeSockets.clear();
    for (const stream of activeRemoteStreams) {
      stream.destroy();
    }
    activeRemoteStreams.clear();
    server.close();
    jumpChain?.close();
  };

  return {
    localPort,
    targetHost,
    targetPort,
    targetConfig,
    close,
  };
}
