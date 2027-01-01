"""Immutable text selection spanning visible source headings and text blocks."""
import hashlib,json
import paper_schema

def units(doc,reading_lang):
    if reading_lang not in ('zh','en'):raise ValueError('Invalid reading language')
    out=[];last=''
    for p in doc['paragraphs']:
        lang=reading_lang if isinstance(p.get(reading_lang),str) and p[reading_lang] else ('zh' if p.get('zh') else 'en')
        if p['section']!=last:
            last=p['section'];unit='heading-'+hashlib.sha256((p['id']+last).encode()).hexdigest()[:20]
            out.append(dict(unit=unit,paragraph=p['id'],kind='heading',lang=lang,text=last,source=None))
        out.append(dict(unit=p['id'],paragraph=p['id'],kind='paragraph',lang=lang,text=p[lang],source=p.get('source',{}).get(lang)))
    return out

def validate(doc,reading_lang,parts,did):
    if did!=paper_schema.file_identity(doc)[0]:raise ValueError('Selection document differs from saved revision')
    if not isinstance(parts,list) or not 1<=len(parts)<=250:raise ValueError('Invalid text selection')
    all=units(doc,reading_lang)
    first=parts[0]
    if not isinstance(first,dict):raise ValueError('Invalid selection part')
    try:start=next(i for i,x in enumerate(all) if x['unit']==first.get('unit'))
    except StopIteration:raise ValueError('Unknown selection unit')
    actual=all[start:start+len(parts)]
    if len(actual)!=len(parts):raise ValueError('Selection extends beyond revision')
    result=[]
    for i,(p,u) in enumerate(zip(parts,actual)):
        if not isinstance(p,dict) or any(p.get(k)!=u[k] for k in ('unit','paragraph','kind','lang')):raise ValueError('Selection units must be contiguous')
        a,b=p.get('start'),p.get('end')
        if type(a)!=int or type(b)!=int or not 0<=a<b<=len(u['text']):raise ValueError('Invalid selection offsets')
        if (i>0 and a!=0) or (i<len(parts)-1 and b!=len(u['text'])):raise ValueError('Selection has a gap')
        result.append({**{k:u[k] for k in ('unit','paragraph','kind','lang','source')},'start':a,'end':b,'quote':u['text'][a:b]})
    return result

def stored(c,ident):
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='note_selections'").fetchone():return None
    row=c.execute('SELECT document_id,reading_lang,parts,preview FROM note_selections WHERE note_id=?',(ident,)).fetchone()
    if not row:return None
    return dict(scope='selection',document_id=row['document_id'],selection_lang=row['reading_lang'],selection_parts=json.loads(row['parts']),selection_preview=row['preview'])
