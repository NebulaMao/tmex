import net from 'node:net';
import { Duplex } from 'node:stream';
import type { ProxyType } from '@tmex/shared';

export interface ProxyTunnelConfig {
  type: ProxyType;
  host: string;
  port: number;
  username?: string;
  password?: string;
  name?: string;
}

export interface ProxyTunnelOptions {
  timeoutMs?: number;
}

const DEFAULT_PROXY_TIMEOUT_MS = 15_000;
const MAX_HTTP_HEADER_BYTES = 16 * 1024;

const SOCKS5_REPLY_MESSAGES: Record<number, string> = {
  1: 'general SOCKS server failure',
  2: 'connection not allowed by ruleset',
  3: 'network unreachable',
  4: 'host unreachable',
  5: 'connection refused',
  6: 'TTL expired',
  7: 'command not supported',
  8: 'address type not supported',
};

function proxyLabel(proxy: ProxyTunnelConfig): string {
  return proxy.name ? `${proxy.name} (${proxy.host}:${proxy.port})` : `${proxy.host}:${proxy.port}`;
}

function connectTcp(host: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const socket = net.createConnection({ host, port });

    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      reject(new Error(`proxy_timeout: timed out connecting to proxy ${host}:${port}`));
    }, timeoutMs);

    const cleanup = () => {
      clearTimeout(timer);
      socket.off('connect', onConnect);
      socket.off('error', onError);
      socket.off('close', onClose);
    };

    const onConnect = () => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(socket);
    };

    const onError = (error: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      socket.destroy();
      reject(new Error(`proxy_connect_failed: ${error.message}`));
    };

    const onClose = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new Error(`proxy_connect_failed: connection closed by proxy ${host}:${port}`));
    };

    socket.once('connect', onConnect);
    socket.once('error', onError);
    socket.once('close', onClose);
  });
}

// 握手阶段按需读字节，完成后把尚未消费的粘包剩余字节 unshift 归还给 socket。
class SocketHandshakeReader {
  private buffer: Buffer = Buffer.alloc(0);
  private ended = false;
  private failure: Error | null = null;
  private waiter: (() => void) | null = null;
  private readonly socket: net.Socket;
  private readonly onData = (chunk: Buffer) => {
    this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
    this.notify();
  };
  private readonly onError = (err: Error) => {
    this.failure = err;
    this.notify();
  };
  private readonly onClose = () => {
    this.ended = true;
    this.notify();
  };

  constructor(socket: net.Socket) {
    this.socket = socket;
    socket.on('data', this.onData);
    socket.on('error', this.onError);
    socket.on('close', this.onClose);
    socket.on('end', this.onClose);
  }

  private notify(): void {
    const fn = this.waiter;
    this.waiter = null;
    fn?.();
  }

  private waitForMore(deadlineMs: number): Promise<void> {
    if (this.failure) {
      return Promise.reject(this.failure);
    }
    if (this.ended) {
      return Promise.reject(
        new Error('proxy_connect_failed: unexpected EOF during proxy handshake')
      );
    }
    const remaining = deadlineMs - Date.now();
    if (remaining <= 0) {
      return Promise.reject(new Error('proxy_timeout: proxy handshake timed out'));
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        reject(new Error('proxy_timeout: proxy handshake timed out'));
      }, remaining);

