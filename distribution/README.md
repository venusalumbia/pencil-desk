# 构建与验收 Mac 插件

[用户试用说明](试用说明.md) · [回到项目](../README.md)

此目录只供维护者使用。普通用户不需要构建环境。[v0.11.0](https://github.com/venusalumbia/pencil-desk/releases/tag/v0.11.0) 以双架构离线插件包进行私有预发布，使用测试密钥，尚未上架官方插件市场。

## 入口与数据

- 桌面安装入口是 `pencil-desk:pencil-desk-setup`。安装或首次打开后在 `~/.agents/skills/pencil-desk` 登记独立 Skill，复用同一台 Mac 上的程序。只使用 IDE 时，可让本地 Codex 用 CLI 添加市场、安装插件，并运行安装结果目录中的 `skills/pencil-desk-setup/scripts/control.sh install`。无需让 IDE 加载插件。
- `~/Library/Application Support/PencilDesk/managed` 内有 client、releases、current、pending、previous。用户数据仍在原 PencilDesk 目录。安装遇到同名独立 Skill 或不同公钥会拒绝覆盖。
- `runtime_entry.py` 是独立程序入口。服务、受对话限制的 read、Hook、桌面连接和 VS Code 转发使用同一程序。源码启动方式继续可用。内置 Python 不向系统 PATH 登记。
- 当前对话通过 `CODEX_THREAD_ID` 和本地 Codex 核验。服务不因闲置自动退出。没有后台更新守护进程。联网版本在打开后至多每 24 小时触发一次独立检查，网络下载时释放管理锁。只检查运行包，插件本身由宿主管理。
- 认证对象是经 RSA/SHA-256 签名的架构、版本号、文件名和运行包摘要。公钥在插件内。信任边界是插件的来源。发布密钥与 Apple 签名是两件事，测试密钥不用于生产。程序自检后进入待更新状态，服务仍在运行时不替换。下次冷启动切换，失败且服务未运行时尝试恢复上一版。保留一个回退版本。没有数据库格式迁移时才能保证回退兼容。
- 用户自选双端协作时，可用 `"$HOME/Library/Application Support/PencilDesk/managed/current/pencil-desk" hook-config install`，仍需本人核对及信任。旧源码 Hook 须先按原说明移除。用 `hook-config uninstall` 取消。VS Code 加速用 `link setup` 生成入口，手工填写扩展设置。若已启用，应先恢复扩展设置再卸载。普通用户跳过这两项。
- `uninstall` 只移除受管运行包、共享 Skill 和对应的 Hook 登记。显式确认清空后才使用 `purge`，它同时清除本机已识别的会话数据、配对和证书目录，不清除浏览器数据或其他 Codex 配置。先卸载程序，再移除宿主插件。不会删除用户的源码目录和市场源。

## 构建

在仓库根目录，用目标架构的 Python 3.13 创建独立构建环境。以下以 Apple 芯片为例。Intel 版用对应的 Python 重复一遍，把构建目录改为 intel，架构改为 x86_64。通用 Python 及全部原生依赖都有两个架构时也支持 universal2。

```sh
WORK="$(mktemp -d)"
python3 -m venv "$WORK/env"
"$WORK/env/bin/python" -m pip install -r distribution/requirements.txt vendor/websockets-15.0.1-py3-none-any.whl
"$WORK/env/bin/python" distribution/build.py "$WORK/arm" --arch arm64
umask 077
/usr/bin/openssl genrsa -out "$WORK/test-only.pem" 3072
python3 distribution/package.py "$WORK/arm/out/pencil-desk" "$WORK/offline" \
  --key "$WORK/test-only.pem" --arch arm64 --version 0.11.0
```

- 合并双架构时在 package 命令增加 `--intel-dir "$WORK/intel/out/pencil-desk"`。每次使用空的输出目录。构建时可指定 `--identity` 运行 Apple 代码签名。公证与公证验证须在外部测试前另行完成。不要发布测试密钥，正式构建在受控环境中保管独立密钥。
- 默认生成离线版，`marketplace` 里直接附带已签名索引和运行包。追加 `--base-url https://你的可信分发域名/路径` 会生成不含程序的轻量插件。将输出的 `assets` 中的文件部署在该地址，使用无凭证 HTTPS。先放不可变的版本包，再切换索引及签名。公开托管前需确认许可证、签名、公证与分发权限。不要把签名私钥、用户配置或证书放入产物。
- 同一源的后续版本复用签名密钥，递增三段版本号。若需更换密钥先另行验证信任迁移。离线升级应从新安装的插件脚本执行 `update`。完整卸载后保留的数据可由下一次安装继续使用。

## 隔离测试

测试使用临时 HOME、临时 CODEX_HOME 和回环端口，不调用真实模型。将下列变量指向两个客户端的官方 Codex 程序。宿主测试脚本使用 Python，运行包本身在阻断 python、python3、pip、uv 的环境下执行。

```sh
python3 -B -m unittest discover -s tests -p 'test_*.py'
python3 -B tests/distribution_smoke.py "$WORK/arm/out/pencil-desk/pencil-desk" \
  "$WORK/offline/marketplace" "$DESKTOP_CODEX" "$VSCODE_CODEX"
python3 -B tests/distribution_https.py "$WORK/arm/out/pencil-desk"
```

Rosetta 双架构验证使用 `PD_ROSETTA=1`，传入 Intel 程序和双架构市场。还需在物理 Intel Mac、无开发环境的新用户账户及 iPad 真机复验。不要给普通用户关闭 Gatekeeper 的指引。
