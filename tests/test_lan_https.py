"""No external DNS registration or public CA in the suite."""
import json
from pathlib import Path
import ssl
import subprocess
import tempfile
import threading
import time
import unittest
from unittest.mock import patch

import server
import test_service


class Routes(unittest.TestCase):
    setUp=test_service.TestService.setUp
    tearDown=test_service.TestService.tearDown
    req=test_service.TestService.req
    def test_remote_http_blocked_when_protected_and_no_code_advertised(self):
        import types
        with tempfile.TemporaryDirectory() as folder:
            from lan_https import Manager
            ip='192.168.7.4'
            tls=Manager(Path(folder),lambda:ip,None)
            tls.protected=True
            with patch.object(server,'auto_tls',tls),patch.object(server,'local_ip',return_value=ip), \
                 patch.object(server,'port',self.http.server_port,create=True), \
                 patch.object(server,'args',types.SimpleNamespace(bind='0.0.0.0'),create=True):
                from urllib.request import urlopen
                with urlopen('http://'+self.host+'/pair') as r:
                    self.assertNotIn('<svg',r.read().decode())
                with patch.object(server.Handler,'local_admin',return_value=False):
                    self.assertEqual(self.req('/api/session')[0],403)
                self.assertEqual(self.req('/api/session')[0],200)

    def test_first_run_requires_consent_or_explicit_fallback(self):
        from types import SimpleNamespace
        from lan_https import Manager
        from urllib.request import urlopen
        with tempfile.TemporaryDirectory() as folder:
            ip='192.168.7.4'
            tls=Manager(Path(folder),lambda:ip,None)
            with patch.multiple(server,auto_tls=tls,local_ip=lambda:ip,port=self.http.server_port,
                                args=SimpleNamespace(bind='0.0.0.0'),create=True):
                origin='http://'+self.host
                with urlopen(origin+'/pair') as r:
                    self.assertNotIn('<svg',r.read().decode())
                self.assertEqual(tls.status()['state'],'setup')
                with patch.object(server.Handler,'local_admin',return_value=False):
                    self.assertEqual(self.req('/api/session')[0],403)
                headers={'Origin':origin,'X-Desktop-Token':server.DESKTOP_TOKEN}
                self.assertEqual(self.req('/local/https',{'action':'disable'},headers)[0],200)
                server.auto_tls=Manager(Path(folder),lambda:ip,None)
                with patch.object(server,'qr_svg',lambda u:u),urlopen(origin+'/pair') as r:
                    self.assertIn('http://'+ip+':',r.read().decode())
                self.assertEqual(server.auto_tls.status()['state'],'off')

    def test_local_only_enablement(self):
        route='/local/https'
        origin='http://'+self.host
        headers={'Origin':origin,'X-Desktop-Token':server.DESKTOP_TOKEN}
        self.assertEqual(self.req(route,{})[0],403)
        self.assertEqual(self.req(route,{},dict(headers, Origin='https://elsewhere'))[0],403)
        with patch.object(server.Handler,'local_admin',return_value=False):
            self.assertEqual(self.req(route,{ 'action':'disable'},headers)[0],403)
            self.assertEqual(self.req(route)[0],403)
        self.assertEqual(self.req(route,{'action':'enable'},headers)[0],400)


