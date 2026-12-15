"""Phase 1: the installed skill links to this checkout. No current-directory lookup."""
import argparse
import os
from pathlib import Path
import sys

ACTIONS = {'open':'--current','stop':'--stop','status':'--status'}


def main():
    parser = argparse.ArgumentParser(description='控制本机擘画师')
    parser.add_argument('action',choices=ACTIONS)
    args = parser.parse_args()
    launcher = Path(__file__).resolve().parents[3]/'launcher.py'
    if not launcher.is_file():
        parser.error('擘画师项目位置已改变，请重新注册 Skill。')
    os.execv(sys.executable,[sys.executable,'-IB',str(launcher),ACTIONS[args.action]])


if __name__=='__main__':
    main()
