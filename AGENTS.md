# 广告素材库项目规则

已对齐全局规则 v0.7.1

- 界面及面向用户的文档必须使用简体中文。
- 前端代码放在 `frontend/`，后端代码放在 `backend/`。
- 当前目录验收命令为 `test -d frontend && test -d backend && test -f contract/README.md`。接入应用后，必须在本文件记录并运行实际测试命令。涉及页面交互的改动必须执行浏览器实际操作并截图。
- 接入数据库后，结构改动必须添加新的迁移文件，已应用的迁移不能重写。
- 接口与变更记录在 `contract/README.md`，本地运行和部署步骤写在 `README.md`。
