# 广告素材库

登录页和服务端校验已接入。素材库首页和工作台目前有设计原型。

| 目录 | 用途 |
| --- | --- |
| `frontend/` | 登录页、登录后的入口和接口调用代码。 |
| `backend/` | HTTP 服务和登录会话。 |
| `contract/` | 前后端对接约定。接口、请求响应和变更记录都写在这里。 |
| `frontend/design/` | 已确认的页面设计原型和前端规则：每个按钮的行为、界面规范、需要后端提供的能力。 |

## 已确认的访问方式

- 同事在内网访问素材库，上传直接走内网。内网下载也走内网。
- 暂不开放给 Facebook 的公网下载链接。同事下载到本地后自己上传到广告平台。
- 文件存在服务器本机硬盘或 NAS。存储、上传、命名的设计参考见 `contract/README.md`。

## 本地运行

使用 Node.js 22.1 或更新版本。服务只用 Node.js 内置模块，无需安装依赖。

在 `~/.zshrc.local` 配置并导出 `ADS_VIDEO_WEB_AUTH_ACCOUNT` 和 `ADS_VIDEO_WEB_AUTH_PASSWORD`。当前支持一个团队账号。通过内网地址访问时，密码至少 12 个字符。

```bash
source ~/.zshrc.local
node backend/start.mjs
```

在浏览器打开 `http://127.0.0.1:3000/login`。默认只监听本机。可用 `ADS_VIDEO_WEB_HTTP_HOST` 和 `ADS_VIDEO_WEB_HTTP_PORT` 修改监听地址和端口。若在浏览器使用自定义地址，`ADS_VIDEO_WEB_HTTP_ORIGIN` 必须与浏览器地址的协议、主机和端口一致。

内网共享时，用 HTTPS 反向代理转发前端和 `/api/` 到同一服务，并把 `ADS_VIDEO_WEB_HTTP_ORIGIN` 设为代理对浏览器提供的 HTTPS 来源。代理应保留浏览器的 `Origin` 请求头。当前限流以直连地址为单位，经同一代理转发的请求共享尝试额度。

登录后的入口可验证会话并退出。会话保存在单进程内存中，服务重启后需要重新登录。

## 本地验收

```bash
node --test backend/login.test.mjs
```

浏览器验收包括空表单提示、密码显示和隐藏、错误密码提示、勾选 30 天内免登录、登录后刷新，以及退出后回到登录页。
