import { afterEach, describe, expect, test } from 'bun:test';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import { openProxyTunnel, testProxyConnectivity } from './proxy-tunnel';

const servers: net.Server[] = [];

afterEach(async () => {
  while (servers.length > 0) {
    const server = servers.pop();
    if (!server) continue;
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

function listenServer(server: net.Server): Promise<number> {
  servers.push(server);
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('unexpected server address'));
        return;
      }
      resolve(addr.port);
    });
  });
}

function readSocketText(socket: Duplex, expectedLen: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    const onData = (chunk: Buffer) => {
      chunks.push(chunk);
      total += chunk.length;
      if (total >= expectedLen) {
        cleanup();
        resolve(Buffer.concat(chunks).toString('utf8'));
      }
    };
    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };
    const onClose = () => {
      cleanup();
      resolve(Buffer.concat(chunks).toString('utf8'));
    };
    const cleanup = () => {
      socket.off('data', onData);
      socket.off('error', onError);
      socket.off('close', onClose);
    };
    socket.on('data', onData);
    socket.on('error', onError);
    socket.on('close', onClose);
  });
}

describe('proxy-tunnel SOCKS5', () => {
  test('connects without auth, preserves pipelined trailing bytes, and relays data', async () => {
    let seenTargetHost = '';
    let seenTargetPort = 0;

    const server = net.createServer((socket) => {
      let stage = 0;
      socket.on('data', (chunk) => {
        if (stage === 0) {
          expect(chunk[0]).toBe(0x05);
          stage = 1;
          socket.write(Buffer.from([0x05, 0x00]));
          return;
        }
        if (stage === 1) {
          expect(chunk[0]).toBe(0x05);
          expect(chunk[1]).toBe(0x01);
          expect(chunk[3]).toBe(0x03);
          const hostLen = chunk[4] ?? 0;
          seenTargetHost = chunk.subarray(5, 5 + hostLen).toString('utf8');
          seenTargetPort = chunk.readUInt16BE(5 + hostLen);
          stage = 2;
          // 将 SOCKS5 响应与模拟 SSH banner 粘在同一个 TCP 包里发出，验证不会丢字节
          const reply = Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 22]);
          const banner = Buffer.from('SSH-2.0-Mock\r\n');
          socket.write(Buffer.concat([reply, banner]));
          return;
        }
        socket.write(Buffer.from(`echo:${chunk.toString('utf8')}`));
      });
    });

    const port = await listenServer(server);
    const tunnel = await openProxyTunnel(
      { type: 'socks5', host: '127.0.0.1', port },
      'internal.corp',
      2222
    );

    expect(seenTargetHost).toBe('internal.corp');
    expect(seenTargetPort).toBe(2222);

    const bannerPromise = readSocketText(tunnel, 'SSH-2.0-Mock\r\n'.length);
    expect(await bannerPromise).toBe('SSH-2.0-Mock\r\n');

    const echoPromise = readSocketText(tunnel, 'echo:ping'.length);
    tunnel.write('ping');
    expect(await echoPromise).toBe('echo:ping');
    tunnel.destroy();
  });

  test('supports username/password auth and rejects wrong credentials', async () => {
    const server = net.createServer((socket) => {
      let stage = 0;
      socket.on('data', (chunk) => {
        if (stage === 0) {
          // 强制要求 0x02 账密认证
          stage = 1;
          socket.write(Buffer.from([0x05, 0x02]));
          return;
        }
        if (stage === 1) {
          const ulen = chunk[1] ?? 0;
          const user = chunk.subarray(2, 2 + ulen).toString('utf8');
          const plen = chunk[2 + ulen] ?? 0;
          const pass = chunk.subarray(3 + ulen, 3 + ulen + plen).toString('utf8');
          if (user === 'alice' && pass === 's3cr3t') {
            stage = 2;
            socket.write(Buffer.from([0x01, 0x00]));
          } else {
            socket.write(Buffer.from([0x01, 0x01]));
            socket.end();
          }
          return;
        }
        if (stage === 2) {
          stage = 3;
          socket.write(Buffer.from([0x05, 0x00, 0x00, 0x01, 127, 0, 0, 1, 0, 22]));
        }
      });
    });

    const port = await listenServer(server);

    const okSocket = await openProxyTunnel(
      { type: 'socks5', host: '127.0.0.1', port, username: 'alice', password: 's3cr3t' },
      '10.0.0.5',
      22
    );
    okSocket.destroy();

    await expect(
      openProxyTunnel(
        { type: 'socks5', host: '127.0.0.1', port, username: 'alice', password: 'wrong' },
        '10.0.0.5',
        22
      )
    ).rejects.toThrow(/proxy_auth_failed/);

    await expect(
      testProxyConnectivity({
        type: 'socks5',
        host: '127.0.0.1',
        port,
        username: 'alice',
        password: 's3cr3t',
      })
    ).resolves.toBeUndefined();

    await expect(
      testProxyConnectivity({
        type: 'socks5',
        host: '127.0.0.1',
        port,
        username: 'alice',
        password: 'wrong',
      })
    ).rejects.toThrow(/proxy_auth_failed/);
  });

  test('fails with proxy_connect_failed when SOCKS5 rejects target', async () => {
    const server = net.createServer((socket) => {
      let stage = 0;
      socket.on('data', () => {
        if (stage === 0) {
          stage = 1;
          socket.write(Buffer.from([0x05, 0x00]));
        } else {
          // 0x05 = Connection refused
          socket.write(Buffer.from([0x05, 0x05, 0x00, 0x01, 0, 0, 0, 0, 0, 0]));
        }
      });
    });

    const port = await listenServer(server);
    await expect(
      openProxyTunnel({ type: 'socks5', host: '127.0.0.1', port }, '10.0.0.9', 22)
    ).rejects.toThrow(/proxy_connect_failed/);
  });
});

