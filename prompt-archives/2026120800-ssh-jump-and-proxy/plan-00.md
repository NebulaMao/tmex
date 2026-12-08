# 实施计划：SSH 跳板机与自定义代理支持（plan-00）

## 背景与目标
目前 tmex 的 SSH 设备仅支持直接 TCP 连接目标主机（`ssh2` `Client.connect`），文件传输（`rsync -e ssh`）与连接测试（`probeSshDevice`）亦仅支持直连（或 `configRef` 隐式读取本地 `~/.ssh/config`）。对于位于内网或需要通过跳板机、SOCKS5 / HTTP CONNECT 代理才能访问的服务器，用户无法在 tmex 中直接配置并连接。

本计划实现以下能力：
1. **可复用的自定义代理（SOCKS5 / HTTP CONNECT）**：支持在独立 `proxies` 表中增删改查代理（含可选用户名与加密存储密码），并支持代理连通性测试。
2. **SSH 跳板机复用与链式组合**：SSH 设备可选择连接方式 `proxyMode: 'none' | 'jumpDevice' | 'customProxy'`，复用已有 SSH 设备作为跳板机，并天然支持多级跳板及“自定义代理 → 跳板机 → 目标服务器”的链式组合。
3. **全链路打通**：终端连接（`SshExternalTmuxConnection`）、连接测试（`probeSshDevice`）、文件传输（`rsync` 本地 loopback 转发桥）共享同一套底层隧道与跳板链路实现。
4. **安全约束与级联行为**：自引用与环路检测、最大跳数上限（5 跳）、删除被引用代理或跳板机返回 409 冲突保护、修改代理或跳板机时级联重连依赖设备。

## 注意事项
- 工作目录在独立 worktree `/home/antigravity/NebulaMao/tmex-ssh-jump-and-proxy`（分支 `feat/ssh-jump-and-proxy`，基于 `main` `bb9d84f`）。
- 严禁触碰生产 tmex 服务及默认 socket 下名为 `tmex` 的 tmux session。
- 新增 Drizzle migration 后，必须同步更新 `apps/gateway/src/db/managed-migrations.ts` 中的 `MIGRATIONS` 列表，确保 `build:managed` 单文件产物内嵌该 SQL。
- 修改 `packages/shared/src/i18n/locales/*.json` 后运行 `bun run build:i18n`，不对生成文件 `resources.ts` / `types.ts` 跑 lint/format。
- 代理密码与设备密码同样通过 `encrypt` / `decryptWithContext`（AES-GCM）加密；`proxies` 接口返回 `hasPassword: boolean`，绝不返回明文或密文。
- 遵循 TDD：核心逻辑先写失败测试，再写实现，最后跑完整测试与构建验证。

## 任务拆解

### 阶段 1：共享类型与数据库层
1. `packages/shared/src/index.ts`：
   - 新增 `DeviceProxyMode = 'none' | 'jumpDevice' | 'customProxy'`、`ProxyType = 'socks5' | 'http'`。
   - 新增 `CustomProxy`、`CreateProxyRequest`、`UpdateProxyRequest`、`TestProxyResult` 类型。
   - 扩展 `Device`、`CreateDeviceRequest`、`UpdateDeviceRequest`，加入 `proxyMode`、`jumpDeviceId`、`proxyId`。
   - 扩展 `SettingsBroadcastDomain`（如需要）包含 `'proxies'`。
2. `apps/gateway/src/db/schema.ts`、`apps/gateway/src/db/index.ts`：
   - 新增 `proxies` 表（`id`, `name`, `type`, `host`, `port`, `username`, `password_enc`, `created_at`, `updated_at`）。
   - `devices` 表新增 `proxy_mode`（默认 `'none'`）、`jump_device_id`、`proxy_id`。
   - 生成 Drizzle 迁移（`0018_*.sql`）并同步更新 `apps/gateway/src/db/managed-migrations.ts`。
   - 在 `db/index.ts` 实现 `proxies` 的 CRUD（`getAllProxies`、`getProxyById`、`getProxyRecordById`、`createProxy`、`updateProxy`、`deleteProxy`、`getDevicesByJumpDeviceId`、`getDevicesByProxyId`、`getDownstreamDeviceIds`）。
   - 更新 `devices` 的 `toDevice`、`createDevice`、`updateDevice` 持久化上述三列。

### 阶段 2：底层代理隧道与 SSH 跳板链路（核心传输层）
1. `apps/gateway/src/tmux-client/proxy-tunnel.ts` + 单测 `proxy-tunnel.test.ts`：
   - 纯 `node:net` 实现 `openProxyTunnel` 与 `testProxyConnectivity`。
   - SOCKS5（RFC 1928/1929）：支持无认证、账密认证、IPv4/IPv6/Domain（远程解析）。
   - HTTP CONNECT（RFC 7231）：支持无认证、Basic 认证、解析响应头并将多余字节 `unshift` 回流。
   - 超时控制、错误清理、用真实本地 mock TCP server 做单测。