class LanTest(unittest.TestCase):
    def setUp(self):
        import lan_https
        self.lan=lan_https
        temp=tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root=Path(temp.name)
        self.ip='192.168.11.12'
        self.host='quiet-otter.lancert.dev'

    def test_no_loopback_vpn_or_public_addresses(self):
        for addr in ['127.0.0.1','100.66.7.8','8.8.8.8','169.254.1.3','::1','192.168.0.1;echo','']:
            self.assertFalse(self.lan.private(addr))
        for addr in ['10.0.0.2','192.168.1.2','172.31.0.1']:
            self.assertTrue(self.lan.private(addr))

    def test_proxy_dns_is_distinct_from_correct_dns(self):
        def result(ip):
            return [(2,1,6,'',(ip,0))]
        with patch('socket.getaddrinfo',return_value=result('198.18.1.46')):
            self.assertEqual(self.lan.resolves(self.host,self.ip),'proxy')
        with patch('socket.getaddrinfo',return_value=result(self.ip)):
            self.assertIs(self.lan.resolves(self.host,self.ip),True)

    def test_corrupt_download_is_never_installed(self):
        with patch.object(self.lan,'download',return_value=b'untrusted'):
            with self.assertRaises(self.lan.SetupError):
                self.lan.install(self.root)
        self.assertFalse(any(self.root.rglob('lancert')))

    def issue(self,ip,renew=False):
        path=self.root/ip/'certs'/self.host
        path.mkdir(parents=True,exist_ok=True)
        cert,key=path/'fullchain.pem',path/'privkey.pem'
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','60',
                        '-subj','/CN='+self.host,'-addext','subjectAltName=DNS:'+self.host,
                        '-keyout',str(key),'-out',str(cert)],capture_output=True,check=True)
        self.ca=cert
        return self.host

    def manager(self):
        m=self.lan.Manager(self.root,lambda:self.ip,lambda cfg:server.tls_listener(cfg,'127.0.0.1',0))
        self.addCleanup(m.close)
        return m

    def enable(self,m):
        m.enable(self.ip)
        self.assertTrue(m.wait(5))
        self.assertEqual(m.status()['state'],'ready',m.status())

    def test_cached_start_and_new_network_fail_closed(self):
        m=self.manager()
        def issue(ip,renew=False):
            host=self.issue(ip)
            self.enterContext(patch.object(self.lan,'trust',lambda:ssl.create_default_context(cafile=str(self.ca))))
            return host
        with patch.object(self.lan,'issue',side_effect=lambda root,ip,renew:issue(ip)), patch.object(self.lan,'resolves',return_value=True):
            self.enable(m)
        self.assertTrue(m.protected)
        m.close()
        n=self.manager()
        with patch.object(self.lan,'issue',side_effect=AssertionError('unnecessary ACME call')):
            n.restore(self.ip)
            self.assertTrue(n.address.startswith(self.host+':'))
            self.ip='10.0.0.1'
            n.restore(self.ip)
            self.assertFalse(n.address)
            self.assertTrue(n.protected)
            self.assertEqual(n.status()['state'],'network')
            self.ip='192.168.11.12'
            n.restore(self.ip)
            self.assertTrue(n.address)
            n.disable()
            self.assertFalse(n.address)
            self.assertFalse(n.protected)
            self.assertTrue(self.ca.exists())

    def test_failed_activation_renewal_and_concurrent_requests(self):
        m=self.manager()
        stop=threading.Event()
        def failed(*a):
            stop.wait(2)
            raise self.lan.SetupError('offline')
        with patch.object(self.lan,'issue',side_effect=failed):
            m.enable(self.ip)
            self.assertTrue(m.status()['busy'])
            with self.assertRaises(self.lan.SetupError):
                m.enable(self.ip)
            stop.set()
            self.assertTrue(m.wait(5))
            self.assertFalse(m.protected)
            self.assertIn('offline',m.status()['message'])
        self.issue(self.ip)
        with patch.object(self.lan,'trust',lambda:ssl.create_default_context(cafile=str(self.ca))), \
             patch.object(self.lan,'resolves',return_value=True), patch.object(self.lan,'issue',return_value=self.host):
            self.enable(m)
            address=m.address
            with patch.object(self.lan,'issue',side_effect=failed):
                m.maintain(time.time()+86401)
                self.assertTrue(m.wait(5))
                self.assertEqual(m.address,address)
                self.assertTrue(m.protected)
                self.assertIn('offline',m.status()['message'])

    def test_renewed_tls_is_loaded_without_replacing_the_port(self):
        import socket
        self.issue(self.ip)
        def live_cert():
            port=int(m.address.split(':')[1])
            with socket.create_connection(('127.0.0.1',port),timeout=3) as sock:
                with self.lan.trust().wrap_socket(sock,server_hostname=self.host) as tls:
                    return port,tls.getpeercert(binary_form=True)
        m=self.manager()
        with patch.object(self.lan,'trust',lambda:ssl.create_default_context(cafile=str(self.ca))), \
             patch.object(self.lan,'resolves',return_value=True), patch.object(self.lan,'issue',return_value=self.host):
            self.enable(m)
            port,old=live_cert()
            self.issue(self.ip)
            m.maintain(time.time()+86405)
            self.assertTrue(m.wait(5))
            new_port,new=live_cert()
            self.assertEqual(port,new_port)
            self.assertNotEqual(old,new)

    def test_invalid_cached_metadata_cannot_publish_a_broken_qr(self):
        m=self.manager()
        self.issue(self.ip)
        m.flag.touch()
        m.protected=True
        (self.root/self.ip/'profile.json').write_text(json.dumps(dict(host=self.host)))
        with patch.object(self.lan,'trust',lambda:ssl.create_default_context(cafile=str(self.ca))):
            m.restore(self.ip)
            self.assertFalse(m.address)
            self.assertTrue(m.protected)

    def test_wrong_host_and_dns_cannot_activate(self):
        self.issue(self.ip)
        with patch.object(self.lan,'trust',lambda:ssl.create_default_context(cafile=str(self.ca))):
            m=self.manager()
            with patch.object(self.lan,'resolves',return_value=False), patch.object(self.lan,'issue',return_value=self.host):
                m.enable(self.ip)
                self.assertTrue(m.wait(5))
                self.assertFalse(m.protected)
                self.assertIn('DNS',m.status()['message'])
            with self.assertRaises(self.lan.SetupError):
                self.lan.certificate(self.root,self.ip,'../bad-host')
            cfg=self.lan.certificate(self.root,self.ip,self.host)
            with self.assertRaises(ssl.SSLError):
                self.lan.verify(dict(cfg,host='wrong.lancert.dev'))
