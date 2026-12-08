import type { Device } from '@tmex/shared';
import { Client, type ClientChannel } from 'ssh2';

import { decryptWithContext } from '../crypto';
import { type CustomProxyRecord, getDeviceById, getProxyRecordById } from '../db';
import { connectionAlertNotifier } from '../push/connection-alerts';
import { openProxyTunnel } from './proxy-tunnel';
import { buildSshBootstrapScript, parseSshBootstrapOutput } from './ssh-bootstrap';
import { type SshChainConnection, connectSshChain } from './ssh-chain';

export interface SshProbeResult {
  success: boolean;
  tmuxAvailable: boolean;
  phase: 'connect' | 'bootstrap' | 'ready';
  rawMessage?: string;
}

interface ProbeSshDeviceDeps {
  getDevice: (deviceId: string) => Device | null;
  getProxyRecord: (proxyId: string) => CustomProxyRecord | null;
  decrypt: typeof decryptWithContext;
  createClient: () => Client;
  openProxyTunnel: typeof openProxyTunnel;
}

async function runBootstrap(client: Client): Promise<string> {
  const stream = await new Promise<ClientChannel>((resolve, reject) => {
    client.exec('/bin/sh -s', { pty: false }, (error, channel) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(channel);
    });
  });

  return new Promise<string>((resolve, reject) => {
    let stdout = '';
    let stderr = '';
    let closed = false;

    const finish = () => {
      if (closed) {
        return;
      }
      closed = true;
      if (stderr.trim()) {
        reject(new Error(stderr.trim()));
        return;
      }
      resolve(stdout);
    };

    stream.on('data', (data: Buffer) => {
      stdout += data.toString();
    });
    stream.stderr.on('data', (data: Buffer) => {
      stderr += data.toString();
    });
    stream.on('close', finish);
    stream.on('error', (error: Error) => {
      if (closed) {
        return;
      }
      closed = true;
      reject(error);
    });

    stream.end(`${buildSshBootstrapScript()}\n`);
  });
}

export async function probeSshDevice(
  deviceId: string,
  inputDeps: Partial<ProbeSshDeviceDeps> = {}
): Promise<SshProbeResult> {
  const deps: ProbeSshDeviceDeps = {
    getDevice: inputDeps.getDevice ?? ((currentDeviceId) => getDeviceById(currentDeviceId)),
    getProxyRecord: inputDeps.getProxyRecord ?? ((proxyId) => getProxyRecordById(proxyId)),
    decrypt: inputDeps.decrypt ?? decryptWithContext,
    createClient: inputDeps.createClient ?? (() => new Client()),
    openProxyTunnel: inputDeps.openProxyTunnel ?? openProxyTunnel,
  };

  const device = deps.getDevice(deviceId);
  if (!device) {
    throw new Error(`Device not found: ${deviceId}`);
  }
  if (device.type !== 'ssh') {
    throw new Error(`Ssh probe only supports ssh device: ${deviceId}`);
  }

  let chain: SshChainConnection | null = null;

  try {
    chain = await connectSshChain(device, {
      getDevice: deps.getDevice,
      getProxyRecord: deps.getProxyRecord,
      decrypt: deps.decrypt,
      createClient: deps.createClient,
      openProxyTunnel: deps.openProxyTunnel,
    });
    const output = await runBootstrap(chain.client);
    const parsed = parseSshBootstrapOutput(output);
    if (!parsed.ok) {
      await connectionAlertNotifier.notify({
        device,
        error: new Error(`remote tmux unavailable: ${parsed.reason}`),
        source: 'probe',
        silentTelegram: true,
      });
      return {
        success: false,
        tmuxAvailable: false,
        phase: 'bootstrap',
        rawMessage: parsed.reason,
      };
    }

    return {
      success: true,
      tmuxAvailable: true,
      phase: 'ready',
    };
  } catch (error) {
    await connectionAlertNotifier.notify({
      device,
      error,
      source: 'probe',
      silentTelegram: true,
    });
    return {
      success: false,
      tmuxAvailable: false,
      phase: 'connect',
      rawMessage: error instanceof Error ? error.message : String(error),
    };
  } finally {
    chain?.close();
  }
}
