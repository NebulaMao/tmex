# SSH 跳板机与自定义代理连接设计

## 背景

此前 tmex 的 SSH 设备仅支持直接建立 TCP 连接到目标服务器（`ssh2` `Client.connect`），文件传输（`rsync -e ssh`）与连接测试（`probeSshDevice`）也仅支持直连。对于部署在内网、需要经由堡垒机/跳板机，或需要经由 SOCKS5 / HTTP CONNECT 代理访问的服务器，用户无法在 tmex 中直接配置与管理。

## 目标

1. 支持管理可复用的自定义代理（SOCKS5 与 HTTP CONNECT，含可选用户名与加密存储密码），并提供连通性测试。
2. 支持 SSH 设备复用已有 SSH 设备作为跳板机，天然支持多级跳板及「自定义代理 → 跳板机 → 目标服务器」链式组合。
3. 终端连接（`SshExternalTmuxConnection`）、连接测试（`probeSshDevice`）与文件传输（`rsync`）共享同一套底层隧道与跳板链路实现。
4. 提供环路检测、最大跳数限制（5 跳）、删除冲突保护（HTTP 409）与上游变更级联重连。

## 设计思路

### 1. 数据模型与迁移

通过 Drizzle 迁移 `apps/gateway/drizzle/0018_white_thunderball.sql`（同步注册于 `apps/gateway/src/db/managed-migrations.ts`）：

- 新增 `proxies` 表：`id`、`name`、`type`（`socks5` / `http`）、`host`、`port`、`username`、`password_enc`、`created_at`、`updated_at`。代理密码复用现有 AES-GCM（`encrypt` / `decryptWithContext`）加密落库，API 仅返回 `hasPassword: boolean`。
- 扩展 `devices` 表：新增 `proxy_mode`（默认 `'none'`，取值 `'none' | 'jumpDevice' | 'customProxy'`）、`jump_device_id`、`proxy_id`。存量设备无需额外处理，默认保持直连。

### 2. 代理隧道与多跳 SSH 链路

- **`apps/gateway/src/tmux-client/proxy-tunnel.ts`**：基于纯 `node:net` 实现 SOCKS5（RFC 1928 / RFC 1929，支持域名远程解析与账密认证）与 HTTP CONNECT（RFC 7231，支持 Basic 认证）。握手阶段使用缓冲读取器并在存在粘包剩余字节时以标准 `Duplex` 包装归还流，避免跨运行时 `unshift` 行为差异。
- **`apps/gateway/src/tmux-client/ssh-chain.ts`**：
  - `validateDeviceProxyConfig`：校验模式合法性、引用存在性、禁止自引用、禁止成环及最大 5 跳限制。
  - `connectSshChain`：从目标设备向上展开链路 `[hop_0, ..., target]` 与可选首跳 `entryProxy`。首跳若配自定义代理，先建代理隧道作为 `ConnectConfig.sock`；后续每跳通过上一跳 `Client.forwardOut('127.0.0.1', 0, nextHost, nextPort)` 取得通道作为下一跳 `sock`。任意中间跳断线时自动级联释放整条链路，避免孤儿跳板连接。
  - 作为跳板转发时仅使用标准 SSH `direct-tcpip` 端口转发，不要求跳板机安装 `tmux`。

### 3. 文件传输（rsync）透明桥接

在 `apps/gateway/src/files/ssh-command.ts` 中，当设备启用了跳板机或自定义代理时，调用 `openTargetTcpBridge` 在 Gateway 本机 `127.0.0.1:0` 建立一次性临时 TCP 转发桥：

- 本地 `ssh`（由 `rsync -e ssh` 拉起）连接到 `127.0.0.1:<localPort>`，并携带 `-o HostKeyAlias=<targetHost>:<targetPort>` 防止多台内网主机在 `known_hosts` 中冲突。
- 转发桥将入站连接透明桥接到最后一跳跳板机的 `forwardOut` 流或自定义代理隧道，随 `spec.cleanup()` 自动释放。
- 零外部工具依赖（无需 `nc` / `socat`），并支持多跳各节点混合认证（密码、带 passphrase 私钥、SSH Agent 等）。

### 4. API 与前端交互

- **REST API**：新增 `/api/proxies`（`GET` / `POST` / `PATCH /:id` / `DELETE /:id` / `POST /:id/test`）；扩展 `/api/devices` 创建与更新校验。删除正被下游引用的代理或跳板机返回 `409 Conflict` 并附带引用设备名称列表；更新代理或跳板机连接信息时，通过 `getDownstreamDeviceIds` 自动级联重连所有直接及间接依赖设备。
- **前端界面**：
  - 设备管理页右上提供「代理管理」入口，打开 `ProxyManagerDialog` 统一管理自定义代理与测试连通性。
  - `DeviceDialog` 的 SSH 连接区块新增「连接路径（直连 / SSH 跳板机 / 自定义代理）」，跳板机候选列表通过 `getAvailableJumpDevices` 实时过滤自身及会成环的下游设备；选择自定义代理时支持一键新建并自动回填选中。
  - `DeviceCard` 为经跳板机或自定义代理连接的设备展示对应徽标。

## 注意事项

- 代理密码解密上下文 `scope` 为 `'proxy'`、`field` 为 `'password_enc'`，依赖当前 `TMEX_MASTER_KEY`。
- 若为 `configRef` 认证设备同时配置了 tmex 管理的跳板机或自定义代理，文件传输与终端连接均以 tmex 管理的链路为准（不回退直连 SSH alias）。
