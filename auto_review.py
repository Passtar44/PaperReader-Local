#!/usr/bin/env python3
"""PaperReader single-owner Auto Review Bridge. Uses ONLY the official App Sidecar agentapi."""
import argparse, contextlib, fcntl, hashlib, json, os, shutil, sqlite3, subprocess, sys, time, uuid
from pathlib import Path
import paper_schema,review_agent

ROOT=Path(__file__).resolve().parent
DB=ROOT/'data/reader.sqlite3'
MODE='仅审阅不改原稿'
ACTIVE={'dispatching','submitted'}
TERMINAL={'done','cancelled','superseded'}
DEFAULT_DELIVERY_INTERVAL=180
AUTO_BATCH_THRESHOLD=3
def connect():
    c=sqlite3.connect(DB,timeout=8);c.row_factory=sqlite3.Row;return c
def migrate(c):
    c.execute("""CREATE TABLE IF NOT EXISTS paper_auto_binding(
      singleton INTEGER PRIMARY KEY CHECK(singleton=1), conversation TEXT NOT NULL,
      paused INTEGER NOT NULL, bound_at REAL NOT NULL, heartbeat REAL NOT NULL DEFAULT 0,
      runtime TEXT NOT NULL DEFAULT 'waiting')""")
    c.execute("""CREATE TABLE IF NOT EXISTS paper_auto_jobs(
      job TEXT PRIMARY KEY, note_id TEXT NOT NULL, fingerprint TEXT NOT NULL,
      revision TEXT NOT NULL, conversation TEXT NOT NULL, created REAL NOT NULL,
      state TEXT NOT NULL, updated REAL NOT NULL, attempts INTEGER NOT NULL DEFAULT 0,
      error TEXT NOT NULL DEFAULT '', dispatch_id TEXT NOT NULL DEFAULT '')""")
    columns={r[1] for r in c.execute('PRAGMA table_info(paper_auto_jobs)')}
    if 'dispatch_id' not in columns:c.execute("ALTER TABLE paper_auto_jobs ADD COLUMN dispatch_id TEXT NOT NULL DEFAULT ''")
    if 'force_send' not in columns:c.execute("ALTER TABLE paper_auto_jobs ADD COLUMN force_send INTEGER NOT NULL DEFAULT 0")
    c.execute('CREATE INDEX IF NOT EXISTS paper_auto_jobs_order ON paper_auto_jobs(created,note_id,job)')
    c.execute("""CREATE TABLE IF NOT EXISTS paper_auto_routes (
      document_id TEXT PRIMARY KEY, conversation TEXT NOT NULL,
      linked_at REAL NOT NULL, active INTEGER NOT NULL DEFAULT 1)""")
    c.execute("""CREATE TABLE IF NOT EXISTS paper_auto_route_meta (
      key TEXT PRIMARY KEY, value TEXT NOT NULL)""")
def binding(c):return c.execute('SELECT * FROM paper_auto_binding WHERE singleton=1').fetchone()
def event(c):c.execute('INSERT INTO events(topic,created) VALUES (?,?)',('auto_review',time.time()))
def document_family(d):
    if d.get('mode') not in ('manuscript','reference') or d.get('private_approved') is not True or d.get('stage_only') is not False:return None
    try:return paper_schema.file_identity(d)[0]
    except (ValueError,KeyError):return None
def document_catalog(c):
    docs={}
    for row in c.execute('SELECT doc FROM revisions ORDER BY seq DESC'):
        d=json.loads(row['doc']);did=document_family(d)
        if not did:continue
        if did not in docs:docs[did]={'document_id':did,'title':str(d.get('document_title') or d.get('title') or '论文')[:180],'revisions':0}
        docs[did]['revisions']+=1
    return list(docs.values())
def document_id_for(c,rev):
    row=c.execute('SELECT doc FROM revisions WHERE rev=?',(rev,)).fetchone()
    return document_family(json.loads(row['doc'])) if row else None
def route_for_document(c,did):
    if not did:return None
    r=c.execute('SELECT conversation FROM paper_auto_routes WHERE document_id=? AND active=1',(did,)).fetchone()
    return r['conversation'] if r else None
def route_for(c,rev):return route_for_document(c,document_id_for(c,rev))
def delivery_interval(c):return DEFAULT_DELIVERY_INTERVAL
def periodic_next(c):
    row=c.execute("SELECT value FROM paper_auto_route_meta WHERE key='next_periodic_scan'").fetchone()
    try:return float(row['value']) if row else None
    except (ValueError,TypeError):return None
