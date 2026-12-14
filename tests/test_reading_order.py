import unittest

import read_note
import test_references


class ReadingOrder(unittest.TestCase):
    setUp = test_references.References.setUp
    prompt = test_references.References.prompt
    read = test_references.References.read

    def document(self, *texts):
        self.bridge.sources = [dict(id=str(i),role='assistant',turnId=str(i),text=text)
                               for i,text in enumerate(texts)]

    def mark(self, quote, message=0, last=False):
        text = self.bridge.sources[message]['text']
        pos = (text.rindex if last else text.index)(quote)
        start = len(text[:pos].encode('utf-16-le'))//2
        end = start + len(quote.encode('utf-16-le'))//2
        return dict(messageId=str(message),quote=quote,
                    sourceRef=dict(version=read_note.version(text),ranges=[[start,end]]))

    def check_all(self, parts, *expected, exclude=()):
        note = dict(parts[0],targets=parts,id='n',index=2,text='说明')
        msg = self.prompt(note)
        result = self.read(msg,'2')
        self.assertEqual(result.returncode,0,result.stderr)
        for text in [msg,self.prompt(note,question=True),result.stdout]:
            pos = -1
            for word in expected:
                pos = text.find(word,pos+1)
                self.assertGreaterEqual(pos,0,text)
            for word in exclude:
                self.assertNotIn(word,text)
        return msg

    def test_legacy_unsorted_overlapping_strokes(self):
        self.document('😀建议保留原有编号')
        parts = [self.mark(s) for s in ['原有编号','留原有','建议保留','原有编号']]
        msg = self.check_all(parts,'建议保留原有编号')
        self.assertEqual(msg.count('原有编号'),1)

    def test_soft_wrap_and_formatting(self):
        self.document('😀建议**保留**\r\n原有编号')
        parts = [self.mark(s) for s in ['原有编号','建议','保留']]
        msg = self.check_all(parts,'建议保留原有编号')
        self.assertIn('**保留**',self.read(msg,'2','-p').stdout)

    def test_same_message_separate_items_and_unselected_words(self):
        self.document('1. 首个建议\n2. 跳过内容\n3. 末条建议')
        msg = self.check_all([self.mark('末条建议'),self.mark('首个建议')],
                             '首个建议','末条建议',exclude=['跳过内容','首个建议末条建议'])
        self.assertIn('第1项 首个建议 … 第3项 末条建议',msg)

    def test_repeated_phrases_and_message_order(self):
        self.document('相同内容跳过内容相同内容','另一条回复')
        self.check_all([self.mark('另一条回复',1),self.mark('相同内容',last=True),self.mark('相同内容')],
                       '相同内容','相同内容','另一条回复',exclude=['跳过内容'])

    def test_reject_stale_ranges_without_dropping_visible_quotes(self):
        self.document('甲乙','丙丁')
        parts = [self.mark('丙丁',1),self.mark('甲乙')]
        for p in parts:
            p['sourceRef']['version'] = '0'*64
        msg = self.prompt(dict(parts[0],targets=parts,index=2,id='n',text='说明'))
        self.assertIn('甲乙 / 丙丁',msg)
        self.assertNotIn('read_note.py',msg)

    def test_operator_and_paragraph_boundaries_are_real_gaps(self):
        for gap in [' ** ','\n\n','、','跳过的字']:
            raw = ('甲'+gap+'乙').encode('utf-16-le')
            self.assertIsNone(read_note.gap_text(raw,1,len(raw)//2-1))
