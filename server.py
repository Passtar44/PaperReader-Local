#!/usr/bin/env python3
"""Local review prototype. No LLM, no external manuscript service, no Antigravity access."""
import argparse, base64, contextlib, hmac, hashlib, http.cookies, ipaddress, json, os, re, secrets, sqlite3, sys, threading, time
from pathlib import Path
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlsplit, parse_qs
import paper_schema, page_anchors, selection_anchors

SESSION_DAY=86400
SESSION_IDLE={False:SESSION_DAY, True:30*SESSION_DAY}
SESSION_ABSOLUTE={False:30*SESSION_DAY, True:90*SESSION_DAY}
BASE=Path(__file__).resolve().parent
DB=BASE/'data'/'reader.sqlite3'
KEY=BASE/'data'/'access.key'
STATIC=BASE/'static'
CV=threading.Condition()
os.umask(0o077)
def connect():
    c=sqlite3.connect(DB,timeout=8)
    c.row_factory=sqlite3.Row
    return c
def init():
    DB.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    if not KEY.exists():
        KEY.write_text(secrets.token_urlsafe(32))
    with connect() as c:
        c.executescript("""
        PRAGMA journal_mode=WAL;
        CREATE TABLE IF NOT EXISTS revisions (rev TEXT PRIMARY KEY, seq INTEGER NOT NULL UNIQUE, doc TEXT NOT NULL, created REAL);
        CREATE TABLE IF NOT EXISTS notes (id TEXT PRIMARY KEY, rev TEXT NOT NULL, para TEXT NOT NULL, lang TEXT NOT NULL, page INTEGER, quote TEXT NOT NULL, before_text TEXT, after_text TEXT, start INTEGER, finish INTEGER, note TEXT NOT NULL, kind TEXT NOT NULL, status TEXT NOT NULL, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, topic TEXT, created REAL);
        CREATE TABLE IF NOT EXISTS note_selections (note_id TEXT PRIMARY KEY, document_id TEXT NOT NULL, reading_lang TEXT NOT NULL, parts TEXT NOT NULL, preview TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS note_scopes (note_id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK(scope IN ('page','viewport')), document_id TEXT NOT NULL, block_ids TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS agent_replies (note_id TEXT PRIMARY KEY, anchor_sha256 TEXT NOT NULL, author TEXT NOT NULL, reply TEXT NOT NULL, created REAL NOT NULL);
        CREATE TABLE IF NOT EXISTS reader_settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE IF NOT EXISTS login_sessions (token_hash TEXT PRIMARY KEY, idle_until INTEGER NOT NULL, absolute_until INTEGER NOT NULL, remembered INTEGER NOT NULL CHECK(remembered IN (0,1)));
        CREATE TABLE IF NOT EXISTS note_edit_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, note_id TEXT NOT NULL, old_note TEXT NOT NULL, old_status TEXT NOT NULL, old_reply TEXT, old_reply_author TEXT, old_reply_anchor TEXT, old_reply_created REAL, edited REAL NOT NULL);
        """)
    import auto_review
    with connect() as c:auto_review.migrate(c)
    if not revision_ids():
        publish(json.loads((BASE/'sample.json').read_text()), initial=True)
def revision_ids():
    with connect() as c: return [r[0] for r in c.execute('SELECT rev FROM revisions ORDER BY seq DESC')]
def preferred_revision(ids=None):
    ids=ids if ids is not None else revision_ids()
    try:
        p=(BASE/'data'/'preferred-revision').read_text().strip()
        if p in ids:return p
    except OSError:pass
    return ids[0] if ids else None
def doc_for(rev=None):
    rev=rev or preferred_revision()
    with connect() as c:
        r=c.execute('SELECT doc FROM revisions WHERE rev=?',(rev,)).fetchone() if rev else None
        return json.loads(r[0]) if r else None
def emit(c,topic):
    c.execute('INSERT INTO events(topic,created) VALUES (?,?)',(topic,time.time()))
def notify():
    with CV: CV.notify_all()
