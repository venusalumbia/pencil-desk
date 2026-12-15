"""Produce a local marketplace and signed release assets. Signing keys are never packaged."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
from urllib.parse import urlsplit

SOURCE=Path(__file__).resolve().parent
SSL='/usr/bin/openssl'


def write_json(path,content):
    path.parent.mkdir(parents=True,exist_ok=True)
    path.write_text(json.dumps(content,ensure_ascii=False,indent=2)+'\n')


def sign(program,assets,key,version,arch):
    name=f'pencil-desk-{version}-{arch}.tar.gz'
    archive=assets/name
    subprocess.run(['/usr/bin/tar','-czf',archive,'-C',program,'.'],check=True,
                   env=dict(os.environ,COPYFILE_DISABLE='1'))
    digest=hashlib.sha256(archive.read_bytes()).hexdigest()
    for machine in (['arm64','x86_64'] if arch=='universal2' else [arch]):
        index=assets/f'mac-{machine}.txt'
        index.write_text(f'{version} {machine} {name} {digest}\n')
        subprocess.run([SSL,'dgst','-sha256','-sign',key,'-out',str(index)+'.sig',index],check=True)


def package(program,dest,version,key,arch,base,intel=None):
    if not re.fullmatch(r'(?:0|[1-9][0-9]{0,6})(?:\.(?:0|[1-9][0-9]{0,6})){2}',version):
        raise ValueError('version must be MAJOR.MINOR.PATCH')
    if base:
        site=urlsplit(base)
        if (site.scheme!='https' or not site.hostname or site.username is not None or
                site.query or site.fragment or any(c.isspace() for c in base)):
            raise ValueError('Use a public HTTPS base URL without credentials or query')
    if not (program/'pencil-desk').is_file() or key.is_relative_to(program) or key.is_relative_to(dest):
        raise ValueError('Missing runtime or signing key inside a distribution path')
    market=dest/'marketplace'
    plugin=market/'plugins/pencil-desk'
    assets=dest/'assets'
    assets.mkdir(parents=True,exist_ok=True)
    shutil.copytree(SOURCE/'plugin',plugin)
    scripts=plugin/'skills/pencil-desk-setup/scripts'
    (scripts/'origin').write_text(base.rstrip('/')+'\n')
    shutil.copy(SOURCE/'shared/SKILL.md',scripts/'shared.md')
    subprocess.run([SSL,'rsa','-in',key,'-pubout','-out',scripts/'release.pub'],check=True,stderr=subprocess.DEVNULL)
    sign(program,assets,key,version,arch)
    if intel:
        if arch!='arm64' or key.is_relative_to(intel) or not (intel/'pencil-desk').is_file():
            raise ValueError('Additional Intel package needs separate Mac runtime assets')
        sign(intel,assets,key,version,'x86_64')
    if not base:
        shutil.copytree(assets,scripts/'payload')
    write_json(plugin/'.codex-plugin/plugin.json',dict(name='pencil-desk',version=version,
        description='在 Mac 上启动擘画师，用 iPad 和 Apple Pencil 批注当前 Codex 对话。',
        skills='./skills/',requires_local_executor=True,
        interface=dict(displayName='擘画师',shortDescription='在 iPad 上批注本机 Codex 对话')))
    write_json(market/'.agents/plugins/marketplace.json',dict(name='pencil-desk-lab',
        interface=dict(displayName='擘画师本地测试'),plugins=[dict(name='pencil-desk',
        source=dict(source='local',path='./plugins/pencil-desk'),category='Productivity',
        policy=dict(installation='AVAILABLE',authentication='ON_INSTALL'))]))
    print(market)


if __name__=='__main__':
    parser=argparse.ArgumentParser()
    parser.add_argument('program',type=Path)
    parser.add_argument('dest',type=Path)
    parser.add_argument('--version',required=True)
    parser.add_argument('--key',type=Path,required=True)
    parser.add_argument('--arch',choices=['arm64','x86_64','universal2'],required=True)
    parser.add_argument('--intel-dir',type=Path)
    parser.add_argument('--base-url',default='')
    a=parser.parse_args()
    package(a.program.resolve(),a.dest.resolve(),a.version,a.key.resolve(strict=True),a.arch,a.base_url,a.intel_dir.resolve() if a.intel_dir else None)
