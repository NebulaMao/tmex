import { describe, expect, test } from 'bun:test';
import { classifySshError } from './error-classify';

describe('classifySshError', () => {
  test('classifies ssh config ref not supported', () => {
    const result = classifySshError(
      new Error('ssh_config_ref_not_supported: 当前版本暂不支持 SSH Config 引用')
    );
    expect(result.type).toBe('ssh_config_ref_not_supported');
    expect(result.messageKey).toBe('sshError.configRefNotSupported');
  });

  test('classifies missing SSH_AUTH_SOCK', () => {
    const result = classifySshError(new Error('SSH_AUTH_SOCK 未设置，无法使用 SSH Agent 认证'));
    expect(result.type).toBe('agent_unavailable');
    expect(result.messageKey).toBe('sshError.agentUnavailable');
  });

  test('classifies connection refused', () => {
    const result = classifySshError(new Error('connect ECONNREFUSED 127.0.0.1:22'));
    expect(result.type).toBe('connection_refused');
    expect(result.messageKey).toBe('sshError.connectionRefused');
  });

  test('classifies tmux unavailable', () => {
    const result = classifySshError(new Error('tmux: command not found'));
    expect(result.type).toBe('tmux_unavailable');
    expect(result.messageKey).toBe('sshError.tmuxUnavailable');
  });

  test('classifies proxy and jump host errors', () => {
    expect(classifySshError(new Error('proxy_auth_failed: HTTP 407'))).toEqual({
      type: 'proxy_auth_failed',
      messageKey: 'sshError.proxyAuthFailed',
    });
    expect(classifySshError(new Error('proxy_timeout: timed out'))).toEqual({
      type: 'proxy_timeout',
      messageKey: 'sshError.proxyTimeout',
    });
    expect(classifySshError(new Error('proxy_connect_failed: refused'))).toEqual({
      type: 'proxy_connect_failed',
      messageKey: 'sshError.proxyConnectFailed',
    });
    expect(classifySshError(new Error('jump_host_failed: [Bastion] auth failed'))).toEqual({
      type: 'jump_host_failed',
      messageKey: 'sshError.jumpHostFailed',
    });
  });

  test('classifies unknown error with params', () => {
    const result = classifySshError(new Error('some unknown error'));
    expect(result.type).toBe('unknown');
    expect(result.messageKey).toBe('sshError.unknown');
    expect(result.messageParams).toEqual({ message: 'some unknown error' });
  });
});
