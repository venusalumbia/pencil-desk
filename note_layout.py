"""Map verified UTF-16 spans to lines and Markdown blocks, entirely offline."""
from bisect import bisect_right
import re

HEADING = re.compile(r'^ {0,3}(#{1,6})[ \t]+(.+)')
LIST = re.compile(r'^(\s*)(?:[-*+]|(\d+)[.)])\s+')
FENCE = re.compile(r'^ {0,3}(`{3,}|~{3,})')
SETEXT = re.compile(r'^ {0,3}(=+|-+)[ \t]*$')
BREAK = re.compile(r'^ {0,3}(?:-{3,}|\*{3,}|_{3,})\s*$')


def compact(text, size):
    text = ' '.join(text.split())
    if len(text) <= size:
        return text
    tail = max(1, size//4)
    return text[:size-tail-1]+'…'+text[-tail:]


class Layout:
    def __init__(self, body):
        self.lines = body.splitlines(keepends=True)
        self.starts, self.blocks, self.headers = [], [], []
        self.sections = {}
        stack = []
        units = 0
        block = fence = underline = None
        for i, raw in enumerate(self.lines):
            line = raw.rstrip('\r\n')
            self.starts.append(units)
            units += len(raw.encode('utf-16-le'))//2
            marker = FENCE.match(line)
            title = HEADING.match(line)
            level = len(title[1]) if title else None
            if (not fence and not level and line.strip() and not marker and not LIST.match(line)
                    and i+1 < len(self.lines) and not BREAK.match(line) and i!=underline):
                under = SETEXT.match(self.lines[i+1].rstrip('\r\n'))
                if under:
                    level = 1 if under[1][0]=='=' else 2
                    underline = i+1
            if fence:
                if marker and marker[1].startswith(fence) and not line[marker.end():].strip():
                    fence = None
            elif marker:
                fence = marker[1]
                block = i
            elif level:
                while stack and stack[-1][1] >= level:
                    self.sections[stack.pop()[0]] = i
                stack.append((i,level))
                block = i
            elif i==underline:
                block = i-1
            elif not line.strip() or BREAK.match(line) or block is None or LIST.match(line):
                block = i
            self.headers.append(stack[-1][0] if stack else None)
            self.blocks.append(block)
            if not fence and (marker or title or i==underline or not line.strip() or BREAK.match(line)):
                block = None
        for i,_ in stack:
            self.sections[i] = len(self.lines)

    def lines_for(self, span):
        a,b = span
        return bisect_right(self.starts,a)-1, bisect_right(self.starts,b-1)-1

    def expand(self, ranges, scope):
        # Expand each touched region independently. Never bridge an unmarked
        # paragraph between separate strokes. Unheaded text has no section.
        result = []
        for span in ranges:
            first,last = self.lines_for(span)
            i = first
            while i <= last:
                header = self.headers[i] if scope=='section' else None
                if header is not None:
                    start,end = header,self.sections[header]
                else:
                    start = self.blocks[i]
                    end = bisect_right(self.blocks,start)
                while result and start <= result[-1][1]:
                    a,b = result.pop()
                    start,end = min(start,a),max(end,b)
                result.append((start,end))
                i = end
        return [(a+1,''.join(self.lines[a:b]).rstrip('\r\n')) for a,b in result]

    def preview(self, ref, quote, locator, number, old, duplicate, cross, *, separate=False):
        """Only introduce metadata when the bare quotation could be ambiguous."""
        first = self.lines_for(ref['ranges'][0])[0]
        last = self.lines_for(ref['ranges'][-1])[1]
        line = self.lines[first].rstrip('\r\n')
        kind = locator.get('kind','text')
        hints = []
        if old or cross:
            hints.append(f'第{number}条')
        if old or duplicate or len(quote)<=2 or kind=='item':
            h = self.headers[first]
            if h is not None and h!=first:
                title = self.lines[h].strip().strip('#* ').strip()
                if title and title not in quote:
                    hints.append(compact(title,16))
        if kind=='item' or (separate and kind=='text'):
            marker = LIST.match(line)
            label = (marker and marker[2]) or str(locator.get('label','')).rstrip('.、)')
            if label.isdecimal():
                hints.append('第'+label[:8]+'项')
        if first!=last and kind!='section':
            hints.append(f'第{first+1}–{last+1}行')
        elif old or duplicate or len(quote)<=2 or len(quote)>72 or kind=='lines':
            hints.append(f'第{first+1}行')
        if first==last and kind=='text' and (old or len(quote)<=2 or line.count(quote)>1):
            offset = ref['ranges'][0][0]-self.starts[first]
            left = line.encode('utf-16-le')[:2*offset].decode('utf-16-le')
            if line.count(quote)>1:
                hints.append(f'第{left.count(quote)+1}处')
            if not separate and line[len(left):].startswith(quote):
                right = line[len(left)+len(quote):]
                if left.strip() or right.strip():
                    quote = left[-10:]+'【'+quote+'】'+right[:10]
        return ('·'.join(hints)+' ' if hints else '') + quote
