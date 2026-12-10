# 前后端接口契约

## 已确认的对接场景

| 场景 | 约定 |
| --- | --- |
| 内网上传与下载 | 同事从内网访问素材库，浏览器与本地后端直接传输文件。 |
| Facebook 下载 | 暂不开放。同事从素材库下载到本地，自己上传到广告平台。以后开放时再定直链方案。 |

## 登录接口（已实现）

| 方法 | 路径 | 请求 | 成功响应 |
| --- | --- | --- | --- |
| POST | `/api/auth/login` | JSON。`account` 为字符串，去除首尾空白后校验。`password` 为字符串，保留原样。`remember` 为可选布尔值，默认 `false`。 | `200`，返回 `{ "user": { "id", "name", "role" } }` 并设置会话 Cookie。 |
| GET | `/api/auth/me` | 会话 Cookie。 | `200`，返回同样的 `user`。会话缺失或过期时返回 `401`。 |
| POST | `/api/auth/logout` | 会话 Cookie，无请求体。 | `204`，撤销当前会话并清除 Cookie。可重复调用。 |

登录和退出必须来自同一浏览器来源，`Origin` 与服务配置不一致时返回 `403`。账号最长 254 个字符，密码最长 1024 个字符，请求体最多 8 KiB。请求格式或字段无效时返回 `400`，请求体超限时返回 `413`，登录提交非 JSON 时返回 `415`。凭证校验失败统一返回 `401 INVALID_CREDENTIALS`，提示“账号或密码不正确”。同一直连地址超过 10 分钟内 10 次校验将收到 `429` 和 `Retry-After`。接口错误响应为 `{ "code": "…", "message": "…" }`。

Cookie 设为 `HttpOnly`、`SameSite=Strict`，HTTPS 环境另设 `Secure`。普通会话使用浏览器会话 Cookie，服务端有效期为 12 小时。勾选免登录时，Cookie 与服务端会话的有效期均为 30 天。会话保存在当前服务进程内，服务重启后失效。

未登录访问 `/` 时跳转 `/login`。登录后访问 `/login` 时跳转 `/`。

## 第一版：素材上传、下载与统计（已实现，第二版上线后部分接口废弃）

素材分为原始素材、成片和封面，分别上传、查询、下载和统计。视频与图片存放在服务器硬盘，上传任务、素材信息与下载记录保存在 SQLite：

| 分类 | `kind` | 接口路径段 | 允许的格式 | 编号示例 |
| --- | --- | --- | --- | --- |
| 原始素材 | `raw` | `raw-materials` | 视频、图片 | `AD-0012` |
| 成片 | `cut` | `cuts` | 视频、图片 | `AD-P0012` |
| 封面 | `cover` | `covers` | 只限图片 | `AD-C0012` |

每类素材通过各自的接口访问，并在数据库中按项目和分类查询。首页的原素材数、成片数和日历使用分类统计接口。

三类素材本版独立登记，素材之间的关联在后续实现。

文件夹管理、分片续传、自动抽帧、时长、素材关联、语言版本、审核和首页界面在后续实现。第一版的素材统一登记到默认目录。

### 项目

项目由 `id` 识别，名称可以改。素材只记录 `projectId`，不记录项目名称。

| 字段 | 说明 | 能否修改 |
| --- | --- | --- |
| `id` | 项目标识，建项目时生成的随机字符串，与名称无关 | 不能 |
| `name` | 显示名称 | 能 |
| `prefix` | 素材编号前缀，2～4 个大写字母，各项目不重复 | 不能，否则旧编号对不上 |
| `color` | 项目配色，对应设计规范里的项目渐变 | 能 |

本版项目列表手动维护在 `data/projects.json`，不提供新建和改名接口。初始内容：

```json
[
  { "id": "prj_4k9t2a", "name": "广告素材", "prefix": "AD", "color": ["#B8C6FF", "#8FB0FF"] },
  { "id": "prj_7m3x8c", "name": "超交&顶点", "prefix": "CJ", "color": ["#D2BEFF", "#F0B2DC"] },
  { "id": "prj_2q6w5h", "name": "韩老师", "prefix": "HL", "color": ["#FFD0A6", "#F6A8A0"] },
  { "id": "prj_9r1v4o", "name": "订单流", "prefix": "OL", "color": ["#E2F09C", "#A6DFB6"] },
  { "id": "prj_5n8e3k", "name": "tk外星人", "prefix": "TK", "color": ["#9DEBFF", "#B9A6FF"] }
]
```

### 目录和数据文件

数据目录由环境变量 `ADS_VIDEO_WEB_DATA_DIR` 指定，默认 `./data`。不要放进 Git。

