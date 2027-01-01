"""Explicit owner-picked local PDF/Markdown import. No arbitrary filesystem or network reads."""
import hashlib,json,os,re,shutil,subprocess,tempfile,threading
from pathlib import Path
import paper_schema
from markdown_projection import markdown_reading
ROOT=Path(__file__).resolve().parent
PDF_LIMIT=25*1024*1024
MD_LIMIT=2*1024*1024
LOCK=threading.Lock()
def safe_name(filename):
    if not isinstance(filename,str) or not 1<=len(filename)<=180 or filename in ('.','..') or any(c in filename for c in ('/','\\','\0','\r','\n')):raise ValueError('Invalid selected file name')
    ext=Path(filename).suffix.lower()
    if ext not in ('.pdf','.md','.markdown'):raise ValueError('Only PDF or UTF-8 Markdown')
    return filename,ext
def language(text):
    han=len(re.findall(r'[\u4e00-\u9fff]',text));lat=len(re.findall(r'[A-Za-z]',text))
    return 'zh' if han>30 and han*4>lat else 'en'
def pdf_blocks(path,h,filename):
    info=subprocess.run(['pdfinfo',str(path)],capture_output=True,text=True,check=True,timeout=15).stdout
    m=re.search(r'(?m)^Pages:\s*(\d+)',info)
    if not m or not 1<=int(m.group(1))<=400:raise ValueError('PDF must contain 1–400 pages')
    n=int(m.group(1))
    # Poppler reading-order output, not physical-layout columns with excessive spaces.
    x=subprocess.run(['pdftotext','-enc','UTF-8',str(path),'-'],capture_output=True,check=True,timeout=50).stdout
    if len(x)>8*1024*1024:raise ValueError('Extracted text too large')
    raw=x.decode('utf8');lang=language(raw)
    chunks=raw.split('\f');paras=[]
    for page in range(1,n+1):
        p=chunks[page-1] if page<=len(chunks) else ''
        blocks=[b for b in re.split(r'\n\s*\n',p) if b.strip()]
        if not blocks:
            # Scanned/empty page: honest page-only anchor, not invented OCR.
            blocks=['本页没有可提取文字；请打开原版页面查看扫描图像。' if lang=='zh' else 'No extractable text on this page; open the original page image.']
        for j,b in enumerate(blocks):
            lines=[v.strip() for v in b.splitlines() if v.strip()]
            text=('' if lang=='zh' else ' ').join(lines)
            if not text:continue
            paras.append({'id':f'p{page}-{j}','section':f'原版第 {page} 页','page':page,'pages':{lang:page},lang:text,'source':{lang:{'kind':'pdf_extract','file':filename,'file_sha256':h,'page':page}}})
    if not paras:raise ValueError('No readable PDF pages')
    return lang,paras,n
def md_blocks(path,h,filename):
    raw=path.read_text(encoding='utf8');lines=raw.splitlines();lang=language(raw);paras=[];section='正文';pending=[]
    def flush():
        nonlocal pending
        if not pending:return
        a,b=pending[0],pending[-1];span='\n'.join(lines[a:b+1]);text=markdown_reading(span)
        if text:paras.append({'id':f'md-{a+1}','section':section,lang:text,'source':{lang:{'kind':'markdown_span','file':filename,'file_sha256':h,'line_start':a+1,'line_end':b+1,'span_sha256':hashlib.sha256(span.encode()).hexdigest(),'rendering':'markdown_reading'}}})
        pending=[]
    math=False
    for i,line in enumerate(lines):
        v=line.strip()
        if v=='$$':math=not math;pending.append(i);continue
        if not math and re.match(r'^#{1,6}\s+',v):
            flush();section=re.sub(r'^#{1,6}\s+','',v);continue
        if not math and not v:flush();continue
        pending.append(i)
    flush()
    if not paras:raise ValueError('Selected Markdown has no readable text')
    return lang,paras
def import_selected(filename,data,base=None,server_module=None):
    if server_module is None:import server as server_module
    base=(base or ROOT).resolve();filename,ext=safe_name(filename)
    maxsize=PDF_LIMIT if ext=='.pdf' else MD_LIMIT
    if not 0<len(data)<=maxsize:raise ValueError('File exceeds 25 MiB PDF / 2 MiB Markdown limit')
    if shutil.disk_usage(base).free<maxsize+256*1024*1024:raise ValueError('Not enough safe free disk space')
    h=hashlib.sha256(data).hexdigest();rev='reference-'+h[:24];did='reference-'+h[:24]
    with LOCK:
        if server_module.doc_for(rev):return {'revision':rev,'document_id':did,'duplicate':True}
        work=base/'data/import_staging';work.mkdir(parents=True,mode=0o700,exist_ok=True);work.chmod(0o700)
        with tempfile.TemporaryDirectory(prefix='selected-',dir=work) as td:
            temp=Path(td);source=temp/('selected.pdf' if ext=='.pdf' else 'selected.md');source.write_bytes(data);source.chmod(0o600)
            if ext=='.pdf':
                if not data.startswith(b'%PDF-'):raise ValueError('Selected file is not a PDF')
                lang,paras,n=pdf_blocks(source,h,filename);pdfs={lang:{'count':n,'sha256':h}}
                note='PDF 阅读文本为提取视图；扫描页、公式和复杂表格请核对原版。'
                kind='user-pdf-import'
            else:
                if b'\0' in data:raise ValueError('Markdown must be valid UTF-8 text')
                lang,paras=md_blocks(source,h,filename);pdfs={}
                note='按所选原文读取；外部图片链接不会自动获取。'
                kind='user-markdown-import'
            doc={'mode':'reference','revision':rev,'document_id':did,'document_title':filename,'document_format':'pdf' if ext=='.pdf' else 'markdown','title':filename,'subtitle':note,'languages':[lang],'paragraphs':paras,'source_kind':kind,'source_sha256':h,'source_files':{filename:h},'pdfs':pdfs,'private_approved':True,'stage_only':False,'imported_local':True}
            paper_schema.normalize(doc)
            assets=base/'data/approved_documents'/rev;assets.mkdir(parents=True,mode=0o700,exist_ok=False);assets.chmod(0o700)
            try:
                target=assets/((lang+'.pdf') if ext=='.pdf' else 'source.md')
                shutil.copyfile(source,target);target.chmod(0o600)
                if hashlib.sha256(target.read_bytes()).hexdigest()!=h:raise ValueError('Copied file digest mismatch')
                server_module.publish(doc,private_approved=True)
            except Exception:
                shutil.rmtree(assets)
                raise
    return {'revision':rev,'document_id':did,'paragraphs':len(paras),'duplicate':False,'language':lang}
