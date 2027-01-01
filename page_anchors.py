"""Immutable whole-page anchors attached to one existing note ID."""
import json
import paper_schema

def document_id(doc):
    return paper_schema.file_identity(doc)[0]

def page_for(doc,p,lang):
    return p.get('page') if doc.get('mode')=='sample' else p.get('pages',{}).get(lang)

def language_blocks(doc,lang):
    return [p for p in doc['paragraphs'] if isinstance(p.get(lang),str) and p[lang]]

def validate(doc,scope,lang,page,ids,expected_document):
    if scope not in ('page','viewport') or lang not in ('zh','en'):
        raise ValueError('Invalid page anchor scope')
    did=document_id(doc)
    if expected_document!=did:raise ValueError('Page anchor document does not match the immutable revision')
    if not isinstance(ids,list) or not ids or len(ids)>2000 or any(not isinstance(i,str) for i in ids) or len(set(ids))!=len(ids):
        raise ValueError('Invalid page anchor blocks')
    blocks=language_blocks(doc,lang)
    if scope=='page':
        if type(page)!=int or page<1:raise ValueError('Unknown physical page')
        actual=[p for p in blocks if page_for(doc,p,lang)==page]
        if ids!=[p['id'] for p in actual]:raise ValueError('Page blocks do not match the saved revision')
    else:
        if page is not None:raise ValueError('Unverified page has no physical page number')
        all_ids=[p['id'] for p in blocks]
        try:i=all_ids.index(ids[0])
        except ValueError:raise ValueError('Unknown visible range')
        actual=blocks[i:i+len(ids)]
        if ids!=[p['id'] for p in actual]:raise ValueError('Invalid visible reading range')
    return actual

def stored(c,ident):
    if not c.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='note_scopes'").fetchone():return None
    r=c.execute("SELECT scope,document_id,block_ids FROM note_scopes WHERE note_id=?",(ident,)).fetchone()
    return {'scope':r['scope'],'document_id':r['document_id'],'block_ids':json.loads(r['block_ids'])} if r else None