def publish(doc, initial=False, private_approved=False):
    rev=doc.get('revision')
    if not isinstance(rev,str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,100}',rev): raise ValueError('Invalid revision')
    if 'paragraphs' not in doc or not isinstance(doc['paragraphs'],list) or not doc['paragraphs']: raise ValueError('Missing paragraphs')
    # Only synthetic documents until the owner has approved a private manuscript delivery path.
    if doc.get('mode')!='sample' and not (private_approved and doc.get('mode') in ('manuscript','reference') and doc.get('private_approved') is True and doc.get('stage_only') is False and (doc.get('pdfs') or (doc.get('mode')=='reference' and doc.get('imported_local') is True and doc.get('source_kind')=='user-markdown-import'))):raise ValueError('Private manuscript publication requires explicit local approval and validation.')
    seen=set()
    for p in doc['paragraphs']:
        ident=p.get('id')
        if not isinstance(ident,str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,100}',ident) or ident in seen: raise ValueError('Invalid paragraph id')
        seen.add(ident)
        required=('zh','en','section') if doc.get('mode')=='sample' else ('section',)
        for k in required:
            if not isinstance(p.get(k),str) or not p[k]: raise ValueError('Missing paragraph field '+k)
        if doc.get('mode')!='sample' and not any(isinstance(p.get(k),str) and p[k] for k in ('zh','en')):raise ValueError('Empty manuscript paragraph')
    paper_schema.normalize(doc)
    with connect() as c:
        if c.execute('SELECT 1 FROM revisions WHERE rev=?',(rev,)).fetchone(): raise ValueError('Revision already exists; publish a new immutable revision.')
        n=c.execute('SELECT COALESCE(MAX(seq),0)+1 FROM revisions').fetchone()[0]
        c.execute('INSERT INTO revisions VALUES (?,?,?,?)',(rev,n,json.dumps(doc,ensure_ascii=False),time.time()))
        emit(c,'revision')
    notify()
def note_list():
    with connect() as c:
        out=[]
        for r in c.execute('SELECT n.*, a.reply AS agent_reply, a.author AS agent_author, a.created AS agent_reply_created, s.scope AS _scope, s.document_id AS _document_id, s.block_ids AS _block_ids FROM notes n LEFT JOIN agent_replies a ON a.note_id=n.id LEFT JOIN note_scopes s ON s.note_id=n.id ORDER BY n.created ASC, n.id ASC'):
            d=dict(r)
            d['before']=d.pop('before_text');d['after']=d.pop('after_text')
            scope=d.pop('_scope');did=d.pop('_document_id');ids=d.pop('_block_ids')
            if scope:d.update(scope=scope,document_id=did,block_ids=json.loads(ids))
            selected=selection_anchors.stored(c,d['id'])
            if selected:d.update(**selected)
            out.append(d)
        return out
def create_note(payload):
    rev=payload.get('revision'); ident=payload.get('paragraph'); lang=payload.get('lang')
    doc=doc_for(rev) if isinstance(rev,str) else None
    if not doc: raise ValueError('Unknown revision')
    scope=payload.get('scope')
    scope_meta=None;selection_meta=None
    if scope=='selection':
        did=payload.get('document_id');reading_lang=payload.get('selection_lang')
        requested=payload.get('selection_parts')
        resolved=selection_anchors.validate(doc,reading_lang,requested,did)
        if ident!=resolved[0]['paragraph'] or lang!=resolved[0]['lang']:raise ValueError('Invalid selection entry')
        parts=[{k:r[k] for k in ('unit','paragraph','kind','lang','start','end')} for r in resolved]
        preview='\n'.join(r['quote'] for r in resolved)[:240]
        selection_meta=dict(scope='selection',document_id=did,selection_lang=reading_lang,selection_parts=parts,selection_preview=preview)
    elif scope is not None:
        ids=payload.get('block_ids');did=payload.get('document_id')
        blocks=page_anchors.validate(doc,scope,lang,payload.get('page'),ids,did)
        if ident!=blocks[0]['id']:raise ValueError('Invalid page entry block')
        scope_meta={'scope':scope,'document_id':did,'block_ids':ids}
    p=next((p for p in doc['paragraphs'] if p['id']==ident),None)
    if not p or lang not in ('zh','en') or not isinstance(p.get(lang),str): raise ValueError('Unknown source paragraph')
    content=p[lang]
    start,finish=payload.get('start'),payload.get('end')
    if type(start)!=int or type(finish)!=int or not (0<=start<finish<=len(content)): raise ValueError('Invalid text anchor')
    quote=payload.get('quote')
    if not isinstance(quote,str) or quote!=content[start:finish]: raise ValueError('Selected text does not match the immutable revision')
    body=payload.get('text','')
    if not isinstance(body,str) or not body.strip() or len(body)>2000: raise ValueError('Write a note (maximum 2000 characters)')
    kind=payload.get('kind')
    if kind not in ('note','question'): raise ValueError('Invalid type')
    ident_id=str(payload.get('id',''))
    if not re.fullmatch(r'[A-Za-z0-9-]{16,80}',ident_id): raise ValueError('Invalid id')
    physical_page=payload.get('page') if scope_meta else page_anchors.page_for(doc,p,lang)
    if not scope_meta:
        for e in paper_schema.equation_records(doc).get(ident,[]):
            if e['language']==lang and e['start']==start and e['end']==finish and e.get('pdf_page'):
                physical_page=e['pdf_page'];break
    with connect() as c:
        row=c.execute('SELECT * FROM notes WHERE id=?',(ident_id,)).fetchone()
        if row:
            if any(row[k]!=v for k,v in [('rev',rev),('para',ident),('lang',lang),('start',start),('finish',finish),('note',body.strip()),('kind',kind)]) or page_anchors.stored(c,ident_id)!=scope_meta or selection_anchors.stored(c,ident_id)!=selection_meta: raise ValueError('Duplicate id with different content')
        else:
            c.execute('INSERT INTO notes VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)',
                      (ident_id,rev,ident,lang,physical_page,quote,content[max(0,start-70):start],content[finish:finish+70],start,finish,body.strip(),kind,'saved',time.time()))
            if scope_meta:
                c.execute('INSERT INTO note_scopes VALUES(?,?,?,?)',(ident_id,scope,did,json.dumps(ids,ensure_ascii=False)))
            if selection_meta:
                c.execute('INSERT INTO note_selections VALUES(?,?,?,?,?)',(ident_id,did,reading_lang,json.dumps(parts,ensure_ascii=False),preview))
            import auto_review
            auto_review.enqueue_saved(c,ident_id)
            emit(c,'notes')
    notify()
    return {'id':ident_id,'status':row['status'] if row else 'saved','agent':'disabled'}