2. `apps/gateway/src/tmux-client/ssh-chain.ts` + 单测 `ssh-chain.test.ts`：
   - `validateDeviceProxyConfig`：校验 `proxyMode`、`jumpDeviceId`、`proxyId`、自引用、成环、最大跳数（5）。
   - `resolveSshHopChain`：从目标设备向上解析完整 `[hop_0, ..., target]` 与可选首跳 `proxy`。
   - `connectSshChain`：
     - 首跳若配 `customProxy`，走 `openProxyTunnel` 将 `sock` 传给 `ssh2` `ConnectConfig.sock`。
     - 后续每跳通过上一跳 `Client.forwardOut('127.0.0.1', 0, nextHost, nextPort)` 取得 `ClientChannel` 作为下一跳 `ConnectConfig.sock`。
     - 统一管理整条链路生命周期（中间跳断线/关闭时清理整个链路，并暴露 `close()` 释放所有中间跳客户端和底层 socket）。
     - `openTargetTcpBridge`：为 rsync 提供的本地 `127.0.0.1:0` 临时 TCP 转发桥（支持单跳代理与多跳 SSH 链路，零外部依赖，支持各跳混合认证）。
3. 接入 `SshExternalTmuxConnection`、`probeSshDevice` 与 `buildRsyncDeviceSpec`：
   - `ssh-external-connection.ts`：切换为调用 `connectSshChain`，在 `shutdownInternal` 中调用链路 `close()` 确保跳板连接与代理 socket 不泄漏；`connectSshChain` 错误透传清晰跳板/代理上下文。
   - `ssh-probe.ts`：切换为调用 `connectSshChain`，在 `finally` 中关闭整条链路。
   - `apps/gateway/src/files/ssh-command.ts`：当设备需要跳板机或自定义代理时，通过 `openTargetTcpBridge` 建本地 loopback 隧道，让 `ssh -p <bridgePort> -o HostKeyAlias=<targetHost>:<targetPort> user@127.0.0.1` 透明复用目标机认证与全部链路；`spec.cleanup()` 关闭桥接器与链路。
   - `apps/gateway/src/ws/error-classify.ts`：新增代理/跳板机相关错误分类。

### 阶段 3：Gateway REST API 与级联重连
1. 新增 `apps/gateway/src/api/proxies.ts` + 单测 `proxies.test.ts`：
   - `GET /api/proxies`、`POST /api/proxies`、`PATCH /api/proxies/:id`、`DELETE /api/proxies/:id`、`POST /api/proxies/:id/test`。
   - 删除代理时检查被引用设备，存在引用返回 409 并携带设备名列表。
   - 修改代理连接/认证信息时触发所有直接及间接依赖设备的 `pushSupervisor.reconnect`。
2. 更新 `apps/gateway/src/api/index.ts`：
   - 挂载 `/api/proxies*` 路由。
   - `POST /api/devices` 与 `PATCH /api/devices/:id` 支持并校验 `proxyMode`、`jumpDeviceId`、`proxyId`。
   - `shouldReconnectPushSupervisor` 检查 `proxyMode`、`jumpDeviceId`、`proxyId`，并级联重连所有下游依赖设备。
   - `DELETE /api/devices/:id` 增加跳板机引用保护，若被其他设备引用返回 409。
   - `GET /api/devices` 与单设备返回体不泄漏加密密码字段（保持现有 `Device` 行为，前端只用 `proxyMode/jumpDeviceId/proxyId`）。

### 阶段 4：API Client、i18n 与前端 UI
1. `packages/api-client/src/proxies.ts` + 导出 + 单测：
   - `proxiesQueryKey`、`fetchProxies`、`createProxy`、`updateProxy`、`deleteProxy`、`testProxyConnection`。
   - 更新 `deleteDevice` 解析后端返回的错误消息（如 409 引用提示）而非忽略响应体。
2. i18n 文案：
   - 更新 `packages/shared/src/i18n/locales/{zh_CN,en_US,ja_JP}.json`，覆盖设备连接方式（直连/SSH 跳板机/自定义代理）、代理管理弹窗、校验与错误信息、卡片徽标文案。
   - 运行 `bun run build:i18n` 重新生成 `resources.ts` 和 `types.ts`。
3. 前端 UI（`packages/panels/src/device-management/`）：
   - 新增 `proxy-manager-dialog.tsx`：自定义代理管理弹窗（代理列表、新增/编辑表单、测试连接按钮、删除确认；支持从设备弹窗内快速新建后回调选中）。
   - 更新 `device-form.ts`（含单测 `device-form.test.ts`）与 `device-dialog.tsx`：
     - SSH 设备新增「连接方式（proxyMode）」选择器：`直连` / `SSH 跳板机` / `自定义代理`。
     - 选择 `jumpDevice` 时展示可选 SSH 设备下拉（自动过滤自身及会成环的设备）。
     - 选择 `customProxy` 时展示可选自定义代理下拉 + 快捷「管理 / 新增代理」按钮。
   - 更新 `device-card.tsx`：展示跳板机或代理徽标（如 `经由 <跳板机>` / `代理 <代理名>`）。
   - 更新 `device-management-panel.tsx` / `device-management-actions.tsx`：提供打开代理管理弹窗的按钮与事件，并向 `DeviceDialog` 与 `DeviceCard` 传入设备列表和代理列表。
   - 检查 `packages/app`、`apps/fe` 中使用 `DeviceDialog` / `DeviceManagementPanel` / `settings` 实时广播刷新的位置，确保 `proxies` 变更同步失效缓存。

### 阶段 5：验证与文档
1. 补充/运行全部单元测试（`bun test`）与类型检查（`tsc --noEmit`）与前端构建（`bun run build:fe`）与 biome 检查（避开生成文件）。
2. 编写技术文档 `docs/terminal/2026120800-ssh-jump-and-proxy.md`。
3. 将最终执行结果与验证证据存档到 `prompt-archives/2026120800-ssh-jump-and-proxy/plan-00-result.md`。