def reset_periodic_scan(c,now):
    c.execute("INSERT INTO paper_auto_route_meta(key,value) VALUES('next_periodic_scan',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",(str(now+DEFAULT_DELIVERY_INTERVAL),))
def periodic_scan_due(c,now):
    due=periodic_next(c)
    if due is None or not (0<due<10**11):
        reset_periodic_scan(c,now)
        return False
    return now>=due
def queued_groups(c):
    # Group only matching immutable saved-job destination and current binding.
    # Different documents sharing one conversation still use separate prompts.
    groups={};identities={}
    for r in c.execute("SELECT * FROM paper_auto_jobs WHERE state='queued' ORDER BY created ASC,note_id ASC,job ASC"):
        rev=r['revision']
        if rev not in identities:
            did=document_id_for(c,rev);identities[rev]=(did,route_for_document(c,did))
        did,dest=identities[rev]
        if did and dest==r['conversation']:groups.setdefault((did,dest),[]).append(r)
    return groups
def current_job_state(c,r):
    note=c.execute('SELECT status FROM notes WHERE id=?',(r['note_id'],)).fetchone()
    if not note or note['status']!='saved':return 'cancelled'
    try:req=review_agent.request_from(c,r['note_id'],True)
    except ValueError:return 'cancelled'
    return None if req['anchor_sha256']==r['fingerprint'] else 'superseded'
def stale_outdated_batch(c,now=None):
    now=time.time() if now is None else now
    active=c.execute("SELECT * FROM paper_auto_jobs WHERE state IN ('dispatching','submitted','uncertain')").fetchall()
    if not active or any(r['state']=='dispatching' or now-r['updated']<180 for r in active):return []
    # Only after explicit owner verification, release an obsolete unacknowledged
    # batch. Never interpret editing/deleting as proof that AG has finished.
    return active if all(current_job_state(c,r) for r in active) else []

def scope_allowed(c,rev):return bool(route_for(c,rev))
def routes_status(c):
    out=[]
    for d in document_catalog(c):
        r=c.execute('SELECT conversation,active FROM paper_auto_routes WHERE document_id=?',(d['document_id'],)).fetchone()
        active=bool(r and r['active'])
        out.append({**d,'linked':active,'target':'…'+r['conversation'][-8:] if active else None})
    return out
def link_document(c,did,conversation):
    if not isinstance(conversation,str) or str(uuid.UUID(conversation))!=conversation:raise ValueError('Invalid conversation UUID')
    if not isinstance(did,str) or did not in {r['document_id'] for r in document_catalog(c)}:raise ValueError('论文未发布或文档不允许关联')
    b=binding(c)
    if not b:c.execute('INSERT INTO paper_auto_binding(singleton,conversation,paused,bound_at) VALUES(1,?,0,?)',(conversation,time.time()))
    prior=c.execute('SELECT * FROM paper_auto_routes WHERE document_id=?',(did,)).fetchone()
    if prior and prior['active'] and prior['conversation']!=conversation:raise ValueError('此论文已关联其他会话；请先在面板解除关联，再到目标会话绑定')
    c.execute('INSERT INTO paper_auto_routes VALUES(?,?,?,1) ON CONFLICT(document_id) DO UPDATE SET conversation=excluded.conversation,linked_at=excluded.linked_at,active=1',(did,conversation,time.time()))
    event(c);return '已关联该论文及同一稳定文档族后续版本。不发送历史批注。'
def unlink_document(c,did):
    r=c.execute('SELECT conversation FROM paper_auto_routes WHERE document_id=? AND active=1',(did,)).fetchone()
    if not r:raise ValueError('论文尚未关联')
    for j in c.execute("SELECT job,revision FROM paper_auto_jobs WHERE conversation=? AND state='queued'",(r['conversation'],)).fetchall():
        row=c.execute('SELECT doc FROM revisions WHERE rev=?',(j['revision'],)).fetchone()
        if row and document_family(json.loads(row['doc']))==did:
            c.execute("UPDATE paper_auto_jobs SET state='cancelled',updated=? WHERE job=? AND state='queued'",(time.time(),j['job']))
    c.execute('UPDATE paper_auto_routes SET active=0 WHERE document_id=?',(did,));event(c)
