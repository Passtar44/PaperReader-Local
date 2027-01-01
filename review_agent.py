#!/usr/bin/env python3
"""Local, visible review handoff. Never calls an AI API or writes the manuscript."""
import argparse,hashlib,json,os,re,sqlite3,sys,time
from pathlib import Path
import page_anchors, selection_anchors
ROOT=Path(__file__).resolve().parent
DB=ROOT/'data/reader.sqlite3'
def dbconn(db=DB):
    c=sqlite3.connect(db,timeout=8);c.row_factory=sqlite3.Row;return c
def migrate(c):
    c.execute("""CREATE TABLE IF NOT EXISTS agent_replies (
      note_id TEXT PRIMARY KEY, anchor_sha256 TEXT NOT NULL, author TEXT NOT NULL,
      reply TEXT NOT NULL, created REAL NOT NULL)""")
def request_from(c,ident,allow_real=False):
    n=c.execute("SELECT * FROM notes WHERE id=?",(ident,)).fetchone()
    if not n:raise ValueError("Unknown annotation id")
    if n['status']=='deleted':raise ValueError('Annotation deleted by owner; do not process')
    row=c.execute("SELECT doc FROM revisions WHERE rev=?",(n['rev'],)).fetchone()
    if not row:raise ValueError("Saved revision unavailable")
    d=json.loads(row['doc'])
    if d.get('mode')!='sample' and not allow_real:raise ValueError("Manuscript processing requires explicit approved selection")
    p=next((p for p in d['paragraphs'] if p['id']==n['para']),None)
    if not p or p[n['lang']][n['start']:n['finish']]!=n['quote']:raise ValueError("Immutable anchor mismatch")
    req={'note_id':n['id'],'revision':n['rev'],'document_mode':d.get('mode'),'paragraph':n['para'],
         'section':p['section'],'language':n['lang'],'page':n['page'],
         'start':n['start'],'end':n['finish'],'quote':n['quote'],
         'preceding':n['before_text'],'following':n['after_text'],
         'paragraph_text':p[n['lang']],'source':p.get('source',{}).get(n['lang']),
         'user_message':n['note'],'kind':n['kind'],'status':n['status']}
    scope=page_anchors.stored(c,ident)
    if scope:
        blocks=page_anchors.validate(d,scope['scope'],n['lang'],n['page'],scope['block_ids'],scope['document_id'])
        if blocks[0]['id']!=n['para']:raise ValueError('Immutable page entry mismatch')
        page_blocks=[{'block_id':b['id'],'section':b['section'],'text':b[n['lang']],
                      'source':b.get('source',{}).get(n['lang']),'figure_ids':b.get('figure_ids',[])} for b in blocks]
        page_text='\n\n'.join(b['text'] for b in page_blocks)
        req.update(anchor_scope=scope['scope'],document_id=scope['document_id'],block_ids=scope['block_ids'],
                   page_blocks=page_blocks,page_text=page_text,paragraph_text=page_text)
    selected=selection_anchors.stored(c,ident)
    if selected:
        parts=selection_anchors.validate(d,selected['selection_lang'],selected['selection_parts'],selected['document_id'])
        if parts[0]['paragraph']!=n['para']:raise ValueError('Selection entry mismatch')
        text='\n\n'.join(p['quote'] for p in parts)
        req.update(anchor_scope='selection',document_id=selected['document_id'],selection_lang=selected['selection_lang'],
                   selection_parts=parts,selection_text=text,quote=text,paragraph_text=text)
    req['anchor_sha256']=fingerprint(req);return req
def fingerprint(req):
    return hashlib.sha256(json.dumps({k:v for k,v in req.items() if k not in ('anchor_sha256','status')},sort_keys=True,ensure_ascii=False,separators=(',',':')).encode()).hexdigest()
def pending(c):
    migrate(c)
    has_auto=c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='paper_auto_jobs'").fetchone()
    exclude=" AND NOT EXISTS (SELECT 1 FROM paper_auto_jobs j WHERE j.note_id=n.id AND j.state='done')" if has_auto else ""
    return [dict(r) for r in c.execute("""SELECT n.id AS note_id,n.rev AS revision,n.para AS paragraph,
        n.page,n.lang AS language,n.kind,n.created FROM notes n
        LEFT JOIN agent_replies a ON a.note_id=n.id
        WHERE n.status='saved' AND a.note_id IS NULL""" + exclude + " ORDER BY n.created ASC, n.id ASC LIMIT 50")]
def reply(c,ident,anchor,text,author='AntiGravity',allow_real=False):
    if author not in ('AntiGravity','接口测试'):raise ValueError('Invalid response label')
    if not isinstance(text,str) or not text.strip() or len(text)>12000:raise ValueError('Visible response length 1–12000 characters')
    req=request_from(c,ident,allow_real)
    if req['anchor_sha256']!=anchor:raise ValueError("Annotation or source anchor differs; request again")
    if req['status'] in ('resolved','deleted'):raise ValueError("Annotation closed by owner; do not reopen automatically")
    migrate(c)
    previous=c.execute("SELECT reply,anchor_sha256,author FROM agent_replies WHERE note_id=?",(ident,)).fetchone()
    if previous:
        if previous['reply']==text.strip() and previous['anchor_sha256']==anchor and previous['author']==author:return
        raise ValueError("Visible response already exists; do not overwrite")
    c.execute("INSERT INTO agent_replies VALUES (?,?,?,?,?)",(ident,anchor,author,text.strip(),time.time()))
    c.execute("INSERT INTO events(topic,created) VALUES (?,?)",('agent_reply',time.time()))
def main():
    os.umask(0o077)
    a=argparse.ArgumentParser();s=a.add_subparsers(dest='cmd',required=True)
    s.add_parser('pending')
    r=s.add_parser('read');r.add_argument('note_id');r.add_argument('--approved-manuscript',action='store_true')
    r=s.add_parser('reply');r.add_argument('note_id');r.add_argument('--anchor',required=True)
    r.add_argument('--file',type=Path,required=True);r.add_argument('--author',choices=['AntiGravity','接口测试'],default='AntiGravity');r.add_argument('--approved-manuscript',action='store_true')
    x=a.parse_args()
    with dbconn() as c:
        if x.cmd=='pending':print(json.dumps(pending(c),ensure_ascii=False,indent=2))
        elif x.cmd=='read':print(json.dumps(request_from(c,x.note_id,x.approved_manuscript),ensure_ascii=False,indent=2))
        else:
            allowed=(ROOT/'data/agent_outbox').resolve()
            file=x.file.resolve()
            if file.parent!=allowed or file.suffix!='.txt' or not file.is_file() or file.stat().st_size>60000:raise ValueError('Use one UTF-8 .txt in the private agent_outbox')
            reply(c,x.note_id,x.anchor,file.read_text(encoding='utf8'),x.author,x.approved_manuscript)
            print('Visible reply saved for that exact annotation; original unchanged.')
if __name__=='__main__':
    try:main()
    except (ValueError,KeyError,sqlite3.Error) as e:print('Review stopped: '+str(e),file=sys.stderr);sys.exit(1)