def edit_note(payload):
    """Edit only the body of the existing annotation; preserve original anchor and history."""
    ident=payload.get('id');body=payload.get('text');expected=payload.get('expected')
    if not isinstance(ident,str) or not re.fullmatch(r'[A-Za-z0-9-]{16,80}',ident):
        raise ValueError('Invalid id')
    if not isinstance(body,str) or not body.strip() or len(body)>2000:
        raise ValueError('Write a note (maximum 2000 characters)')
    if not isinstance(expected,str) or len(expected)>2000:
        raise ValueError('Original saved content required')
    body=body.strip()
    with connect() as c:
        c.execute('BEGIN IMMEDIATE')
        row=c.execute('SELECT * FROM notes WHERE id=?',(ident,)).fetchone()
        if not row or row['status']=='deleted':raise ValueError('Note missing or already deleted')
        # Idempotent if a response was lost after the edit committed.
        if row['note']==body:return {'id':ident,'status':row['status'],'text':body}
        if row['note']!=expected:raise ValueError('Note changed elsewhere; reopen to review the saved version')
        a=c.execute('SELECT * FROM agent_replies WHERE note_id=?',(ident,)).fetchone()
        c.execute('INSERT INTO note_edit_history(note_id,old_note,old_status,old_reply,old_reply_author,old_reply_anchor,old_reply_created,edited) VALUES (?,?,?,?,?,?,?,?)',
          (ident,row['note'],row['status'],a['reply'] if a else None,a['author'] if a else None,a['anchor_sha256'] if a else None,a['created'] if a else None,time.time()))
        # An existing reply reviewed the previous body. Archive it rather than misrepresent it as a reply to the edited text.
        c.execute('DELETE FROM agent_replies WHERE note_id=?',(ident,))
        c.execute("UPDATE notes SET note=?,status='saved' WHERE id=?",(body,ident))
        import auto_review
        auto_review.enqueue_saved(c,ident)
        emit(c,'notes')
    notify()
    return {'id':ident,'status':'saved','text':body}
def status_note(payload):
    st=payload.get('status')
    if st not in ('saved','resolved','deleted'): raise ValueError('Invalid status')
    ident=payload.get('id')
    with connect() as c:
        v=c.execute('UPDATE notes SET status=? WHERE id=?',(st,ident))
        if v.rowcount!=1: raise ValueError('Note not found')
        emit(c,'notes')
    notify()
