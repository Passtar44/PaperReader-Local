"""Isolated loopback HTTP tests. Does not read any installed application's data."""
import contextlib, http.cookiejar, json, os, pathlib, shutil, socket, subprocess, sys, tempfile, time, unittest
from urllib import error, parse, request

ROOT=pathlib.Path(__file__).resolve().parents[1]
class ReaderTest(unittest.TestCase):
    def setUp(self):
        self.temp=tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.work=w=pathlib.Path(self.temp.name)
        for p in ROOT.glob('*.py'):shutil.copyfile(p,w/p.name)
        shutil.copyfile(ROOT/'sample.json',w/'sample.json')
        (w/'static').mkdir()
        for name in ['index.html','app.css','app.js']:shutil.copyfile(ROOT/'static'/name,w/'static'/name)
        with socket.socket() as s:s.bind(('127.0.0.1',0));port=s.getsockname()[1]
        self.url='http://127.0.0.1:'+str(port)
        proc=subprocess.Popen([sys.executable,'server.py','--port',str(port)],cwd=w,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
        def stop():
            proc.terminate()
            try:proc.wait(4)
            except subprocess.TimeoutExpired:proc.kill();proc.wait()
        self.addCleanup(stop)
        self.client=request.build_opener(request.ProxyHandler({}),request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        for _ in range(90):
            try:self.get('/health');break
            except (ConnectionError,error.URLError):time.sleep(.05)
        else:self.fail('Test server did not become ready')
    def get(self,path):
        with self.client.open(self.url+path,timeout=5) as resp:return json.load(resp)
    def post(self,path,data,**headers):
        if not isinstance(data,bytes):data=json.dumps(data).encode()
        hdr={'Origin':self.url,'Content-Type':'application/json',**headers}
        with self.client.open(request.Request(self.url+path,data=data,headers=hdr),timeout=10) as resp:return json.load(resp)
    def login(self):self.post('/api/auth',{'token':(self.work/'data/access.key').read_text().strip()})
    def test_access_and_sample(self):
        with self.assertRaises(error.HTTPError) as e:self.get('/api/state')
        self.assertEqual(e.exception.code,401)
        self.login();s=self.get('/api/state');self.assertEqual(s['doc']['mode'],'sample');self.assertFalse(s['auto_review']['bound'])
        self.assertEqual(s['notes'],[])
    def test_saved_note_survives_read_edit_delete(self):
        self.login();p=self.get('/api/state')['doc']['paragraphs'][0]
        n={'id':'example-note-1234567','lang':'en','kind':'note','paragraph':p['id'],'quote':p['en'][:4],'start':0,'end':4,'text':'Try a taller fold.','revision':'paper-bridge-demo-v1'}
        self.post('/api/notes',n);self.post('/api/notes',n)
        self.assertEqual([x['id'] for x in self.get('/api/status')['notes']],[n['id']])
        self.post('/api/notes/edit',{'id':n['id'],'expected':n['text'],'text':'Compare two folds.'})
        self.assertEqual(self.get('/api/status')['notes'][0]['note'],'Compare two folds.')
        self.post('/api/notes/status',{'id':n['id'],'status':'deleted'})
        self.assertEqual(self.get('/api/state')['notes'][0]['status'],'deleted')
    def test_markdown_import_search_reorder(self):
        self.login();doc=self.post('/api/import',b'# Test bridge\n\nA cardboard footbridge rests on two blocks.',**{'X-PaperReader-File':'bridge.md','Content-Type':'application/octet-stream'})
        self.assertEqual(self.get('/api/search?q=footbridge')['matches'][0]['revision'],doc['revision'])
        self.assertEqual(self.post('/api/library/order',{'order':[doc['document_id']]})['order'][0],doc['document_id'])
        self.assertEqual(len(self.get('/api/state')['documents']),2)
        self.assertFalse(self.get('/api/state')['auto_review']['bound'])
if __name__=='__main__':unittest.main()
