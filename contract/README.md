# 前后端接口契约

## 已确认的对接场景

| 场景 | 约定 |
| --- | --- |
| 内网上传与下载 | 同事从内网访问素材库，浏览器与本地后端直接传输文件。 |
| Facebook 下载 | 前端提供专用链接操作。链接使用公网下载域名，即使页面通过内网 IP 打开。公网服务器将下载请求转发至本地后端。 |

## 登录接口（已实现）

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | JSON。`account` 为字符串，去除首尾空白后校验。`password` 为字符串，保留原样。`remember` 为可选布尔值，默认 `false`。 | `200`，返回 `{ "user": { "id", "name", "role" } }` 并设置会话 Cookie。 |
| GET | `/api/auth/me` | 会话 Cookie。 | `200`，返回同样的 `user`。会话缺失或过期时返回 `401`。 |
| POST | `/api/auth/logout` | 会话 Cookie，无请求体。 | `204`，撤销当前会话并清除 Cookie。可重复调用。 |

登录和退出必须来自同一浏览器来源，`Origin` 与服务配置不一致时返回 `403`。账号最长 254 个字符，密码最长 1024 个字符，请求体最多 8 KiB。请求格式或字段无效时返回 `400`，请求体超限时返回 `413`，登录提交非 JSON 时返回 `415`。凭证校验失败统一返回 `401 INVALID_CREDENTIALS`，提示“账号或密码不正确”。同一直连地址超过 10 分钟内 10 次校验将收到 `429` 和 `Retry-After`。接口错误响应为 `{ "code": "…", "message": "…" }`。

Cookie 设为 `HttpOnly`、`SameSite=Strict`，HTTPS 环境另设 `Secure`。普通会话使用浏览器会话 Cookie，服务端有效期为 12 小时。勾选免登录时，Cookie 与服务端会话的有效期均为 30 天。会话保存在当前服务进程内，服务重启后失效。

未登录访问 `/` 时跳转 `/login`。登录后访问 `/login` 时跳转 `/`。

## 其他接口草案（待后端确认）

以下根据 `frontend/design/README.md` 中已确认的页面整理，供后端评估。路径和字段为建议，确认后再定稿。时间统一用 ISO 8601，上传时间由后端写入。

### 首页

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| GET | `/api/projects` | 项目列表，用于首页文件夹和左侧导航 | `id`、`name`、`color`、`rawCount`、`versionCount`、`members[]` |
| POST | `/api/projects` | 新建项目（导航“项目”右侧 +） | 新项目 |
| GET | `/api/calendar?month=YYYY-MM` | 上传日历 | `days[]`：`date`、`projectId`、`rawCount`、`versionCount` |

### 项目工作台（通用）

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| GET | `/api/projects/{projectId}/folders` | 文件夹标签 | `id`、`name`、`count`。每个项目自带“默认目录” |
| POST | `/api/projects/{projectId}/folders` | 新建文件夹 | 新文件夹；同名返回已有文件夹 |
| GET | `/api/projects/{projectId}/raw-materials` | 原始素材列表。参数：`folderId`、`keyword`、`sort`（`uploadedAt_desc` / `uploadedAt_asc`）、`page`、`pageSize` | 见下方“列表项” |
| POST | `/api/projects/{projectId}/uploads` | 创建上传任务（大文件分片 / 断点续传） | `uploadId`、分片大小 |
| PUT | `/api/uploads/{uploadId}/parts/{n}` | 上传分片 | — |
| POST | `/api/uploads/{uploadId}/complete` | 完成上传，参数含 `folderId` | 新素材：`id`、`coverUrl`、`duration`、`uploadedAt` |

列表项字段：`id`、`title`、`coverUrl`、`duration`、`uploadedAt`、`folderId`、`languages[]`。

`languages[]` 每项：`language`、`latestVersion`、`reviewedCount`、`passedCount`。通过率由前端按 `passedCount ÷ reviewedCount` 计算；`reviewedCount` 为 0 时显示“—”。

列表和详情只返回封面地址，不返回视频地址。

### 广告素材

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| GET | `/api/raw-materials/{id}` | 素材详情和语言版本 | 素材信息 + `versions[]` |
| GET | `/api/raw-materials/{id}/play-url` | 点播放时获取原始素材播放地址 | `url`、`expiresAt`。支持 Range |
| GET | `/api/versions/{versionId}/play-url` | 点播放时获取语言版本播放地址 | 同上 |
| GET | `/api/raw-materials/{id}/download` | 下载原始素材（内网） | 文件流 |
| GET | `/api/versions/{versionId}/direct-link` | 复制直链 | `url`，使用公网下载域名 |

`versions[]` 每项：`id`、`language`、`version`（v1、v2…）、`uploadedAt`、`pullCount`、`reviews[]`。

`reviews[]` 只包含已审核的平台：`platform`（暂定 `facebook` / `tiktok` / `google`）、`result`（`pass` / `fail`）、`reason`。

公网直链由公网服务器转发到内网素材服务，转发成功时 `pullCount` 加 1。

### 错误格式（建议）

```json
{ "code": "FOLDER_NAME_EMPTY", "message": "文件夹名称不能为空" }
```

前端已拦截的情况（如未选择文件、文件夹名为空），后端仍需校验。

## 变更记录

- 清理旧演示实现，建立新的前后端对接目录。新接口待定义。
- 根据首页和广告素材工作台的设计，补充接口草案（待后端确认）。设计规则见 `frontend/design/README.md`。
- 登录页定稿，补充登录、退出接口草案。
- 实现常规登录页及后端校验，定稿登录、登录态查询和退出接口。
- 登录界面按定稿实现四角色交互和登录反馈，沿用上述登录接口与会话规则。
