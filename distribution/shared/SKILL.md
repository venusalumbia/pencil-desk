---
name: pencil-desk
description: 用户明确要求打开、关闭、查看或重新绑定本机擘画师时使用。用于桌面版和 VS Code 本地 Codex 对话，讨论开发时不执行。
---

在当前对话的本机 shell 运行 `/bin/bash "$HOME/Library/Application Support/PencilDesk/managed/client/control.sh" open`。启动、重新配对或绑定均用 open，保留原有 CODEX_THREAD_ID，不猜测或补填。关闭用 stop，查询用 status，更新用 update，回退用 rollback。
用户明确要求卸载且已结束提交时用 uninstall，默认保留个人数据。完成后仅卸载对应宿主插件 pencil-desk@pencil-desk-lab。需要清空数据时须先说明不可恢复并取得明确确认，再用 purge 代替 uninstall。不要修改无关配置，不显示配对码、令牌或 launcher.json。以程序结果为准，不承诺未确认的 iPad 切换。