      this.waiter = () => {
        clearTimeout(timer);
        if (this.failure) {
          reject(this.failure);
          return;
        }
        resolve();
      };
    });
  }

  async readExact(length: number, deadlineMs: number): Promise<Buffer> {
    while (this.buffer.length < length) {
      if (this.ended) {
        throw new Error('proxy_connect_failed: unexpected EOF during proxy handshake');
      }
      await this.waitForMore(deadlineMs);
    }
    const out = this.buffer.subarray(0, length);
    this.buffer = this.buffer.subarray(length);
    return out;
  }

  async readUntil(delimiter: Buffer, maxBytes: number, deadlineMs: number): Promise<Buffer> {
    while (true) {
      const idx = this.buffer.indexOf(delimiter);
      if (idx !== -1) {
        const end = idx + delimiter.length;
        const out = this.buffer.subarray(0, end);
        this.buffer = this.buffer.subarray(end);
        return out;
      }
      if (this.buffer.length > maxBytes) {
        throw new Error('proxy_connect_failed: HTTP proxy response header too large');
      }
      if (this.ended) {
        throw new Error('proxy_connect_failed: unexpected EOF waiting for HTTP proxy response');
      }
      await this.waitForMore(deadlineMs);
    }
  }

  detach(): Buffer {
    this.socket.off('data', this.onData);
    this.socket.off('error', this.onError);
    this.socket.off('close', this.onClose);
    this.socket.off('end', this.onClose);
    const remainder = this.buffer;
    this.buffer = Buffer.alloc(0);
    return remainder;
  }

  takeStream(): Duplex {
    const remainder = this.detach();
    if (remainder.length === 0) {
      return this.socket;
    }

    const socket = this.socket;
    let initialPushed = false;
    let listenersBound = false;

    const bindSocketListeners = (duplex: Duplex) => {
      if (listenersBound) return;
      listenersBound = true;
      socket.on('data', (chunk) => {
        if (!duplex.push(chunk)) {
          socket.pause();
        }
      });
      socket.on('end', () => {
        duplex.push(null);
      });
      socket.on('error', (err) => {
        duplex.destroy(err);
      });
      socket.on('close', () => {
        if (!duplex.destroyed) {
          duplex.destroy();
        }
      });
    };

    const wrapped = new Duplex({
      read() {
        if (!initialPushed) {
          initialPushed = true;
          const keepGoing = this.push(remainder);
          bindSocketListeners(this);
          if (keepGoing) {
            socket.resume();
          }
          return;
        }
        socket.resume();
      },
      write(chunk, encoding, callback) {
        if (socket.destroyed) {
          callback(new Error('proxy socket destroyed'));
          return;
        }
        socket.write(chunk, encoding, callback);
      },
      final(callback) {
        if (socket.destroyed) {
          callback();
          return;
        }
        socket.end(callback);
      },
      destroy(err, callback) {
        if (!socket.destroyed) {
          socket.destroy();
        }
        callback(err);
      },
    });

    socket.pause();
    return wrapped;
  }
}

function encodeIpv6Bytes(address: string): Buffer {
  // 去掉可选 zone index（如 fe80::1%en0）
  const bare = address.split('%')[0] ?? address;
  const halves = bare.split('::');
  if (halves.length > 2) {
    throw new Error(`Invalid IPv6 address: ${address}`);
  }

  const parsePart = (part: string): number[] => {
    if (!part) return [];
    const tokens = part.split(':');
    const groups: number[] = [];
    for (const token of tokens) {
      if (token.includes('.')) {
        const octets = token.split('.').map((n) => Number.parseInt(n, 10));
        const [o0, o1, o2, o3] = octets;
        if (
          octets.length !== 4 ||
          o0 === undefined ||
          o1 === undefined ||
          o2 === undefined ||
          o3 === undefined ||
          octets.some((n) => Number.isNaN(n) || n < 0 || n > 255)
        ) {
          throw new Error(`Invalid IPv4-mapped IPv6 address: ${address}`);
        }
        groups.push(((o0 << 8) | o1) & 0xffff);
        groups.push(((o2 << 8) | o3) & 0xffff);
      } else {
        const val = Number.parseInt(token, 16);
        if (Number.isNaN(val) || val < 0 || val > 0xffff) {
          throw new Error(`Invalid IPv6 group in address: ${address}`);
        }
        groups.push(val);
      }
    }
    return groups;
  };

  const left = parsePart(halves[0] ?? '');
  const right = halves.length === 2 ? parsePart(halves[1] ?? '') : [];
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) {
    throw new Error(`Invalid IPv6 address: ${address}`);
  }
  const full = [...left, ...new Array<number>(missing).fill(0), ...right];
  const buf = Buffer.alloc(16);
  for (let i = 0; i < 8; i++) {
    buf.writeUInt16BE(full[i] ?? 0, i * 2);
  }
  return buf;
}

