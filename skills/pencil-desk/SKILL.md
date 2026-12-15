---
name: pencil-desk
description: 在 Mac 本地 Codex 对话中控制擘画师。用于“打开擘画师”“将擘画师绑定到当前对话”“关闭擘画师”“查看擘画师状态”。讨论设计、开发或解释这些指令时不执行。
---

仅在用户明确要求控制擘画师时使用。根据本技能文件的绝对路径定位同目录的 `scripts/control.py`，不要从用户项目寻找同名程序。在当前对话的本机 shell 中直接运行一次（路径含空格时加引号）。

- 打开、启动、重新配对或绑定当前对话：`python3 -IB "<技能目录>/scripts/control.py" open`。会打开 Mac 配对页，已配对时会尝试通知 iPad。
- 关闭或停止：`python3 -IB "<技能目录>/scripts/control.py" stop`。仅停止擘画师服务，不退出 Codex。
- 查询状态：`python3 -IB "<技能目录>/scripts/control.py" status`。

继承当前 shell 的 CODEX_THREAD_ID，不手填或猜测编号，不使用最近的对话代替。启动需要访问本机用户目录、检查进程、监听局域网并打开浏览器，按宿主授权机制执行。无需改项目、安装 Hook 或调整 IDE 设置。
根据命令退出状态简短回报。未确认的 iPad 切换不可报为成功。不得读取或展示二维码内容、令牌或 launcher.json。遇到旧版服务或对话验证失败时保留现场，说明原因，不自动强制重启。
