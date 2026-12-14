"""Bounded, offline reader for the current Codex thread's Pencil Desk references."""
import argparse
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import uuid
from note_layout import Layout

PAGE = 900


def version(text):
    return hashlib.sha256(text.encode()).hexdigest()


def valid_ref(ref):
    if not isinstance(ref, dict) or not isinstance(ref.get('version'), str) or not re.fullmatch(
            '[0-9a-f]{64}', ref['version']):
        return False
    ranges = ref.get('ranges')
    if not isinstance(ranges, list) or not 1 <= len(ranges) <= 128:
        return False
    previous = 0
    for pair in ranges:
        if not isinstance(pair, list) or len(pair) != 2 or any(type(x) is not int for x in pair):
            return False
        start, end = pair
        if not previous <= start < end <= 2**31:
            return False
        previous = end
    return True


def merged_ranges(ranges):
    result = []
    for a,b in sorted(ranges):
        if result and a <= result[-1][1]:
            result[-1][1] = max(b,result[-1][1])
        else:
            result.append([a,b])
    return result


def gap_text(raw, a, b):
    """Mirror reading-order.js. Never fill a gap with unselected prose."""
    if a == b:
        return ''
    gap = raw[2*a:2*b].decode('utf-16-le')
    if not re.fullmatch(r'(?:\s|\*\*|__|~~|`)+',gap) or re.search(r'\n\s*\n',gap):
        return None
    if re.search(r'\s(?:\*\*|__|~~|`)+\s',gap):
        return None
    if '\n' in gap:
        prev = raw[:2*a].decode('utf-16-le').split('\n')[-1]
        if re.match(r'^\s*(?:#{1,6} |\||> |`{3}|~{3})',prev) or re.search(r' {2}\r?\n',gap):
            return None
        right = int.from_bytes(raw[2*b:2*b+2],'little')
        if prev and '\u3400' <= prev[-1] <= '\u9fff' and 0x3400 <= right <= 0x9fff:
            return ''
    return ' ' if any(c.isspace() for c in gap) else ''


def reading_runs(source, ranges):
    raw = source.encode('utf-16-le')
    current = []
    for a,b in merged_ranges(ranges):
        if current and (len(current) == 128 or gap_text(raw,current[-1][1],a) is None):
            yield current
            current = []
        current.append([a,b])
    if current:
        yield current


def extract(source, ref, separator=' … '):
    """Offsets are half-open UTF-16 units of the original Markdown, including CRs."""
    if not valid_ref(ref) or version(source) != ref['version']:
        raise ValueError('原文版本或位置不符')
    raw = source.encode('utf-16-le')
    if ref['ranges'][-1][1] * 2 > len(raw):
        raise ValueError('超出原文范围')
    # Strict decoding rejects endpoints that split a surrogate pair.
    pieces = []
    previous = None
    for a, b in ref['ranges']:
        if previous is not None and previous < a and separator:
            join = gap_text(raw,previous,a)
            pieces.append(separator if join is None else join)
        pieces.append(raw[a*2:b*2].decode('utf-16-le'))
        previous = b
    return ''.join(pieces)


def distinguish(source, ranges, text):
    # A repeated word on its own does not identify which occurrence was meant.
    if len(ranges) == 1 and len(text) <= 72 and source.count(text) > 1:
        start = len(source.encode('utf-16-le')[:ranges[0][0]*2].decode('utf-16-le'))
        end = start + len(text)
        return source[max(0,start-28):start] + '【' + text + '】' + source[end:end+28]
    return text


