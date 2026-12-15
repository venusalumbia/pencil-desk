"""Shared entrypoints for the checkout and the self-contained Mac distribution."""
from pathlib import Path
import sys


def frozen():
    return getattr(sys, 'frozen', False)


def managed():
    return Path.home()/'Library/Application Support/PencilDesk/managed'


def public_executable():
    # New prompts and optional integrations must survive an atomic upgrade.
    current = managed()/'current/pencil-desk'
    if current.is_file() and current.samefile(sys.executable):
        return str(current)
    return sys.executable
