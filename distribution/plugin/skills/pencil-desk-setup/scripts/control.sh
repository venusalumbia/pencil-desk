#!/bin/bash
# Native macOS bootstrap. Never source downloaded metadata or run an unverified archive.
set -euo pipefail
umask 077
export LC_ALL=C
here=$(cd -P -- "$(/usr/bin/dirname "$0")" && pwd)
root="${HOME:?}/Library/Application Support/PencilDesk"
base="$root/managed"
client="$base/client"
skill="$HOME/.agents/skills/pencil-desk"
exe="$base/current/pencil-desk"
action=${1:-status}
die() { echo "擘画师：$*" >&2; exit 1; }
case "$action" in open|install|update|refresh|status|stop|rollback|uninstall|purge) ;; *) die "不支持的操作" ;; esac
[[ "$HOME" == /* && "$HOME" != / && ! -L "$root" && ! -L "$base" ]] || die "用户目录异常"
if [[ ! -d "$base" ]]; then
    case "$action" in
        status|stop|uninstall) echo '擘画师运行包未安装。'; exit 0 ;;
        refresh) exit 0 ;;
        open|install) /bin/mkdir -p "$base" ;;
        *) die '请先安装擘画师' ;;
    esac
fi
# Use kernel locking, including across two simultaneous initial requests.
lock() {
    exec 9>"$root/.distribution.lock"
    /usr/bin/lockf -t 30 9 || die '安装或更新正在进行，请稍后重试'
}
lock
[[ ! -L "$base/releases" && ! -L "$client" ]] || die '安装目录异常'
for name in current previous pending; do
    if [[ -L "$base/$name" ]]; then
        [[ $(/usr/bin/readlink "$base/$name") =~ ^releases/[0-9]+\.[0-9]+\.[0-9]+$ ]] || die '版本指针异常'
    elif [[ -e "$base/$name" ]]; then die '检测到同名文件，未替换'; fi
done
if [[ -e "$client/release.pub" ]]; then
    /usr/bin/cmp -s "$client/release.pub" "$here/release.pub" || die '签名密钥与已安装版本不同'
fi
work=$(/usr/bin/mktemp -d "$base/.stage.XXXXXXXX")
trap '/bin/rm -rf -- "$work"' EXIT
point() {
    /bin/ln -s "$2" "$work/$1"
    /bin/mv -fh "$work/$1" "$base/$1"
}
version() {
    if [[ -L "$base/$1" ]]; then
        local path
        path=$(/usr/bin/readlink "$base/$1")
        echo "${path#releases/}"
    else echo 0.0.0; fi
}
newer() {
    local IFS=. a b i
    a=($1)
    b=($2)
    for i in 0 1 2; do
        if (( a[i] != b[i] )); then (( a[i] > b[i] )); return; fi
    done
    return 1
}
origin=$(<"$here/origin")
get_file() {
    if [[ -z "$origin" ]]; then
        [[ -f "$here/payload/$1" ]] || die '请使用新版离线插件执行更新'
        /bin/cp "$here/payload/$1" "$work/$1"
    else
        [[ "$origin" == https://* ]] || die '仅支持 HTTPS 下载'
        /usr/bin/curl -q --proto '=https' --proto-redir '=https' -fsSL --connect-timeout 8 \
            --max-time 150 --max-filesize "$2" --output "$work/$1" "$origin/$1" || die '下载失败，保留当前版本'
    fi
}
check_skill() {
    if [[ -e "$skill" || -L "$skill" ]]; then
        [[ -L "$skill" && $(/usr/bin/readlink "$skill") == "$client" ]] || die '同名独立 Skill 已存在，未替换'
    fi
    local legacy="${CODEX_HOME:-$HOME/.codex}/skills/pencil-desk"
    [[ ! -e "$legacy" && ! -L "$legacy" ]] || die '检测到源码版 Skill，请先移除原注册链接，源码和数据可保留'
}
register_skill() {
    if [[ "$here" != "$client" ]]; then
        /bin/mkdir -p "$client"
        for f in release.pub origin control.sh shared.md; do
            /bin/cp "$here/$f" "$work/$f"
            /bin/mv -f "$work/$f" "$client/$f"
        done
        /bin/cp "$client/shared.md" "$work/SKILL.md"
        /bin/mv -f "$work/SKILL.md" "$client/SKILL.md"
    fi
    /bin/mkdir -p "$HOME/.agents/skills"
    if [[ ! -L "$skill" ]]; then /bin/ln -s "$client" "$skill"; fi
}
prune() {
    local item v active previous pending
    active=$(version current)
    previous=$(version previous)
    pending=$(version pending)
    for item in "$base/releases/"*; do
        v=${item##*/}
        [[ $v =~ ^[0-9]+\.[0-9]+\.[0-9]+$ && -d "$item" && ! -L "$item" && -f "$item/.digest" ]] || continue
        [[ $v != "$active" && $v != "$previous" && $v != "$pending" ]] || continue
        [[ $(<"$item/.digest") =~ ^[a-f0-9]{64}$ ]] || continue
        /bin/rm -rf -- "$item"
    done
}
fetch_release() {
    local machine index v cpu file sha actual dest
    # Network waits must never block a new open/stop. Revalidate after reacquiring.
    if [[ "$action" == refresh ]]; then exec 9>&-; fi
    machine=$(/usr/bin/uname -m)
    case "$machine" in arm64|x86_64) ;; *) die '不支持的芯片' ;; esac
    index="mac-$machine.txt"
    get_file "$index" 1024
    get_file "$index.sig" 4096
    /usr/bin/openssl dgst -sha256 -verify "$here/release.pub" -signature "$work/$index.sig" "$work/$index" >/dev/null || die '发布签名不符'
    read -r v cpu file sha < "$work/$index"
    [[ "$v" =~ ^(0|[1-9][0-9]{0,6})\.(0|[1-9][0-9]{0,6})\.(0|[1-9][0-9]{0,6})$ &&
       "$cpu" == "$machine" && "$sha" =~ ^[a-f0-9]{64}$ ]] || die '版本清单无效'
    [[ "$file" == "pencil-desk-$v-$machine.tar.gz" || "$file" == "pencil-desk-$v-universal2.tar.gz" ]] || die '运行包名称不匹配'
    if ! newer "$v" "$(version current)" || ! newer "$v" "$(version pending)"; then
        echo '没有更新版本'; return
    fi
    if [[ "$action" == refresh && -f "$base/blocked" && $(<"$base/blocked") == "$v" ]]; then return; fi
    get_file "$file" 268435456
    actual=$(/usr/bin/openssl dgst -sha256 -r "$work/$file")
    [[ "${actual%% *}" == "$sha" ]] || die '运行包校验失败'
    /bin/mkdir "$work/app"
    /usr/bin/tar -xzf "$work/$file" -C "$work/app"
    [[ -x "$work/app/pencil-desk" && ! -L "$work/app/pencil-desk" ]] || die '缺少运行程序'
    "$work/app/pencil-desk" doctor >/dev/null || die '新版本自检失败'
    if [[ "$action" == refresh ]]; then
        lock
        [[ -L "$base/current" && -f "$client/release.pub" && -f "$client/origin" && ! -L "$base/releases" ]] || return 0
        [[ $(<"$client/origin") == "$origin" ]] || return 0
        /usr/bin/openssl dgst -sha256 -verify "$client/release.pub" -signature "$work/$index.sig" "$work/$index" >/dev/null || die '发布密钥已更改'
        newer "$v" "$(version current)" && newer "$v" "$(version pending)" || return 0
        if [[ -f "$base/blocked" && $(<"$base/blocked") == "$v" ]]; then return 0; fi
    fi
    /bin/mkdir -p "$base/releases"
    dest="$base/releases/$v"
    if [[ -d "$dest" ]]; then
        [[ ! -L "$dest" && -f "$dest/.digest" && $(<"$dest/.digest") == "$sha" ]] || die '已有同版本的不同程序'
    else
        echo "$sha" > "$work/app/.digest"
        /bin/mv "$work/app" "$dest"
    fi
    if [[ -L "$base/current" ]]; then
        point pending "releases/$v"
        echo "已准备 $v，下次停止后再启动时启用"
    else
        point current "releases/$v"
        echo "已安装 $v"
    fi
}
promote() {
    local old next
    old=$(version current)
    next=$(version pending)
    if ! "$base/pending/pencil-desk" doctor >/dev/null; then
        echo "$next" > "$base/blocked"
        /bin/rm -f "$base/pending"
        echo '新版本自检失败，继续使用原版本' >&2
        return
    fi
    point previous "releases/$old"
    point current "releases/$next"
    /bin/rm -f "$base/pending"
    switched=1
}
revert() {
    [[ -x "$base/previous/pencil-desk" ]] || die '无可回退的版本'
    "$base/previous/pencil-desk" doctor >/dev/null
    echo "$(version current)" > "$base/blocked"
    point current "releases/$(version previous)"
    /bin/rm -f "$base/previous" "$base/pending"
    echo "已回退至 $(version current)"
}
idle() {
    "$exe" idle >/dev/null
}
case "$action" in
    install|open)
        check_skill
        if [[ ! -L "$base/current" ]]; then fetch_release; fi
        register_skill
        [[ "$action" == open ]] || exit 0
        switched=0
        if [[ -L "$base/pending" ]] && idle; then promote; fi
        if ! "$exe" open 9>&-; then
            if [[ "$switched" == 1 ]] && idle; then revert; "$exe" open 9>&-; else exit 1; fi
        fi
        if [[ "$switched" == 1 ]]; then prune; fi
        if [[ -n "$origin" ]]; then
            "$exe" check-updates 9>&- || echo '自动检查失败，可稍后手动更新' >&2
        fi ;;
    refresh|update)
        [[ -L "$base/current" ]] || { [[ "$action" == refresh ]] && exit 0; die '请先安装'; }
        fetch_release ;;
    rollback) idle || die '请先停止擘画师再回退'; revert ;;
    stop|status)
        [[ -L "$base/current" ]] || { echo '尚未安装'; exit 0; }
        "$exe" "$action"
        if [[ "$action" == status ]]; then echo "运行包版本 $(version current)"; fi ;;
    uninstall|purge)
        if [[ -L "$base/current" ]]; then
            "$exe" detach "$action" 9>&-
        else die '未找到已安装的运行包，保留现有文件'; fi
        if [[ -L "$skill" && $(/usr/bin/readlink "$skill") == "$client" ]]; then /bin/rm "$skill"; fi
        /bin/rm -f "$base/current" "$base/previous" "$base/pending" "$base/blocked" "$base/last-check" "$base/update.log"
        prune
        /bin/rm -f "$client/"{SKILL.md,shared.md,release.pub,origin,control.sh}
        /bin/rmdir "$client" "$base/releases" 2>/dev/null || true
        echo '已移除运行包及共享 Skill，宿主插件需单独卸载' ;;
esac