def bind(c,conversation):
    # Exact root conversation UUID supplied by the official UserPromptSubmit hook
    # after owner enters the one-time exact binding phrase in that conversation.
    if not isinstance(conversation,str) or str(uuid.UUID(conversation))!=conversation:raise ValueError('Invalid conversation UUID')
    migrate(c);b=binding(c)
    if b:
        if b['conversation']!=conversation:raise ValueError('已有绑定；为防误发，不会自动切换另一会话。')
        return '已绑定当前会话；已保持原暂停/运行状态。'
    c.execute('INSERT INTO paper_auto_binding(singleton,conversation,paused,bound_at) VALUES(1,?,0,?)',(conversation,time.time()))
    event(c);return '已登记本会话；请在 PaperReader 面板关联文档，或在对应会话发送面板提供的具体文档绑定口令。不发送历史批注、不改原稿。'
def job_key(note_id,fingerprint):return hashlib.sha256((note_id+'\0'+fingerprint).encode()).hexdigest()
def enqueue_saved(c,note_id):
    """Call in the same committed transaction as an explicitly requested new/edit save."""
    b=binding(c)
    if not b:return None
    n=c.execute('SELECT * FROM notes WHERE id=?',(note_id,)).fetchone()
    if not n or n['status']!='saved':return None
    destination=route_for(c,n['rev'])
    if not destination:return None
    req=review_agent.request_from(c,note_id,True)
    # Same note, same source+message => exactly one job even through a dropped HTTP response.
    fingerprint=req['anchor_sha256'];j=job_key(note_id,fingerprint)
    exists=c.execute('SELECT job FROM paper_auto_jobs WHERE job=?',(j,)).fetchone()
    if exists:return j
    c.execute("UPDATE paper_auto_jobs SET state='superseded',updated=? WHERE note_id=? AND state IN ('queued','failed','done')",(time.time(),note_id))
    now=time.time()
    c.execute('INSERT INTO paper_auto_jobs(job,note_id,fingerprint,revision,conversation,created,state,updated) VALUES(?,?,?,?,?,?,?,?)',(j,note_id,fingerprint,n['rev'],destination,n['created'],'queued',now))
    event(c);return j
def status(c):
    b=binding(c)
    out={'bound':bool(b),'paused':bool(b['paused']) if b else False,'runtime_ready':bool(b and b['runtime']=='ready' and time.time()-b['heartbeat']<15),'runtime':b['runtime'] if b else 'not_bound','scope':'已关联论文','jobs':{},'queued':0,'delivery_interval_seconds':DEFAULT_DELIVERY_INTERVAL,'batch_threshold':AUTO_BATCH_THRESHOLD,'next_periodic_scan_at':periodic_next(c),'server_now':time.time(),'queued_by_document':{},'linked_documents':[],'inflight':False,'stale_outdated':False}
    if not b:return out
    out['linked_documents']=[r[0] for r in c.execute('SELECT document_id FROM paper_auto_routes WHERE active=1 ORDER BY document_id')]
    for r in c.execute('SELECT job,note_id,state,updated,error,attempts,force_send FROM paper_auto_jobs WHERE state NOT IN (\'superseded\',\'cancelled\') ORDER BY rowid ASC'):
        q={k:r[k] for k in ('job','state','updated','error','attempts','force_send')}
        if q['state']=='submitted' and time.time()-q['updated']>180:q['state']='waiting'
        out['jobs'][r['note_id']]=q
    for (did,_),rows in queued_groups(c).items():
        forced=sum(bool(r['force_send']) for r in rows)
        out['queued_by_document'][did]={'count':len(rows),'next_at':out['next_periodic_scan_at'],'forced':forced}
    out['queued']=sum(x['count'] for x in out['queued_by_document'].values())
    out['inflight']=bool(c.execute("SELECT 1 FROM paper_auto_jobs WHERE state IN ('dispatching','submitted','uncertain') LIMIT 1").fetchone())
    out['stale_outdated']=bool(stale_outdated_batch(c)) if out['inflight'] else False
    return out
