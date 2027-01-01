"""PaperReader v1 canonical, local, immutable semantic-document exchange format."""
import hashlib,json,re
from pathlib import Path
SCHEMA='paperreader.document.v1'
LANGS={'zh','en'}
ID=re.compile(r'[A-Za-z0-9._-]{1,100}\Z')
SHA=re.compile(r'[0-9a-f]{64}\Z')
MATH=re.compile(r'(?<!\\)\$\$([\s\S]+?)\$\$|(?<!\\)\$([^$\n]+?)\$|\\\(([\s\S]+?)\\\)|\\\[([\s\S]+?)\\\]')
CIT=re.compile(r'\[(?:\d+(?:\s*[-–,]\s*\d+)*|[A-Za-z][A-Za-z0-9_.:-]+(?:\s*,\s*[A-Za-z][A-Za-z0-9_.:-]+)*)\]')
def checked_id(x):
    if not isinstance(x,str) or not ID.fullmatch(x):raise ValueError('Invalid document or block identity')
    return x
def span_runs(text,known_keys=(),equation_labels=(),equation_numbers=()):
    # Offsets are Unicode code-point indexes, not rendered HTML/UTF-16 offsets.
    found=[]
    for m in MATH.finditer(text):
        g=next(i for i in range(1,5) if m.group(i) is not None)
        found.append((m.start(),m.end(),{'kind':'math','latex':m.group(g),'display':g in (1,4)}))
    for m in re.finditer(r'\[([A-Za-z][A-Za-z0-9_.:-]+)\]',text):
        label=m.group(1)
        if label in equation_labels and not any(a<m.end() and m.start()<b for a,b,_ in found):
            found.append((m.start(),m.end(),{'kind':'equation_ref','label':label}))
    for m in re.finditer(r'(?:式|Eq\.|Equation)\s*[（(]\s*(\d+[a-zA-Z]?)\s*[）)]',text):
        number=m.group(1)
        if number in equation_numbers and not any(a<m.end() and m.start()<b for a,b,_ in found):
            found.append((m.start(),m.end(),{'kind':'equation_ref','number':number}))
    for m in CIT.finditer(text):
        if any(a<m.end() and m.start()<b for a,b,_ in found):continue
        raw=m.group()[1:-1]
        keys=[v.strip() for v in raw.split(',')]
        numeric=bool(re.fullmatch(r'[\d\s,–-]+',raw))
        if numeric or (keys and all(x in known_keys for x in keys)):
            found.append((m.start(),m.end(),{'kind':'citation','keys':keys,'resolved':not numeric}))
    out=[];i=0
    for a,b,r in sorted(found,key=lambda x:x[0]):
        if a<i:continue
        if i<a:out.append({'kind':'text','start':i,'end':a})
        out.append({**r,'start':a,'end':b});i=b
    if i<len(text):out.append({'kind':'text','start':i,'end':len(text)})
    return out
def table_rows(text):
    rows=[]
    for l in text.splitlines():
        if l.strip().startswith('|') and l.strip().endswith('|'):
            cells=[v.strip() for v in l.strip()[1:-1].split('|')]
            if not all(re.fullmatch(r'[-: ]+',x or ' ') for x in cells):rows.append(cells)
    return rows
def file_identity(d):
    rev=d['revision']
    if d.get('mode')=='sample':return 'sample-demo','示例论文','demo'
    title=d.get('document_title',d.get('title','未命名文稿'))
    return checked_id(d.get('document_id','doc-'+hashlib.sha256(rev.encode()).hexdigest()[:20])),title,d.get('document_format','markdown' if 'markdown' in d.get('source_kind','') else 'latex' if 'latex' in d.get('source_kind','') else 'pdf')
def equation_records(d):
    """Project actual display math, including shared bilingual equations, without duplicating source text."""
    rev=d['revision'];metadata=Path(__file__).resolve().parent/'data/equation_metadata'/(rev+'.json')
    overlay={}
    if metadata.is_file() and not metadata.is_symlink():
        v=json.loads(metadata.read_text())
        if v.get('revision')==rev and v.get('pdf_sha256')==d.get('pdfs',{}).get('en',{}).get('sha256') and SHA.fullmatch(v.get('pdf_sha256','')):
            overlay={(e['block_id'],e['language'],e['start'],e['end']):e for e in v['equations']}
    out={}
    for p in d['paragraphs']:
        for lang in LANGS:
            for run in span_runs(p.get(lang,'')):
                if run['kind']!='math' or not run.get('display'):continue
                record={'language':lang,'start':run['start'],'end':run['end'],'latex':run['latex']}
                tags=re.findall(r'\\tag\{([^{}]+)\}',run['latex'])
                labels=re.findall(r'\\label\{([^{}]+)\}',run['latex'])
                if len(tags)==1 and re.fullmatch(r'[0-9]+(?:[a-zA-Z])?',tags[0]):
                    record.update(number=tags[0],number_basis='explicit-tag')
                if len(labels)==1:record['label']=labels[0]
                e=overlay.get((p['id'],lang,run['start'],run['end']))
                if e and e['source_span_sha256']==p.get('source',{}).get(lang,{}).get('span_sha256'):
                    if record.get('number') and record['number']!=e['number']:raise ValueError('Equation tag differs from verified source')
                    record.update({k:e[k] for k in ('number','number_basis','label','pdf_page') if k in e});record['pdf_sha256']=v['pdf_sha256']
                out.setdefault(p['id'],[]).append(record)
    return out
