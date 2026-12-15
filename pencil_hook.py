"""Pencil Desk's standalone, local UserPromptSubmit handler (stdlib only).

The Mac installer copies this one reviewed script. No networking, no project
imports, no prompt logging, no response for unrelated sessions.
"""
from contextlib import closing
import json
from pathlib import Path
import sqlite3
import sys
import time
from uuid import UUID

TTL = 600
ACTIVE = "kind='collab' AND status IN ('ready','claimed')"
REASONS = {
    'expired': '交接已超时，已恢复草稿',
    'withdrawn': '已撤回交接',
    'aborted': 'Mac 已中断，草稿已保留',
    'missed': '未确认本轮关联，请检查 Hook 和 Mac 对话后再交接',
    'failed': '未确认回答成功，请核对 Mac 对话后再交接',
    'unknown': '无法核实提交结果，请在 Mac 核对后再交接',
}


def finish(db, job, state):
    result = json.loads(job['result'])
    result['status'] = state
    if state != 'delivered':
        result['error'] = REASONS[state]
        db.execute('DELETE FROM deliveries WHERE job=?', (job['id'],))
    db.execute("UPDATE jobs SET status=?,result=?,payload='[]' WHERE id=?",
               ('done' if state == 'delivered' else 'failed', json.dumps(result), job['id']))


def changes(cursor):
    """Only consider events appended after staging. Leave partial lines for next pass."""
    with Path(cursor['path']).open('rb') as stream:
        stat = stream.seek(0, 2)
        if stat < cursor['offset'] or Path(cursor['path']).stat().st_ino != cursor['inode']:
            raise ValueError('history changed')
        stream.seek(cursor['offset'])
        while stream.tell() < stat:
            raw = stream.readline()
            if not raw.endswith(b'\n'):
                break
            cursor['offset'] = stream.tell()
            if b'event_msg' not in raw:
                continue
            row = json.loads(raw)
            if row.get('type') == 'event_msg':
                yield row.get('payload') or {}


def advance(db, job, turn=None):
    """Called inside BEGIN IMMEDIATE, shared with the web service.

    A submit may run before task_started reaches disk. A second turn, or an
    observed turn that ended without our hook, must never pick up this batch.
    """
    now = time.time()
    meta = json.loads(job['result'])
    data = json.loads(job['payload'])
    cursor = data['cursor']
    claimed = meta.get('turnId')
    if not claimed and now >= job['created'] + TTL:
        return finish(db, job, 'expired')
    if turn and (claimed or turn == cursor['last']):
        return
    if claimed and now - meta['claimedAt'] > 86400:
        return finish(db, job, 'unknown')
    before = cursor['offset']
    try:
        for event in changes(cursor):
            key = event.get('type')
            if key == 'thread_rolled_back':
                return finish(db, job, 'unknown')
            if key not in ('task_started', 'task_complete', 'turn_aborted'):
                continue
            tid = event.get('turn_id')
            if not tid or tid == cursor['last']:
                continue
            if (claimed and tid != claimed) or (turn and tid != turn) or tid != cursor.get('first', tid):
                return finish(db, job, 'unknown' if claimed else 'missed')
            if key == 'task_started':
                cursor.update(first=tid, noticed=now)
            elif not claimed:
                return finish(db, job, 'missed')
            elif key == 'turn_aborted':
                return finish(db, job, 'aborted')
            else:
                return finish(db, job, 'delivered' if event.get('last_agent_message') else 'failed')
    except (OSError, ValueError):
        return finish(db, job, 'unknown')
    if not claimed and cursor.get('first') and (now-cursor['noticed'] > 15 or (turn and turn != cursor['first'])):
        return finish(db, job, 'missed')
    if before != cursor['offset']:
        db.execute('UPDATE jobs SET payload=? WHERE id=?', (json.dumps(data,ensure_ascii=False), job['id']))
    if turn:
        meta.update(status='claimed', turnId=turn, claimedAt=now)
        db.execute("UPDATE jobs SET status='claimed', result=? WHERE id=?", (json.dumps(meta), job['id']))
        return {'hookSpecificOutput': {'hookEventName': 'UserPromptSubmit', 'additionalContext': data['context']}}


def receive(event, root):
    if event.get('hook_event_name') != 'UserPromptSubmit' or not isinstance(event.get('prompt'),str):
        return
    if event.get('agent_id') or not event.get('transcript_path'):
        return
    sid = str(UUID(event['session_id']))
    turn = event.get('turn_id')
    if not isinstance(turn,str) or not turn or len(turn)>128 or not event['prompt'].strip():
        return
    folder = root/sid
    path = folder/'desk.sqlite3'
    if not path.is_file() or folder.is_symlink() or path.is_symlink():
        return
    with closing(sqlite3.connect(path.as_uri()+'?mode=rw', uri=True, timeout=1)) as db, db:
        db.row_factory = sqlite3.Row
        if not db.execute('SELECT 1 FROM jobs WHERE '+ACTIVE).fetchone():
            return
        db.execute('BEGIN IMMEDIATE')
        job = db.execute('SELECT * FROM jobs WHERE '+ACTIVE).fetchone()
        if not job:
            return
        expected = json.loads(job['payload'])['cursor']['path']
        if Path(event['transcript_path']).resolve() != Path(expected).resolve():
            return
        return advance(db,job,turn)


def main():
    try:
        output = receive(json.load(sys.stdin), Path.home()/'Library/Application Support/PencilDesk')
        if output:
            print(json.dumps(output,ensure_ascii=False))
    except Exception:
        # A hook I/O failure must not interrupt unrelated Codex prompts.
        pass


if __name__ == '__main__':
    main()
