import { describe, expect, test } from 'bun:test';
import type { Device } from '@tmex/shared';
import {
  buildCreatePayload,
  buildUpdatePayload,
  createDefaultFormValues,
  getAvailableJumpDevices,
  validateDeviceForm,
} from './device-form';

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

describe('device-form proxy & jump host logic', () => {
  test('createDefaultFormValues initializes proxy fields for create and edit', () => {
    const fresh = createDefaultFormValues();
    expect(fresh.proxyMode).toBe('none');
    expect(fresh.jumpDeviceId).toBe('');
    expect(fresh.proxyId).toBe('');

    const editing = createDefaultFormValues(
      makeDevice('d1', { proxyMode: 'jumpDevice', jumpDeviceId: 'hop-1' })
    );
    expect(editing.proxyMode).toBe('jumpDevice');
    expect(editing.jumpDeviceId).toBe('hop-1');
    expect(editing.proxyId).toBe('');
  });

  test('validateDeviceForm requires jumpDeviceId / proxyId when corresponding proxyMode is selected', () => {
    const base = {
      ...createDefaultFormValues(),
      name: 'App',
      type: 'ssh' as const,
      host: '10.0.0.2',
      port: 22,
      username: 'root',
      authMode: 'agent' as const,
    };

    expect(validateDeviceForm({ ...base, proxyMode: 'none' })).toBeNull();
    expect(validateDeviceForm({ ...base, proxyMode: 'jumpDevice', jumpDeviceId: '' })).toBe(
      'validation.jumpDeviceRequired'
    );
    expect(
      validateDeviceForm({ ...base, proxyMode: 'jumpDevice', jumpDeviceId: 'hop-1' })
    ).toBeNull();
    expect(validateDeviceForm({ ...base, proxyMode: 'customProxy', proxyId: '' })).toBe(
      'validation.proxyRequired'
    );
    expect(validateDeviceForm({ ...base, proxyMode: 'customProxy', proxyId: 'px-1' })).toBeNull();
  });

  test('buildCreatePayload and buildUpdatePayload emit normalized proxy fields', () => {
    const jumpValues = {
      ...createDefaultFormValues(),
      name: 'App',
      type: 'ssh' as const,
      host: '10.0.0.2',
      port: 22,
      username: 'root',
      authMode: 'agent' as const,
      proxyMode: 'jumpDevice' as const,
      jumpDeviceId: 'hop-1',
      proxyId: 'stale-proxy',
    };

    const created = buildCreatePayload(jumpValues);
    expect(created.proxyMode).toBe('jumpDevice');
    expect(created.jumpDeviceId).toBe('hop-1');
    expect(created.proxyId).toBeNull();

    const updated = buildUpdatePayload({ ...jumpValues, proxyMode: 'none' });
    expect(updated.proxyMode).toBe('none');
    expect(updated.jumpDeviceId).toBeNull();
    expect(updated.proxyId).toBeNull();

    const proxyCreated = buildCreatePayload({
      ...jumpValues,
      proxyMode: 'customProxy',
      proxyId: 'px-1',
    });
    expect(proxyCreated.proxyMode).toBe('customProxy');
    expect(proxyCreated.proxyId).toBe('px-1');
    expect(proxyCreated.jumpDeviceId).toBeNull();
  });

  test('getAvailableJumpDevices excludes local devices, self, and cycle-forming descendants', () => {
    const local = makeDevice('loc', { type: 'local' });
    const a = makeDevice('a', { proxyMode: 'none' });
    const b = makeDevice('b', { proxyMode: 'jumpDevice', jumpDeviceId: 'a' });
    const c = makeDevice('c', { proxyMode: 'jumpDevice', jumpDeviceId: 'b' });
    const other = makeDevice('other', { proxyMode: 'none' });
    const all = [local, a, b, c, other];

    // 编辑 a 时：不能选 loc（非 ssh）、a（自身）、b/c（它们的上游包含 a，选它们会成环）
    expect(getAvailableJumpDevices(all, 'a').map((d) => d.id)).toEqual(['other']);
    // 编辑 b 时：可以选 a 和 other，不能选 b 自身和 c（c -> b 会成环）
    expect(getAvailableJumpDevices(all, 'b').map((d) => d.id)).toEqual(['a', 'other']);
    // 新建设备时：所有 ssh 设备都可选
    expect(getAvailableJumpDevices(all).map((d) => d.id)).toEqual(['a', 'b', 'c', 'other']);
  });
});