def normalize(d):
    did,title,fmt=file_identity(d);rev=checked_id(d['revision'])
    langs=sorted(set(d.get('languages') or [l for p in d['paragraphs'] for l in LANGS if p.get(l)]))
    refs={}
    for p in d['paragraphs']:
        if p.get('section','').lower().startswith('references'):
            e=p.get('en') or p.get('zh') or ''
            m=re.search(r'\\bibitem\{([^}]+)\}',e)
            n=re.match(r'\s*(\d+)\.\s+',e)
            key=m.group(1) if m else (n.group(1) if n else p['id'])
            x={'block_id':p['id'],'text':e,'key_verified':bool(m)}
            if n:x['number']=int(n.group(1));x['number_basis']='explicit-number'
            elif m and p.get('source',{}).get('en',{}).get('file','').endswith('.bbl'):
                x['number']=1+sum(v.get('number_basis')=='compiled-bbl-order' for v in refs.values());x['number_basis']='compiled-bbl-order'
            candidates=re.findall(r'https://doi\.org/10\.\d{4,9}/[^\s{}<>]+',e)
            if not candidates:
                candidates=['https://doi.org/'+v for v in re.findall(r'(?<![A-Za-z0-9])10\.\d{4,9}/[^\s{}<>]+',e)]
            if candidates:x['url']=candidates[0].rstrip('.,;)]')
            refs[key]=x
    # Optional immutable citation catalog from the actual local bibliography. It carries
    # its own source digest and was matched by key/title, never model-generated.
    metadata=Path(__file__).resolve().parent/'data/reference_metadata'/(rev+'.json')
    if metadata.is_file() and not metadata.is_symlink():
        v=json.loads(metadata.read_text())
        if v.get('revision')==rev and SHA.fullmatch(v.get('bib_sha256','')):
            for key,fields in v.get('refs',{}).items():
                if key in refs and fields.get('verified_by') in ('exact compiled citation key','explicit reference number and exact normalized BibTeX title'):
                    refs[key].update({k:x for k,x in fields.items() if k in ('title','author','year','journal','booktitle','institution','doi','url','bibkey','verified_by') and isinstance(x,str)})
                    refs[key]['bibliography_sha256']=v['bib_sha256']
    known={k for k,v in refs.items() if v['key_verified']}
    equations=equation_records(d)
    equation_labels={e['label'] for es in equations.values() for e in es if e.get('label') and e.get('number')}
    equation_numbers={e['number'] for es in equations.values() for e in es if e.get('number')}
    blocks=[];sources={};last=None;warnings=[]
    fidelity='source-verified' if d.get('source_kind','').endswith('review-manifest') or d.get('source_kind')=='user-markdown-import' else ('pdf-extracted' if 'pdf' in d.get('source_kind','') else 'imported-text')
    if fidelity=='pdf-extracted':warnings.append('PDF text is an extraction; reading order, formulas and table layout require original-PDF verification. No exact editable LaTeX source is implied.')
    for p in d['paragraphs']:
        sec=p['section']
        if sec!=last:
            blocks.append({'id':'heading-'+hashlib.sha256((p['id']+sec).encode()).hexdigest()[:20],'type':'heading','level':3 if re.match(r'^\d+\.\d+',sec) else 2,'section':sec,'text':{'en':sec},'runs':{'en':[{'kind':'text','start':0,'end':len(sec)}]}})
            last=sec
        text={l:p[l] for l in langs if l in p}
        rows=table_rows(text.get('en','')) or table_rows(text.get('zh',''))
        typ='figure' if p.get('figure_ids') else ('reference' if sec.lower().startswith('references') else ('table' if rows else ('formula' if any(x.strip().startswith('$$') and x.strip().endswith('$$') for x in text.values()) else ('table_caption' if any(re.match(r'^(Table\s+\d|表\s*\d)',x) for x in text.values()) else 'paragraph'))))
        b={'id':checked_id(p['id']),'type':typ,'section':sec,'text':text,'runs':{l:span_runs(v,known,equation_labels,equation_numbers) for l,v in text.items()},'source':p.get('source',{}),'page_anchors':p.get('pages',{})}
        if p['id'] in equations:b['equations']=equations[p['id']]
        if d.get('mode')=='sample' and p.get('page'):b['page_anchors']={l:p['page'] for l in text}
        if p.get('figure_ids'):b['assets']=p['figure_ids'];b['caption']={l:{'block_id':p['id'],'start':0,'end':len(v)} for l,v in text.items()}
        if rows:
            b['table']={'rows':rows,'row_source_language':'en' if table_rows(text.get('en','')) else 'zh','note_block_id':p['id']}
            if len({len(r) for r in rows})>1:warnings.append('Irregular source table at '+p['id']+'; preserve rows and consult original.')
        for l,source in b['source'].items():
            f=source.get('file');h=source.get('file_sha256')
            if f and h:sources[f]={'file':f,'sha256':h,'kind':source.get('kind')}
        blocks.append(b)
    result={'schema':SCHEMA,'document':{'id':did,'title':title,'format':fmt},'revision':{'id':rev,'title':d['title'],'fidelity':fidelity},'languages':langs,'blocks':blocks,'sources':sources,'assets':d.get('figures',{}),'originals':d.get('pdfs',{}),'references':refs,'validation':{'warnings':warnings,'source_hashes_validated_at_import':fidelity=='source-verified'}}
    validate(result);return result
