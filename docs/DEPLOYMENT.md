# Relay 部署：飞书文档同步

在 relay 进程中配置飞书自建应用。文档同步使用用户身份，与通知设置中的群机器人 webhook 分开。

```sh
HARE_FEISHU_APP_ID=your-app-id
HARE_FEISHU_APP_SECRET=your-app-secret
HARE_FEISHU_DOMAIN=feishu
```

`HARE_FEISHU_DOMAIN` 支持 `feishu`（默认）和 `lark`。两个应用凭据都未配置时，relay 不向浏览器开放文档同步入口；只配置其中一个会报配置错误。修改后重启 relay。

在开发者后台开通以下**用户权限**，发布应用版本，并让需要使用的用户进入应用可用范围：

- `offline_access`
- `docx:document:create`
- `docx:document:readonly`
- `docx:document:write_only`
- `docx:document.block:convert`
- `docs:document.content:read`
- `docs:document.media:upload`
- `docs:document.media:download`
- `wiki:node:read`

安全设置中如果显示「刷新 user_access_token」开关，需要开启并发布生效。OAuth 重定向地址填 relay 的实际外部地址，例如：

```text
https://relay.example.com/api/feishu/callback
```

反向代理须保留外部 `Host` 请求头。授权回调的协议和主机取自浏览器 Origin；有多个访问域名时，应分别登记回调地址。OAuth state 绑定发起授权的 Hare 用户，五分钟过期、只能使用一次。授权期间重启 relay，需要重新发起授权。

飞书使用官方 v3 令牌接口；Lark 使用其官方文档公开的 v2 接口。access token 按接口返回的有效期提前刷新，refresh token 每次刷新后替换。同一账号的刷新串行执行；刷新凭据到期、撤销或失效后，在设置中重新连接。

保留 relay 原有的 `JWT_SECRET` 或自动生成的 `jwt-secret` 文件。token 使用 AES-256-GCM 加密，密钥通过 HKDF-SHA256 从该 secret 派生。更换 secret 后，无法解密的连接显示「需要重新授权」。备份 `users.db` 时，按已有的密钥备份流程保留 secret。

出站白名单按区域只放行文档接口所需的 `open.*` 和 `accounts.*` 主机，不允许 relay 任意抓取图片 URL。relay 与 daemon 都需要更新；daemon 通过 `doc-sync/1` 声明同步能力。

操作方法、格式限制和测试见[飞书文档同步](feishu-doc-sync.md)。
