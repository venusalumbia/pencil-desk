import json
from pathlib import Path
import sqlite3
import tempfile
import unittest
import uuid
from unittest.mock import patch

import desktop_route


class DesktopRouteTests(unittest.TestCase):
    def test_desktop_string_and_object_and_change_back(self):
        a,b = str(uuid.uuid4()),str(uuid.uuid4())
        with tempfile.TemporaryDirectory() as folder:
            file = Path(folder)/'state.sqlite'
            c = sqlite3.connect(file)
            self.addCleanup(c.close)
            c.execute('CREATE TABLE settings(scope TEXT, key TEXT, value TEXT)')
            for value, wanted in [({'route':'/local/'+a,'row':{}}, a),('/local/'+b,b),('/local/'+a,a)]:
                c.execute('DELETE FROM settings')
                c.execute("INSERT INTO settings VALUES('account','desktop-last-route-v1',?)",(json.dumps(value),))
                c.commit()
                self.assertEqual(desktop_route.read_route(file),wanted)
            for v in ('/local/new','/settings','/remote/'+a, '/local/'+a+'/more',None,{'route':42}):
                c.execute('UPDATE settings SET value=?',(json.dumps(v),))
                c.commit()
                with self.assertRaises(ValueError):
                    desktop_route.read_route(file)
            c.execute('UPDATE settings SET value=?',(json.dumps('/local/'+a),))
            c.execute("INSERT INTO settings VALUES('other','desktop-last-route-v1',?)",(json.dumps('/local/'+b),))
            c.commit()
            with self.assertRaises(ValueError):
                desktop_route.read_route(file)
            missing=Path(folder)/'gone'
            with self.assertRaises(ValueError):
                desktop_route.read_route(missing)
            self.assertFalse(missing.exists())

    def test_closed_app_cannot_replay_last_route(self):
        with patch('desktop_route.subprocess.check_output', return_value=''):
            with self.assertRaisesRegex(ValueError,'打开'):
                desktop_route.desktop_thread()