def validate(d):
    if d.get('schema')!=SCHEMA:raise ValueError('Unsupported PaperReader schema')
    checked_id(d['document']['id']);checked_id(d['revision']['id'])
    if not isinstance(d['document']['title'],str) or not d['document']['title']:raise ValueError('Missing title')
    langs=d['languages']
    if not langs or not set(langs)<=LANGS:raise ValueError('Invalid languages')
    ids=set()
    for b in d['blocks']:
        i=checked_id(b['id'])
        if i in ids:raise ValueError('Duplicate block id')
        ids.add(i)
        if b['type'] not in ('heading','paragraph','formula','figure','table','table_caption','reference'):raise ValueError('Invalid block type')
        if not b['text']:raise ValueError('Missing text')
        for l,v in b['text'].items():
            if l not in LANGS or not isinstance(v,str) or not v:raise ValueError('Invalid block language/text')
            pos=0
            for r in b['runs'].get(l,[]):
                if r['start']!=pos or not pos<r['end']<=len(v) or r['kind'] not in ('text','math','citation','equation_ref'):raise ValueError('Broken source offsets')
                if r['kind']=='math' and (not isinstance(r.get('latex'),str) or len(r['latex'])>20000):raise ValueError('Invalid math')
                if r['kind']=='equation_ref' and not (isinstance(r.get('label'),str) or isinstance(r.get('number'),str)):raise ValueError('Invalid equation reference')
                pos=r['end']
            if pos!=len(v):raise ValueError('Runs do not cover immutable source text')
        for e in b.get('equations',[]):
            l=e.get('language');matches=[r for r in b['runs'].get(l,[]) if r['kind']=='math' and r.get('display') and r['start']==e.get('start') and r['end']==e.get('end') and r['latex']==e.get('latex')]
            if len(matches)!=1:raise ValueError('Equation must point to exact display math source')
            if 'number' in e and (not re.fullmatch(r'[0-9]+(?:[a-zA-Z])?',e['number']) or e.get('number_basis') not in ('explicit-tag','verified-compiled-pdf')):raise ValueError('Invalid equation number/provenance')
            if e.get('number_basis')=='explicit-tag' and r'\tag{'+e['number']+'}' not in e['latex']:raise ValueError('Number differs from source tag')
            if 'pdf_page' in e and (type(e['pdf_page'])!=int or e['pdf_page']<1 or not SHA.fullmatch(e.get('pdf_sha256',''))):raise ValueError('Invalid equation PDF page or digest')
            if 'label' in e and not re.fullmatch(r'[A-Za-z][A-Za-z0-9_.:-]+',e['label']):raise ValueError('Invalid equation label')
        if any(k not in d['assets'] for k in b.get('assets',[])):raise ValueError('Missing referenced asset')
        for l,x in b.get('source',{}).items():
            if l not in LANGS:raise ValueError('Bad source language')
            h=x.get('file_sha256')
            if h and not SHA.fullmatch(h):raise ValueError('Bad source digest')
            if x.get('kind') in ('latex_span','markdown_span'):
                if not (type(x.get('line_start'))==type(x.get('line_end'))==int and 1<=x['line_start']<=x['line_end'] and SHA.fullmatch(x.get('span_sha256',''))):raise ValueError('Invalid source span')
        if any(type(v)!=int or v<1 for v in b.get('page_anchors',{}).values()):raise ValueError('Invalid page anchor')
    for a,v in d['assets'].items():
        if not ID.fullmatch(a) or not SHA.fullmatch(v.get('sha256','')):raise ValueError('Invalid asset digest')
    if any(v['block_id'] not in ids for v in d.get('references',{}).values()):raise ValueError('Unresolved reference block')
    return True
def paragraphs_from_schema(d):
    validate(d);out=[]
    for b in d['blocks']:
        if b['type']=='heading':continue
        p={'id':b['id'],'section':b['section'],**b['text'],'source':b.get('source',{}),'pages':b.get('page_anchors',{})}
        if b.get('assets'):p['figure_ids']=b['assets']
        if b.get('equations'):p['equations']=b['equations']
        out.append(p)
    return out
