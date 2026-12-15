---
name: pencil-desk-setup
description: 在 Mac 本地安装、首次打开、更新、回退或卸载擘画师。用户只询问或讨论开发方案时不执行。已经安装时，日常操作优先使用 pencil-desk。
---

使用本技能所在目录下的脚本，执行 `/bin/bash "<本技能目录>/scripts/control.sh" open`。打开时自动安装并注册两个客户端共用的独立 Skill，使用本地 CODEX_THREAD_ID，不手填编号。仅安装用 install，查询用 status，关闭用 stop，更新用 update，回退用 rollback。尊重宿主的权限确认。不得输出配对凭证或控制令牌，不自动启用 Hook 和加速功能。

用户明确要求卸载时，先确认有无未完成的提交，执行 uninstall 保留用户数据。若运行程序已清除，再从本地测试源移除插件 `codex plugin remove pencil-desk@pencil-desk-lab`。只在用户明确要求连同所有本机数据一起清空并确认不可恢复时使用 purge 代替 uninstall。无法移除宿主插件时说明剩余步骤。不要改动其他插件、Skill、项目或 IDE 设置。