def control(c,payload):
    if not c.in_transaction:c.execute('BEGIN IMMEDIATE')
    b=binding(c)
    if not b:raise ValueError('先在 AntiGravity 中绑定论文会话')
    action=payload.get('action')
    if action in ('link_document','unlink_document'):
        if payload.get('confirmed') is not True:raise ValueError('需用户明确确认关联或解除')
        did=payload.get('document_id')
        if action=='link_document':link_document(c,did,b['conversation'])
        else:unlink_document(c,did)
    elif action in ('pause','resume'):
        c.execute('UPDATE paper_auto_binding SET paused=? WHERE singleton=1',(int(action=='pause'),));event(c)
    elif action=='send_now':
        if payload.get('confirmed') is not True:raise ValueError('需明确确认立即发送')
        if b['paused']:raise ValueError('审阅队列已暂停，请先继续')
        did=payload.get('document_id');dest=route_for_document(c,did) if isinstance(did,str) else None
        if not dest:raise ValueError('当前论文尚未关联')
        rows=queued_groups(c).get((did,dest),[])
        if not rows:raise ValueError('当前论文没有待发送批注')
        for r in rows:c.execute("UPDATE paper_auto_jobs SET force_send=1 WHERE job=? AND state='queued'",(r['job'],))
        event(c)
    elif action=='confirm_previous':
        if payload.get('confirmed') is not True:raise ValueError('需明确确认上一批已结束')
        rows=stale_outdated_batch(c)
        if not rows:raise ValueError('没有已过期且内容已变化的待确认批次')
        for r in rows:
            state=current_job_state(c,r)
            if state:c.execute("UPDATE paper_auto_jobs SET state=?,updated=?,error='' WHERE job=? AND state IN ('submitted','uncertain')",(state,time.time(),r['job']))
        event(c)
    elif action=='retry':
        j=payload.get('job')
        r=c.execute('SELECT * FROM paper_auto_jobs WHERE job=?',(j,)).fetchone()
        if not r or r['state'] not in ('failed','uncertain','submitted'):raise ValueError('该任务当前不能重试')
        if r['state']=='submitted' and time.time()-r['updated']<180:raise ValueError('已发送，请等待原会话回复')
        if payload.get('confirmed') is not True:raise ValueError('需明确确认重试')
        n=c.execute('SELECT status FROM notes WHERE id=?',(r['note_id'],)).fetchone()
        if not n or n['status']!='saved':raise ValueError('批注已完成或删除')
        if route_for(c,r['revision'])!=r['conversation']:raise ValueError('论文与原会话的关联已解除；不重发')
        req=review_agent.request_from(c,r['note_id'],True)
        if req['anchor_sha256']!=r['fingerprint']:raise ValueError('批注版本已变化，请处理最新记录')
        batch=c.execute("SELECT * FROM paper_auto_jobs WHERE dispatch_id=? AND state IN ('failed','uncertain','submitted')",(r['dispatch_id'],)).fetchall() if r['dispatch_id'] else [r]
        for item in batch:
            n2=c.execute('SELECT status FROM notes WHERE id=?',(item['note_id'],)).fetchone()
            if not n2 or n2['status']!='saved' or route_for(c,item['revision'])!=item['conversation']:continue
            try:current=review_agent.request_from(c,item['note_id'],True)
            except ValueError:continue
            if current['anchor_sha256']!=item['fingerprint']:continue
            c.execute("UPDATE paper_auto_jobs SET state='queued',updated=?,error='',force_send=1 WHERE job=?",(time.time(),item['job']))
        event(c)
    else:raise ValueError('Invalid review control')
    return status(c)
def reconcile(c):
    now=time.time()
    for r in c.execute("SELECT * FROM paper_auto_jobs WHERE state NOT IN ('done','cancelled','superseded') ORDER BY created ASC,note_id ASC,job ASC").fetchall():
        note=c.execute('SELECT status FROM notes WHERE id=?',(r['note_id'],)).fetchone()
        reply=c.execute('SELECT anchor_sha256 FROM agent_replies WHERE note_id=?',(r['note_id'],)).fetchone()
        state=None
        if reply and reply['anchor_sha256']==r['fingerprint']:state='done'
        elif r['state'] in ('dispatching','submitted','uncertain'):
            # Wait for the original delivery's ACK even if its note changes.
            # A later edit may be queued, but must not trigger a second model
            # turn while the old prompt could still be running.
            continue
        else:
            state=current_job_state(c,r)
        if state:
            c.execute('UPDATE paper_auto_jobs SET state=?,updated=?,error=? WHERE job=?',(state,now,'',r['job']));event(c)