def library_catalog():
    groups={};titles={}
    with connect() as c:
        rows=c.execute("""SELECT rev,seq,
          json_extract(doc,'$.title') AS title,
          json_extract(doc,'$.mode') AS mode,
          json_extract(doc,'$.source_kind') AS source_kind,
          json_extract(doc,'$.document_id') AS document_id,
          json_extract(doc,'$.document_title') AS document_title,
          json_extract(doc,'$.document_format') AS document_format,
          json_extract(doc,'$.pdfs.en.count') AS en_pages,
          json_extract(doc,'$.pdfs.zh.count') AS zh_pages
          FROM revisions ORDER BY seq DESC""").fetchall()
        saved=c.execute("SELECT value FROM reader_settings WHERE key='library_order'").fetchone()
    for row in rows:
        v={k:x for k,x in dict(row).items() if x is not None};v['revision']=v['rev']
        did,title,fmt=paper_schema.file_identity(v);titles[v['rev']]=v['title']
        g=groups.setdefault(did,{'id':did,'title':title,'format':fmt,'current_revision':v['rev'],'revisions':[],'pages':v.get('zh_pages') or v.get('en_pages'),'demo':v.get('mode')=='sample'})
        g['revisions'].append(v['rev'])
    defaults=sorted(groups.values(),key=lambda g:g['demo'])
    try:custom=json.loads(saved['value']) if saved else []
    except (ValueError,TypeError):custom=[]
    if not isinstance(custom,list):custom=[]
    rank={v:i for i,v in enumerate(custom) if isinstance(v,str)}
    return sorted(defaults,key=lambda g:rank.get(g['id'],len(custom))),titles
def set_library_order(payload):
    ids=payload.get('order')
    if not isinstance(ids,list) or not 1<=len(ids)<=1000 or any(not isinstance(v,str) or not re.fullmatch(r'[A-Za-z0-9._-]{1,100}',v) for v in ids) or len(set(ids))!=len(ids):
        raise ValueError('Invalid file order')
    files,_=library_catalog();known={f['id'] for f in files}
    if not set(ids)<=known:raise ValueError('Unknown document; refresh library')
    # Reordering never removes a document. New files imported meanwhile are appended.
    result=ids+[f['id'] for f in files if f['id'] not in ids]
    with connect() as c:
        c.execute("INSERT INTO reader_settings(key,value) VALUES ('library_order',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",(json.dumps(result),))
        emit(c,'library_order')
    notify()
    return {'order':result,'documents':library_catalog()[0]}
def status_for(rev):
    files,titles=library_catalog();ids=list(titles)
    rev=rev or preferred_revision(ids)
    file=next((f for f in files if rev in f['revisions']),None)
    if not file:raise ValueError('Revision not found')
    with connect() as c:
        cursor=c.execute('SELECT COALESCE(MAX(id),0) FROM events').fetchone()[0]
        import auto_review
        auto=auto_review.status(c)
    return {'auto_review':auto,'latest':file['current_revision'],'default_revision':preferred_revision(ids),'revisions':ids,'revision_catalog':titles,'documents':files,'current_document_id':file['id'],'notes':[{**{k:v for k,v in n.items() if k!='agent_reply'},'agent_has_reply':bool(n.get('agent_reply'))} for n in note_list()],'event':cursor,'agent':'local_review_ready'}
_SEMANTIC_CACHE={}
def states(rev):
    d=doc_for(rev)
    if not d:raise ValueError('Revision not found')
    r=d['revision']
    if r not in _SEMANTIC_CACHE:
        if len(_SEMANTIC_CACHE)>10:_SEMANTIC_CACHE.clear()
        _SEMANTIC_CACHE[r]=paper_schema.normalize(d)
    figures={}
    import struct
    for ident,meta in d.get('figures',{}).items():
        v=dict(meta)
        if re.fullmatch(r'fig[0-9]{1,3}',ident):
            f=BASE/'data/approved_documents'/r/(ident+'.png')
            if f.is_file() and not f.is_symlink():
                try:
                    with f.open('rb') as fp:h=fp.read(24)
                    if len(h)==24 and h[:8]==bytes.fromhex('89504e470d0a1a0a'):
                        w,ht=struct.unpack('>II',h[16:24])
                        if 0<w<=20000 and 0<ht<=20000:v.update(width=w,height=ht)
                except OSError:pass
        figures[ident]=v
    return {**status_for(r),'doc':{**d,'figures':figures,'semantic':_SEMANTIC_CACHE[r]}}
def search_library(q):
    q=q.strip()
    if not 1<=len(q)<=120:raise ValueError('Search query length 1–120')
    files,_=library_catalog();out=[];needle=q.casefold()
    for f in files:
        d=doc_for(f['current_revision'])
        if not d:continue
        for p in d['paragraphs']:
            for lang in ('zh','en'):
                if lang not in p:continue
                t=p[lang];i=t.casefold().find(needle)
                if i>=0:
                    out.append({'document_id':f['id'],'title':f['title'],'revision':d['revision'],'paragraph':p['id'],'lang':lang,'page':p.get('pages',{}).get(lang),'section':p['section'],'snippet':t[max(0,i-45):i+len(q)+65]})
                    if len(out)>=50:return out
    return out
class Server(ThreadingHTTPServer):
    daemon_threads=True
    allow_reuse_address=True