describe('proxy-tunnel HTTP CONNECT', () => {
  test('connects with Basic auth, preserves trailing banner, and relays data', async () => {
    let seenRequest = '';
    const server = net.createServer((socket) => {
      let connected = false;
      socket.on('data', (chunk) => {
        if (!connected) {
          seenRequest += chunk.toString('utf8');
          if (seenRequest.includes('\r\n\r\n')) {
            connected = true;
            socket.write('HTTP/1.1 200 Connection Established\r\n\r\nSSH-2.0-HttpProxy\r\n');
          }
          return;
        }
        socket.write(Buffer.from(`ok:${chunk.toString('utf8')}`));
      });
    });

    const port = await listenServer(server);
    const tunnel = await openProxyTunnel(
      { type: 'http', host: '127.0.0.1', port, username: 'bob', password: 'pw' },
      'db.internal',
      22
    );

    const expectedBasic = Buffer.from('bob:pw').toString('base64');
    expect(seenRequest).toContain('CONNECT db.internal:22 HTTP/1.1\r\n');
    expect(seenRequest).toContain(`Proxy-Authorization: Basic ${expectedBasic}\r\n`);

    const banner = await readSocketText(tunnel, 'SSH-2.0-HttpProxy\r\n'.length);
    expect(banner).toBe('SSH-2.0-HttpProxy\r\n');

    const replyPromise = readSocketText(tunnel, 'ok:hi'.length);
    tunnel.write('hi');
    expect(await replyPromise).toBe('ok:hi');
    tunnel.destroy();
  });

  test('reports proxy_auth_failed on HTTP 407', async () => {
    const server = net.createServer((socket) => {
      socket.once('data', () => {
        socket.write('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n');
        socket.end();
      });
    });

    const port = await listenServer(server);
    await expect(
      openProxyTunnel({ type: 'http', host: '127.0.0.1', port }, 'db.internal', 22)
    ).rejects.toThrow(/proxy_auth_failed/);
  });

  test('testProxyConnectivity verifies HTTP proxy TCP reachability', async () => {
    const server = net.createServer((socket) => {
      socket.end();
    });
    const port = await listenServer(server);
    await expect(
      testProxyConnectivity({ type: 'http', host: '127.0.0.1', port })
    ).resolves.toBeUndefined();
  });
});