def compose(rows):
    # Only identifiers and digests, never raw draft text, note body, secrets or account credentials.
    tasks='\n'.join(f"- 任务 {r['job']}；批注 {r['note_id']}；版本 {r['revision']}；定位指纹 {r['fingerprint']}" for r in rows)
    jobs=' '.join(r['job'] for r in rows)
    return f"""【PaperReader 本人实时论文审阅｜只读，不改原稿】
以下是我刚在手机确认保存的批注，按原始创建时间从早到晚排列。只处理列表内的有效意见：
{tasks}

1. 在 {ROOT} 对每条执行 python3 review_agent.py read NOTE_ID --approved-manuscript，验证列表给出的 revision 和 anchor_sha256，若已删除/编辑/处理则跳过。若返回的 anchor_scope 为 page 或 viewport，意见针对 page_blocks 和 page_text 的整个范围，不是入口 paragraph 或 quote 的预览；不要缩成首段。若 anchor_scope 为 selection，审阅 selection_parts / selection_text 的精确标题或跨段选区；入口 paragraph 不是批注内容。不要读无关批注或其他会话。
2. 结合本会话已有论文工作与当前这一批意见，在**本 AntiGravity 聊天里给我一段连贯的综合审阅回复**，保留上下文衔接；可以按自然逻辑组织，不必机械每条单独回复。给出具体拟改与理由、需要确认的争议。先不修改、重写、覆盖任何主稿、图表、数据、模板，不重启原工作流。
3. 分析处理完本批后，只回报状态（不传长回复正文到阅读器），执行：
python3 "{ROOT}/auto_review.py" ack --jobs {jobs}
这个本地命令会核验每条批注未变更、未删除并标记完成。然后在本会话输出完整连贯的用户可见回复。不要为阅读器写逐条长回复文件。
4. 后续批注将按时间顺序自动进入本会话。已完成的任务不要重复。若需要用户批准读取工具，按官方常规权限弹窗等待，不绕过授权。
"""
def select_jobs(c,now=None):
    b=binding(c)
    if not b or b['paused']:return []
    now=time.time() if now is None else now
    # Check the persisted deadline, reset after every accepted dispatch.
    # Mark the snapshot of all currently queued
    # eligible jobs as ready, even while another batch is still processing.
    # The same DB transaction then reserves at most one isolated batch.
    groups=queued_groups(c)
    periodic=periodic_scan_due(c,now)
    if periodic:
        # An empty check schedules the next check without invoking AI.
        # A nonempty due check remains due until an accepted dispatch.
        if not groups:reset_periodic_scan(c,now)
        changed=0
        for rows in groups.values():
            for r in rows:
                changed+=c.execute("UPDATE paper_auto_jobs SET force_send=1 WHERE job=? AND state='queued' AND force_send=0",(r['job'],)).rowcount
        if changed:event(c)
        groups=queued_groups(c)
    # Exactly one batch in flight. Ambiguous dispatch blocks new sends until
    # the official response or explicit owner reconciliation.
    if c.execute("SELECT 1 FROM paper_auto_jobs WHERE state IN ('dispatching','submitted','uncertain') LIMIT 1").fetchone():return []
    for _,rows in groups.items():
        ready=[r for r in rows if r['force_send']]
        # Three saved comments for this exact document and conversation trigger
        # immediately. Coalesce all available within the existing 12-job cap.
        # Periodic and threshold triggers reserve from the same durable queue.
        if len(rows)>=AUTO_BATCH_THRESHOLD:
            for r in rows[12:]:
                c.execute("UPDATE paper_auto_jobs SET force_send=1 WHERE job=? AND state='queued'",(r['job'],))
            return rows[:12]
        if ready:return ready[:12]
    return []
def ack(c,jobs):
    """Agent completion signal only. No reply body or new AI turn is stored."""
    if not isinstance(jobs,list) or not 1<=len(jobs)<=12 or len(set(jobs))!=len(jobs):raise ValueError('Invalid job list')
    done=0;skipped=0
    for job in jobs:
        if not isinstance(job,str) or len(job)!=64 or any(x not in '0123456789abcdef' for x in job):raise ValueError('Invalid job key')
        r=c.execute('SELECT * FROM paper_auto_jobs WHERE job=?',(job,)).fetchone()
        if not r or r['state'] not in ('dispatching','submitted','uncertain','done','cancelled','superseded'):raise ValueError('Job not dispatched')
        if r['state']=='done':done+=1;continue
        if r['state'] in ('cancelled','superseded'):skipped+=1;continue
        n=c.execute('SELECT status FROM notes WHERE id=?',(r['note_id'],)).fetchone()
        if not n or n['status']!='saved':state='cancelled'
        else:
            req=review_agent.request_from(c,r['note_id'],True)
            state='done' if req['anchor_sha256']==r['fingerprint'] else 'superseded'
        c.execute("UPDATE paper_auto_jobs SET state=?,updated=?,error='' WHERE job=?",(state,time.time(),job));event(c)
        if state=='done':done+=1
        else:skipped+=1
    return {'completed':done,'skipped_changed_or_deleted':skipped}