class Handler(BaseHTTPRequestHandler):
    protocol_version='HTTP/1.1'
    def log_message(self,format,*args): pass
    _client_seen={}
    def log_request(self,code='-',size='-'):
        # Coarse diagnostics only; never log note bodies, cookies, query strings or IDs.
        path=urlsplit(self.path).path
        if path in ('/api/state','/api/status','/api/notes','/api/notes/edit'):
            ua=re.search(r'PaperReaderAndroid/(0\.2\.[0-9]{1,2})',self.headers.get('User-Agent',''))
            build=self.headers.get('X-PaperReader-Build','')
            if ua:
                label=(ua.group(1),build if re.fullmatch(r'[A-Za-z0-9-]{1,40}',build) else 'old-shell')
                now=time.monotonic()
                if now-self._client_seen.get(label,-1000)>120:
                    self._client_seen[label]=now;print('ReaderClient',*label,flush=True)
        if path in ('/api/state','/api/status','/api/notes','/api/notes/edit','/api/auth','/api/asr') and (str(code) not in ('200','201') or path in ('/api/notes','/api/notes/edit')):
            print('Reader',self.command,path,str(code),flush=True)
    def request_origin(self):
        """Exact local origins; optionally accept one explicit HTTPS host from a loopback proxy."""
        raw=self.headers.get('Host','')
        peer=ipaddress.ip_address(self.client_address[0])
        # Do not trust forwarding headers from a network client.
        remote=getattr(self.server,'remote_origin',None)
        if remote and peer.is_loopback:
            expected=urlsplit(remote).netloc
            fhost=self.headers.get('X-Forwarded-Host','')
            proto=self.headers.get('X-Forwarded-Proto','')
            if proto=='https' and (raw==expected or (raw in self.server.allowed_hosts and fhost==expected)):
                return remote
        if raw in self.server.allowed_hosts:
            return 'http://'+raw
        return None
    def allowed_host(self):
        return self.request_origin() is not None
    @staticmethod
    def session_encoding(token):
        # Android's native recorder requires one 64-character lowercase-hex
        # cookie. Existing v2 base64url tokens encode the same 32 random bytes.
        # Keep the original canonical database hash so migration preserves
        # the existing session, expiry, and revocation state.
        if re.fullmatch(r'[0-9a-f]{64}',token):
            raw=bytes.fromhex(token)
        elif re.fullmatch(r'v2\.[A-Za-z0-9_-]{43}',token):
            raw=base64.urlsafe_b64decode(token[3:]+'=')
            if 'v2.'+base64.urlsafe_b64encode(raw).decode().rstrip('=')!=token:return None
        else:return None
        return raw.hex(),'v2.'+base64.urlsafe_b64encode(raw).decode().rstrip('=')
    def session_hash(self,token):
        encoded=self.session_encoding(token)
        if encoded is None:raise ValueError('Invalid session encoding')
        return hmac.new(self.server.key.encode(),b'paper_session_v2:'+encoded[1].encode(),'sha256').hexdigest()
    def session_cookie(self,token,max_age):
        return 'paper_session='+token+'; Path=/; HttpOnly; SameSite=Strict; Max-Age='+str(max(0,int(max_age)))+('; Secure' if (self.request_origin() or '').startswith('https://') else '')
    def new_session(self,remember=False):
        now=int(time.time());token=secrets.token_hex(32)
        expires=now+SESSION_IDLE[bool(remember)]
        with connect() as c:
            c.execute("DELETE FROM login_sessions WHERE idle_until<=? OR absolute_until<=?",(now,now))
            c.execute("INSERT INTO login_sessions(token_hash,idle_until,absolute_until,remembered) VALUES(?,?,?,?)",(self.session_hash(token),expires,now+SESSION_ABSOLUTE[bool(remember)],int(bool(remember))))
        return self.session_cookie(token,expires-now)
    def auth(self):
        self._renew_cookie=None;self._session_hash=None
        cookie=http.cookies.SimpleCookie()
        try: cookie.load(self.headers.get('Cookie',''))
        except Exception: return False
        session=cookie.get('paper_session')
        if not session:return False
        token=session.value
        now=int(time.time())
        encoded=self.session_encoding(token)
        if encoded is None:return False
        index=self.session_hash(token)
        with connect() as c:
            row=c.execute("SELECT idle_until,absolute_until,remembered FROM login_sessions WHERE token_hash=?",(index,)).fetchone()
            if not row or min(row['idle_until'],row['absolute_until'])<=now:return False
            self._session_hash=index
            if urlsplit(self.path).path!='/api/logout':
                idle=SESSION_IDLE[bool(row['remembered'])]
                expiry=row['idle_until']
                expires=min(now+idle,row['absolute_until'])
                # At most one renewal per half-window; regular API polling
                # doesn't continuously write to disk.
                renew=row['idle_until']-now<idle//2 and expires>row['idle_until']
                if renew:
                    c.execute("UPDATE login_sessions SET idle_until=MAX(idle_until,?) WHERE token_hash=? AND idle_until>? AND absolute_until>?",(expires,index,now,now))
                    expiry=expires
                if renew or token!=encoded[0]:
                    self._renew_cookie=self.session_cookie(encoded[0],min(expiry,row['absolute_until'])-now)
        return True
    def head(self,code,mime='application/json; charset=utf-8',n=None,extra=()):
        self.send_response(code)
        self.send_header('Content-Type',mime)
        self.send_header('Cache-Control','no-store')
        self.send_header('X-Content-Type-Options','nosniff')
        self.send_header('Referrer-Policy','no-referrer')
        self.send_header('X-Frame-Options','DENY')
        self.send_header('Content-Security-Policy',"default-src 'self'; script-src 'self'; style-src 'self'; style-src-attr 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self'")
        if n is not None:self.send_header('Content-Length',str(n))
        for k,v in extra:self.send_header(k,v)
        renewal=getattr(self,'_renew_cookie',None)
        # BaseHTTPRequestHandler may reuse one instance for successive HTTP
        # requests; consume renewal on every response, including errors.
        self._renew_cookie=None
        if renewal and 200<=code<400 and not any(k.lower()=='set-cookie' for k,v in extra):
            self.send_header('Set-Cookie',renewal)
        self.end_headers()
    def reply(self,code,obj,extra=()):
        b=json.dumps(obj,ensure_ascii=False).encode()
        self.head(code,n=len(b),extra=extra); self.wfile.write(b)
    def send_file(self,path,mime,extra=()):
        b=path.read_bytes()
        self.head(200,mime,len(b),extra=extra); self.wfile.write(b)
    def read_json(self):
        if self.headers.get('Content-Type','').split(';')[0]!='application/json':raise ValueError('JSON required')
        num=int(self.headers.get('Content-Length','0'))
        if not 1<=num<=16000:raise ValueError('Invalid request size')
        d=json.loads(self.rfile.read(num))
        if not isinstance(d,dict):raise ValueError('Object required')
        return d
    def do_GET(self):
        if not self.allowed_host():return self.reply(400,{'error':'Invalid Host'})
        url=urlsplit(self.path)
        p=url.path
        if p=='/health':return self.reply(200,{'service':'paperreader-private-v1'})
        if p=='/shell-manifest':
            # Public application shell only, never private document data.
            files={}
            for f in sorted(STATIC.rglob('*')):
                if f.is_file() and not f.is_symlink():
                    name=f.relative_to(STATIC).as_posix()
                    if name in ('index.html','app.js','app.css','vendor/katex/katex.min.js','vendor/katex/katex.min.css') or re.fullmatch(r'vendor/katex/fonts/KaTeX_[A-Za-z0-9-]+\.woff2',name):
                        files[name]=hashlib.sha256(f.read_bytes()).hexdigest()
            version=hashlib.sha256(json.dumps(files,sort_keys=True,separators=(',',':')).encode()).hexdigest()
            return self.reply(200,{'version':version,'files':files})
        if p=='/':return self.send_file(STATIC/'index.html','text/html; charset=utf-8')
        if p=='/app.css':return self.send_file(STATIC/'app.css','text/css; charset=utf-8')
        if p=='/app.js':return self.send_file(STATIC/'app.js','application/javascript; charset=utf-8')
        if p in ('/vendor/katex/katex.min.js','/vendor/katex/katex.min.css'):
            f=STATIC/p.lstrip('/')
            if not f.is_file():return self.reply(404,{'error':'Optional math assets not installed'})
            return self.send_file(f,'application/javascript; charset=utf-8' if p.endswith('.js') else 'text/css; charset=utf-8')
        if re.fullmatch(r'/vendor/katex/fonts/KaTeX_[A-Za-z0-9-]+\.woff2',p):
            f=STATIC/p.lstrip('/')
            if f.is_file() and not f.is_symlink():return self.send_file(f,'font/woff2')
        if not self.auth():return self.reply(401,{'error':'Authentication required'})
        if p=='/api/state':
            try:return self.reply(200,states(parse_qs(url.query).get('rev',[None])[0]))
            except ValueError as e:return self.reply(404,{'error':str(e)})
        if p=='/api/status':
            try:return self.reply(200,status_for(parse_qs(url.query).get('rev',[None])[0]))
            except ValueError as e:return self.reply(404,{'error':str(e)})
        if p=='/api/asr-capability':
            return self.reply(200,{'available':False,'mode':'disabled'})
        if p=='/api/search':
            try:return self.reply(200,{'matches':search_library(parse_qs(url.query).get('q',[''])[0])})
            except ValueError as e:return self.reply(400,{'error':str(e)})
        if p=='/api/figure':
            q=parse_qs(url.query);rev=q.get('rev',[''])[0];ident=q.get('id',[''])[0]
            if not re.fullmatch(r'[A-Za-z0-9._-]{1,100}',rev) or not re.fullmatch(r'fig[0-9]{1,3}',ident):
                return self.reply(400,{'error':'Invalid figure locator'})
            d=doc_for(rev)
            if not d or d.get('mode') not in ('manuscript','reference') or not d.get('private_approved') or ident not in d.get('figures',{}):
                return self.reply(404,{'error':'Original figure not available'})
            f=BASE/'data/approved_documents'/rev/(ident+'.png')
            if not f.is_file() or f.is_symlink() or f.stat().st_size>20*1024*1024:
                return self.reply(404,{'error':'Original figure not available'})
            return self.send_file(f,'image/png')
        if p=='/api/original-page':
            q=parse_qs(url.query)
            rev=q.get('rev',[''])[0];lang=q.get('lang',[''])[0];page=q.get('page',[''])[0]
            if not re.fullmatch(r'[A-Za-z0-9._-]{1,100}',rev) or lang not in ('zh','en') or not page.isdigit():
                return self.reply(400,{'error':'Invalid page locator'})
            d=doc_for(rev);v=(d or {}).get('pdfs',{}).get(lang)
            if not d or d.get('mode') not in ('manuscript','reference') or not d.get('private_approved') or not v or not 1<=int(page)<=v['count']:
                return self.reply(404,{'error':'Original page not available'})
            from subprocess import run,DEVNULL,TimeoutExpired
            folder=BASE/'data/approved_documents'/rev;pdf=folder/(lang+'.pdf')
            if not pdf.is_file() or pdf.is_symlink():return self.reply(404,{'error':'Original file unavailable'})
            # Render a single immutable page on demand. No external files or arbitrary URLs.
            target=folder/(lang+'-page-'+str(int(page))+'.png')
            if not target.is_file():
                tmp=folder/(lang+'-render-'+secrets.token_hex(6))
                try:
                    run(['pdftoppm','-f',str(int(page)),'-l',str(int(page)),'-singlefile','-r','135','-png',str(pdf),str(tmp)],
                        check=True,timeout=20,stdout=DEVNULL,stderr=DEVNULL)
                    tmp.with_suffix('.png').replace(target)
                except (OSError,TimeoutExpired,Exception):
                    tmp.with_suffix('.png').unlink(missing_ok=True);return self.reply(500,{'error':'Page rendering failed'})
            return self.send_file(target,'image/png')

        if p=='/api/events':
            curs=parse_qs(url.query).get('after',['0'])[0]
            try: n=max(0,int(self.headers.get('Last-Event-ID',curs)))
            except ValueError:n=0
            self.head(200,'text/event-stream; charset=utf-8',extra=[('Connection','close'),('X-Accel-Buffering','no')])
            self.close_connection=True
            try:
                self.wfile.write(b': connected\n\n');self.wfile.flush()
                cutoff=time.monotonic()+125
                while time.monotonic()<cutoff:
                    with connect() as c: rs=c.execute('SELECT id,topic FROM events WHERE id>? ORDER BY id LIMIT 50',(n,)).fetchall()
                    if rs:
                        for row in rs:
                            n=row['id']
                            self.wfile.write(('id: '+str(n)+'\nevent: update\ndata: '+json.dumps({'topic':row['topic']})+'\n\n').encode())
                    else:
                        with CV:CV.wait(timeout=12)
                        self.wfile.write(b': heartbeat\n\n')
                    self.wfile.flush()
            except (BrokenPipeError,ConnectionResetError,TimeoutError,OSError):pass
            return
        return self.reply(404,{'error':'Not found'})
    def do_POST(self):
        if not self.allowed_host():return self.reply(400,{'error':'Invalid Host'})
        if self.headers.get('Origin')!=self.request_origin():
            return self.reply(403,{'error':'Origin rejected'})
        path=urlsplit(self.path).path
        try:
            if path=='/api/asr':
                self.close_connection=True
                if not self.auth():return self.reply(401,{'error':'阅读器会话需要验证'})
                return self.reply(410,{'error':'专用语音输入已关闭，请使用系统输入法'})
            if path=='/api/import':
                self.close_connection=True
                if not self.auth():return self.reply(401,{'error':'Authentication required'})
                if self.headers.get('Content-Type','').split(';')[0]!='application/octet-stream' or self.headers.get('Transfer-Encoding'):
                    return self.reply(400,{'error':'Explicit selected file required'})
                from urllib.parse import unquote
                import document_import
                filename,ext=document_import.safe_name(unquote(self.headers.get('X-PaperReader-File','')))
                count=int(self.headers.get('Content-Length','0'));limit=document_import.PDF_LIMIT if ext=='.pdf' else document_import.MD_LIMIT
                if not 0<count<=limit:return self.reply(413,{'error':'Selected file too large'})
                if not ipaddress.ip_address(self.server.server_address[0]).is_loopback:
                    raise ValueError('Import only via a loopback listener')
                self.connection.settimeout(120)
                data=self.rfile.read(count)
                if len(data)!=count:return self.reply(400,{'error':'Incomplete file transfer'})
                try:return self.reply(200,document_import.import_selected(filename,data,server_module=sys.modules[__name__]))
                except (OSError,UnicodeError,__import__('subprocess').SubprocessError):return self.reply(400,{'error':'Selected file could not be safely parsed'})
            d=self.read_json()
            if path=='/api/auth':
                token=d.get('token')
                if isinstance(token,str) and hmac.compare_digest(token,self.server.key):
                    return self.reply(200,{'ok':True},[('Set-Cookie',self.new_session(d.get('remember') is True))])
                time.sleep(.3);return self.reply(401,{'error':'Invalid access token'})
            if not self.auth():return self.reply(401,{'error':'Authentication required'})
            if path=='/api/notes':return self.reply(201,create_note(d))
            if path=='/api/notes/edit':return self.reply(200,edit_note(d))
            if path=='/api/library/order':return self.reply(200,set_library_order(d))
            if path=='/api/auto-review/control':
                import auto_review
                with connect() as c:r=auto_review.control(c,d)
                notify();return self.reply(200,r)
            if path=='/api/notes/status':
                status_note(d);return self.reply(200,{'ok':True})
            if path=='/api/logout':
                index=getattr(self,'_session_hash',None)
                if index:
                    with connect() as c:c.execute("DELETE FROM login_sessions WHERE token_hash=?",(index,))
                self._session_hash=None
                return self.reply(200,{'ok':True},[('Set-Cookie',self.session_cookie('',0))])
            return self.reply(404,{'error':'Not found'})
        except (ValueError,json.JSONDecodeError,TypeError) as e:return self.reply(400,{'error':str(e)})
