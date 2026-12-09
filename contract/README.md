# 前后端接口契约

## 已确认的对接场景

| 场景 | 约定 |
| --- | --- |
| 内网上传与下载 | 同事从内网访问素材库，浏览器与本地后端直接传输文件。 |
| Facebook 下载 | 前端提供专用链接操作。链接使用公网下载域名，即使页面通过内网 IP 打开。公网服务器将下载请求转发至本地后端。 |

页面设计确认后，在本文件补充接口路径、请求与响应字段、错误格式和链接规则。数据写入规则和存储实现随业务需求确认。

## 接口草案（待后端确认）

以下根据 `frontend/design/README.md` 中已确认的页面整理，供后端评估。路径和字段为建议，确认后再定稿。时间统一用 ISO 8601，上传时间由后端写入。

### 登录

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | 登录。参数：`account`、`password`、`remember`（30 天免登录） | 登录态（会话或令牌，待定）、当前用户 `id`、`name`、角色 |
| POST | `/api/auth/logout` | 退出登录 | — |

登录失败统一返回“账号或密码不正确”，不区分账号不存在和密码错误。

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
