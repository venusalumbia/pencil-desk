"""Selection hints are computed locally, expanded context is opt-in."""
import hashlib
import unittest
import test_references

class Hints(unittest.TestCase):
    setUp = test_references.References.setUp
    prompt = test_references.References.prompt
    read = test_references.References.read

    def mark(self, source, quote, occurrence=1, kind='text', label=''):
        self.bridge.sources[0]['text']=source
        start=source.index(quote) if occurrence==1 else source.rindex(quote)
        units=lambda s:len(s.encode('utf-16-le'))//2
        return dict(self.note,quote=quote,locator=dict(kind=kind,label=label),
                    sourceRef=dict(version=hashlib.sha256(source.encode()).hexdigest(),
                        ranges=[[units(source[:start]),units(source[:start+len(quote)])]]))

    def test_unique_phrase_stays_short(self):
        n=self.mark('## 景点\n松林灯塔 5836','松林灯塔')
        prompt=self.prompt(n)
        self.assertIn('2 「松林灯塔」',prompt)
        self.assertNotIn('5836',prompt)
        self.assertNotIn('景点',prompt)
        self.assertIn('-p',prompt)
        self.assertIn('-s',prompt)

    def test_duplicate_or_short_gets_local_hint(self):
        n=self.mark('## 方案甲\n建议优化\n## 方案乙\n建议优化','建议优化',2)
        prompt=self.prompt(n)
        self.assertIn('方案乙',prompt)
        self.assertIn('第4行',prompt)
        self.assertNotIn('方案甲',prompt)

    def test_same_line_has_distinct_hint(self):
        n=self.mark('😀第一处重复，第二处重复。','重复',2)
        msg=self.prompt(n)
        self.assertIn('第二处',msg)
        self.assertIn('重复',msg)

    def test_older_gets_message_number_and_context(self):
        n=self.mark('改动集中在回传协议这里。','回传协议')
        self.bridge.sources.extend(dict(id=str(i),role='assistant',text='下一轮') for i in range(7))
        msg=self.prompt(n)
        self.assertIn('第1条',msg)
        self.assertIn('改动集中',msg)

    def test_list_and_long_selection(self):
        n=self.mark('## 交付\n1. 提交\n2. 发布到仓库','发布到仓库',kind='item',label='2.')
        msg=self.prompt(n)
        self.assertIn('第2项',msg)
        self.assertIn('交付',msg)
        q='第一行\n'+'中'*135+'\n最后一行'
        n=self.mark('开始\n'+q,q,kind='lines')
        msg=self.prompt(n)
        self.assertIn('第2–4行',msg)
        self.assertIn('最后一行',msg)
        self.assertNotIn('中'*72,msg)

    def test_scopes_crlf_emoji_fences_and_child_headings(self):
        source='## 老章\r\n隐去\r\n## 正文\r\n首段\r\n\r\n😀第一个\r\n紧接着\r\n\r\n~~~md\r\n## 假标题\r\n~~~\r\n### 子节\r\n保留\r\n## 下一章\r\n不要'
        msg=self.prompt(self.mark(source,'第一个'))
        p=self.read(msg,'2','-p')
        self.assertEqual(p.returncode,0,p.stderr)
        self.assertIn('😀第一个\n紧接着',p.stdout)
        self.assertNotIn('首段',p.stdout)
        s=self.read(msg,'2','--scope','section').stdout
        for part in ('正文','首段','假标题','保留'):self.assertIn(part,s)
        for part in ('老章','下一章'):self.assertNotIn(part,s)
        self.assertNotIn('紧接着',self.read(msg,'2').stdout)
        self.assertNotEqual(self.read(msg,'2','-s',thread=test_references.THREAD[:-1]+'2').returncode,0)

    def test_separate_regions_never_expand_unrelated_text(self):
        source='甲段\n\n不要\n\n丙段'
        n=self.mark(source,'甲')
        n['targets']=[self.mark(source,'甲'),self.mark(source,'丙')]
        msg=self.prompt(n)
        for scope in ('-p','-s'):
            text=self.read(msg,'2',scope).stdout
            self.assertIn('甲段',text)
            self.assertIn('丙段',text)
            self.assertNotIn('不要',text)

    def test_overlapping_section_only_once_and_lists_distinct(self):
        s='## 正文\n1. 苹果\n2. 西瓜\n   另起一行\n3. 香蕉'
        n=self.mark(s,'西瓜')
        n['targets']=[self.mark(s,'西瓜'),self.mark(s,'另起')]
        msg=self.prompt(n)
        self.assertEqual(self.read(msg,'2','-s').stdout.count('香蕉'),1)
        p=self.read(msg,'2','-p').stdout
        self.assertNotIn('苹果',p)
        self.assertIn('另起一行',p)
        self.assertNotIn('香蕉',p)

    def test_cross_reply_ambiguity_and_same_line_identifiers(self):
        n=self.mark('建议优化一次','建议优化')
        self.bridge.sources.append(dict(id='n',role='assistant',text='建议优化两次'))
        self.assertIn('第1条',self.prompt(n))
        self.bridge.sources[-1]['role']='user'
        self.assertNotIn('第1条',self.prompt(n))

    def test_expanding_a_quote_cannot_read_past_section_on_later_page(self):
        s='## 标题\n开头文字\n\n'+'中'*1210+'末尾\n## 后续\n切勿读取'
        msg=self.prompt(self.mark(s,'开头文字'))
        p=self.read(msg,'2','-s')
        self.assertIn('--page 2',p.stdout)
        self.assertNotIn('末尾',p.stdout)
        p=self.read(msg,'2','-s','--page','2')
        self.assertIn('末尾',p.stdout)
        self.assertNotIn('切勿读取',p.stdout)
        self.assertNotEqual(self.read(msg,'2','-s','-p').returncode,0)

    def test_same_text_under_different_markdown_styles(self):
        msg=self.prompt(self.mark('## 先\n提升**速度**\n## 后\n提升速度','提升速度'))
        self.assertIn('第4行',msg)
        self.assertIn('后',msg)

    def test_markdown_setext_and_fenced_code_boundaries(self):
        s='概述\n====\n目标所在\n\n另一段\n\n例外\n----\n补充\n\n下章\n====\n隐藏'
        msg=self.prompt(self.mark(s,'目标所在'))
        text=self.read(msg,'2','-s').stdout
        self.assertIn('概述',text)
        self.assertIn('补充',text)
        self.assertNotIn('隐藏',text)
