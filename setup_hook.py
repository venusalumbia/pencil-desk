"""Install only Pencil Desk's local definition. Codex owns all review decisions."""
import argparse
from contextlib import nullcontext
import hashlib
import json
import os
from pathlib import Path
import shlex
import sys
import tempfile

import runtime_paths
from handoff_gate import HandoffGate, SHELL_GATE

SOURCE = Path(__file__).with_name('pencil_hook.py')
EVENT = 'UserPromptSubmit'


def config():
    return Path(os.environ.get('CODEX_HOME') or Path.home()/'.codex')/'hooks.json'


def scripts():
    return Path.home()/'Library/Application Support/PencilDesk/hooks'


def installed():
    return scripts()/('pencil_hook_'+hashlib.sha256(SOURCE.read_bytes()).hexdigest()[:20]+'.py')


def definition():
    if runtime_paths.frozen():
        return {'type':'command','command':SHELL_GATE+shlex.join([runtime_paths.public_executable(),'hook']),
                'timeout':4,'additionalContextLimit':10000}
    return {'type':'command', 'command':SHELL_GATE+shlex.join([sys.executable,'-I','-S','-B',str(installed())]),
            'timeout':4, 'additionalContextLimit':10000}


def interpreter(command, *, current=False):
    # Recognize the former direct invocation only to migrate/uninstall it.
    # An old trusted entry must not be mistaken for approval of the new one.
    if not isinstance(command,str) or (current and not command.startswith(SHELL_GATE)):
        return None
    line=command.removeprefix(SHELL_GATE)
    try:
        args=shlex.split(line)
    except ValueError:
        return None
    if runtime_paths.frozen():
        if command == definition()['command']:
            return Path(args[0])
        return None  # Leave registrations belonging to a source checkout alone.
    if len(args)!=5 or args[1:4]!=['-I','-S','-B'] or line!=shlex.join(args):
        return None
    path=Path(args[-1])
    if path.parent!=scripts() or not path.match('pencil_hook_*.py') or current and path!=installed():
        return None
    return Path(args[0])


def ours(command, *, current=False):
    return interpreter(command,current=current) is not None


def check(rpc,cwd):
    if runtime_paths.frozen():
        file=Path(runtime_paths.public_executable())
    else:
        file=installed()
    if not file.is_file() or file.is_symlink() or (not runtime_paths.frozen() and file.read_bytes()!=SOURCE.read_bytes()):
        return dict(ready=False,reason='install')
    info=rpc.call('hooks/list',{'cwds':[str(cwd)]})['data'][0]
    matches=[h for h in info['hooks'] if h.get('eventName')=='userPromptSubmit'
             and Path(h['sourcePath']).resolve()==config().resolve()
             and ours(h.get('command'),current=True)]
    if not matches:
        return dict(ready=False,reason='install')
    if len(matches)!=1 or info.get('errors'):
        return dict(ready=False,reason='config')
    h=matches[0]
    if h.get('trustStatus') not in ('trusted','managed'):
        return dict(ready=False,reason='trust')
    if not h.get('enabled') or h.get('async') or not interpreter(h['command'],current=True).is_file():
        return dict(ready=False,reason='disabled')
    return dict(ready=True)


def atomic(path,raw):
    path.parent.mkdir(parents=True,exist_ok=True,mode=0o700)
    with tempfile.NamedTemporaryFile(dir=path.parent,delete=False) as f:
        f.write(raw)
        f.flush()
        os.fsync(f.fileno())
    os.replace(f.name,path)


def configure(enable):
    path=config()
    if path.is_symlink():
        raise ValueError('hooks.json 是符号链接，请在 Mac 手动配置，未写入')
    original=path.read_bytes() if path.exists() else None
    if not enable and original is None:
        return
    data=json.loads(original) if original is not None else {}
    hooks=data.setdefault('hooks',{})
    groups=hooks.get(EVENT,[])
    if not isinstance(groups,list):
        raise ValueError('UserPromptSubmit 格式无法识别')
    if enable and runtime_paths.frozen():
        for group in groups:
            for handler in group['hooks']:
                line = handler.get('command','')
                if isinstance(line,str) and str(scripts()/'pencil_hook_') in line:
                    raise ValueError('请先从源码版移除旧 Hook，避免重复登记')
    kept=[]
    replacing=False
    for group in groups:
        handlers=group['hooks']
        if not isinstance(handlers,list):
            raise ValueError('hooks 格式无法识别')
        result=[]
        for h in handlers:
            if h.get('type')=='command' and ours(h.get('command')):
                if enable and not replacing:
                    result.append(definition())
                    replacing=True
            else:
                result.append(h)
        if result or not handlers:
            kept.append(dict(group,hooks=result))
    if enable:
        if not replacing:
            kept.append({'hooks':[definition()]})
    if enable and not runtime_paths.frozen():
        dest=installed()
        if dest.is_symlink() or dest.exists() and dest.read_bytes()!=SOURCE.read_bytes():
            raise ValueError('本地 Hook 副本校验失败，请检查后再安装')
        if not dest.exists():
            atomic(dest,SOURCE.read_bytes())
    if kept:
        hooks[EVENT]=kept
    else:
        hooks.pop(EVENT,None)
    if original is not None and data==json.loads(original):
        return
    # Only replacing a registered command requires another trust decision.
    with HandoffGate(scripts().parent).upgrading() if replacing else nullcontext():
        if original != (path.read_bytes() if path.exists() else None):
            raise ValueError('配置正在被其他程序编辑，请稍后重试')
        if original is not None:
            atomic(scripts()/'hooks.before-change.json',original)
        atomic(path,(json.dumps(data,ensure_ascii=False,indent=2)+'\n').encode())


def main():
    parser=argparse.ArgumentParser(description='擘画师 · Mac 双端协作')
    parser.add_argument('action',choices=['install','uninstall','status'])
    args=parser.parse_args()
    try:
        if args.action=='status':
            from bridge import _RPC
            from launcher import child_environment
            os.environ.update(child_environment())
            with _RPC() as rpc:
                state=check(rpc,Path.cwd())
            print('已就绪' if state['ready'] else '未就绪 · '+state['reason'])
            sys.exit(0 if state['ready'] else 1)
        configure(args.action=='install')
        if args.action=='install':
            print('已登记到',config(),'\n请在 Codex 中审核 UserPromptSubmit。旧版用户也请核对并重新信任新的完整命令。')
            print(definition()['command'])
        else:
            print('已移除擘画师的 Hook 注册。重启 Codex 后生效。')
    except (OSError,ValueError,AttributeError,TypeError,KeyError,RuntimeError) as exc:
        parser.exit(1,f'无法完成，请检查 {config()} 和 Codex 版本。{exc}\n')


if __name__ == '__main__':
    main()