| 路径 | 内容 |
| --- | --- |
| `projects.json` | 项目列表，见上 |
| `materials.sqlite` | SQLite 数据库，保存素材、上传任务、下载记录和编号计数 |
| `storage/YYYY/MM/<文件 id>.<扩展名>` | 文件本体。文件 id 为随机 UUID，不用原始文件名 |
| `storage/tmp/` | 上传中的临时文件 |
| `.sqlite-upload.json` | 文件落盘期间的恢复记录，登记完成后清理 |

每个数据目录由一个服务进程使用。首次打开数据库时，先应用初始结构，再一次性导入已有 JSONL 素材记录及计数。旧素材编号、文件路径和源记录保留。重启时清理未登记的文件和遗留临时文件，并将未完成的上传任务标为失败。

数据库中的三张业务表为 `materials`、`upload_jobs`、`downloads`。内部表 `material_counters` 保存各项目、各分类已使用的最大流水号。素材接口使用以下字段，`storagePath` 仅保存在服务端：

```json
{
  "id": "mat_0f8c2b7e-…",
  "code": "AD-0012",
  "projectId": "prj_4k9t2a",
  "kind": "raw",
  "folder": "默认目录",
  "title": "夏季防晒-户外口播",
  "originalName": "夏季防晒-户外口播.mp4",
  "size": 48213504,
  "mimeType": "video/mp4",
  "storagePath": "storage/2026/12/3b1d…e9.mp4",
  "uploadedBy": "用户 id",
  "uploadedAt": "2026-12-09T09:40:12.345Z"
}
```

- `kind` 为 `raw`、`cut` 或 `cover`，由调用的上传接口决定，前端不传。以后加 `parentId` 表示关联关系。
- `title` 默认取原始文件名去掉扩展名。
- `uploadedBy` 和 `uploadedAt` 由后端填写，前端不传。时间为服务器的 UTC 时间。
- 编号格式：原始素材为 `前缀-流水号`，成片为 `前缀-P流水号`，封面为 `前缀-C流水号`。流水号至少 4 位，不足补 0，超过 9999 自然变成 5 位。
- 每个项目的每个分类单独计数，只增不减，删掉的编号不复用。