function encodeSocks5Address(host: string): Buffer {
  const ipVersion = net.isIP(host);
  if (ipVersion === 4) {
    const octets = host.split('.').map((n) => Number.parseInt(n, 10));
    return Buffer.from([0x01, octets[0] ?? 0, octets[1] ?? 0, octets[2] ?? 0, octets[3] ?? 0]);
  }
  if (ipVersion === 6) {
    return Buffer.concat([Buffer.from([0x04]), encodeIpv6Bytes(host)]);
  }
  const domainBytes = Buffer.from(host, 'utf8');
  if (domainBytes.length === 0 || domainBytes.length > 255) {
    throw new Error(`proxy_connect_failed: invalid target host length for SOCKS5: ${host}`);
  }
  return Buffer.concat([Buffer.from([0x03, domainBytes.length]), domainBytes]);
}

async function performSocks5Auth(
  socket: net.Socket,
  reader: SocketHandshakeReader,
  proxy: ProxyTunnelConfig,
  deadlineMs: number
): Promise<void> {
  const hasCreds = Boolean(proxy.username || proxy.password);
  const methods = hasCreds ? [0x00, 0x02] : [0x00];
  socket.write(Buffer.from([0x05, methods.length, ...methods]));

  const greetingReply = await reader.readExact(2, deadlineMs);
  if (greetingReply[0] !== 0x05) {
    throw new Error(
      `proxy_connect_failed: invalid SOCKS5 version ${greetingReply[0]} from ${proxyLabel(proxy)}`
    );
  }

  const chosenMethod = greetingReply[1];
  if (chosenMethod === 0xff) {
    throw new Error(
      `proxy_auth_failed: SOCKS5 proxy ${proxyLabel(proxy)} rejected authentication methods`
    );
  }

  if (chosenMethod === 0x02) {
    if (!hasCreds) {
      throw new Error(
        `proxy_auth_failed: SOCKS5 proxy ${proxyLabel(proxy)} requires username/password`
      );
    }
    const userBuf = Buffer.from(proxy.username ?? '', 'utf8');
    const passBuf = Buffer.from(proxy.password ?? '', 'utf8');
    if (userBuf.length > 255 || passBuf.length > 255) {
      throw new Error('proxy_auth_failed: SOCKS5 username or password exceeds 255 bytes');
    }
    socket.write(
      Buffer.concat([
        Buffer.from([0x01, userBuf.length]),
        userBuf,
        Buffer.from([passBuf.length]),
        passBuf,
      ])
    );

    const authReply = await reader.readExact(2, deadlineMs);
    if (authReply[1] !== 0x00) {
      throw new Error(
        `proxy_auth_failed: SOCKS5 authentication failed on ${proxyLabel(proxy)} (status=${authReply[1]})`
      );
    }
  } else if (chosenMethod !== 0x00) {
    throw new Error(
      `proxy_auth_failed: unsupported SOCKS5 auth method ${chosenMethod} from ${proxyLabel(proxy)}`
    );
  }
}

async function openSocks5Tunnel(
  socket: net.Socket,
  proxy: ProxyTunnelConfig,
  targetHost: string,
  targetPort: number,
  deadlineMs: number
): Promise<Duplex> {
  const reader = new SocketHandshakeReader(socket);
  try {
    await performSocks5Auth(socket, reader, proxy, deadlineMs);

    const addrBuf = encodeSocks5Address(targetHost);
    const portBuf = Buffer.alloc(2);
    portBuf.writeUInt16BE(targetPort, 0);
    socket.write(Buffer.concat([Buffer.from([0x05, 0x01, 0x00]), addrBuf, portBuf]));

    const header = await reader.readExact(4, deadlineMs);
    if (header[0] !== 0x05) {
      throw new Error(`proxy_connect_failed: invalid SOCKS5 reply version ${header[0]}`);
    }
    const rep = header[1] ?? 0xff;
    const atyp = header[3] ?? 0;

    if (atyp === 0x01) {
      await reader.readExact(4 + 2, deadlineMs);
    } else if (atyp === 0x04) {
      await reader.readExact(16 + 2, deadlineMs);
    } else if (atyp === 0x03) {
      const lenBuf = await reader.readExact(1, deadlineMs);
      await reader.readExact((lenBuf[0] ?? 0) + 2, deadlineMs);
    } else if (rep === 0x00) {
      throw new Error(`proxy_connect_failed: unknown SOCKS5 reply ATYP ${atyp}`);
    }

    if (rep !== 0x00) {
      const detail = SOCKS5_REPLY_MESSAGES[rep] ?? `reply code 0x${rep.toString(16)}`;
      throw new Error(
        `proxy_connect_failed: SOCKS5 proxy ${proxyLabel(proxy)} failed to connect ${targetHost}:${targetPort} (${detail})`
      );
    }

    return reader.takeStream();
  } catch (err) {
    reader.detach();
    socket.destroy();
    throw err;
  }
}