def serve(addrs,port,remote_origin=None):
    key=KEY.read_text().strip()
    hosts={a+':'+str(port) for a in addrs}
    if '127.0.0.1' in addrs:hosts.add('localhost:'+str(port))
    if remote_origin:
        u=urlsplit(remote_origin)
        if u.scheme!='https' or not u.hostname or u.username or u.password or u.path or u.query or u.fragment or remote_origin!='https://'+u.netloc:
            raise ValueError('Specify one exact HTTPS origin without path or credentials')
        if any(not ipaddress.ip_address(a).is_loopback for a in addrs):
            raise ValueError('HTTPS proxy mode must bind only loopback')
    servers=[]
    for addr in addrs:
        ip=ipaddress.ip_address(addr)
        if not ip.is_loopback or ip.version!=4:raise ValueError('Bind only a loopback IPv4 address')
        s=Server((addr,port),Handler);s.allowed_hosts=hosts;s.key=key;s.remote_origin=remote_origin
        servers.append(s)
        threading.Thread(target=s.serve_forever,daemon=True).start()
        print('PaperReader listening on '+addr+':'+str(port),flush=True)
    try:threading.Event().wait()
    except KeyboardInterrupt:
        for s in servers:s.shutdown();s.server_close()
if __name__=='__main__':
    a=argparse.ArgumentParser(); a.add_argument('--bind',action='append',default=[]);a.add_argument('--port',type=int,default=8787);a.add_argument('--publish',type=Path);a.add_argument('--show-token',action='store_true');a.add_argument('--remote-https-origin',default=None,help='Explicit HTTPS origin for an approved trusted local reverse proxy; leaves service loopback-only')
    args=a.parse_args();init()
    if args.publish:publish(json.loads(args.publish.read_text()));print('Published sample revision')
    elif args.show_token:print(KEY.read_text().strip())
    else:serve(args.bind or ['127.0.0.1'],args.port,args.remote_https_origin)
