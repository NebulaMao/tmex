import type {
  CreateProxyRequest,
  ProxyType,
  TestProxyResult,
  UpdateProxyRequest,
} from '@tmex/shared';
import { v4 as uuidv4 } from 'uuid';
import { decryptWithContext, encrypt } from '../crypto';
import {
  type UpdateProxyPatch,
  createProxy,
  deleteProxy,
  getAllProxies,
  getDevicesByProxyId,
  getDownstreamDeviceIds,
  getProxyById,
  getProxyRecordById,
  updateProxy,
} from '../db';
import { t } from '../i18n';
import { pushSupervisor } from '../push/supervisor';
import { broadcastSettingsUpdate } from '../settings/broadcaster';
import { testProxyConnectivity } from '../tmux-client/proxy-tunnel';
import { resolveProxyTunnelConfig } from '../tmux-client/ssh-chain';
import { classifySshError } from '../ws/error-classify';

const VALID_PROXY_TYPES = new Set<string>(['socks5', 'http']);

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function isValidPort(port: unknown): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

export function handleProxiesApiRequest(
  req: Request,
  path: string
): Response | Promise<Response> | undefined {
  if (path === '/api/proxies' && req.method === 'GET') {
    return json({ proxies: getAllProxies() });
  }
  if (path === '/api/proxies' && req.method === 'POST') {
    return handleCreateProxy(req);
  }
  if (path.match(/^\/api\/proxies\/[^/]+$/) && req.method === 'PATCH') {
    const id = path.split('/')[3];
    return id ? handleUpdateProxy(req, id) : undefined;
  }
  if (path.match(/^\/api\/proxies\/[^/]+$/) && req.method === 'DELETE') {
    const id = path.split('/')[3];
    return id ? handleDeleteProxy(id) : undefined;
  }
  if (path.match(/^\/api\/proxies\/[^/]+\/test$/) && req.method === 'POST') {
    const id = path.split('/')[3];
    return id ? handleTestProxy(id) : undefined;
  }
  return undefined;
}

async function handleCreateProxy(req: Request): Promise<Response> {
  const body = (await req.json()) as Partial<CreateProxyRequest>;

  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (!name) {
    return json({ error: t('apiError.proxyNameRequired') }, 400);
  }
  if (typeof body.type !== 'string' || !VALID_PROXY_TYPES.has(body.type)) {
    return json({ error: t('apiError.proxyTypeInvalid') }, 400);
  }
  const host = typeof body.host === 'string' ? body.host.trim() : '';
  if (!host) {
    return json({ error: t('apiError.proxyHostRequired') }, 400);
  }
  if (!isValidPort(body.port)) {
    return json({ error: t('apiError.proxyPortInvalid') }, 400);
  }

  const now = new Date().toISOString();
  const id = uuidv4();
  const username =
    typeof body.username === 'string' ? body.username.trim() || undefined : undefined;
  const passwordEnc =
    typeof body.password === 'string' && body.password.length > 0
      ? await encrypt(body.password)
      : undefined;

  createProxy({
    id,
    name,
    type: body.type as ProxyType,
    host,
    port: body.port,
    username,
    passwordEnc,
    createdAt: now,
    updatedAt: now,
  });

  broadcastSettingsUpdate('proxies');
  return json({ proxy: getProxyById(id) }, 201);
}

async function handleUpdateProxy(req: Request, id: string): Promise<Response> {
  const existing = getProxyRecordById(id);
  if (!existing) {
    return json({ error: t('apiError.proxyNotFound') }, 404);
  }

  const body = (await req.json()) as UpdateProxyRequest;
  const updates: UpdateProxyPatch = {};
  let connectionChanged = false;

  if (body.name !== undefined) {
    const name = body.name.trim();
    if (!name) {
      return json({ error: t('apiError.proxyNameRequired') }, 400);
    }
    updates.name = name;
  }
  if (body.type !== undefined) {
    if (!VALID_PROXY_TYPES.has(body.type)) {
      return json({ error: t('apiError.proxyTypeInvalid') }, 400);
    }
    if (body.type !== existing.type) connectionChanged = true;
    updates.type = body.type;
  }
  if (body.host !== undefined) {
    const host = body.host.trim();
    if (!host) {
      return json({ error: t('apiError.proxyHostRequired') }, 400);
    }
    if (host !== existing.host) connectionChanged = true;
    updates.host = host;
  }
  if (body.port !== undefined) {
    if (!isValidPort(body.port)) {
      return json({ error: t('apiError.proxyPortInvalid') }, 400);
    }
    if (body.port !== existing.port) connectionChanged = true;
    updates.port = body.port;
  }
  if (body.username !== undefined) {
    const username = body.username.trim();
    if ((username || undefined) !== existing.username) connectionChanged = true;
    updates.username = username || null;
  }
  if (body.clearPassword) {
    if (existing.hasPassword) connectionChanged = true;
    updates.passwordEnc = null;
  } else if (body.password !== undefined && body.password.length > 0) {
    connectionChanged = true;
    updates.passwordEnc = await encrypt(body.password);
  }

  updateProxy(id, updates);
  broadcastSettingsUpdate('proxies');

  if (connectionChanged) {
    const downstreamIds = getDownstreamDeviceIds({ proxyId: id });
    await Promise.all(downstreamIds.map((deviceId) => pushSupervisor.reconnect(deviceId)));
  }

  return json({ proxy: getProxyById(id) });
}

function handleDeleteProxy(id: string): Response {
  const existing = getProxyById(id);
  if (!existing) {
    return json({ error: t('apiError.proxyNotFound') }, 404);
  }

  const dependents = getDevicesByProxyId(id);
  if (dependents.length > 0) {
    const names = dependents.map((d) => d.name).join('、');
    return json({ error: t('apiError.proxyInUse', { devices: names }) }, 409);
  }

  deleteProxy(id);
  broadcastSettingsUpdate('proxies');
  return json({ success: true });
}

async function handleTestProxy(id: string): Promise<Response> {
  const record = getProxyRecordById(id);
  if (!record) {
    return json({ error: t('apiError.proxyNotFound') }, 404);
  }

  try {
    const tunnelCfg = await resolveProxyTunnelConfig(record, decryptWithContext);
    await testProxyConnectivity(tunnelCfg);
    const payload: TestProxyResult = {
      success: true,
      message: t('proxy.testSuccess'),
    };
    return json(payload);
  } catch (error) {
    const rawMessage = error instanceof Error ? error.message : String(error);
    const classified = classifySshError(new Error(rawMessage));
    const payload: TestProxyResult = {
      success: false,
      message: t(classified.messageKey, classified.messageParams),
      rawMessage,
    };
    return json(payload);
  }
}