function formatHttpAuthority(host: string, port: number): string {
  return net.isIP(host) === 6 ? `[${host}]:${port}` : `${host}:${port}`;
}

async function openHttpConnectTunnel(
  socket: net.Socket,
  proxy: ProxyTunnelConfig,
  targetHost: string,
  targetPort: number,
  deadlineMs: number
): Promise<Duplex> {
  const reader = new SocketHandshakeReader(socket);
  try {
    const authority = formatHttpAuthority(targetHost, targetPort);
    const lines = [`CONNECT ${authority} HTTP/1.1`, `Host: ${authority}`];
    if (proxy.username || proxy.password) {
      const token = Buffer.from(`${proxy.username ?? ''}:${proxy.password ?? ''}`, 'utf8').toString(
        'base64'
      );
      lines.push(`Proxy-Authorization: Basic ${token}`);
    }
    lines.push('', '');
    socket.write(lines.join('\r\n'));

    const headerBuf = await reader.readUntil(
      Buffer.from('\r\n\r\n'),
      MAX_HTTP_HEADER_BYTES,
      deadlineMs
    );
    const statusLine = headerBuf.toString('utf8').split('\r\n')[0] ?? '';
    const match = /^HTTP\/\d+\.\d+\s+(\d{3})\b/i.exec(statusLine);
    const statusCode = match?.[1] ? Number.parseInt(match[1], 10) : 0;

    if (statusCode === 407) {
      throw new Error(
        `proxy_auth_failed: HTTP proxy ${proxyLabel(proxy)} rejected credentials (${statusLine})`
      );
    }
    if (statusCode < 200 || statusCode >= 300) {
      throw new Error(
        `proxy_connect_failed: HTTP proxy ${proxyLabel(proxy)} rejected CONNECT to ${authority} (${statusLine || 'invalid response'})`
      );
    }

    return reader.takeStream();
  } catch (err) {
    reader.detach();
    socket.destroy();
    throw err;
  }
}

export async function openProxyTunnel(
  proxy: ProxyTunnelConfig,
  targetHost: string,
  targetPort: number,
  options: ProxyTunnelOptions = {}
): Promise<Duplex> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs);

  if (proxy.type === 'socks5') {
    return openSocks5Tunnel(socket, proxy, targetHost, targetPort, deadlineMs);
  }
  if (proxy.type === 'http') {
    return openHttpConnectTunnel(socket, proxy, targetHost, targetPort, deadlineMs);
  }

  socket.destroy();
  throw new Error(`proxy_connect_failed: unsupported proxy type ${String(proxy.type)}`);
}

export async function testProxyConnectivity(
  proxy: ProxyTunnelConfig,
  options: ProxyTunnelOptions = {}
): Promise<void> {
  const timeoutMs = options.timeoutMs ?? DEFAULT_PROXY_TIMEOUT_MS;
  const deadlineMs = Date.now() + timeoutMs;
  const socket = await connectTcp(proxy.host, proxy.port, timeoutMs);

  if (proxy.type === 'socks5') {
    const reader = new SocketHandshakeReader(socket);
    try {
      await performSocks5Auth(socket, reader, proxy, deadlineMs);
    } finally {
      reader.detach();
      socket.destroy();
    }
    return;
  }

  socket.destroy();
}