def tick(runner=None,available=True,now=None):
    # runner is injected ONLY by isolated tests; production invokes the official executable.
    with connect() as c:
        c.execute('BEGIN IMMEDIATE');migrate(c);reconcile(c);b=binding(c)
        if not b:return None
        if time.time()-b['heartbeat']>2 or b['runtime']!=('ready' if available else 'agentapi_unavailable'):
            c.execute('UPDATE paper_auto_binding SET heartbeat=?,runtime=? WHERE singleton=1',(time.time(),'ready' if available else 'agentapi_unavailable'))
        if not available:return None
        rows=select_jobs(c,now)
        if not rows:return None
        # All batch state transitions are durable before the one official dispatch.
        dispatch_id=str(uuid.uuid4())
        for r in rows:
            n=c.execute("UPDATE paper_auto_jobs SET state='dispatching',updated=?,attempts=attempts+1,dispatch_id=?,force_send=0 WHERE job=? AND state='queued'",(time.time(),dispatch_id,r['job']))
            if n.rowcount!=1:raise RuntimeError('Queue changed during reservation')
        event(c)
    code=None
    try:
        if runner is None:
            p=subprocess.run(['agentapi','send-message',rows[0]['conversation'],compose(rows)],stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=30,check=False)
            code=p.returncode
        else:code=runner(rows[0]['conversation'],compose(rows))
        end='submitted' if code==0 else 'uncertain';err='' if code==0 else '官方发送未确认；需要核实后重试'
    except FileNotFoundError:end='failed';err='官方 agentapi 未就绪'
    except (OSError,subprocess.TimeoutExpired):end='uncertain';err='发送结果不确定，请核实后重试'
    with connect() as c:
        c.execute('BEGIN IMMEDIATE')
        for r in rows:c.execute("UPDATE paper_auto_jobs SET state=?,updated=?,error=? WHERE job=? AND state='dispatching'",(end,time.time(),err,r['job']))
        # Only confirmed agentapi acceptance resets the user's 3-minute
        # automatic timer. Failure or uncertainty never masquerades as success.
        if end=='submitted':reset_periodic_scan(c,time.time() if now is None else now)
        event(c)
    return end
def run(confirm):
    if confirm!=MODE:raise SystemExit('Review-only mode not confirmed.')
    # Antigravity injects this documented sidecar variable and agentapi PATH.
    if not os.environ.get('ANTIGRAVITY_EXECUTABLE_DATA_DIR'):raise SystemExit('Run only inside official Antigravity Sidecar.')
    lockpath=ROOT/'data/paper_auto_review.lock'
    with open(lockpath,'a',encoding='utf-8') as f:
        try:fcntl.flock(f,fcntl.LOCK_EX|fcntl.LOCK_NB)
        except BlockingIOError:return
        with connect() as c:
            migrate(c)
            n=c.execute("UPDATE paper_auto_jobs SET state='uncertain',updated=?,error='意外中断；发送结果未确认' WHERE state='dispatching'",(time.time(),))
            if n.rowcount:event(c)
        print('PaperReader official Sidecar ready; no prompt body or credentials logged.',flush=True)
        while True:
            try:tick(available=bool(shutil.which('agentapi')))
            except (ValueError,sqlite3.Error,OSError):pass
            time.sleep(.8)
def main():
    os.umask(0o077);a=argparse.ArgumentParser();sub=a.add_subparsers(dest='cmd',required=True)
    b=sub.add_parser('bind');b.add_argument('--conversation-id',required=True)
    l=sub.add_parser('link');l.add_argument('--conversation-id',required=True);l.add_argument('--document-id',required=True)
    r=sub.add_parser('run');r.add_argument('--confirm',required=True);r.add_argument('--routes-schema',choices=['1'],default='1')
    sub.add_parser('status')
    k=sub.add_parser('ack');k.add_argument('--jobs',nargs='+',required=True)
    x=a.parse_args()
    if x.cmd=='run':return run(x.confirm)
    with connect() as c:
        migrate(c)
        if x.cmd=='bind':print(bind(c,x.conversation_id))
        elif x.cmd=='link':print(link_document(c,x.document_id,x.conversation_id))
        elif x.cmd=='ack':print(json.dumps(ack(c,x.jobs),ensure_ascii=False))
        else:print(json.dumps(status(c),ensure_ascii=False))
if __name__=='__main__':
    try:main()
    except (ValueError,sqlite3.Error,OSError) as e:print('PaperReader auto review stopped: '+str(e),file=sys.stderr);sys.exit(1)