def save(path, thread, job, entries):
    """Store one immutable snapshot per content hash and one binding per note."""
    key = str(int(version(thread + '/' + job), 16) % 10**15).zfill(15)
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with closing(sqlite3.connect(path)) as db, db:
        db.execute('CREATE TABLE IF NOT EXISTS sources (digest TEXT PRIMARY KEY, body TEXT NOT NULL)')
        db.execute('''CREATE TABLE IF NOT EXISTS refs (
            thread TEXT, batch TEXT, label INTEGER, job TEXT, turn TEXT, message TEXT,
            digest TEXT, spans TEXT, PRIMARY KEY(thread,batch,label))''')
        db.execute('BEGIN IMMEDIATE')
        prior = db.execute('SELECT job FROM refs WHERE thread=? AND batch=? LIMIT 1',(thread,key)).fetchone()
        if prior and prior[0] != job:
            raise ValueError('批注索引冲突')
        # Keep v0.2 references readable, including when rolling back the app.
        db.execute('''CREATE TABLE IF NOT EXISTS extra_refs (
            thread TEXT, batch TEXT, label INTEGER, part INTEGER, turn TEXT, message TEXT,
            digest TEXT, spans TEXT, PRIMARY KEY(thread,batch,label,part))''')
        for label, parts in entries.items():
            for part,(message,ref) in enumerate(parts):
                db.execute('INSERT OR IGNORE INTO sources VALUES (?,?)',(ref['version'],message['text']))
                data = (thread,key,label,part if part else job,message.get('turnId'),
                        message['id'],ref['version'],json.dumps(ref['ranges']))
                if part:
                    db.execute('INSERT OR IGNORE INTO extra_refs VALUES (?,?,?,?,?,?,?,?)',data)
                else:
                    db.execute('INSERT OR IGNORE INTO refs VALUES (?,?,?,?,?,?,?,?)',data)
    return key


def read(path, thread, batch, label, page, scope='selection'):
    if scope not in ('selection','paragraph','section'):
        raise ValueError('不支持的回读范围')
    with closing(sqlite3.connect(path.as_uri()+'?mode=ro', uri=True)) as db:
        query = 'SELECT label,digest,spans,0 AS part FROM refs WHERE thread=?1 AND batch=?2'
        if db.execute("SELECT 1 FROM sqlite_master WHERE name='extra_refs'").fetchone():
            query += ' UNION ALL SELECT label,digest,spans,part FROM extra_refs WHERE thread=?1 AND batch=?2'
        rows = db.execute('SELECT label,digest,spans,body FROM ('+query+
                          ') JOIN sources USING(digest) WHERE ?3 IS NULL OR label=?3 ORDER BY label,part',
                          (thread,batch,label))
        # Page the whole result, even if no specific label was requested.
        skip, remaining, output = (page-1)*PAGE, PAGE, []
        for number,digest,spans,body in rows:
            ranges = json.loads(spans)
            text = extract(body, dict(version=digest,ranges=ranges))
            if scope=='selection':
                line = body.encode('utf-16-le')[:2*ranges[0][0]].decode('utf-16-le').count('\n')+1
                parts = [(line,distinguish(body,ranges,text))]
            else:
                parts = Layout(body).expand(ranges,scope)
            chunk = ''.join(f'批注{number} · 原文第{line}行起\n{excerpt}\n' for line,excerpt in parts)
            if skip >= len(chunk):
                skip -= len(chunk)
                continue
            output.append(chunk[skip:skip+remaining])
            remaining -= len(chunk)-skip
            skip = 0
            if remaining < 0:
                output.append(f'\n… 续读加 --page {page+1}')
                break
    if not output:
        raise ValueError('当前会话没有该批注或页码')
    return ''.join(output)


def main():
    parser = argparse.ArgumentParser(description='按批次和可选批注号读取原文')
    parser.add_argument('batch')
    parser.add_argument('label', type=int, nargs='?')
    parser.add_argument('--page', type=int, default=1)
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument('--scope',choices=('selection','paragraph','section'),default='selection')
    scope.add_argument('-p','--paragraph',dest='scope',action='store_const',const='paragraph')
    scope.add_argument('-s','--section',dest='scope',action='store_const',const='section')
    args = parser.parse_args()
    try:
        thread = str(uuid.UUID(os.environ.get('CODEX_THREAD_ID','')))
        if args.page < 1:
            raise ValueError('页码从 1 开始')
        path = Path.home() / 'Library/Application Support/PencilDesk' / thread / 'references.sqlite3'
        print(read(path, thread, args.batch, args.label, args.page, args.scope))
    except (ValueError,sqlite3.Error) as exc:
        parser.exit(1, f'未能核实原文，请勿猜测。{exc}\n')


if __name__ == '__main__':
    main()
