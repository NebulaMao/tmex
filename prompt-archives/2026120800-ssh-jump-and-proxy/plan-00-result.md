# 执行结果总结：SSH 跳板机与自定义代理支持（plan-00-result）

## 完成概览

在独立 worktree `/home/antigravity/NebulaMao/tmex-ssh-jump-and-proxy`（分支 `feat/ssh-jump-and-proxy`）完成了 SSH 跳板机（复用已有 SSH 设备、支持链式多跳）与可复用自定义代理（SOCKS5 / HTTP CONNECT）的全链路实现。

## 主要变更

### 1. 共享类型与数据库层
- `packages/shared/src/index.ts`：新增 `DeviceProxyMode`、`ProxyType`、`CustomProxy`、`CreateProxyRequest`、`UpdateProxyRequest`、`TestProxyResult`，并扩展 `Device`、`CreateDeviceRequest`、`UpdateDeviceRequest`（`proxyMode`、`jumpDeviceId`、`proxyId`）。
- `apps/gateway/src/db/schema.ts`、`apps/gateway/drizzle/0018_white_thunderball.sql`、`apps/gateway/src/db/managed-migrations.ts`：新增 `proxies` 表并为 `devices` 表增加 `proxy_mode`、`jump_device_id`、`proxy_id`（采用安全的 `ALTER TABLE ADD COLUMN`，避免存量库重建表问题，并注册到 managed 内嵌迁移）。
- `apps/gateway/src/db/index.ts`：实现 `proxies` CRUD、设备新列读写及 `getDevicesByJumpDeviceId`、`getDevicesByProxyId`、`getDownstreamDeviceIds` 依赖查询。

### 2. 代理隧道、多跳 SSH 链路与 rsync 桥接
- `apps/gateway/src/tmux-client/proxy-tunnel.ts`：纯 `node:net` 实现 SOCKS5（RFC 1928/1929，支持无认证、账密认证、远程域名解析）与 HTTP CONNECT（RFC 7231，支持 Basic 认证），并通过 `Duplex` 包装安全保留握手粘包剩余字节；提供 `testProxyConnectivity`。
- `apps/gateway/src/tmux-client/ssh-chain.ts`：实现 `validateDeviceProxyConfig`（自引用/成环/最大 5 跳校验）、`resolveSshHopChain`、`connectSshChain`（代理入站 + 逐跳 `forwardOut` + 级联断线释放）以及 `openTargetTcpBridge`（为 rsync 提供的本地 loopback TCP 转发桥）。
- `apps/gateway/src/tmux-client/ssh-external-connection.ts` & `ssh-probe.ts`：终端连接与连接测试统一接入 `connectSshChain`，关闭时完整释放整条链路。
- `apps/gateway/src/files/ssh-command.ts`：启用跳板机或自定义代理的设备通过 `openTargetTcpBridge` 与 `HostKeyAlias` 透明支持 `rsync` 文件传输，零外部依赖并兼容各跳混合认证。
- `apps/gateway/src/ws/error-classify.ts`：补充代理认证失败、代理超时、代理连接失败及跳板机失败分类。

### 3. Gateway REST API 与级联重连
- `apps/gateway/src/api/proxies.ts`：新增 `GET/POST /api/proxies`、`PATCH/DELETE /api/proxies/:id`、`POST /api/proxies/:id/test`，带 409 引用删除保护与下游设备级联重连。
- `apps/gateway/src/api/index.ts` & `apps/gateway/src/settings/broadcaster.ts`：挂载 `/api/proxies` 路由、新增 `'proxies'` 广播命名空间，为设备增改加入跳板/代理校验、级联重连与 409 跳板机删除保护。

### 4. API Client、i18n 与前端 UI
- `packages/api-client/src/proxies.ts`、`devices.ts`、`index.ts`：新增代理端点的客户端方法，并让 `deleteDevice` 在 409 冲突时透出服务端引用提示。
- `packages/shared/src/i18n/locales/{zh_CN,en_US,ja_JP}.json`：补齐三语文案并运行 `bun run build:i18n` 重建生成文件。
- `packages/panels/src/device-management/`：
  - 新增 `proxy-manager-dialog.tsx`（代理列表、新增/编辑、连通性测试、删除确认，支持设备表单内快速创建并自动回填）。
  - 更新 `device-form.ts` 与 `device-dialog.tsx`（连接路径三选一、防成环跳板机候选过滤、自定义代理下拉与快捷管理入口）。
  - 更新 `device-card.tsx`、`device-management-actions.tsx`、`device-management-panel.tsx`（右上代理管理入口与设备卡片跳板/代理徽标）。

### 5. 文档
- 新增 `docs/terminal/2026120800-ssh-jump-and-proxy.md`。

## 验证证据

- **单元测试**：`bun test` 运行 22 个测试文件（含新增 `db/proxies.test.ts`、`tmux-client/proxy-tunnel.test.ts`、`tmux-client/ssh-chain.test.ts`、`api/proxies.test.ts`、`api-client/src/proxies.test.ts`、`panels/src/device-management/device-form.test.ts` 及全部关联回归测试）：**212 pass / 0 fail（657 expect() calls）**。
- **代码检查**：`biome check` 检查 32 个非生成修改/新增文件：**0 errors**。
- **生产构建**：`bun run build:fe`（exit 0）与 `bun run --filter @tmex/gateway build`（exit 0）全部通过。
- **类型检查**：`tsc --noEmit` 检查 `apps/fe/tsconfig.json` 与 `packages/panels/tsconfig.json` 零错误。