### 接口

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/projects` | 项目列表，用于上传时选项目 |
| POST | `/api/projects/{projectId}/raw-materials?filename=<文件名>` | 上传一个原始素材 |
| POST | `/api/projects/{projectId}/cuts?filename=<文件名>` | 上传一个成片 |
| POST | `/api/projects/{projectId}/covers?filename=<文件名>` | 上传一张封面 |
| GET | `/api/projects/{projectId}/raw-materials` | 原始素材列表 |
| GET | `/api/projects/{projectId}/cuts` | 成片列表 |
| GET | `/api/projects/{projectId}/covers` | 封面列表 |
| GET | `/api/projects/{projectId}/raw-materials/stats?month=YYYY-MM` | 原始素材统计：总数和当月每天的上传数 |
| GET | `/api/projects/{projectId}/cuts/stats?month=YYYY-MM` | 成片统计 |
| GET | `/api/projects/{projectId}/covers/stats?month=YYYY-MM` | 封面统计 |
| GET | `/api/raw-materials/{id}/download` | 下载原始素材 |
| GET | `/api/cuts/{id}/download` | 下载成片 |
| GET | `/api/covers/{id}/download` | 下载封面 |
| POST | `/api/projects/{projectId}/{分类路径}/upload-batches` | 提交批量上传信息 |
| GET | `/api/upload-batches/{batchId}` | 查询批次任务状态 |
| PUT | `/api/upload-jobs/{jobId}/file` | 获得名额后传输单个文件 |

三个分类共用上传、列表、下载和统计逻辑，按 `kind`、格式和编号规则区分。

所有接口都需要登录，未登录返回 `401`。上传还要做同源检查，与登录接口一致，`Origin` 不符返回 `403`。

**GET `/api/projects`** 返回 `{ "projects": [ { "id", "name", "prefix", "color" } ] }`，按 `projects.json` 的顺序。

**上传**（三个上传接口相同）：

- 三个单文件 POST 仍可直接上传，各请求进入同一后端队列。请求体直接传文件字节。
- `filename` 为原始文件名，前端用 `encodeURIComponent` 编码。必填，最长 255 个字符，不能含 `/`、`\` 或控制字符。
- 请求头 `Content-Type` 为文件类型，`Content-Length` 必须提供。
- 允许的格式：

  | 扩展名 | 类型 |
  | --- | --- |
  | `.mp4` | `video/mp4` |
  | `.mov` | `video/quicktime` |
  | `.jpg` / `.jpeg` | `image/jpeg` |
  | `.png` | `image/png` |
  | `.webp` | `image/webp` |

  封面只允许后三种图片格式。

- 单个文件上限由 `ADS_VIDEO_WEB_UPLOAD_MAX_BYTES` 配置，默认 4 GiB。
- 处理顺序：
  1. 校验登录、来源、项目、文件名、格式、大小。
  2. 边接收边写入 `storage/tmp/<文件 id>.part`，不把整个文件读进内存。
  3. 接收完成且字节数与 `Content-Length` 一致后，移动到 `storage/YYYY/MM/`。
  4. 在同一笔 SQLite 事务分配编号、写入一行素材记录，并将该上传任务标为完成。
  5. 返回 `201` 和新记录。
- 任何一步失败或客户端中途断开，都要删掉临时文件，不分配编号，不写记录。
- 返回素材记录，服务端存储路径 `storagePath` 仅在数据库中保留。

**批量上传**：提交 JSON `{ "files": [{ "filename", "size", "mimeType" }] }`，每批最多 100 个文件。服务端先登记任务，再按队列顺序为整个服务分配最多两个上传名额。创建批次返回 `201` 和 `{ "batchId", "jobs" }`，批次查询返回相同结构。每项包含 `id`、`filename`、`size`、`mimeType`、`kind`、`projectId`、`status`、`materialCode`、`errorCode` 和 `errorMessage`。

任务状态为 `queued`（排队）、`ready`（轮到传输）、`uploading`（上传中）、`completed`（已登记）或 `failed`（失败）。客户端取得 `ready` 后，将原件字节通过 PUT 发给对应任务，文件大小和 MIME 类型必须与提交的信息相符。未领取的名额 20 秒后释放，长时间无人查询的排队任务会过期。上传成功返回同一个 `201` 素材响应。

**列表**（三个列表接口相同，只返回对应分类）：返回 `{ "materials": [ … ] }`，按 `uploadedAt` 倒序，字段同上传返回。本版可不分页。

**统计**（三个统计接口相同，只统计对应分类）：

```json
{
  "total": 48,
  "month": "2026-12",
  "days": [ { "date": "2026-12-08", "count": 5 } ]
}
```

- `total`：该项目该分类的素材总数，首页项目文件夹上的“原素材”“成片”数量直接用它。
- `days`：`month` 当月每天的上传数，只列有上传的日期。首页日历用原始素材和成片两个统计接口的 `days`。
- 日期按北京时间（UTC+8）划分，避免晚上上传的素材算到前一天。
- `month` 不填时默认当月。格式不对返回 `400`。

**下载**：每个接口只查对应分类。返回 `200` 和原件字节，响应含 `Content-Type`、`Content-Length`、`Content-Disposition: attachment`。下载文件名为 `编号_标题.扩展名`，通过 UTF-8 文件名参数传递中文。服务端完成一次文件传输后写一行 `downloads`，记录素材 ID、下载人、完成时间及字节数。未授权、文件缺失或传输中断的请求不记为完成下载。

**错误**（格式沿用 `{ "code", "message" }`）：

| 状态 | `code` | `message` |
| --- | --- | --- |
| 400 | `FILENAME_INVALID` | 文件名无效 |
| 400 | `FILE_EMPTY` | 文件为空 |
| 400 | `UPLOAD_INCOMPLETE` | 文件上传不完整，请重试 |
| 400 | `MONTH_INVALID` | 月份格式无效，请使用 YYYY-MM |
| 404 | `PROJECT_NOT_FOUND` | 项目不存在 |
| 404 | `MATERIAL_NOT_FOUND` | 素材不存在 |
| 404 | `FILE_NOT_FOUND` | 素材文件不存在 |
| 400 | `UPLOAD_BATCH_INVALID` | 上传批次或文件信息无效 |
| 400 | `UPLOAD_FILE_MISMATCH` | 文件与排队信息不一致 |
| 404 | `UPLOAD_BATCH_NOT_FOUND` / `UPLOAD_JOB_NOT_FOUND` | 上传批次或任务不存在 |
| 409 | `UPLOAD_JOB_NOT_READY` | 上传任务当前不能接收文件 |
| 411 | `LENGTH_REQUIRED` | 缺少文件大小 |
| 413 | `FILE_TOO_LARGE` | 文件超过大小上限 |
| 415 | `FILE_TYPE_NOT_ALLOWED` | 只支持 MP4、MOV、JPG、PNG、WEBP（封面：只支持 JPG、PNG、WEBP） |

扩展名和 `Content-Type` 不一致时，也返回 `415`。

### 测试上传与下载页

本版先做一个简单页面 `/upload` 验证链路。正式界面是素材池页面，设计见 `frontend/design/prototypes/Pool.dc.html`；时间够的话可以直接按素材池来做。

1. 选择项目和分类（原始素材 / 成片 / 封面）。项目下拉框数据来自 `/api/projects`，没选项目不能上传。
2. 选择文件，可以多选。
3. 整批提交至后端队列。后端分配上传名额，页面显示排队和传输进度。
4. 成功的文件显示编号，失败的显示错误信息。
5. 页面下方显示所选项目、所选分类的素材列表，上传成功后刷新。
6. 点击素材所在行的「下载」，浏览器保存服务端的原件。

### 验收

新增 `backend/upload.test.mjs`，与登录测试一起运行，至少覆盖：

- 上传成功：返回 `201`；编号为 `AD-0001`，第二个为 `AD-0002`。文件落盘、SQLite 写入对应素材记录，列表能查到。
- 两个项目分别计数，互不影响。
- 同一项目的三个分类分别计数：原始素材 `AD-0001`、成片 `AD-P0001`、封面 `AD-C0001`；各列表只返回自己的分类。
- 向封面接口上传视频返回 `415`。
- 统计接口：`total` 与列表条数一致；`days` 按北京时间归日，北京时间 0 点前后上传的素材分别算在两天；只统计自己的分类。
- 同时上传多个文件，编号不重复、不跳号。
- 服务重启后，列表和编号仍然接着之前的。
- 未登录返回 `401`；项目不存在返回 `404`；格式不允许返回 `415`；超过上限返回 `413`。
- 中途断开：不留临时文件，不分配编号。
- 改 `projects.json` 里的项目名后，已有素材仍属于该项目，编号不变。

浏览器验收：从电脑打开目标服务器的 `/upload`，在三个分类分别上传适用的文件，看到进度和编号。刷新页面后按分类点击下载，对比电脑原件、服务端保存的文件和下载文件的 SHA-256。截图留档。

## 第二版：项目、标签与统一素材接口（已确认，待实现）

第一版把“原始素材 / 成片 / 封面”做成了三个固定分类、三套接口。各项目的业务不同，这三类并不通用。第二版改为“一个素材池 + 项目 + 标签”：

| 概念 | 说明 | 谁来定 |
| --- | --- | --- |
| 项目（一级标签） | 广告素材、超交&顶点、韩老师、订单流、tk外星人等。每个素材只属于一个项目，不会和其他项目关联。底层用唯一 `id` 识别，名称可以改；编号前缀建项目时定，之后不能改 | 用户在素材池新建、改名 |
| 素材类型 | 视频 / 图片，所有项目通用 | 系统按文件格式自动判断，不能手动改 |
| 项目标签（二级标签） | 每个项目自己的一套标签，按“标签分组”组织。分组分单选、多选：单选组里一个素材最多贴一个标签（如语言），多选组可贴多个。新建项目时预置“类型”分组（单选：素材、成片、封面）。分组和标签都可以新建、改名 | 用户在上传时或素材详情里标记 |

例：广告素材有“类型”（素材 / 成片 / 封面）和“语言”（中文 / 英语 / 西语 / 日语）两个单选分组，可以筛出“成片 + 英语”。超交&顶点可以建一个多选分组“用途”（超交 / 顶点）。

关联素材：同一项目内的素材可以互相关联，关联是双向的。例如广告素材的成片关联它用到的原素材，超交&顶点的一个成片关联多个原素材，封面关联成片。

素材编号改为“项目前缀 + 流水号”（如 `AD-0321`），与标签无关。改项目名、改标签都不影响编号。

页面：素材池是唯一的上传、下载入口，左侧导航只有“首页”“素材池”。设计见 `frontend/design/prototypes/Pool.dc.html` 和 `frontend/design/README.md`。

### 数据库

新增迁移文件 `backend/migrations/002-projects-tags.sql`，不改 `001`：

| 表 | 字段 | 约束 |
| --- | --- | --- |
| `projects` | `id`、`name`、`prefix`、`color_from`、`color_to`、`sort_order`、`created_by`、`created_at` | `name` 唯一；`prefix` 唯一，2～4 个大写字母 |
| `tag_groups` | `id`、`project_id`、`name`、`single`（1 单选 / 0 多选）、`sort_order`、`created_by`、`created_at` | 同一项目内 `name` 唯一 |
| `tags` | `id`、`project_id`、`group_id`、`name`、`sort_order`、`created_by`、`created_at` | 同一项目内 `name` 唯一（跨分组也不重名）；`group_id` 必须属于同一项目 |
| `material_tags` | `material_id`、`tag_id` | 主键为两者组合；标签必须和素材属于同一项目（由后端校验） |
| `material_links` | `material_a`、`material_b`、`created_by`、`created_at` | 一对素材存一行，`material_a` 取两个 id 中较小的那个，主键为两者组合；不能关联自己；两个素材必须属于同一项目 |

迁移时：

1. 把 `projects.json` 中现有的 5 个项目写入 `projects`，`id`、名称、前缀、配色保持不变。之后项目以数据库为准，`projects.json` 不再读取。
2. 为每个项目建“类型”分组（单选），组内建“素材”“成片”“封面”三个标签。
3. 已有素材按原来的 `kind`（`raw` / `cut` / `cover`）贴上对应标签。已有编号（含 `AD-P0012`、`AD-C0003` 这类）保持不变。
4. `materials.kind` 保留为历史字段，新上传的素材一律写 `raw`。新编号沿用该项目原始素材的计数，接着往下编。

素材类型不单独存，按 `mime_type` 判断：`video/*` 为视频，`image/*` 为图片。

### 接口

所有接口需要登录，写操作做同源检查，与第一版一致。

**项目**

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/projects` | 项目列表，按 `sort_order`。每项 `id`、`name`、`prefix`、`color` |
| POST | `/api/projects` | 新建项目。请求 `{ "name", "prefix" }`，配色由后端从调色板依次分配。同时预置三个标签。返回 `201` 和新项目 |
| PATCH | `/api/projects/{projectId}` | 改名。请求 `{ "name" }`。不接受改 `prefix` |

**项目标签**

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/projects/{projectId}/tags` | 该项目的分组和标签：`{ "groups": [ { "id", "name", "single", "tags": [ { "id", "name", "count" } ] } ] }`，`count` 为贴了该标签的素材数 |
| POST | `/api/projects/{projectId}/tag-groups` | 新建分组。请求 `{ "name", "single" }`，返回 `201` |
| PATCH | `/api/tag-groups/{groupId}` | 分组改名。请求 `{ "name" }`。本版不允许改单选 / 多选 |
| POST | `/api/tag-groups/{groupId}/tags` | 在分组里新建标签。请求 `{ "name" }`，返回 `201` |
| PATCH | `/api/tags/{tagId}` | 标签改名。请求 `{ "name" }` |

本版不做删除项目、分组和标签，也不做标签换组。

**素材**

| 方法 | 路径 | 用途 |
| --- | --- | --- |
| GET | `/api/materials` | 素材列表，见下 |
| POST | `/api/projects/{projectId}/materials/upload-batches` | 批量上传。请求 `{ "files": [...], "tagIds": [...], "linkIds": [...] }`，`files` 同第一版；`tagIds`、`linkIds` 可为空，会贴到 / 关联到这一批的每个文件上 |
| POST | `/api/projects/{projectId}/materials?filename=<文件名>&tagIds=<id,id>` | 单个上传，规则同第一版 |
| PUT | `/api/materials/{materialId}/tags` | 修改素材标签。请求 `{ "tagIds": [...] }`，整体替换 |
| GET | `/api/materials/{materialId}/links` | 关联素材列表，返回 `{ "materials": [...] }`，字段同列表 |
| PUT | `/api/materials/{materialId}/links` | 修改关联。请求 `{ "materialIds": [...] }`，整体替换这个素材的关联（对方素材的详情里同步可见） |
| GET | `/api/materials/{materialId}/download` | 下载，规则同第一版，下载文件名 `编号_标题.扩展名` |

列表参数（都可选，叠加生效）：

| 参数 | 说明 |
| --- | --- |
| `projectId` | 不传为全部项目 |
| `type` | `video` 或 `image` |
| `tagIds` | 逗号分隔，可传多个（每个分组最多一个），素材要同时贴有这些标签；必须同时传 `projectId` |
| `keyword` | 匹配编号或标题 |
| `sort` | `new`（默认，上传时间最新在前）或 `old` |

列表每项在第一版字段之外增加 `linkCount`（关联素材数）、`mediaType`（`video` / `image`）和 `tags`（`[{ "id", "name", "groupId" }]`），不再返回 `kind`。本版可不分页。

贴标签的校验（上传带 `tagIds`、修改素材标签都适用）：标签必须属于素材所在项目；同一单选分组的标签只能有一个，否则返回 `400 TAG_GROUP_SINGLE`。

允许的格式同第一版：MP4、MOV、JPG、PNG、WEBP，所有项目都一样。

**统计（首页用）**

`GET /api/stats?month=YYYY-MM`：

```json
{
  "month": "2026-12",
  "projects": [ { "projectId": "prj_4k9t2a", "total": 180, "video": 132, "image": 48 } ],
  "days": [ { "date": "2026-12-08", "projectId": "prj_4k9t2a", "video": 3, "image": 2 } ]
}
```

- 首页项目卡片显示视频数、图片数；日历每天显示视频、图片的上传数。日期按北京时间归日。
- “素材 / 成片 / 封面”是各项目自定义的标签，首页不按标签统计。

**错误**（在第一版基础上新增）：

| 状态 | `code` | `message` |
| --- | --- | --- |
| 400 | `PROJECT_NAME_REQUIRED` | 请填写项目名称 |
| 409 | `PROJECT_NAME_TAKEN` | 已有同名项目 |
| 400 | `PROJECT_PREFIX_INVALID` | 编号前缀为 2～4 个大写字母 |
| 409 | `PROJECT_PREFIX_TAKEN` | 编号前缀已被使用 |
| 400 | `TAG_NAME_REQUIRED` | 请填写标签名称 |
| 409 | `TAG_NAME_TAKEN` | 本项目已有同名标签 |
| 404 | `TAG_NOT_FOUND` | 标签不存在 |
| 400 | `TAG_NOT_IN_PROJECT` | 标签不属于该项目 |
| 400 | `TAG_FILTER_NEEDS_PROJECT` | 按标签筛选时必须指定项目 |
| 400 | `TAG_GROUP_NAME_REQUIRED` | 请填写分组名称 |
| 409 | `TAG_GROUP_NAME_TAKEN` | 本项目已有同名分组 |
| 404 | `TAG_GROUP_NOT_FOUND` | 分组不存在 |
| 400 | `TAG_GROUP_SINGLE` | 该分组只能选一个标签 |
| 400 | `LINK_NOT_IN_PROJECT` | 只能关联同一项目的素材 |
| 400 | `LINK_SELF` | 不能关联素材自己 |

**第一版接口**：`raw-materials`、`cuts`、`covers` 三套接口和分类统计接口保留到前端切换完成，之后删除。

### 验收

新增 `backend/projects-tags.test.mjs`，至少覆盖：

- 迁移：已有 5 个项目及 `id`、前缀不变；每个项目有“类型”分组和三个默认标签；已有素材按原分类贴上标签；已有编号不变。
- 分组：新建单选和多选分组；同项目内不能重名；单选分组贴第二个标签返回 `400`，多选分组可以贴多个。
- 新建项目：返回 `201`，带三个默认标签；名称或前缀重复返回 `409`；前缀格式不对返回 `400`。
- 改名项目：已有素材仍属于该项目，编号不变；不能改前缀。
- 标签：同项目内不能重名，不同项目可以同名；改名后素材上的标签名跟着变。
- 上传带 `tagIds`：每个文件都贴上标签；用别的项目的标签返回 `400`。
- 新素材编号沿用该项目原始素材的计数，不重复、不跳号。
- 列表：`projectId`、`type`、`tagIds`、`keyword` 各自和组合筛选正确（如“成片 + 英语”）；`tagIds` 不带 `projectId` 返回 `400`。
- 修改素材标签：整体替换；跨项目标签返回 `400`。
- 关联素材：A 关联 B 后，B 的关联列表里有 A；整体替换会同时去掉旧关联；跨项目、关联自己返回 `400`；上传带 `linkIds` 时这一批每个文件都关联上。
- 统计：每个项目的 `total` = `video` + `image`，与列表一致；按北京时间归日。

浏览器验收：在素材池新建一个项目并改名，给它新建分组和标签并改名，上传几个视频和图片并选标签，在详情里改标签，按项目、类型、标签筛选，下载一个文件。截图留档。

## 后端设计参考（待后端确认）

以下是素材库后端的整体思路，供拆模块和建表时参考。

### 核心功能

按项目管理视频和图片素材，覆盖入库、派生、审核记录和下载：

1. 入库：上传原始素材、成片、封面，登记归属的项目、文件夹、上传人和上传时间。
2. 管理：按项目和文件夹整理，支持搜索、筛选、看封面、点了才播放。
3. 派生：广告素材的原始素材派生出各语言版本（v1、v2…）；其他项目的一批原始素材加工成不同成片。
4. 审核记录：广告素材的每个语言版本在每个平台的结果和不通过原因，由同事手动记录。
5. 下载：内网下载到本地。

首页日历是按天汇总入库数量，不是独立功能。

### 模块划分

后端按数据和能力拆模块，不按页面拆。各页面调用的是同一套接口，只是组合不同。

| 模块 | 负责 |
| --- | --- |
| 账号与权限 | 登录、会话、角色（如“仅下载”） |
| 项目与文件夹 | 各项目的文件夹，每个项目预置“默认目录” |
| 素材 | 原始素材、语言版本、成片、封面，以及它们的父子关系 |
| 文件存储 | 上传、存盘、播放和下载、抽封面和时长 |
| 审核 | 每个版本在每个平台的审核记录 |
| 统计 | 按天、按项目汇总入库数量 |

| 页面 | 用到的模块 |
| --- | --- |
| 登录页 | 账号与权限 |
| 首页 | 项目与文件夹、统计 |
| 广告素材工作台 | 项目与文件夹、素材、文件存储、审核 |
| 超交&顶点、韩老师、订单流、tk外星人工作台（待设计） | 项目与文件夹、素材、文件存储 |

### 项目登记规则

上传和下载对所有项目通用，各项目不同的只是登记规则。建议做成每个项目一份配置，后端登记时按配置校验，前端按配置决定页面显示什么。新增项目时加配置即可，不改上传下载逻辑。

| 项目 | 允许登记的类型 | 关联关系 | 审核记录 |
| --- | --- | --- | --- |
| 广告素材 | 原始素材、语言版本 | 语言版本挂在原始素材下，带语言和版本号 | 有 |
| 超交&顶点、订单流、tk外星人 | 原始素材、成片、封面 | 成片来自一批原始素材；封面由其他人另外上传，挂在成片下 | 无 |
| 韩老师 | 同上（待确认） | 同上 | 无 |

所有项目共用一张素材表，用“类型”和“父素材”区分，不要每个项目各建一套表。

### 数据表（建议）

| 表 | 存什么 |
| --- | --- |
| 文件 | 硬盘上的存储路径、原始文件名、大小、类型、时长、分辨率、处理状态 |
| 素材 | 编号、项目、文件夹、类型、父素材、标题、语言、版本号、对应文件、封面文件、上传人、上传时间 |
| 审核记录 | 素材、平台、结果、不通过原因、记录人、记录时间。只追加，显示时取同一版本同一平台的最新一条 |
| 项目、文件夹、用户 | 略 |

视频文件本身只存在硬盘上，数据库只存路径和信息。审核记录挂在素材上，不碰文件。

### 文件存储与上传

- 只在内网使用。文件存在服务器本机硬盘或 NAS，不需要对象存储和 CDN。
- 存文件的逻辑单独封装一层，以后换成对象存储或开放外网时只改这一层。
- 硬盘上按年月分目录，文件名用系统生成的 id，不用原始文件名，避免重名覆盖和特殊字符问题。
- 只有一份文件，需要定期备份到另一块盘或 NAS，或者使用带 RAID 的 NAS。

上传分两步：

1. 传文件（通用）：前端排队上传，同时传 2～3 个；大文件分片上传，支持断点续传。传完返回文件 id。
2. 登记素材：带上文件 id、项目、类型、文件夹、父素材、语言等，按项目登记规则校验后写入素材表。

传完后，后端把抽封面帧、读时长和分辨率等工作放进后台任务队列依次处理。处理完之前素材状态为“处理中”，列表里先显示占位封面。

### 素材命名

一个素材有四个名字：

| 名字 | 谁定 | 用途 |
| --- | --- | --- |
| 原始文件名 | 上传人电脑上的文件名 | 只存档，方便查来源 |
| 素材编号 | 系统生成，不能改 | 全局唯一，用来搜索和对账 |
| 标题 | 默认取原始文件名（去掉扩展名），可以改 | 列表和卡片显示 |
| 存储文件名 | 系统生成 | 只在硬盘上用，用户看不到 |

编号规则：项目前缀 + 四位流水号。成片在流水号前加 `P`，封面加 `C`，三类各自计数。

| 项目 | 前缀 |
| --- | --- |
| 广告素材 | `AD` |
| 超交&顶点 | `CJ` |
| 韩老师 | `HL` |
| 订单流 | `OL` |
| tk外星人 | `TK` |

| 类型 | 编号示例 |
| --- | --- |
| 原始素材 | `AD-0319`、`CJ-0042` |
| 广告素材的语言版本（以后再做） | `AD-0319-EN-v2`（语言代码：`ZH`、`EN`、`ES`、`JA`…） |
| 成片 | `CJ-P0042`（第一版独立编号；以后关联原始素材时编号不变） |
| 封面 | `CJ-C0042`（同上） |

下载文件名由后端在下载时生成：`编号_标题.扩展名`，例如 `AD-0319-EN-v2_夏季防晒-户外口播.mp4`。

- 编号放在最前面。同事把文件传到广告平台后，凭编号回素材库找到它记录审核结果。
- 去掉 `/ \ : * ? " < > |` 等不能用于文件名的字符，控制总长度。
- 中文文件名用 `Content-Disposition: attachment; filename*=UTF-8''…` 返回，保证各浏览器不乱码。

上传时不强制改名。如果文件名开头是已存在的素材编号，后端提示该素材已存在，避免重复入库。

## 其他接口草案（待后端确认）

以下根据 `frontend/design/README.md` 中已确认的页面整理，供后端评估。路径和字段为建议，确认后再定稿。时间统一用 ISO 8601，上传时间由后端写入。

### 首页

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| GET | `/api/projects` | 项目列表，用于首页文件夹和左侧导航 | `id`、`name`、`color` |
| POST | `/api/projects` | 新建项目（导航“项目”右侧 +） | 新项目 |
| GET | `/api/projects/{projectId}/raw-materials/stats?month=YYYY-MM` | 每个项目的原素材数和日历数据 | 见第一版“统计” |
| GET | `/api/projects/{projectId}/cuts/stats?month=YYYY-MM` | 每个项目的成片数和日历数据 | 同上 |

首页对每个项目分别调用这两个统计接口，前端汇总成文件夹数量和日历。不再单独做 `/api/calendar`。项目多了以后如果请求太多，再加一个合并接口。

### 项目工作台（通用）

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| GET | `/api/projects/{projectId}/folders` | 文件夹标签 | `id`、`name`、`count`。每个项目自带“默认目录” |
| POST | `/api/projects/{projectId}/folders` | 新建文件夹 | 新文件夹；同名返回已有文件夹 |
| GET | `/api/projects/{projectId}/raw-materials` | 原始素材列表。参数：`folderId`、`type`（`video` / `image`）、`keyword`（匹配编号或标题）、`sort`（`uploadedAt_desc` / `uploadedAt_asc`）、`page`、`pageSize` | 见下方“列表项” |
| POST | `/api/projects/{projectId}/uploads` | 创建上传任务（大文件分片 / 断点续传） | `uploadId`、分片大小 |
| PUT | `/api/uploads/{uploadId}/parts/{n}` | 上传分片 | — |
| POST | `/api/uploads/{uploadId}/complete` | 完成上传，参数含 `folderId` | 新素材：`id`、`coverUrl`、`duration`、`uploadedAt` |

列表项字段：`id`、`code`、`title`、`coverUrl`、`originalName`、`mimeType`、`size`、`duration`（图片为 `null`）、`folderId`、`uploadedBy`、`uploadedAt`。`languages[]` 暂不返回，以后广告素材展示语言版本时再加。

`languages[]` 每项：`language`、`latestVersion`、`reviewedCount`、`passedCount`。通过率由前端按 `passedCount ÷ reviewedCount` 计算；`reviewedCount` 为 0 时显示“—”。

列表和详情只返回封面地址，不返回视频地址。

### 广告素材

| 方法 | 路径 | 用途 | 返回要点 |
| --- | --- | --- | --- |
| GET | `/api/raw-materials/{id}` | 素材详情和语言版本 | 素材信息 + `versions[]` |
| GET | `/api/raw-materials/{id}/play-url` | 点播放时获取原始素材播放地址 | `url`、`expiresAt`。支持 Range |
| GET | `/api/versions/{versionId}/play-url` | 点播放时获取语言版本播放地址 | 同上 |
| GET | `/api/versions/{versionId}/download` | 下载语言版本（内网） | 同上 |
| POST | `/api/versions/{versionId}/reviews` | 记录审核结果。请求：`platform`、`result`（`pass` / `fail`）、`reason`（`fail` 时必填） | 新的审核记录。记录人、时间由后端写入 |

`versions[]` 每项：`id`、`code`（素材编号）、`language`、`version`（v1、v2…）、`uploadedAt`、`reviews[]`。

`reviews[]` 只包含已审核的平台，每个平台取最新一条：`platform`（暂定 `facebook` / `tiktok` / `google`）、`result`（`pass` / `fail`）、`reason`、`recordedBy`、`recordedAt`。

直链（`direct-link`）和拉取次数（`pullCount`）暂不开放，已从草案中移除。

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
- 暂不开放 Facebook 直链：移除直链接口和拉取次数，新增版本下载和记录审核接口草案。补充后端设计参考：模块划分、项目登记规则、数据表、内网存储与上传流程、素材命名。
- 超交、顶点合并为一个项目“超交&顶点”，编号前缀 `CJ`。
- 确定第一版“上传原始素材”：项目用固定 `id` 识别，记录先存文件不接数据库；定义项目列表、上传、素材列表接口，测试上传页和验收项。
- 项目工作台改为各项目通用：去掉语言版本和审核展示；列表接口增加格式筛选参数 `type`，列表项改为通用字段。
- 第一版上传拆成原始素材、成片、封面三类，各有上传和列表接口，各自编号（`AD-`、`AD-P`、`AD-C`）；封面只允许图片。
- 三类素材各自管理数据：记录分三个文件存放，每类新增统计接口（总数 + 当月每天上传数）。首页的原素材数、成片数和日历改为直接调用统计接口，去掉 `/api/calendar` 和项目列表里的计数字段。
- 首页项目文件夹去掉成员头像，项目列表接口不再需要 `members[]`。
- 首页去掉右侧小组件，日历占满整行。
- 新增素材池页面（导航“首页”下方）：所有项目通用的上传和查看，使用第一版的三类上传和列表接口；“全部项目”由前端合并各项目列表。
- 实现三个分类的上传、列表、下载与北京时间统计，测试页可切换分类并下载原件。
- 使用 SQLite 持久化素材、上传任务、下载记录及编号计数。批量上传由后端统一排队，导入现有 JSONL 记录。
- 第二版：去掉固定的“原始素材 / 成片 / 封面”分类，改为项目（一级标签，可新建、改名）+ 素材类型（视频 / 图片，自动判断）+ 项目标签（二级标签，各项目自定义，默认“素材 / 成片 / 封面”）。新增项目、标签、统一素材列表与上传、素材标签修改、首页统计接口和迁移要求。左侧导航只保留首页和素材池。
- 第二版补充：项目标签按“标签分组”组织（单选 / 多选），新增分组表和分组接口；默认“类型”分组；列表按多个标签筛选；单选分组校验。
- 第二版补充：关联素材（同一项目内双向关联），新增 `material_links` 表、关联查询和修改接口，上传可带 `linkIds`。
