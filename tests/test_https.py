"""Integration test with a temporary, explicitly trusted loopback certificate."""
import http.client
import json
from pathlib import Path
import re
import ssl
import subprocess
import tempfile
import threading
import unittest
from unittest.mock import patch
from types import SimpleNamespace
import server


class HttpsTest(unittest.TestCase):
    def test_pair_and_post(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            cert, key = root/'server.pem', root/'server.key'
            subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1',
                            '-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost',
                            '-keyout',str(key),'-out',str(cert)],check=True,capture_output=True)
            config = root/'https.json'
            config.write_text(json.dumps({'host':'localhost','cert':str(cert),'key':str(key)}))
            with patch.multiple(server, create=True, desks=server.Workspaces('00000000-0000-4000-8000-000000000001',root), hosts=set(),
                                args=SimpleNamespace(bind='127.0.0.1'), port=0):
                with server.https_listener(config, '127.0.0.1', 0) as tls:
                    address = 'localhost:' + str(tls.server_port)
                    with patch.object(server,'secure_address',address), patch.object(server,'qr_svg',lambda url:url):
                        with server.ThreadingHTTPServer(('127.0.0.1',0),server.Handler) as local:
                            server.hosts.add('127.0.0.1:'+str(local.server_port))
                            for httpd in (tls,local):
                                threading.Thread(target=httpd.serve_forever,daemon=True).start()
                            try:
                                loopback = http.client.HTTPConnection('127.0.0.1',local.server_port,timeout=4)
                                loopback.request('GET','/pair')
                                page = loopback.getresponse().read().decode()
                                code = re.search(r'https://'+re.escape(address)+r'/#pair=([\w-]+)',page)[1]
                                ctx = ssl.create_default_context(cafile=str(cert))
                                client = http.client.HTTPSConnection('localhost',tls.server_port,context=ctx,timeout=4)
                                client.request('GET','/voice.js')
                                first=client.getresponse()
                                self.assertEqual(first.status,200)
                                first.read()
                                self.assertFalse(first.will_close,'Every JS import repeats the TLS handshake')
                                connection=client.sock
                                client.request('GET','/app.js')
                                second=client.getresponse()
                                self.assertEqual(second.status,200)
                                second.read()
                                self.assertIs(client.sock,connection)
                                client.close()
                                for scheme,status in [('http',403),('https',200)]:
                                    client.request('POST','/api/pair',json.dumps({'code':code}),
                                                   {'Origin':scheme+'://'+address, 'Content-Type':'application/json'})
                                    res = client.getresponse()
                                    self.assertEqual(res.status,status,res.read())
                                self.assertIn('; Secure',res.headers['Set-Cookie'])
                                cookie = res.headers['Set-Cookie'].split(';')[0]
                                client.request('GET','/api/docs',headers={'Cookie':cookie})
                                res = client.getresponse()
                                self.assertEqual((res.status,res.read()),(200,b'[]'))
                                client.request('GET','/pair')
                                self.assertEqual(client.getresponse().status,403)
                                client.close()
                            finally:
                                tls.shutdown()
                                local.shutdown()
