'use strict';
const READER_CLIENT_BUILD='manuscript-title-math-v1';
const $=id=>document.getElementById(id);
const S={state:null,lang:localStorage.getItem('pr-lang')||'zh',size:Number(localStorage.getItem('pr-size')||21),line:Number(localStorage.getItem('pr-line')||1.85),theme:localStorage.getItem('pr-theme')||'paper',align:localStorage.getItem('pr-align')==='start'?'start':'justify',current:null,selection:null,anchor:null,drawer:null,kind:'note',filter:'all',event:null,observer:null,revision:null};
function elem(tag,cls,text){const e=document.createElement(tag);if(cls)e.className=cls;if(text!==undefined)e.textContent=text;return e;}
class ReaderHttpError extends Error{constructor(status,message){super(message);this.status=status}}
async function request(url,options={},timeout=7000){
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),timeout);
 try{
  const r=await fetch(url,{...options,headers:{...(options.headers||{}),'X-PaperReader-Build':READER_CLIENT_BUILD},cache:'no-store',signal:ctrl.signal});
  let b;try{b=await r.json()}catch(e){throw new ReaderHttpError(r.status,'阅读器响应异常')}
  if(!r.ok)throw new ReaderHttpError(r.status,b.error||String(r.status));
  return b;
 }finally{clearTimeout(timer)}
}
async function get(url,timeout){return request(url,{},timeout)}
async function post(url,data){return request(url,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(data)})}
let connectionOnline=false,autoSaveTimer=null,syncFailures=0,syncFailureStart=0,transportLossTimer=null,authRequired=false;
function setConnection(on){
 const changed=connectionOnline!==on;connectionOnline=on;
 if(on){authRequired=false;syncFailures=0;syncFailureStart=0;clearTimeout(transportLossTimer);transportLossTimer=null;}
 $('connection').classList.toggle('online',on);$('connection').lastChild.textContent=on?' 在线':S.cached?' 离线 · 阅读缓存':' 正在重连';
 $('connection').title=on?'阅读器连接正常':'暂时离线 · 点击立即检查连接';
 if(changed&&S.state&&!$('main').hidden)scheduleFallback(on?8000:1300);
 if(on&&S.state&&!$('main').hidden){queuePendingRetry();if(changed){schedulePreload();refreshFigureImages();scheduleFigurePrefetch()}}
}
function applyPrefs(){
 document.documentElement.style.setProperty('--reader-size',S.size+'px');document.documentElement.style.setProperty('--reader-line',S.line);
 document.body.dataset.theme=S.theme;document.body.dataset.align=S.align;$('align-justify').classList.toggle('selected',S.align==='justify');$('align-start').classList.toggle('selected',S.align==='start');$('font-size').value=S.size;$('size-label').textContent=S.size+'px';$('line-height').value=S.line;$('line-label').textContent=Number(S.line).toFixed(1);
 $('lang-zh').classList.toggle('selected',S.lang==='zh');$('lang-en').classList.toggle('selected',S.lang==='en');
 $('lang-label').textContent=S.lang==='zh'?'中文':'EN';
 document.querySelectorAll('[data-theme]').forEach(e=>{if(e.tagName==='BUTTON')e.classList.toggle('selected',e.dataset.theme===S.theme)});
 for(const k of ['lang','size','line','theme','align'])localStorage.setItem('pr-'+k,S[k]);
 if(S.revision)localStorage.setItem('pr-revision-lang-'+S.revision,S.lang);
 requestAnimationFrame(()=>fitVisibleEquations());
}
function getPara(id){return S.state?.doc.paragraphs.find(x=>x.id===id)}
function paraLang(p){return p&&typeof p[S.lang]==='string'?S.lang:(p&&p.zh?'zh':'en')}
function pageFor(p,lang=paraLang(p)){return S.state?.doc?.mode!=='sample'?(p?.pages?.[lang]??null):(p?.page??null)}
function pageLabel(p,lang=paraLang(p)){const v=pageFor(p,lang);return v?'p.'+v:'页码未定'}
let rememberTimer=null;
function remember(){
 clearTimeout(rememberTimer);rememberTimer=null;
 if(!S.current||!S.revision)return;
 try{
  const el=document.getElementById('para-'+S.current),top=document.querySelector('.topbar')?.getBoundingClientRect().height||0;
  const r=el?.getBoundingClientRect(),offset=r?top-r.top:0,ratio=r?.height?offset/r.height:0;
  localStorage.setItem('pr-position-'+S.revision+'-'+S.lang,JSON.stringify({id:S.current,offset,ratio,size:S.size,line:S.line,align:S.align,width:innerWidth}));
  localStorage.setItem('pr-last-revision',S.revision);
  if(S.state?.current_document_id)localStorage.setItem('pr-file-last-'+S.state.current_document_id,S.revision);
 }catch(e){}
}
function scheduleRemember(){clearTimeout(rememberTimer);rememberTimer=setTimeout(remember,120)}
function restorePosition(id,saved){
 const el=document.getElementById('para-'+id);if(!el)return;
 if(!saved||!Number.isFinite(saved.offset)){locate(id);return}
 const r=el.getBoundingClientRect(),h=document.querySelector('.topbar')?.getBoundingClientRect().height||0;
 const same=saved.size===S.size&&saved.line===S.line&&(saved.align||'justify')===S.align&&saved.width===innerWidth;
 const offset=same?saved.offset:(Number.isFinite(saved.ratio)?saved.ratio*r.height:0);
 window.scrollTo({top:Math.max(0,window.scrollY+r.top+offset-h),behavior:'auto'});
 updatePosition(id);
}
function updatePosition(id){
 if(id===S.current){scheduleRemember();return;}
 S.current=id;
 document.querySelectorAll('.para.current').forEach(e=>e.classList.remove('current'));
 const el=document.getElementById('para-'+id);if(el)el.classList.add('current');
 const p=getPara(id);const n=S.state.doc.paragraphs.findIndex(x=>x.id===id);
 if(p){$('position').textContent=pageLabel(p)+' · '+(n+1)+' / '+S.state.doc.paragraphs.length;$('progress').style.width=((n+1)/S.state.doc.paragraphs.length*100)+'%';}
 remember();
}
function locate(id,behavior='auto'){
 const e=document.getElementById('para-'+id);if(!e)return;
 e.scrollIntoView({behavior,block:'start'});updatePosition(id);
}
let scrolling=false;
function readPosition(){
 if(scrolling)return;scrolling=true;requestAnimationFrame(()=>{
   scrolling=false;if(!S.state||(S.drawer&&S.drawer!=='comment'))return;
   const ps=[...document.querySelectorAll('.para')];if(!ps.length)return;
   const y=window.innerHeight*.33;
   const found=ps.find(e=>{const r=e.getBoundingClientRect();return r.top<=y&&r.bottom>y})||ps.reduce((a,b)=>Math.abs(a.getBoundingClientRect().top-y)<Math.abs(b.getBoundingClientRect().top-y)?a:b);
   updatePosition(found.dataset.id);
 });
}
function currentFile(){return S.state?.documents?.find(f=>f.id===S.state.current_document_id)}
function fileRev(f){const last=localStorage.getItem('pr-file-last-'+f.id);return f.revisions.includes(last)?last:f.current_revision}
async function openFile(f){remember();if(S.drawer!=='comment')closeDrawer();await loadRevision(fileRev(f))}
let fileDrag=null,fileOrderBusy=false,fileClickBlockUntil=0,filesRerenderPending=false;
function renderFiles(){
 if(fileDrag?.active){filesRerenderPending=true;return}
 const files=S.state.documents||[];$('files-count').textContent=files.length?' '+files.length:'';
 const tabs=$('file-tabs');tabs.replaceChildren();
 for(const f of files.filter(f=>!f.demo||f.id===S.state.current_document_id)){
  const b=titleElem('button','file-tab'+(f.id===S.state.current_document_id?' active':''),f.title);b.title=f.title;b.dataset.documentId=f.id;b.onclick=()=>openFile(f).catch(handleSyncError);tabs.append(b);
 }
 const list=$('files-list');list.replaceChildren();
 for(const f of files){
  const b=elem('button','file-row'+(f.id===S.state.current_document_id?' active':''));b.dataset.documentId=f.id;
  const text=elem('span','');const count=visibleNotes().filter(n=>f.revisions.includes(n.rev)&&n.status!=='deleted').length;const details=[f.pages?f.pages+' 页':'',f.revisions.length>1?f.revisions.length+' 个版本':'',count?count+' 条批注':''].filter(Boolean).join(' · ');text.append(titleElem('span','file-title',f.title));if(details)text.append(elem('span','file-detail',details));
  const grip=elem('span','file-grip','☷');grip.setAttribute('aria-hidden','true');b.append(elem('span','file-kind',f.format.toUpperCase()),text,grip);b.setAttribute('aria-label',f.title+'，点击打开，长按可调整顺序');b.onclick=e=>{if(Date.now()<fileClickBlockUntil||fileDrag?.active){e.preventDefault();e.stopPropagation();return}openFile(f).catch(handleSyncError)};list.append(b);
 }
}
// Long-press sort: a vertical slide before the timer remains ordinary scrolling.
const fileList=$('files-list'),fileScroller=$('drawer-files');
function maySort(){return S.drawer==='files'&&!fileOrderBusy&&!$('library-search').value.trim()&&$('library-results').hidden}
function startFilePress(row,x,y,source,pointer){
 if(!row||fileDrag||!maySort())return;
 const d={row,x,y,lastY:y,source,pointer,active:false,order:Array.from(fileList.children,r=>r.dataset.documentId)};fileDrag=d;
 d.timer=setTimeout(()=>activateFileDrag(d),360);
}
function activateFileDrag(d){
 if(fileDrag!==d||!maySort()||!d.row.isConnected){cancelFileDrag();return}
 d.active=true;const r=d.row.getBoundingClientRect();d.grabOffset=d.lastY-r.top;
 d.ghost=d.row.cloneNode(true);d.ghost.className=d.row.className+' file-drag-ghost';d.ghost.setAttribute('aria-hidden','true');d.ghost.style.width=r.width+'px';d.ghost.style.left=r.left+'px';d.ghost.style.top=r.top+'px';document.body.append(d.ghost);
 d.row.classList.add('file-sort-placeholder');fileList.classList.add('sorting');document.body.classList.add('file-sorting');
 try{navigator.vibrate?.(12)}catch(e){}
 d.frame=requestAnimationFrame(()=>fileAutoscroll(d));
 if(d.source==='pointer'){try{d.row.setPointerCapture(d.pointer)}catch(e){}}
}
function reorderAt(d,y){
 const siblings=Array.from(fileList.children).filter(r=>r!==d.row);
 const next=siblings.find(r=>{const b=r.getBoundingClientRect();return y<b.top+b.height/2});
 if(next){if(d.row.nextElementSibling!==next)fileList.insertBefore(d.row,next)}
 else if(fileList.lastElementChild!==d.row)fileList.append(d.row);
}
function moveFilePress(x,y,event){
 const d=fileDrag;if(!d)return;
 d.lastY=y;
 if(!d.active){if(Math.hypot(x-d.x,y-d.y)>10)cancelFileDrag();return}
 if(event?.cancelable)event.preventDefault();
 d.ghost.style.top=(y-d.grabOffset)+'px';reorderAt(d,y);
}
function fileAutoscroll(d){
 if(fileDrag!==d||!d.active)return;
 const r=fileScroller.getBoundingClientRect(),edge=42;
 let v=0;if(d.lastY<r.top+edge)v=-Math.min(14,(r.top+edge-d.lastY)*.25);else if(d.lastY>r.bottom-edge)v=Math.min(14,(d.lastY-r.bottom+edge)*.25);
 if(v){fileScroller.scrollTop+=v;reorderAt(d,d.lastY)}
 d.frame=requestAnimationFrame(()=>fileAutoscroll(d));
}
function clearFileDrag(d){
 clearTimeout(d.timer);cancelAnimationFrame(d.frame);d.ghost?.remove();d.row.classList.remove('file-sort-placeholder');fileList.classList.remove('sorting');document.body.classList.remove('file-sorting');
 if(d.active)fileClickBlockUntil=Date.now()+450;
 if(fileDrag===d)fileDrag=null;
}
function cancelFileDrag(){
 const d=fileDrag;if(!d)return;
 clearFileDrag(d);
 if(d.active||filesRerenderPending){filesRerenderPending=false;renderFiles()}
}
async function endFilePress(event){
 const d=fileDrag;if(!d)return;
 if(!d.active){clearFileDrag(d);return}
 if(event?.cancelable)event.preventDefault();
 const ids=Array.from(fileList.children,r=>r.dataset.documentId);
 clearFileDrag(d);filesRerenderPending=false;
 if(ids.join('|')===d.order.join('|')){renderFiles();return}
 fileOrderBusy=true;
 try{
  const r=await post('/api/library/order',{order:ids});if(!Array.isArray(r.documents))throw Error('Order not confirmed');
  S.state={...S.state,documents:r.documents};renderFiles();shortFeedback('顺序已保存');
 }catch(e){renderFiles();shortFeedback('排序未保存，请重试。')}
 finally{fileOrderBusy=false;refresh().catch(()=>{})}
}
fileList.addEventListener('touchstart',e=>{if(e.touches.length!==1)return;const t=e.touches[0];startFilePress(e.target.closest('.file-row'),t.clientX,t.clientY,'touch',t.identifier)},{passive:true});
fileList.addEventListener('touchmove',e=>{if(fileDrag?.source!=='touch')return;const t=Array.from(e.touches).find(t=>t.identifier===fileDrag.pointer);if(t)moveFilePress(t.clientX,t.clientY,e);else cancelFileDrag()},{passive:false});
fileList.addEventListener('touchend',e=>{if(fileDrag?.source==='touch')endFilePress(e)},{passive:false});
fileList.addEventListener('touchcancel',()=>{if(fileDrag?.source==='touch')cancelFileDrag()},{passive:true});
fileList.addEventListener('pointerdown',e=>{if(e.pointerType==='touch'||e.button!==0)return;startFilePress(e.target.closest('.file-row'),e.clientX,e.clientY,'pointer',e.pointerId)});
window.addEventListener('pointermove',e=>{if(fileDrag?.source==='pointer'&&fileDrag.pointer===e.pointerId)moveFilePress(e.clientX,e.clientY,e)},{passive:false});
window.addEventListener('pointerup',e=>{if(fileDrag?.source==='pointer'&&fileDrag.pointer===e.pointerId)endFilePress(e)});
window.addEventListener('pointercancel',e=>{if(fileDrag?.source==='pointer')cancelFileDrag()});
fileList.addEventListener('contextmenu',e=>{if(e.target.closest('.file-row'))e.preventDefault()});
// Keyboard fallback without adding extra buttons to the reader.
fileList.addEventListener('keydown',async e=>{
 const row=e.target.closest('.file-row');if(!row||!e.altKey||!['ArrowUp','ArrowDown'].includes(e.key)||!maySort())return;
 const other=e.key==='ArrowUp'?row.previousElementSibling:row.nextElementSibling;if(!other)return;e.preventDefault();
 if(e.key==='ArrowUp')fileList.insertBefore(row,other);else fileList.insertBefore(other,row);
 fileOrderBusy=true;try{const r=await post('/api/library/order',{order:Array.from(fileList.children,r=>r.dataset.documentId)});S.state={...S.state,documents:r.documents};shortFeedback('顺序已保存')}catch(e){shortFeedback('排序未保存，请重试。')}finally{fileOrderBusy=false;renderFiles();refresh().catch(()=>{})}
});
function semanticBlock(id){return S.state?.doc.semantic?.blocks?.find(b=>b.id===id)}
function noteMatchesLanguage(n,p){
 if(n.lang===paraLang(p))return true;
 return !!p&&!!semanticBlock(p.id)?.equations?.some(e=>e.language===n.lang&&e.start===n.start&&e.end===n.finish);
}
// The math expression is an atomic source range. KaTeX renders both visual
// glyphs and accessibility MathML; selecting either DOM representation would
// copy duplicate characters or lose the source. Paint the complete token when
// the user's underlying source selection overlaps it.
const markedFormulaNodes=new Set();
function selectedFormulaNodes(a){
 if(!a||a.revision!==S.revision)return [];
 const parts=a.scope==='selection'?a.selection_parts:[{paragraph:a.paragraph,lang:a.lang,start:a.start,end:a.end}];
 const out=new Set();
 for(const part of parts){
  const art=part.kind==='heading'?$('paragraphs').querySelector('[data-selection-unit="'+CSS.escape(part.unit)+'"]'):document.getElementById('para-'+part.paragraph);if(!art)continue;
  for(const token of art.querySelectorAll('.math-token,.formula-image')){
   const start=Number(token.dataset.sourceStart),end=Number(token.dataset.sourceEnd);
   if((part.kind==='heading'||token.dataset.sourceLang===part.lang)&&Number.isFinite(start)&&Number.isFinite(end)&&
      (token.classList.contains('formula-image')?part.start<=start&&part.end>=end:part.start<end&&part.end>start))out.add(token);
  }
 }
 return [...out];
}
function renderFormulaSelection(a){
 const next=new Set(selectedFormulaNodes(a));
 for(const node of markedFormulaNodes)if(!next.has(node)){node.classList.remove('formula-selected');markedFormulaNodes.delete(node)}
 for(const node of next)if(!markedFormulaNodes.has(node)){node.classList.add('formula-selected');markedFormulaNodes.add(node)}
}
function selectAnchorAtom(a){
 if(S.drawer||!S.state||!isValidSelected(a))return;
 // Never let a synthetic tap interrupt the user's live native range.
 const dom=window.getSelection();if(dom&&!dom.isCollapsed&&selectionFromDOM())return;
 dom?.removeAllRanges();S.manualSelection=true;S.selection=a;lastSelected=a;selectionCollapsedAt=0;
 $('selection-tip').hidden=false;renderFormulaSelection(a);
}
function selectRun(p,r,lang=paraLang(p)){
 if(p)selectAnchorAtom(makeAnchor(p,r.start,r.end,lang));
}
function formulaTokenAt(target){
 if(!target?.closest)return null;
 if(target.closest('.equation-number[role="button"]'))return null; // the number opens zoom
 return target.closest('.math-token,.formula-image');
}
function activateFormulaToken(token){
 if(!token?.isConnected||S.drawer)return;
 const heading=token.closest('.section-title[data-selection-unit]'),start=Number(token.dataset.sourceStart),end=Number(token.dataset.sourceEnd);
 if(!Number.isInteger(start)||!Number.isInteger(end)||end<=start)return;
 if(heading){
  const u=selectionUnits(S.state.doc,S.lang).find(x=>x.unit===heading.dataset.selectionUnit&&x.kind==='heading');if(!u)return;
  const {unit,paragraph,kind,lang}=u;selectAnchorAtom(makeSelectionAnchor([{unit,paragraph,kind,lang,start,end}]));return;
 }
 const p=getPara(token.closest('.para')?.dataset.id),lang=token.dataset.sourceLang;
 if(p&&['zh','en'].includes(lang))selectRun(p,{start,end},lang);
}
let formulaPress=null;
function cancelFormulaPress(){if(formulaPress){clearTimeout(formulaPress.timer);formulaPress=null}}
$('paragraphs').addEventListener('pointerdown',e=>{
 cancelFormulaPress();
 const token=formulaTokenAt(e.target),sel=window.getSelection();
 if(!token||e.button!==0||!e.isPrimary||S.drawer||sel&&!sel.isCollapsed)return;
 const press={id:e.pointerId,x:e.clientX,y:e.clientY,token,timer:null};formulaPress=press;
 press.timer=setTimeout(()=>{if(formulaPress===press)activateFormulaToken(press.token)},420);
},{passive:true});
window.addEventListener('pointermove',e=>{const p=formulaPress;if(p&&p.id===e.pointerId&&Math.hypot(e.clientX-p.x,e.clientY-p.y)>10)cancelFormulaPress()},{passive:true});
window.addEventListener('pointerup',cancelFormulaPress,{passive:true});
window.addEventListener('pointercancel',cancelFormulaPress,{passive:true});
$('paragraphs').addEventListener('contextmenu',e=>{
 const token=formulaTokenAt(e.target),sel=window.getSelection();
 if(token&&(!sel||sel.isCollapsed)){e.preventDefault();activateFormulaToken(token)}
});
document.addEventListener('pointerdown',e=>{
 if(S.manualSelection&&e.target.closest?.('#paragraphs')&&!formulaTokenAt(e.target)){
  S.manualSelection=false;S.selection=null;lastSelected=null;renderFormulaSelection(null);$('selection-tip').hidden=true;
 }
},{passive:true});
function equationTarget(r,d=S.state.doc){
 for(const b of d.semantic?.blocks||[])for(const e of b.equations||[])if(r.label?e.label===r.label:r.number&&e.number===r.number)return {block:b.id,e};
 return null;
}
function equationRow(p,r,lang,meta){
 const row=elem('span','source-token math-token display-math equation-row');row.dataset.sourceStart=r.start;row.dataset.sourceEnd=r.end;row.dataset.kind='math';row.dataset.sourceLang=lang;
 const latex=r.latex.replace(/\\tag\{[^{}]+\}/g,'').replace(/\\label\{[^{}]+\}/g,'').trim();
 const expr=elem('span','equation-expr',latex);row.append(expr);
 if(meta?.number){
  row.dataset.equationNumber=meta.number;const number=elem('span','equation-number','('+meta.number+')');row.append(number);
  const toggle=e=>{if(row.dataset.scaled!=='true'&&row.dataset.zoomed!=='true')return;e.stopPropagation();row.dataset.zoomed=row.dataset.zoomed==='true'?'false':'true';fitEquation(row,true);expr.scrollLeft=0};
  number.onclick=toggle;number.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle(e)}};
 }
 row._mathRun={...r,latex,display:true};row._mathTarget=expr;row.onclick=()=>selectRun(p,r,lang);row.tabIndex=0;row.onkeydown=e=>{if(e.key==='Enter')selectRun(p,r,lang)};
 row.setAttribute('aria-label','公式'+(meta?.number?' ('+meta.number+')':'')+'：'+latex);
 return row;
}
function appendSharedEquations(art,b,p,lang){
 if(!b?.equations?.length)return;
 const own=b.equations.filter(e=>e.language===lang);
 if(own.length)return; // Only share equations from a paired source block, never from another revision.
 const other=b.equations.filter(e=>e.language!==lang&&typeof p[e.language]==='string');
 if(!other.length)return;
 const box=elem('div','shared-equations');
 other.forEach(e=>box.append(equationRow(p,{kind:'math',display:true,start:e.start,end:e.end,latex:e.latex},e.language,e)));
 art.append(box);
}

function citationTargets(run,d=S.state.doc){
 const refs=d.semantic?.references||{};const out=[];
 for(const k of run.keys||[]){
  if(refs[k]){out.push(refs[k]);continue}
  const range=k.match(/^(\d+)\s*[-–]\s*(\d+)$/);
  const numbers=range?Array.from({length:Math.min(40,Math.max(0,Number(range[2])-Number(range[1])+1))},(_,i)=>Number(range[1])+i):/^\d+$/.test(k)?[Number(k)]:[];
  for(const n of numbers){const f=Object.values(refs).find(x=>x.number===n);if(f&&!out.includes(f))out.push(f)}
 }
 return out;
}
function publicReferenceURL(value){
 try{const u=new URL(value);if(u.protocol!=='https:'||u.username||u.password||u.hostname==='localhost'||/^\d+\.\d+\.\d+\.\d+$/.test(u.hostname)||u.hostname.endsWith('.local'))return null;return u.href}catch(e){return null}
}
function openReferenceURL(url){
 if(/PaperReaderAndroid\/0\.2\.[23456789]/.test(navigator.userAgent))location.href='paperreader://reference/open?url='+encodeURIComponent(url);
 else if(!/PaperReaderAndroid/.test(navigator.userAgent))window.open(url,'_blank','noopener,noreferrer');
 else return false;
 return true;
}
function showCitation(p,r){
 drawer('citation');const list=$('citation-list');list.replaceChildren();
 const targets=citationTargets(r);
 if(!targets.length){list.append(elem('p','','此引文尚无可核验参考文献映射。请对照原文。'));return}
 for(const f of targets){
  const card=elem('div','citation-card');
  const url=publicReferenceURL(f.url);
  card.append(elem('small','citation-number',f.number?'['+f.number+']':'参考文献'));
  const title=elem(url?'button':'strong','citation-title',f.title||'参考文献原文');
  if(url)title.onclick=()=>{if(!openReferenceURL(url))copyReference(url,title)};
  card.append(title);
  if(f.author||f.year||f.journal||f.institution)card.append(elem('p','reference-meta',[f.author,f.year,f.journal||f.booktitle||f.institution].filter(Boolean).join(' · ')));
  if(!f.title)card.append(elem('p','',f.text));
  const jump=elem('button','','定位参考文献');jump.onclick=()=>{closeDrawer();locate(f.block_id,'smooth')};card.append(jump);
  if(url){const link=elem('button','','复制原文链接');link.onclick=()=>copyReference(url,link);card.append(link)}
  list.append(card);
 }
}
async function copyReference(url,button){
 try{await navigator.clipboard.writeText(url);button.textContent='链接已复制'}catch(e){button.textContent=url;button.style.overflowWrap='anywhere'}
}
function labelRange(raw,start,end,kind){
 const text=Array.from(raw).slice(start,end).join('');
 const pattern=kind==='table-note'?/^(?:Note(?:s)?\s*[:：]|注\s*[:：]|说明\s*[:：])/i:/^(?:Fig(?:ure)?\.?\s*\d+[a-z]?|Table\s*\d+[a-z]?|图\s*\d+[a-z]?|表\s*\d+[a-z]?|式\s*[（(]?\d+[）)]?)(?:[.．:：])?/i;
 const m=text.match(pattern);return m?start+Array.from(m[0]).length:null;
}
function appendRichRange(body,p,lang,d,start=0,end=null,labelKind=null){
 const raw=p[lang],chars=Array.from(raw);if(end===null)end=chars.length;
 const block=d.semantic?.blocks?.find(x=>x.id===p.id),runs=block?.runs?.[lang]||[{kind:'text',start:0,end:chars.length}];
 const labelEnd=labelKind?labelRange(raw,start,end,labelKind):null;
 function add(r){
  const token=elem('span','source-token',chars.slice(r.start,r.end).join(''));token.dataset.sourceStart=r.start;token.dataset.sourceEnd=r.end;token.dataset.kind=r.kind;token.dataset.sourceLang=lang;
  if(labelEnd!==null&&r.end<=labelEnd)token.classList.add('caption-label');if(r.code)token.classList.add('inline-code');
  if(r.kind==='math'){
   if(r.display){const meta=block?.equations?.find(e=>e.language===lang&&e.start===r.start&&e.end===r.end);body.append(equationRow(p,r,lang,meta));return}
   token.classList.add('math-token');token._mathRun=r;
   token.onclick=()=>selectRun(p,r,lang);token.setAttribute('aria-label','公式：'+r.latex);
  }else if(r.kind==='equation_ref'){
   const target=equationTarget(r,d);if(target){if(r.label)token.textContent=target.e.number;token.classList.add('equation-ref');token.tabIndex=0;const jump=()=>{locate(target.block);const row=document.querySelector('#para-'+CSS.escape(target.block)+' [data-equation-number="'+CSS.escape(target.e.number)+'"]');if(row)row.scrollIntoView({block:'nearest',inline:'nearest',behavior:'smooth'})};token.onclick=jump;token.onkeydown=e=>{if(e.key==='Enter')jump()}}
  }else if(r.kind==='citation'){
   const targets=citationTargets(r,d);if(targets.length&&targets.every(x=>x.number))token.textContent='['+targets.map(x=>x.number).join(', ')+']';
   token.classList.add('citation-token');if(/^\[[\d\s,–-]+\]$/.test(token.textContent)&&token.textContent.length<=24)token.classList.add('compact-citation');
   token.onclick=()=>showCitation(p,r);token.tabIndex=0;token.onkeydown=e=>{if(e.key==='Enter')showCitation(p,r)};
  }
  body.append(token);
 }
 function addText(r){
  // Markdown inline-code delimiters are display syntax, not data. Preserve
  // exact Unicode source offsets for the displayed identifier itself.
  if(r.kind!=='text'){add(r);return}
  const text=chars.slice(r.start,r.end).join('');let cursor=r.start;
  for(const m of text.matchAll(/`([^`\n]+)`/g)){
   const a=r.start+Array.from(text.slice(0,m.index)).length,b=a+Array.from(m[0]).length;
   if(cursor<a)add({kind:'text',start:cursor,end:a});
   if(a+1<b-1)add({kind:'text',start:a+1,end:b-1,code:true});
   cursor=b;
  }
  if(cursor<r.end)add({kind:'text',start:cursor,end:r.end});
 }
 for(const r of runs){
  const x=Math.max(start,r.start),y=Math.min(end,r.end);if(x>=y)continue;
  const part=x===r.start&&y===r.end?r:{kind:'text',start:x,end:y};
  if(labelEnd!==null&&x<labelEnd&&labelEnd<y&&part.kind==='text'){addText({kind:'text',start:x,end:labelEnd});addText({kind:'text',start:labelEnd,end:y})}
  else addText(part);
 }
}
function markBody(body,p,lang){
 body.lang=lang==='zh'?'zh-CN':'en';body.dataset.selectionUnit=p.id;body.dataset.selectionLang=lang;return body;
}
function richBody(p,lang,d=S.state.doc,kind=null,tag='p'){
 const body=markBody(elem(tag,'para-body'+(kind?' '+kind:'')),p,lang);
 appendRichRange(body,p,lang,d,0,null,kind);if(kind==='table-note'&&!body.querySelector('.caption-label'))body.classList.add('unlabeled-note');return body;
}
function splitTableSource(raw){
 const rows=[],before=[],after=[];let off=0,seen=false;
 for(const line of raw.split('\n')){
  const chars=Array.from(line),lo=chars.findIndex(c=>!(/\s/.test(c))),hi=(()=>{let i=chars.length-1;while(i>=0&&/\s/.test(chars[i]))i--;return i})();
  if(lo>=0&&chars[lo]==='|'&&chars[hi]==='|'){
   const bars=[];for(let i=lo;i<=hi;i++)if(chars[i]==='|'&&(i===lo||chars[i-1]!=='\\'))bars.push(i);
   const cells=[];for(let i=0;i+1<bars.length;i++){let x=bars[i]+1,y=bars[i+1];while(x<y&&/\s/.test(chars[x]))x++;while(y>x&&/\s/.test(chars[y-1]))y--;cells.push({start:off+x,end:off+y,text:chars.slice(x,y).join('')})}
   if(cells.length&&!cells.every(c=>/^[-: ]+$/.test(c.text)))rows.push(cells);
   seen=true;
  }else if(lo>=0){(seen?after:before).push({start:off+lo,end:off+hi+1,text:chars.slice(lo,hi+1).join('')})}
  off+=chars.length+1;
 }
 return {rows,before,after};
}
function displayTableLine(parent,range,p,lang,d,kind){
 // These are source-layout instructions (not research content).
 if(/^\\(?:setlength|renewcommand|centering|small|footnotesize|par|vspace)\b/.test(range.text)&&!range.text.includes('Note:')&&!range.text.includes('注：'))return;
 let start=range.start,end=range.end;
 const prefix=range.text.match(/^\\parbox\{\\textwidth\}\{\\footnotesize\s*/);
 if(prefix&&range.text.endsWith('}')){start+=Array.from(prefix[0]).length;end--}
 const line=elem('div',kind);appendRichRange(line,p,lang,d,start,end,kind);if(kind==='table-note'&&!line.querySelector('.caption-label'))line.classList.add('unlabeled-note');parent.append(line);
}
function tableScrollRegion(){
 const container=elem('div','table-region'),scroll=elem('div','table-scroll');scroll.tabIndex=0;scroll.setAttribute('role','region');scroll.setAttribute('aria-label','横向滚动表格');
 const hint=elem('div','table-scroll-hint','左右滑动查看');hint.hidden=true;
 container.append(scroll,hint);return {container,scroll,hint};
}
function refreshTableWidths(root){
 for(const w of root.querySelectorAll('.table-scroll')){
  w.scrollLeft=0;const hint=w.parentElement.querySelector('.table-scroll-hint');if(hint)hint.hidden=w.scrollWidth<=w.clientWidth+1;
 }
}
function renderSourceTable(art,b,p,displayLang,d){
 const sourceLang=b?.table?.row_source_language;if(!sourceLang||typeof p[sourceLang]!=='string')return false;
 const plan=splitTableSource(p[sourceLang]);
 // Do not rearrange or silently drop data if a source has irregular rows.
 if(plan.rows.length!==b.table.rows.length||plan.rows.some((r,i)=>r.length!==b.table.rows[i].length||r.some((c,j)=>c.text!==b.table.rows[i][j])))return false;
 const body=markBody(elem('div','para-body table-block'),p,sourceLang);
 if(sourceLang===displayLang)for(const r of plan.before)displayTableLine(body,r,p,sourceLang,d,'table-caption');
 const {container,scroll}=tableScrollRegion(),table=elem('table','scientific-table');const head=document.createElement('thead'),tbody=document.createElement('tbody');
 for(let i=0;i<plan.rows.length;i++){
  const tr=elem('tr','');for(const c of plan.rows[i]){
   const cell=elem(i===0?'th':'td','');if(i===0)cell.scope='col';if(i>0&&/^(?:[-+−]?\d|[—–-]+$)/.test(c.text))cell.classList.add('numeric-cell');
   appendRichRange(cell,p,sourceLang,d,c.start,c.end);tr.append(cell);
  }
  (i===0?head:tbody).append(tr);
 }
 table.append(head,tbody);scroll.append(table);body.append(container);
 if(sourceLang===displayLang){for(const r of plan.after)displayTableLine(body,r,p,sourceLang,d,'table-note')}
 art.append(body);
 if(sourceLang!==displayLang)art.append(richBody(p,displayLang,d,'table-note'));
 return true;
}
function isCaption(p,b,next,nextBlock,lang){
 if(!p||!b)return false;const text=p[lang]||'';
 if(!/^(?:Table\s*\d+|表\s*\d+)/i.test(text))return false;
 return nextBlock?.type==='table'||(!!next?.figure_ids?.length&&/^(?:Original Table|原表)/i.test(next[lang]||next.en||next.zh||''));
}
function boundaryOffset(body,node,offset,isEnd){
 const t=(node.nodeType===1?node:node.parentElement)?.closest('.source-token');
 if(t&&body.contains(t)){
  const start=Number(t.dataset.sourceStart),end=Number(t.dataset.sourceEnd);
  if(t.dataset.kind==='math'||t.dataset.kind==='citation'||t.dataset.kind==='equation_ref')return isEnd?end:start;
  const r=document.createRange();r.selectNodeContents(t);try{r.setEnd(node,offset);return Math.min(end,start+Array.from(r.toString()).length)}catch(e){return isEnd?end:start}
 }
 if(node===body){
  const next=body.childNodes[offset];if(next?.dataset?.sourceStart!==undefined)return Number(next.dataset.sourceStart);
  const prev=body.childNodes[offset-1];if(prev?.dataset?.sourceEnd!==undefined)return Number(prev.dataset.sourceEnd);
 }
 return null;
}
function wholeScope(a){return a?.scope==='page'||a?.scope==='viewport'}
function anchorIds(a){return wholeScope(a)&&Array.isArray(a.block_ids)?a.block_ids:a?.scope==='selection'?[...new Set(a.selection_parts.map(x=>x.paragraph))]:[a?.paragraph||a?.para]}
function scopeLabel(a){return a?.scope==='page'?'整页 p.'+a.page:a?.scope==='viewport'?'当前可见范围':a?.scope==='selection'?(a.selection_parts.every(x=>x.kind==='heading')?'标题选区':'文字选区'):'本段'}
function selectionUnits(d,readingLang){
 const out=[];let last='';const semantic=d.semantic?.blocks||[];
 for(const p of d.paragraphs){
  const lang=typeof p[readingLang]==='string'&&p[readingLang]?readingLang:(p.zh?'zh':'en');
  if(p.section!==last){
   last=p.section;const i=semantic.findIndex(x=>x.id===p.id),h=semantic[i-1];
   if(h?.type==='heading')out.push({unit:h.id,paragraph:p.id,kind:'heading',lang,text:p.section});
  }
  out.push({unit:p.id,paragraph:p.id,kind:'paragraph',lang,text:p[lang]});
 }
 return out;
}
function validatedSelection(a,d){
 if(!a||a.scope!=='selection'||!Array.isArray(a.selection_parts)||!d||a.document_id!==d.semantic?.document?.id)return null;
 const all=selectionUnits(d,a.selection_lang),parts=a.selection_parts,i=all.findIndex(x=>x.unit===parts[0]?.unit);
 if(i<0||!parts.length||parts.length>250)return null;
 const out=[];
 for(let j=0;j<parts.length;j++){const p=parts[j],u=all[i+j];if(!u||['unit','paragraph','kind','lang'].some(k=>p[k]!==u[k]))return null;
  const chars=Array.from(u.text);if(!Number.isInteger(p.start)||!Number.isInteger(p.end)||p.start<0||p.start>=p.end||p.end>chars.length||(j>0&&p.start!==0)||(j<parts.length-1&&p.end!==chars.length))return null;
  out.push(chars.slice(p.start,p.end).join(''));
 }
 return out;
}
function anchorSourceText(a){
 const d=a.revision===S.revision?S.state.doc:stateCache.get(a.revision)?.doc;
 if(a.scope==='selection')return validatedSelection(a,d)?.join('\n\n')||a.selection_preview||a.quote;
 if(!wholeScope(a))return a.quote;
 return d?anchorIds(a).map(id=>d.paragraphs.find(p=>p.id===id)?.[a.lang]).filter(Boolean).join('\n\n'):a.quote;
}
function noteKey(prefix,anchor,kind){
 const locator=anchor.scope==='page'?'page-'+anchor.page:anchor.scope==='viewport'?'viewport-'+anchorIds(anchor).join('.'):anchor.scope==='selection'?'selection-'+anchor.selection_parts.map(x=>x.unit+':'+x.start+':'+x.end).join('.'):anchor.paragraph;
 return prefix+anchor.revision+'-'+locator+'-'+anchor.lang+'-'+kind;
}
function editKey(id){return 'pr-edit-draft-'+id}
function composerKey(anchor=S.anchor,kind=S.kind,edit=S.edit){return edit?editKey(edit.id):noteKey('pr-draft-',anchor,kind)}
const savingComposers=new Set();
function updateComposerActions(){
 const value=$('note-text').value.trim(),key=S.anchor&&composerKey();
 const busy=key&&savingComposers.has(key);
 $('note-save').disabled=!value||!!busy||!!(S.edit&&value===S.edit.text);
 $('note-detail-delete').hidden=!S.edit||!!S.edit.localPending;$('note-detail-delete').disabled=!!busy;
}

const CACHE_AUTH='pr-local-cache-authorized-v1',CACHE_DB='paperreader-private-cache-v1';
let diskDB=null,diskPersistTimers=new Map(),diskLastEvent=new Map();
function openCacheDB(){
 if(!window.indexedDB)return Promise.resolve(null);
 if(!diskDB)diskDB=new Promise(resolve=>{
  try{const r=indexedDB.open(CACHE_DB,1);r.onupgradeneeded=()=>{r.result.createObjectStore('snapshots',{keyPath:'revision'})};
   r.onsuccess=()=>resolve(r.result);r.onerror=()=>resolve(null);r.onblocked=()=>resolve(null);
  }catch(e){resolve(null)}
 });
 return diskDB;
}
function cacheRequest(storeMode,fn){
 return openCacheDB().then(db=>new Promise(resolve=>{
  if(!db){resolve(null);return}
  try{const t=db.transaction('snapshots',storeMode),r=fn(t.objectStore('snapshots'));t.oncomplete=()=>resolve(r?.result??true);t.onerror=()=>resolve(null);t.onabort=()=>resolve(null)}catch(e){resolve(null)}
 }));
}
async function readDiskState(rev){
 if(localStorage.getItem(CACHE_AUTH)!=='yes')return null;
 let record=rev?await cacheRequest('readonly',s=>s.get(rev)):null;
 if(!record&&!rev){const all=await cacheRequest('readonly',s=>s.getAll());record=Array.isArray(all)?all.sort((a,b)=>b.at-a.at)[0]:null}
 return record&&record.state?.doc?.revision===record.revision?record.state:null;
}
async function persistDiskState(st){
 if(!st?.doc?.revision||authRequired)return;
 try{localStorage.setItem(CACHE_AUTH,'yes')}catch(e){}
 const rev=st.doc.revision,marker=String(st.event)+'|'+String(st.latest);
 if(diskLastEvent.get(rev)===marker)return;
 const result=await cacheRequest('readwrite',s=>s.put({revision:rev,at:Date.now(),state:st}));
 if(!result)return;
 diskLastEvent.set(rev,marker);
 const all=await cacheRequest('readonly',s=>s.getAll());
 if(Array.isArray(all)&&all.length>8){for(const r of all.sort((a,b)=>b.at-a.at).slice(8))await cacheRequest('readwrite',s=>s.delete(r.revision))}
}
function scheduleDiskState(st){
 if(!st?.doc||authRequired)return;
 const rev=st.doc.revision;clearTimeout(diskPersistTimers.get(rev));
 diskPersistTimers.set(rev,setTimeout(()=>{diskPersistTimers.delete(rev);persistDiskState(st).catch(()=>{})},100));
}
async function clearReadingCache(){
 for(const t of diskPersistTimers.values())clearTimeout(t);diskPersistTimers.clear();diskLastEvent.clear();
 localStorage.removeItem(CACHE_AUTH);await cacheRequest('readwrite',s=>s.clear());
 await clearFigureCache();
}
// Persist authenticated original figure blobs separately from manuscript
// snapshots, using their immutable content digest to deduplicate revisions.
const FIGURE_DB='paperreader-private-figures-v1',FIGURE_LIMIT=64*1024*1024,FIGURE_MAX=20*1024*1024;
let figureDB=null,figureGeneration=0,figurePrefetchTimer=null,figurePrefetchBusy=false,figureObserver=null,figureRetryTimer=null;
const figurePending=new Map(),figureMissAt=new Map();
function openFigureDB(){
 if(!window.indexedDB)return Promise.resolve(null);
 if(!figureDB)figureDB=new Promise(resolve=>{try{const r=indexedDB.open(FIGURE_DB,1);
  r.onupgradeneeded=()=>r.result.createObjectStore('assets',{keyPath:'key'});r.onsuccess=()=>resolve(r.result);r.onerror=r.onblocked=()=>resolve(null);
 }catch(e){resolve(null)}});
 return figureDB;
}
function figureStore(mode,fn){
 return openFigureDB().then(db=>new Promise(resolve=>{if(!db){resolve(null);return}
  try{const t=db.transaction('assets',mode),r=fn(t.objectStore('assets'));t.oncomplete=()=>resolve(r?.result??true);t.onerror=t.onabort=()=>resolve(null)}catch(e){resolve(null)}
 }));
}
function figureSpec(d,id){
 const f=d.figures?.[id];if(!f)return null;
 const digest=f.render_sha256||f.sha256;if(!/^[0-9a-f]{64}$/.test(digest||''))return null;
 return {key:digest,digest,url:'/api/figure?rev='+encodeURIComponent(d.revision)+'&id='+encodeURIComponent(id)};
}
function figureLocalAllowed(){return !authRequired&&localStorage.getItem(CACHE_AUTH)==='yes'}
async function readFigure(spec){
 if(!figureLocalAllowed())return null;
 const record=await figureStore('readonly',s=>s.get(spec.key));
 return record?.blob instanceof Blob&&record.blob.size>0&&record.blob.size<=FIGURE_MAX?record.blob:null;
}
async function trimFigureCache(){
 const rows=await figureStore('readonly',s=>s.getAll());if(!Array.isArray(rows))return;
 let size=rows.reduce((v,x)=>v+(x.blob?.size||0),0);
 for(const row of rows.sort((a,b)=>(a.at||0)-(b.at||0))){if(size<=FIGURE_LIMIT)break;await figureStore('readwrite',s=>s.delete(row.key));size-=row.blob?.size||0}
}
async function clearFigureCache(){
 ++figureGeneration;clearTimeout(figurePrefetchTimer);clearTimeout(figureRetryTimer);figurePrefetchTimer=null;figureRetryTimer=null;figurePending.clear();figureMissAt.clear();
 await figureStore('readwrite',s=>s.clear());
}
async function figureBlob(spec,allowFetch){
 if(!spec)return null;
 const old=await readFigure(spec);if(old)return old;
 if(!allowFetch||!connectionOnline||authRequired||document.hidden)return null;
 if(figurePending.has(spec.key))return figurePending.get(spec.key);
 if(Date.now()-(figureMissAt.get(spec.key)||0)<8000)return null;
 const generation=figureGeneration;
 const work=(async()=>{
  const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),12000);
  try{
   const r=await fetch(spec.url,{cache:'no-store',signal:ctrl.signal,credentials:'same-origin'});
   if(!r.ok||!/^image\/png(?:;|$)/i.test(r.headers.get('Content-Type')||''))throw Error('figure unavailable');
   const limit=Number(r.headers.get('Content-Length')||0);if(limit>FIGURE_MAX)throw Error('figure too large');
   const blob=await r.blob();if(blob.size<24||blob.size>FIGURE_MAX)throw Error('invalid figure length');
   // Cache only the authenticated immutable image; compare its documented
   // digest when the WebView exposes WebCrypto on the loopback origin.
   if(globalThis.crypto?.subtle){
    const bytes=await crypto.subtle.digest('SHA-256',await blob.arrayBuffer());
    const hash=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
    if(hash!==spec.digest)throw Error('figure digest differs');
   }
   if(generation!==figureGeneration||authRequired)return null;
   // Authorized server response, even if the first snapshot transaction
   // has not yet completed. Logout increments the generation before clear.
   if(figureLocalAllowed())await figureStore('readwrite',s=>s.put({key:spec.key,blob,at:Date.now()}));
   return blob;
  }catch(e){figureMissAt.set(spec.key,Date.now());return null}
  finally{clearTimeout(timer)}
 })();
 figurePending.set(spec.key,work);
 try{return await work}finally{if(figurePending.get(spec.key)===work)figurePending.delete(spec.key)}
}
function blobAsDataURL(blob){return new Promise(resolve=>{const r=new FileReader();r.onload=()=>resolve(typeof r.result==='string'?r.result:null);r.onerror=()=>resolve(null);r.readAsDataURL(blob)})}
async function loadFigureImage(img){
 if(!img?.isConnected||img.dataset.figureLoaded==='yes'||img._figureBusy||!img._figureSpec)return;
 img._figureBusy=true;
 try{
  const blob=await figureBlob(img._figureSpec,connectionOnline);if(!img.isConnected||authRequired)return;
  if(!blob){img.dataset.figureMissing='yes';const hint=img.parentElement.querySelector(':scope > .figure-load-hint');
   if(hint){hint.textContent=connectionOnline?'图片暂未载入，稍后重试':'图片尚未缓存，联网后加载';hint.hidden=false}
   if(connectionOnline&&!figureRetryTimer)figureRetryTimer=setTimeout(()=>{figureRetryTimer=null;refreshFigureImages();scheduleFigurePrefetch()},8500);
   return}
  const data=await blobAsDataURL(blob);if(data&&img.isConnected&&!authRequired){img.src=data;img.dataset.figureLoaded='yes';delete img.dataset.figureMissing;const hint=img.parentElement.querySelector(':scope > .figure-load-hint');if(hint)hint.hidden=true;figureObserver?.unobserve(img)}
 }finally{img._figureBusy=false}
}
function refreshFigureImages(){
 if(!S.state||authRequired)return;
 for(const img of $('paragraphs').querySelectorAll('img[data-figure-src]:not([data-figure-loaded])')){
  if(img.getBoundingClientRect().top<innerHeight+650&&img.getBoundingClientRect().bottom>-650)loadFigureImage(img);
 }
}
function attachFigureImages(root){
 figureObserver?.disconnect();figureObserver=window.IntersectionObserver?new IntersectionObserver(entries=>{for(const e of entries)if(e.isIntersecting)loadFigureImage(e.target)},{rootMargin:'650px 0px'}):null;
 for(const img of root.querySelectorAll('img[data-figure-src]:not([data-figure-loaded])')){if(figureObserver)figureObserver.observe(img);else loadFigureImage(img)}
 refreshFigureImages();scheduleFigurePrefetch();
}
function scheduleFigurePrefetch(){
 if(figurePrefetchTimer||figurePrefetchBusy||!connectionOnline||!S.state||authRequired||document.hidden)return;
 figurePrefetchTimer=setTimeout(async()=>{
  figurePrefetchTimer=null;if(figurePrefetchBusy||!connectionOnline||authRequired||!S.state||document.hidden)return;
  figurePrefetchBusy=true;const d=S.state.doc,ids=[...new Set(d.paragraphs.flatMap(p=>p.figure_ids||[]))];
  try{for(const id of ids){if(!connectionOnline||document.hidden||authRequired||S.revision!==d.revision)break;
   await figureBlob(figureSpec(d,id),true);refreshFigureImages();await new Promise(r=>setTimeout(r,50))}await trimFigureCache()}
  finally{figurePrefetchBusy=false;if(S.revision!==d.revision)scheduleFigurePrefetch()}
 },500);
}
const stateCache=new Map(),nodeCache=new Map(),MAX_STATES=4,MAX_NODES=4;
let mathObserver=null,preloadBusy=false,preloadTimer=null;
function preferredLang(d){const langs=d.languages||['zh','en'];const pref=localStorage.getItem('pr-revision-lang-'+d.revision);return langs.includes(pref)?pref:(langs.includes('zh')?'zh':langs[0])}
function cacheState(st){
 if(!st?.doc)return;
 stateCache.delete(st.doc.revision);stateCache.set(st.doc.revision,st);
 while(stateCache.size>MAX_STATES)stateCache.delete(stateCache.keys().next().value);
}
// Fit the rendered equation to its own available column, not the surrounding paragraph.
function fitEquation(row,force=false){
 if(!row?.isConnected||!row._mathTarget)return;
 const expr=row._mathTarget,k=expr.querySelector('.katex-display>.katex');if(!k)return;
 const width=expr.clientWidth,base=parseFloat(getComputedStyle(row).fontSize);
 if(width<=0||!base)return;
 const zoom=row.dataset.zoomed==='true';
 const cache=[width,base,zoom].join('/');
 if(!force&&row._fitCache===cache)return;
 expr.style.fontSize=base+'px';const natural=k.getBoundingClientRect().width;
 if(natural<=0)return;
 let scale=zoom?1:Math.min(1,(width-2)/natural);
 expr.style.fontSize=(base*scale)+'px';
 // Subpixel rounding and loaded math fonts can change actual width slightly.
 const measured=k.getBoundingClientRect().width;
 if(!zoom&&measured>width-1){scale*=Math.max(1,width-2)/measured;expr.style.fontSize=(base*scale)+'px'}
 row._fitCache=cache;row.dataset.scale=scale.toFixed(4);row.dataset.scaled=(natural>width+1?'true':'false');
 const number=row.querySelector('.equation-number');
 if(number){
  if(row.dataset.scaled==='true'||zoom){number.tabIndex=0;number.setAttribute('role','button');number.title=zoom?'适合屏幕（点击缩小）':'原大公式（点击编号放大）';number.setAttribute('aria-label',number.textContent+' '+number.title);number.setAttribute('aria-pressed',String(zoom))}
  else{number.removeAttribute('tabindex');number.removeAttribute('role');number.removeAttribute('title');number.removeAttribute('aria-pressed');number.removeAttribute('aria-label')}
 }
}
const eqResize=window.ResizeObserver?new ResizeObserver(es=>{for(const e of es)fitEquation(e.target.closest('.equation-row'))}):null;
function fitVisibleEquations(force=false){document.querySelectorAll('.equation-row[data-rendered]').forEach(row=>{eqResize?.observe(row._mathTarget);fitEquation(row,force)})}
window.addEventListener('resize',()=>requestAnimationFrame(()=>fitVisibleEquations(true)));
document.fonts?.ready.then(()=>fitVisibleEquations(true));
document.fonts?.addEventListener?.('loadingdone',()=>fitVisibleEquations(true));
function typesetToken(t){
 if(!t||t.dataset.rendered||!t._mathRun||!window.katex)return;
 const r=t._mathRun;try{katex.render(r.latex,t._mathTarget||t,{displayMode:!!r.display,throwOnError:false,strict:'ignore',trust:false,maxExpand:200,maxSize:25,output:'htmlAndMathml'});t.dataset.rendered='1';if(t.classList.contains('equation-row')){eqResize?.observe(t._mathTarget);fitEquation(t,true)}}catch(e){}
}
function ensureMath(root,pos){
 eqResize?.disconnect();mathObserver?.disconnect();mathObserver=window.IntersectionObserver?new IntersectionObserver(es=>{for(const e of es){if(e.isIntersecting){typesetToken(e.target);mathObserver.unobserve(e.target)}}},{rootMargin:'450px 0px'}):null;
 const current=root.querySelector('[id="para-'+CSS.escape(pos)+'"]');
 let p=current||root.querySelector('.para');
 for(let i=0;p&&i<4;i++,p=p.nextElementSibling)for(const t of p.querySelectorAll('.math-token'))typesetToken(t);
 for(const t of root.querySelectorAll('.math-token:not([data-rendered])')){if(mathObserver)mathObserver.observe(t);else typesetToken(t)}
 fitVisibleEquations(true);
}
// Heading source is shared by the bilingual documents; unlike body blocks,
// its older semantic schema carries one plain-text run. Derive render-only
// inline math runs with original Unicode offsets, without changing the schema.
// Use matched, unescaped inline delimiters; currency/escaped literal dollars
// are not delimiters (the opening/closing whitespace and digit rules follow
// the usual Markdown math conventions). Only render valid KaTeX expressions.
function titleMathRuns(raw){
 if(!window.katex||typeof raw!=='string'||(!raw.includes('$')&&!raw.includes('\\(')))return [];
 const matches=[],pattern=/\$([^$\n]+?)\$|\\\(([^\n]*?)\\\)/g;
 const escaped=i=>{let n=0;while(i>0&&raw[--i]==='\\')n++;return n%2===1};
 let m;
 while((m=pattern.exec(raw))){
  const a=m.index,b=pattern.lastIndex,latex=m[1]??m[2],dollar=m[1]!==undefined;
  if(escaped(a)||(dollar&&(raw[a-1]==='$'||raw[b]==='$'||escaped(b-1)||/^\s|\s$/.test(latex)||/\d/.test(raw[b]||'')))||
     (!dollar&&escaped(b-2))||!latex.trim()){
   pattern.lastIndex=a+1;continue;
  }
  // An ordinary dollar amount followed by prose should not be eaten by a
  // later math opener. A numeric equation with actual TeX/operators is valid.
  if(dollar&&/^\d[\d,.]*\s+[A-Za-z]{2,}(?:\s|$)/.test(latex)&&!/[\\^_=<>+*/{}]/.test(latex)){
   pattern.lastIndex=a+1;continue;
  }
  try{katex.renderToString(latex,{displayMode:false,throwOnError:true,strict:'ignore',trust:false,maxExpand:200,maxSize:25})}
  catch(e){pattern.lastIndex=a+1;continue}
  matches.push({a,b,latex});
 }
 return matches;
}
function renderMathTitle(el,raw,selectable=false){
 const matches=titleMathRuns(raw);el.replaceChildren();
 if(!matches.length){el.textContent=raw;return el}
 let cursor=0,offset=0;
 const add=(value,kind,latex=null)=>{
  if(!value)return;
  const n=Array.from(value).length,t=elem('span',selectable?'source-token':'',value);
  if(selectable){t.dataset.sourceStart=offset;t.dataset.sourceEnd=offset+n;t.dataset.kind=kind}
  if(kind==='math'){
   t.classList.add(selectable?'math-token':'title-math');t._mathRun={latex,display:false};t.setAttribute('aria-label','公式：'+latex);
   if(selectable){t.onclick=()=>activateFormulaToken(t);t.tabIndex=0;t.onkeydown=e=>{if(e.key==='Enter')activateFormulaToken(t)}}
   typesetToken(t);
  }
  el.append(t);offset+=n;
 };
 for(const m of matches){add(raw.slice(cursor,m.a),'text');add(raw.slice(m.a,m.b),'math',m.latex);cursor=m.b}
 add(raw.slice(cursor),'text');if(selectable)el.dataset.richHeading='yes';return el;
}
function titleElem(tag,cls,raw){return renderMathTitle(elem(tag,cls),raw)}
function buildNodes(d,lang){
 const key=d.revision+'|'+lang;
 if(nodeCache.has(key)){const old=nodeCache.get(key);nodeCache.delete(key);nodeCache.set(key,old);return old}
 const nodes=[];let last='';const blocks=new Map((d.semantic?.blocks||[]).map(b=>[b.id,b]));
 for(let index=0;index<d.paragraphs.length;index++){
  const p=d.paragraphs[index];
  if(p.section!==last){const heading=elem('h2','section-title');const i=d.semantic?.blocks?.findIndex(x=>x.id===p.id),h=d.semantic?.blocks?.[i-1];if(h?.type==='heading')heading.dataset.selectionUnit=h.id;renderMathTitle(heading,p.section,!!heading.dataset.selectionUnit);nodes.push(heading);last=p.section}
  const art=elem('article','para');art.dataset.id=p.id;art.id='para-'+p.id;
  const pl=typeof p[lang]==='string'?lang:(p.zh?'zh':'en'),b=blocks.get(p.id),next=d.paragraphs[index+1],nextBlock=blocks.get(next?.id);
  const caption=isCaption(p,b,next,nextBlock,pl);
  const figureIds=(p.figure_ids||[]).filter(id=>d.figures?.[id]);
  const tableImage=figureIds.length&&/^(?:Original Table|原表)/i.test(p[pl]||'');
  const formulaImage=figureIds.length===1&&/^(?:Equations?\s*[(（]?\d|式\s*[(（]?\d)/i.test(p[pl]||'');
  if(figureIds.length){
   art.dataset.type=tableImage?'table_image':'figure';
   const fig=elem('figure','manuscript-figure');
   for(const id of figureIds){const f=d.figures[id],img=document.createElement('img');img.loading='lazy';img.alt=f.alt||id;if(f.width&&f.height){img.width=f.width;img.height=f.height}img.dataset.figureSrc='/api/figure?rev='+encodeURIComponent(d.revision)+'&id='+encodeURIComponent(id);img._figureSpec=figureSpec(d,id);
    if(formulaImage){
     // A retained original formula image may contain a numbered group. Anchor
     // the whole source block/caption rather than inventing a transcription.
     const end=Array.from(p[pl]).length;img.classList.add('formula-image');img.dataset.sourceStart='0';img.dataset.sourceEnd=String(end);img.dataset.sourceLang=pl;img.draggable=false;img.tabIndex=0;
     img.onclick=()=>selectRun(p,{start:0,end},pl);img.onkeydown=e=>{if(e.key==='Enter')activateFormulaToken(img)};
    }
    const hint=elem('small','figure-load-hint','图片尚未缓存，联网后加载');hint.hidden=true;
    if(tableImage){const {container,scroll}=tableScrollRegion();scroll.classList.add('table-image-scroll');scroll.append(img,hint);fig.append(container)}else fig.append(img,hint);
   }
   fig.append(richBody(p,pl,d,tableImage?'table-note':'figure-caption','figcaption'));art.append(fig);
  }else if(b?.table&&renderSourceTable(art,b,p,pl,d)){
   art.dataset.type='table';
  }else{
   const kind=caption?'table-caption':/^Fig(?:ure)?\.\s*\d+\.|^图\s*\d+[.．:：]/i.test(p[pl]||'')?'figure-caption':null;
   art.dataset.type=kind||((b?.type==='table_caption'||b?.type==='table')?'paragraph':b?.type||'paragraph');
   art.append(richBody(p,pl,d,kind));appendSharedEquations(art,b,p,pl);
  }
  const actions=elem('div','para-actions');actions.hidden=true;const indicator=elem('button','para-note-link','');indicator.dataset.noteCount=p.id;indicator.onclick=()=>openParagraphNotes(makeAnchor(p),'note');actions.appendChild(indicator);art.appendChild(actions);nodes.push(art);
 }
 nodeCache.set(key,nodes);while(nodeCache.size>MAX_NODES)nodeCache.delete(nodeCache.keys().next().value);
 return nodes;
}
function updateHeaderHeight(){const h=document.querySelector('.topbar')?.getBoundingClientRect().height;if(h>0)document.documentElement.style.setProperty('--reader-top',h+'px')}
if(window.ResizeObserver)new ResizeObserver(updateHeaderHeight).observe(document.querySelector('.topbar'));
function schedulePreload(){
 if(preloadBusy||preloadTimer||document.hidden||!S.state||!connectionOnline||outboxEntries().length)return;
 preloadTimer=setTimeout(()=>{preloadTimer=null;const run=()=>preloadFiles().catch(()=>{});if(window.requestIdleCallback)requestIdleCallback(run,{timeout:900});else run()},1500);
}
async function preloadFiles(){
 if(preloadBusy||document.hidden||!S.state||!connectionOnline||outboxEntries().length)return;preloadBusy=true;
 try{
  const d=S.state.doc,other=(d.languages||[]).find(l=>l!==S.lang);
  if(other)buildNodes(d,other);
  const targets=(S.state.documents||[]).filter(f=>!f.demo&&f.id!==S.state.current_document_id).slice(0,1);
  for(const f of targets){
   if(document.hidden||outboxEntries().length||!connectionOnline)break;
   const rev=fileRev(f);let st=stateCache.get(rev)||await readDiskState(rev);
   if(!st){try{st=await get('/api/state?rev='+encodeURIComponent(rev),12000);cacheState(st);scheduleDiskState(st)}catch(e){continue}}else cacheState(st)
   if(stateCache.has(rev))buildNodes(st.doc,preferredLang(st.doc));
   await new Promise(r=>setTimeout(r,35));
  }
 }finally{preloadBusy=false}
}
function render(desired=null,forcedLanguage=null){
 const d=S.state.doc;cacheState(S.state);
 const changed=S.revision!==d.revision;S.revision=d.revision;
 if(changed)S.lang=preferredLang(d);
 const languages=d.languages||['zh','en'];if(forcedLanguage&&languages.includes(forcedLanguage))S.lang=forcedLanguage;if(!languages.includes(S.lang))S.lang=languages[0];
 $('reader-eyebrow').hidden=true;
 $('lang-zh').disabled=!languages.includes('zh');$('lang-en').disabled=!languages.includes('en');
 const pdfList=Object.values(d.pdfs||{});$('revision').textContent=d.mode==='sample'?'示例':(pdfList.length?pdfList[0].count+'页':'');
 renderMathTitle($('doc-title'),d.semantic?.document?.title||d.title);$('doc-title').hidden=true;$('doc-subtitle').hidden=true;
 $('pdf-link').href=d.pdf||'#';$('pdf-link').hidden=!(d.pdf||pdfList.length);$('pdf-link').textContent='原版 PDF';
 renderFiles();$('revision-picker').replaceChildren(...(currentFile()?.revisions||S.state.revisions).map(r=>{const o=elem('option','',S.state.revision_catalog?.[r]||r);o.value=r;o.selected=r===d.revision;return o}));
 cancelFormulaPress();renderFormulaSelection(null);S.manualSelection=false;S.selection=null;lastSelected=null;$('selection-tip').hidden=true;
 const root=$('paragraphs'),nodes=buildNodes(d,S.lang);
 root.replaceChildren(...nodes);requestAnimationFrame(()=>refreshTableWidths(root));
 attachFigureImages(root);
 applyPrefs();renderNotes();updateHeaderHeight();let saved;
 try{saved=JSON.parse(localStorage.getItem('pr-position-'+S.revision+'-'+S.lang));}catch(e){}
 const pos=(desired&&getPara(desired))?desired:(saved&&getPara(saved.id))?saved.id:(!changed&&getPara(S.current)?S.current:d.paragraphs[0].id);
 S.current=null;ensureMath(root,pos);
 const move=()=>{if(!desired&&saved&&saved.id===pos)restorePosition(pos,saved);else locate(pos)};if(!$('main').hidden)move();else requestAnimationFrame(move);
 showUpdate();schedulePreload();
}
function showUpdate(){
 $('update-banner').hidden=S.state.latest===S.revision;
 $('update-text').textContent='有新版本';$('update-text').title=S.state.revision_catalog?.[S.state.latest]||S.state.latest;
}
function chronological(rows){return [...rows].sort((a,b)=>Number(a.created)-Number(b.created)||(a.id<b.id?-1:a.id>b.id?1:0))}
function paragraphNotes(anchor){
 if(!anchor)return [];
 const ids=new Set(anchorIds(anchor));
 return chronological(visibleNotes().filter(n=>n.rev===anchor.revision&&n.status!=='deleted'&&
  (!wholeScope(n)||n.lang===anchor.lang)&&anchorIds(n).some(id=>ids.has(id))));
}
function openParagraphNotes(anchor,kind='note'){
 S.notesScope={anchor:{...anchor},kind};S.filter='all';drawer('notes');
}
function commentEntry(kind,anchor){
 if(paragraphNotes(anchor).length)openParagraphNotes(anchor,kind);else setComment(kind,anchor);
}
function noteTime(n){
 const t=new Date(Number(n.created)*1000),now=new Date(),hhmm=t.toLocaleTimeString('zh-CN',{hour:'2-digit',minute:'2-digit',hour12:false});
 if(t.toDateString()===now.toDateString())return hhmm;
 return String(t.getMonth()+1).padStart(2,'0')+'-'+String(t.getDate()).padStart(2,'0')+' '+hhmm;
}
function makeAnchor(p,start=0,end=null,lang=paraLang(p)){
 const text=p[lang];if(end===null)end=Array.from(text).length;
 const equation=semanticBlock(p.id)?.equations?.find(e=>e.language===lang&&e.start===start&&e.end===end);
 return {revision:S.revision,paragraph:p.id,lang,page:equation?.pdf_page??pageFor(p,lang),section:p.section,start,end,quote:Array.from(text).slice(start,end).join('')};
}
let selectionAction=null,lastSelected=null,selectionCollapsedAt=0;
// WebView may put a native handle on the article wrapper, file tabs, or the
// document itself (Select All). Only read the intersection with manuscript
// units. Do not rewrite the live Range: Android owns its handles and direction.
function manuscriptRange(native){
 const host=$('paragraphs'),unit=n=>(n.nodeType===1?n:n.parentElement)?.closest('[data-selection-unit]');
 let a=unit(native.startContainer),b=unit(native.endContainer);
 if(a&&b&&host.contains(a)&&host.contains(b))return {r:native,a,b};
 if(!native.intersectsNode(host))return null;
 const r=native.cloneRange(),left=r.cloneRange(),right=r.cloneRange();left.collapse(true);right.collapse(false);
 const units=host.querySelectorAll('[data-selection-unit]'),inside=node=>{
  // Strict positive intersection. A mere touch at a neighbouring boundary
  // must not pull that heading or paragraph into the quote.
  const x=document.createRange();x.selectNodeContents(node);
  if(x.collapsed)return false;
  const end=x.cloneRange();end.collapse(false);x.collapse(true);
  return left.compareBoundaryPoints(Range.START_TO_START,end)<0&&right.compareBoundaryPoints(Range.START_TO_START,x)>0;
 };
 if(!a||!host.contains(a)){a=Array.from(units).find(inside);if(!a)return null;r.setStart(a,0)}
 if(!b||!host.contains(b)){for(let k=units.length-1;k>=0;k--)if(inside(units[k])){b=units[k];break}
  if(!b||!host.contains(b))return null;r.setEnd(b,b.childNodes.length)}
 return r.collapsed?null:{r,a,b};
}
function selectionFromDOM(){
 const sel=window.getSelection();if(!sel||sel.isCollapsed||sel.rangeCount===0||!S.state)return null;
 const clip=manuscriptRange(sel.getRangeAt(0));if(!clip)return null;const {r,a,b}=clip;
 const units=selectionUnits(S.state.doc,S.lang),i=units.findIndex(x=>x.unit===a.dataset.selectionUnit),j=units.findIndex(x=>x.unit===b.dataset.selectionUnit);if(i<0||j<i||j-i>=250)return null;
 function offset(el,node,value,isEnd){
  if(el.classList.contains('para-body')||el.dataset.richHeading==='yes')return boundaryOffset(el,node,value,isEnd);
  try{const q=document.createRange();q.selectNodeContents(el);q.setEnd(node,value);return Array.from(q.toString()).length}catch(e){return null}
 }
 const first=offset(a,r.startContainer,r.startOffset,false),last=offset(b,r.endContainer,r.endOffset,true);
 if(first===null||last===null)return null;
 if(i===j&&units[i].kind==='paragraph'){const p=getPara(units[i].paragraph),al=a.dataset.selectionLang||units[i].lang,bl=b.dataset.selectionLang||units[i].lang;return a===b&&al===bl&&last>first?makeAnchor(p,first,last,al):null}
 if((a.dataset.selectionLang&&a.dataset.selectionLang!==units[i].lang)||(b.dataset.selectionLang&&b.dataset.selectionLang!==units[j].lang))return null;
 const parts=[];
 for(let k=i;k<=j;k++){const u=units[k],start=k===i?first:0,end=k===j?last:Array.from(u.text).length;if(start<end)parts.push({unit:u.unit,paragraph:u.paragraph,kind:u.kind,lang:u.lang,start,end})}
 if(!parts.length)return null;
 return makeSelectionAnchor(parts);
}
function makeSelectionAnchor(parts){
 if(!parts.length)return null;
 const p=getPara(parts[0].paragraph),lang=parts[0].lang,anchor={...makeAnchor(p,0,Math.min(100,Array.from(p[lang]).length),lang),scope:'selection',document_id:S.state.current_document_id,selection_lang:S.lang,selection_parts:parts};
 const texts=validatedSelection(anchor,S.state.doc);if(!texts)return null;anchor.selection_preview=texts.join('\n').slice(0,240);return anchor;
}

function checkSelection(){
 if(S.drawer||!S.state)return;
 const sel=window.getSelection(),collapsed=!sel||sel.isCollapsed||!sel.rangeCount;
 if(collapsed&&S.manualSelection&&S.selection){renderFormulaSelection(S.selection);return;}
 if(collapsed){
  if(S.selection){lastSelected=S.selection;selectionCollapsedAt=Date.now()}
  $('selection-tip').hidden=true;S.selection=null;renderFormulaSelection(null);return;
 }
 S.manualSelection=false;
 S.selection=selectionFromDOM();lastSelected=S.selection;selectionCollapsedAt=0;
 $('selection-tip').hidden=!S.selection;renderFormulaSelection(S.selection);
}
// Native copy on a range that traverses an atomic math token must use its
// verified source span, not the hidden/visible KaTeX rendering. Leave ordinary
// non-math text copy entirely to the browser.
document.addEventListener('copy',e=>{
 if(S.drawer||!e.clipboardData)return;
 const a=selectionFromDOM()||(S.manualSelection?S.selection:null);
 if(!isValidSelected(a)||!selectedFormulaNodes(a).length)return;
 e.clipboardData.setData('text/plain',anchorSourceText(a));e.preventDefault();
});
function isValidSelected(a){
 const p=a&&getPara(a.paragraph);
 return !!(a&&p&&a.revision===S.revision&&typeof p[a.lang]==='string'&&Array.from(p[a.lang]).slice(a.start,a.end).join('')===a.quote&&(a.scope!=='selection'||validatedSelection(a,S.state.doc)));
}
function selectionAtAction(id){
 const pending=selectionAction;selectionAction=null;
 if(pending?.id===id&&Date.now()-pending.at<1800&&isValidSelected(pending.anchor))return pending.anchor;
 const direct=selectionFromDOM();if(isValidSelected(direct))return direct;
 const selected=selectedAnchor();if(selected)return selected;
 return null;
}
window.paperreaderAnnotateSelection=()=>{
 const live=selectionFromDOM()||selectedAnchor()||(Date.now()-selectionCollapsedAt<550?lastSelected:null);
 if(!isValidSelected(live)||S.drawer)return false;
 setComment('note',live);selectionAction=null;return true;
};
const ACTIVE_DRAFT='pr-active-draft-v1';
function persistDraftDescriptor(){
 if(!S.anchor)return;
 const key=composerKey(),value=localStorage.getItem(key);
 try{
  if(value!==null&&value.length)localStorage.setItem(ACTIVE_DRAFT,JSON.stringify({anchor:{...S.anchor},kind:S.kind,edit:S.edit?{...S.edit}:null,key}));
  else{let old=JSON.parse(localStorage.getItem(ACTIVE_DRAFT));if(old?.key===key)localStorage.removeItem(ACTIVE_DRAFT)}
 }catch(e){}
}
function validDraftDescriptor(d){
 if(!d||!d.anchor||!['note','question'].includes(d.kind)||d.key!==composerKey(d.anchor,d.kind,d.edit||null)||!localStorage.getItem(d.key))return false;
 if(d.anchor.revision!==S.revision)return false;
 const p=getPara(d.anchor.paragraph),text=p?.[d.anchor.lang];
 if(!(typeof text==='string'&&Number.isInteger(d.anchor.start)&&Number.isInteger(d.anchor.end)&&d.anchor.start>=0&&d.anchor.end>d.anchor.start&&Array.from(text).slice(d.anchor.start,d.anchor.end).join('')===d.anchor.quote))return false;
 if(d.anchor.scope==='selection')return !!validatedSelection(d.anchor,S.state.doc);
 if(wholeScope(d.anchor)){
  const a=d.anchor,ids=anchorIds(a),blocks=S.state.doc.paragraphs.filter(p=>typeof p[a.lang]==='string'&&p[a.lang]);
  if(a.document_id!==S.state.current_document_id||!ids.length||ids[0]!==a.paragraph)return false;
  const known=a.scope==='page'?blocks.filter(p=>pageFor(p,a.lang)===a.page):blocks.slice(blocks.findIndex(p=>p.id===ids[0]),blocks.findIndex(p=>p.id===ids[0])+ids.length);
  return known.length===ids.length&&known.every((p,i)=>p.id===ids[i]);
 }
 return true;
}
function restoreSavedDraft(){
 if(S.drawer==='comment')return;
 let d;try{d=JSON.parse(localStorage.getItem(ACTIVE_DRAFT))}catch(e){}
 if(!validDraftDescriptor(d)){
  // Compatibility with already typed and explicitly saved drafts from older versions.
  for(let i=localStorage.length-1;i>=0;i--){const k=localStorage.key(i);if(!k?.startsWith('pr-pending-'+S.revision+'-'))continue;
   try{const q=JSON.parse(localStorage.getItem(k)),payload=JSON.parse(q.signature),{kind,text,...anchor}=payload;
    const candidate={anchor,kind,edit:null,key:composerKey(anchor,kind,null)};
    if(validDraftDescriptor(candidate)&&localStorage.getItem(candidate.key).trim()===text){d=candidate;break}
   }catch(e){}
  }
 }
 if(validDraftDescriptor(d)){
  // Do not invent another anchor or switch to an unrelated manuscript.
  setComment(d.kind,d.anchor,d.edit||null);$('note-status').textContent='未保存草稿已恢复。';persistDraftDescriptor();return;
 }
 // Existing drafts without an exact selection descriptor can be recovered by reopening their original paragraph;
 // never auto-submit them.
}
const OUTBOX='pr-outbox-v2-', ACKBOX='pr-ack-v1-';
let outboxRunning=false,outboxTimer=null,outboxBackoff=900,lastOutboxNotice=0;
function localEntries(prefix){
 const out=[];for(let i=0;i<localStorage.length;i++){const key=localStorage.key(i);if(!key?.startsWith(prefix))continue;
  try{const e=JSON.parse(localStorage.getItem(key));if(e?.id&&e?.payload&&['create','edit'].includes(e.type))out.push(e)}catch(_){}
 }
 return out.sort((a,b)=>a.created-b.created||a.id.localeCompare(b.id));
}
function outboxEntries(){return localEntries(OUTBOX)}
function ackEntries(){return localEntries(ACKBOX)}
function effectiveNoteId(e){return e.type==='edit'?e.payload.id:e.id}
function localNoteFrom(e,previous=null,acked=false){
 const a=e.anchor||{},row=previous||{id:effectiveNoteId(e),rev:a.revision,para:a.paragraph,lang:a.lang,page:a.page,start:a.start,finish:a.end,quote:a.quote,kind:e.kind,status:'saved',created:e.created/1000};
 const n={...row,note:e.payload.text,status:e.serverStatus||'saved',_localPending:!acked,_localAck:acked,_outboxId:e.id,_queueState:e.state,_queueError:e.error||'',agent_has_reply:false,agent_reply:null};
 if(a.scope==='page'||a.scope==='viewport')Object.assign(n,{scope:a.scope,document_id:a.document_id,block_ids:a.block_ids});
 if(a.scope==='selection')Object.assign(n,{scope:a.scope,document_id:a.document_id,selection_lang:a.selection_lang,selection_parts:a.selection_parts,selection_preview:a.selection_preview});
 return n;
}
function visibleNotes(){
 const rows=new Map((S.state?.notes||[]).map(n=>[n.id,n]));
 const entries=[...ackEntries().map(e=>({...e,_acked:true})),...outboxEntries()].sort((a,b)=>a.created-b.created||Number(!!b._acked)-Number(!!a._acked)||a.id.localeCompare(b.id));
 for(const e of entries){const id=effectiveNoteId(e),prev=rows.get(id);
  if(e._acked&&prev&&!prev._localPending&&prev.note===e.payload.text)continue;
  rows.set(id,localNoteFrom(e,prev,e._acked===true));
 }
 return chronological([...rows.values()]);
}
function reconcileAcknowledgedNotes(rows){
 if(!Array.isArray(rows))return;
 for(const e of ackEntries()){
  const n=rows.find(x=>x.id===effectiveNoteId(e));
  if(n&&n.note===e.payload.text)localStorage.removeItem(ACKBOX+e.id);
  // A later confirmed edit to the same note also supersedes this acknowledged overlay.
  else if(n&&ackEntries().some(x=>x.created>e.created&&effectiveNoteId(x)===effectiveNoteId(e)&&x.payload.text===n.note))localStorage.removeItem(ACKBOX+e.id);
 }
}
function dependencyPending(e,entries=outboxEntries()){
 return e.type==='edit'&&entries.some(x=>x.id!==e.id&&effectiveNoteId(x)===e.payload.id&&x.created<e.created);
}
function hasSendable(){const entries=outboxEntries();return entries.some(e=>e.state!=='blocked'&&!dependencyPending(e,entries))}
function putOutbox(e){
 const key=OUTBOX+e.id,raw=JSON.stringify(e);localStorage.setItem(key,raw);
 if(localStorage.getItem(key)!==raw)throw Error('本机待发送记录未能保存');
}
function migratePendingOutbox(){
 const keys=[];for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k?.startsWith('pr-pending-'))keys.push(k)}
 for(const k of keys){
  try{
   const old=JSON.parse(localStorage.getItem(k)),p=JSON.parse(old.signature);
   if(!old?.id||!p.revision||!p.paragraph||!['note','question'].includes(p.kind)||typeof p.text!=='string'||!p.text.trim())continue;
   const {kind,text,...anchor}=p,e={id:old.id,type:'create',created:Date.now(),payload:{...p,id:old.id},anchor,kind,draftKey:composerKey(anchor,kind,null),state:'pending'};
   if(!localStorage.getItem(OUTBOX+e.id))putOutbox(e);
   localStorage.removeItem(k);
  }catch(e){/* Keep an unrecognized legacy record untouched. */}
 }
}
function outboxDisplay(){
 const el=$('outbox-summary');if(!el)return;
 const items=outboxEntries(),blocked=items.filter(x=>x.state==='blocked').length;
 el.hidden=!items.length;el.textContent=items.length?' · 待'+items.length+(blocked?'!':''):'';
 el.title='只发送已点击保存的批注，未确认草稿不会提交';
}
function outboxStatusChanged(){outboxDisplay();if(S.state){renderNotes();if(S.drawer==='files')renderFiles()}}
function retryOutbox(delay=0){
 clearTimeout(outboxTimer);if(authRequired||document.hidden||!hasSendable())return;
 outboxTimer=setTimeout(()=>flushOutbox(),Math.max(0,delay));
}
async function flushOutbox(){
 if(outboxRunning||authRequired||document.hidden)return;
 outboxRunning=true;outboxTimer=null;
 try{
  for(const e of outboxEntries()){
   if(document.hidden||authRequired)break;
   if(e.state==='blocked'||dependencyPending(e))continue;
   try{
    const path=e.type==='edit'?'/api/notes/edit':'/api/notes';
    const result=await request(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(e.payload)},14000);
    if(result.id!==(e.type==='edit'?e.payload.id:e.id)||!['saved','resolved'].includes(result.status)||e.type==='edit'&&result.text!==e.payload.text){
     if(result.status==='deleted')throw new ReaderHttpError(409,'该批注已被删除，请明确恢复或另写');
     throw Error('服务器保存结果尚未确认');
    }
    // Keep the acknowledged local note visible until the confirmed server
    // state includes it. Queue deletion happens only after durable ACK storage.
    const acknowledged={...e,state:'acked',serverStatus:result.status};
    localStorage.setItem(ACKBOX+e.id,JSON.stringify(acknowledged));
    localStorage.removeItem(OUTBOX+e.id);outboxBackoff=900;
    const val=localStorage.getItem(e.draftKey);if(val&&val.trim()===e.payload.text)localStorage.removeItem(e.draftKey);
    if(e.type==='edit'&&S.edit?.id===e.payload.id){S.edit={...S.edit,text:e.payload.text,status:result.status};S.draftEdit=S.edit;updateComposerActions()}
    syncDraftChip();outboxStatusChanged();shortFeedback('批注已同步');refresh().catch(()=>{});
   }catch(err){
    const code=err?.status||0;
    if(code===401){handleSyncError(err);break}
    if(code>=400&&code<500&&![408,425,429].includes(code)){
     try{putOutbox({...e,state:'blocked',error:String(err.message||'请检查选区').slice(0,180)})}catch(_){}
     outboxStatusChanged();
     continue;
    }
    // Uncertain server response: repeat the exact same immutable ID and payload.
    outboxBackoff=Math.min(20000,Math.max(900,outboxBackoff*2));handleSyncError(err);retryOutbox(outboxBackoff);scheduleFallback(3000);break;
   }
  }
 }finally{outboxRunning=false;outboxStatusChanged();if(!outboxTimer&&hasSendable())retryOutbox(800)}
}
function queuePendingRetry(){retryOutbox(100)}
function renderOutbox(){const box=$('outbox-list');if(box){box.replaceChildren();box.hidden=true}}
function syncDraftChip(){
 const a=S.draftAnchor,k=S.draftKind;
 const has=a&&k&&localStorage.getItem(composerKey(a,k,S.draftEdit))!==null;
 $('draft-chip').hidden=S.drawer==='comment'||!has;
}
function drawer(type){
 if(type!=='files')cancelFileDrag();
 S.manualSelection=false;renderFormulaSelection(null);S.drawer=type;$('drawer').hidden=false;
 $('drawer').classList.toggle('comment-dock',type==='comment');document.body.classList.toggle('comment-open',type==='comment');syncDraftChip();
 for(const t of ['settings','comment','notes','files','citation'])$('drawer-'+t).hidden=t!==type;
 $('drawer-title').textContent=type==='settings'?'阅读设置':type==='files'?'文件':type==='citation'?'参考文献':type==='notes'?(S.notesScope?(wholeScope(S.notesScope.anchor)?'本页批注':'本段批注'):'笔记'):'批注';
 $('selection-tip').hidden=true;
 $('drawer-content')?.scrollTo(0,0);
 if(type==='notes')renderNotes();if(type==='files')renderFiles();
}
function closeDrawer(){cancelFileDrag();S.manualSelection=false;renderFormulaSelection(null);S.drawer=null;$('drawer').style.transform='';$('drawer').classList.remove('comment-dock');document.body.classList.remove('comment-open');$('drawer').hidden=true;syncDraftChip();$('selection-tip').hidden=true;window.getSelection()?.removeAllRanges();renderPageMarks()}
function setComment(kind,anchor,edit=null){
 S.kind=kind;S.anchor=anchor;S.edit=edit?{...edit}:null;S.draftAnchor={...anchor};S.draftKind=kind;S.draftEdit=S.edit;drawer('comment');$('comment-more').open=false;
 renderMathTitle($('anchor-chip'),(S.state.revision_catalog?.[anchor.revision]||anchor.revision)+' · '+((wholeScope(anchor)||anchor.scope==='selection')?scopeLabel(anchor)+(wholeScope(anchor)?' · '+anchorIds(anchor).length+' 段':''):anchor.section+' · '+(anchor.page?'原版 p.'+anchor.page:'页码待核对')));
 $('anchor-quote').textContent=anchorSourceText(anchor);$('note-save').textContent='保存';$('note-status').textContent='';
 $('note-text').placeholder='写下你的意见或问题';
 const draftKey=composerKey(),legacy='pr-draft-'+anchor.revision+'-'+anchor.paragraph+'-'+kind;
 let draft=localStorage.getItem(draftKey);if(!S.edit&&!wholeScope(anchor)&&anchor.scope!=='selection'&&draft===null&&localStorage.getItem(legacy)!==null){draft=localStorage.getItem(legacy);localStorage.setItem(draftKey,draft);localStorage.removeItem(legacy)}
 $('note-text').value=draft!==null?draft:S.edit?.text||'';
 if(S.edit?.localPending)$('note-status').textContent='已保存在手机，联网后同步。';updateComposerActions();renderThread();persistDraftDescriptor();window.getSelection()?.removeAllRanges();renderPageMarks();
}
function openNoteDetail(n){
 if(n.status==='deleted')return;
 const p=n.rev===S.revision?getPara(n.para):stateCache.get(n.rev)?.doc?.paragraphs.find(p=>p.id===n.para);
 const anchor={revision:n.rev,paragraph:n.para,lang:n.lang,page:n.page,section:p?.section||'原文段落',start:n.start,end:n.finish,quote:n.quote};
 if(wholeScope(n))Object.assign(anchor,{scope:n.scope,document_id:n.document_id,block_ids:[...n.block_ids]});
 if(n.scope==='selection')Object.assign(anchor,{scope:n.scope,document_id:n.document_id,selection_lang:n.selection_lang,selection_parts:n.selection_parts,selection_preview:n.selection_preview});
 setComment(n.kind,anchor,{id:n.id,text:n.note,status:n.status,localPending:!!n._localPending});
}
function currentAnchor(){return makeAnchor(getPara(S.current)||S.state.doc.paragraphs[0])}
function selectedAnchor(){
 return ! $('selection-tip').hidden&&isValidSelected(S.selection)?S.selection:null;
}
function selectedOrCurrent(){return selectedAnchor()||currentAnchor()}
function currentPageAnchor(){
 const p=getPara(S.current)||S.state.doc.paragraphs[0],lang=paraLang(p),page=pageFor(p,lang);
 const all=S.state.doc.paragraphs.filter(x=>typeof x[lang]==='string'&&x[lang]);
 let blocks=[],scope='page';
 if(Number.isInteger(page)&&page>=1)blocks=all.filter(x=>pageFor(x,lang)===page);
 if(!blocks.length){
  scope='viewport';
  const top=document.querySelector('.topbar')?.getBoundingClientRect().bottom||0, bottom=document.querySelector('.bottombar')?.getBoundingClientRect().top||innerHeight;
  const visible=all.map((x,i)=>({x,i,r:document.getElementById('para-'+x.id)?.getBoundingClientRect()})).filter(x=>x.r&&x.r.bottom>top&&x.r.top<bottom);
  const current=all.findIndex(x=>x.id===p.id);
  const indices=visible.map(x=>x.i);if(current>=0)indices.push(current);
  if(indices.length)blocks=all.slice(Math.min(...indices),Math.max(...indices)+1);
 }
 if(!blocks.length)return currentAnchor();
 const entry=blocks[0],len=Math.min(160,Array.from(entry[lang]).length);
 return {...makeAnchor(entry,0,len,lang),scope,page:scope==='page'?page:null,document_id:S.state.current_document_id,block_ids:blocks.map(x=>x.id)};
}
function autoReviewLabel(n){
 const j=S.state.auto_review?.jobs?.[n.id];
 if(n._localPending)return n._queueState==='blocked'?'待检查':'手机已保存 · 待同步';if(n._localAck)return '已同步';if(n.status==='deleted')return '已删除';if(n.status==='resolved')return '已完成';
 if(j){if(j.state==='queued'&&j.force_send)return '已安排发送';return ({queued:'待发送',dispatching:'发送中',submitted:'AG处理中',waiting:'等待AG',done:'已处理',failed:'发送失败',uncertain:'发送未确认'})[j.state]||''}
 return n.agent_has_reply||n.agent_reply?'已审阅':'';
}
function renderAutoReview(){
 const a=S.state?.auto_review,summary=$('auto-review-summary'),toggle=$('auto-review-toggle'),previous=$('auto-review-confirm-previous');
 if(!a?.bound){summary.textContent='自动审阅 · 待绑定';toggle.hidden=true;previous.hidden=true;return}
 toggle.hidden=false;toggle.textContent=a.paused?'继续':'暂停';toggle.setAttribute('aria-label',a.paused?'继续自动审阅队列':'暂停自动审阅队列');
 const here=a.queued_by_document?.[S.state.current_document_id]?.count||0;
 summary.textContent='自动审阅 · '+(a.paused?'已暂停':a.inflight?'上一批处理中':a.runtime_ready?'已连接':'等待 AG 启动')+(here?' · 本文 '+here+' 条待发':'');
 previous.hidden=!a.stale_outdated;
}
$('auto-review-confirm-previous').onclick=async()=>{
 if(!window.confirm('只有在 AntiGravity 中确认上一批已结束或不再处理时，才释放已失效的旧任务。确定吗？'))return;
 const b=$('auto-review-confirm-previous');b.disabled=true;
 try{S.state={...S.state,auto_review:await post('/api/auto-review/control',{action:'confirm_previous',confirmed:true})};renderNotes()}
 catch(e){shortFeedback('操作未完成：'+e.message)}finally{b.disabled=false;refresh().catch(()=>{})}
};
$('auto-review-toggle').onclick=async()=>{
 const a=S.state?.auto_review;if(!a?.bound)return;const b=$('auto-review-toggle');b.disabled=true;
 try{S.state={...S.state,auto_review:await post('/api/auto-review/control',{action:a.paused?'resume':'pause'})};renderAutoReview();renderNotes()}
 catch(e){shortFeedback('状态未修改，请重试。')}finally{b.disabled=false;refresh().catch(()=>{})}
};
function noteCard(n,simple=false){
 const c=elem('div','note-card');
 if(n.status!=='deleted'){c.dataset.editable='true';c.onclick=()=>openNoteDetail(n);}
 const meta=elem('div','note-meta'),metaText=elem('span','',[(n.rev!==S.revision?'历史版本':''),((wholeScope(n)||n.scope==='selection')?scopeLabel(n):(n.page?'p.'+n.page:'页码待核对')),n.lang==='zh'?'中文':'EN',noteTime(n)].filter(Boolean).join(' · '));metaText.title=(S.state.revision_catalog?.[n.rev]||n.rev)+' · '+new Date(n.created*1000).toLocaleString();
 meta.append(metaText,elem('span','auto-review-note-state',autoReviewLabel(n)));
 c.dataset.noteId=n.id;
 c.append(meta,elem('div','note-quote',n.scope==='selection'?n.selection_preview:wholeScope(n)?anchorIds(n).length+' 段 · '+n.quote+(n.quote.length>=160?'…':''):n.quote),elem('div','note-body',n.note));
 if(!simple){
  const actions=elem('div','note-actions');const go=elem('button','','定位原文');const jump=async()=>{closeDrawer();if(n.rev!==S.revision||n.lang!==S.lang){await loadRevision(n.rev,{position:n.para,language:n.lang})}locate(n.para,'smooth')};go.onclick=jump;actions.onclick=e=>e.stopPropagation();
  const status=elem('button','',n.status==='deleted'?'恢复':n.status==='resolved'?'恢复':'完成');status.onclick=async()=>{try{await post('/api/notes/status',{id:n.id,status:n.status==='deleted'||n.status==='resolved'?'saved':'resolved'});await refresh()}catch(e){showError(e)}};
  actions.append(go);
  if(n._localPending){
   if(n._queueState==='blocked'){const retry=elem('button','','重试');retry.onclick=()=>{const e=outboxEntries().find(e=>e.id===n._outboxId);if(e){putOutbox({...e,state:'pending',error:null});outboxStatusChanged();retryOutbox(0)}};actions.append(retry)}
   c.append(actions);return c;
  }
  actions.append(status);
  const job=S.state.auto_review?.jobs?.[n.id];
  if(n.status==='saved'&&job&&['failed','uncertain','waiting'].includes(job.state)){
   const retry=elem('button','','重试发送');retry.onclick=async()=>{if(!window.confirm('上一批发送结果可能未确认。已核实 AntiGravity 中没有完成回复，确定重试该批吗？'))return;retry.disabled=true;try{S.state={...S.state,auto_review:await post('/api/auto-review/control',{action:'retry',job:job.job,confirmed:true})};renderNotes()}catch(e){shortFeedback('重试未开始：'+e.message)}finally{retry.disabled=false;refresh().catch(()=>{})}};actions.append(retry)
  }
  if(n.status!=='deleted'){const del=elem('button','note-delete','删除');del.onclick=()=>deleteNote(n);actions.append(del)}
  c.append(actions);
 }
 return c;
}
let pendingUndo=null,undoTimer=null;
async function deleteNote(n,{detail=false}={}){
 try{
  await post('/api/notes/status',{id:n.id,status:'deleted'});
  if(detail){
   localStorage.removeItem(editKey(n.id));S.draftEdit=null;S.draftAnchor=null;
   if(S.notesScope&&(S.notesScope.anchor.revision!==n.rev||!anchorIds(S.notesScope.anchor).some(id=>anchorIds(n).includes(id))))S.notesScope=null;
   closeDrawer();S.filter='all';drawer('notes');
  }
  pendingUndo={id:n.id,status:n.status};
  $('note-undo').hidden=false;clearTimeout(undoTimer);
  undoTimer=setTimeout(()=>{$('note-undo').hidden=true;pendingUndo=null},10000);
  await refresh();
  return true;
 }catch(e){showError(e);return false}
}
$('undo-delete').onclick=async()=>{
 const u=pendingUndo;if(!u)return;
 try{await post('/api/notes/status',u);pendingUndo=null;clearTimeout(undoTimer);$('note-undo').hidden=true;await refresh()}catch(e){showError(e)}
};
function renderThread(){
 const box=$('thread');box.replaceChildren();
 const rows=paragraphNotes(S.anchor);
 const history=$('paragraph-history');history.hidden=!rows.length;history.textContent=(wholeScope(S.anchor)?'本页 ':'本段 ')+rows.length+' 条';
 if(rows.length){rows.filter(n=>n.id!==S.edit?.id).forEach(n=>box.append(noteCard(n,true)))}
}
function renderNotes(){
 renderAutoReview();renderOutbox();outboxDisplay();
 const rows=chronological(visibleNotes().filter(n=>(currentFile()?.revisions||[S.revision]).includes(n.rev)));
 const count=rows.filter(n=>n.status!=='deleted').length;$('notes-count').textContent=count?' ('+count+')':'';
 document.querySelectorAll('[data-note-count]').forEach(e=>{const match=rows.filter(n=>n.rev===S.revision&&n.status!=='deleted'&&anchorIds(n).includes(e.dataset.noteCount)&&(!wholeScope(n)||n.lang===paraLang(getPara(e.dataset.noteCount))));const count=match.length;const pages=match.filter(wholeScope).length;e.textContent=count?(pages===count?count+' 条整页批注':count+' 条批注'):'';e.parentElement.hidden=!count});
 renderPageMarks();
 const list=$('notes-list');list.replaceChildren();
 const scope=S.notesScope;const scoped=scope?paragraphNotes(scope.anchor):null;
 $('paragraph-notes-bar').hidden=!scope;$('notes-filterbar').hidden=!!scope;
 if(scope){$('paragraph-notes-count').textContent=scoped.length+' 条 · 从早到晚';$('paragraph-notes-new').textContent='新增批注'}
 const completed=n=>!n._localPending&&(n.status==='resolved'||S.state.auto_review?.jobs?.[n.id]?.state==='done'||n.agent_has_reply);
 const filtered=scoped||rows.filter(n=>S.filter==='deleted'?n.status==='deleted':n.status!=='deleted'&&(S.filter==='all'||(S.filter==='open'?!completed(n):completed(n))));
 if(!filtered.length)list.append(elem('p','empty',scope?(wholeScope(scope.anchor)?'本页没有批注。':'本段没有批注。'):'这里还没有批注。长按正文即可开始。'));
 else filtered.forEach(n=>list.append(noteCard(n)));
 for(const f of ['all','open','done','deleted'])$('notes-'+f).classList.toggle('selected',S.filter===f);
 if(S.drawer==='comment')renderThread();
}
function showError(e){$('note-status').textContent='操作未完成：'+e.message;console.warn(e)}
let switchSequence=0;async function loadRevision(rev,options={}){
 remember();const n=++switchSequence;const cached=stateCache.get(rev)||await readDiskState(rev);if(n!==switchSequence)return;
 if(cached){
  S.state={...cached,documents:S.state?.documents||cached.documents,notes:S.state?.notes||cached.notes,revision_catalog:S.state?.revision_catalog||cached.revision_catalog,auto_review:S.state?.auto_review||cached.auto_review};
  render(options.position,options.language); // A cache hit is not a network disconnect.
  get('/api/status?rev='+encodeURIComponent(rev)).then(st=>{if(n!==switchSequence||S.revision!==rev)return;S.state={...S.state,...st};reconcileAcknowledgedNotes(st.notes);S.cached=false;cacheState(S.state);scheduleDiskState(S.state);renderNotes();renderFiles();showUpdate();setConnection(true)}).catch(e=>{if(n===switchSequence)handleSyncError(e)});
  return;
 }
 $('connection').lastChild.textContent=' 正在加载文件…';
 const state=await get('/api/state'+(rev?'?rev='+encodeURIComponent(rev):''),14000);if(n!==switchSequence)return;
 S.state=state;reconcileAcknowledgedNotes(state.notes);S.cached=false;scheduleDiskState(state);render(options.position,options.language);setConnection(true);
}
let refreshPromise=null,fallbackTimer=null,startupTimer=null,startupDelay=700,bootPromise=null;
function handleSyncError(e){
 if(e?.status!==401){
  const now=Date.now();if(!syncFailureStart)syncFailureStart=now;syncFailures++;
  if(syncFailures>=2&&now-syncFailureStart>=1000){if(S.state)S.cached=true;setConnection(false)}
  else scheduleFallback(1200);
  return;
 }
 if(S.state)S.cached=true;setConnection(false);
 if(e?.status===401){
  authRequired=true;clearTimeout(outboxTimer);S.event?.close();S.event=null;clearTimeout(fallbackTimer);fallbackTimer=null;
  $('initial-skeleton').hidden=true;$('login').hidden=false;$('main').hidden=true;$('login-error').textContent='访问会话已过期，请重新验证。配对已保留。';
 }
}
async function refresh(){
 if(refreshPromise)return refreshPromise;
 if(!S.state||!S.revision)return;
 const rev=S.revision,prev=S.state.event,prevReview=JSON.stringify(S.state.auto_review?.jobs||{});
 refreshPromise=(async()=>{
  try{
   const next=await get('/api/status?rev='+encodeURIComponent(rev),5000);
   if(S.revision!==rev)return;
   S.state={...S.state,...next};reconcileAcknowledgedNotes(next.notes);S.cached=false;cacheState(S.state);scheduleDiskState(S.state);renderAutoReview();if(next.event!==prev||JSON.stringify(next.auto_review?.jobs||{})!==prevReview){renderNotes();renderFiles()}
   showUpdate();setConnection(true);
  }catch(e){handleSyncError(e);throw e}
  finally{refreshPromise=null}
 })();
 return refreshPromise;
}
function scheduleFallback(delay=connectionOnline?8000:1300){
 clearTimeout(fallbackTimer);
 if(!S.state||$('main').hidden)return;
 fallbackTimer=setTimeout(async()=>{
   fallbackTimer=null;
   if(!document.hidden&&S.state&&!$('main').hidden)try{await refresh()}catch(e){}
   if(!fallbackTimer&&S.state&&!$('main').hidden)scheduleFallback();
 },delay);
}
function startFallback(){if(!fallbackTimer)scheduleFallback()}
function connectEvents(){
 if(S.event)S.event.close();S.event=null;
 if(document.hidden||authRequired)return;
 startFallback();
 if(!window.EventSource)return;
 try{
  S.event=new EventSource('/api/events?after='+S.state.event);
  // A live SSE socket is not sufficient proof of fresh manuscript state.
  S.event.onopen=()=>refresh().catch(()=>{});
  S.event.onerror=()=>{refresh().catch(()=>{})}; // server rotates SSE normally; only failed status requests mark offline
  S.event.addEventListener('update',()=>refresh().catch(()=>{}));
 }catch(e){console.info('HTTP sync fallback is active')}
}
function showReaderState(st,fromDisk=false){
 const same=S.state?.doc?.revision===st.doc.revision&&!$('main').hidden;
 S.state=st;if(!fromDisk)reconcileAcknowledgedNotes(st.notes);S.cached=fromDisk;
 $('initial-skeleton').hidden=true;$('login').hidden=true;$('main').hidden=false;
 if(!same){render();restoreSavedDraft()}else{cacheState(st);renderNotes();renderFiles();setConnection(!fromDisk)}
 if(fromDisk){setConnection(false);outboxDisplay()}else{authRequired=false;scheduleDiskState(st);setConnection(true);connectEvents();queuePendingRetry()}
}
async function openReader(){
 const rev=localStorage.getItem('pr-last-revision'),openingSwitch=switchSequence;
 if(!authRequired&&(!S.state||$('main').hidden)){
  const cached=await readDiskState(rev)||await readDiskState(null);
  if(cached&&!authRequired)showReaderState(cached,true);retryOutbox(1200);
 }
 let st;
 try{st=await get('/api/state'+(rev?'?rev='+encodeURIComponent(rev):''),14000)}
 catch(e){if(e.status!==404)throw e;st=await get('/api/state',14000)}
 if(!localStorage.getItem('pr-source-view-upgrade-v1')&&st.doc.source_kind==='pdf-text-extract'&&st.latest!==st.doc.revision){
  st=await get('/api/state?rev='+encodeURIComponent(st.default_revision||st.latest),14000);
 }
 localStorage.setItem('pr-source-view-upgrade-v1','done');clearTimeout(startupTimer);startupTimer=null;startupDelay=700;
 // Never replace a file the user has opened while the initial request was in flight.
 if(switchSequence!==openingSwitch&&S.state?.doc?.revision&&S.revision!==st.doc.revision&&!$('main').hidden){scheduleDiskState(st);refresh().catch(()=>{});return}
 showReaderState(st,false);
}
function retryStartup(){
 clearTimeout(startupTimer);
 startupTimer=setTimeout(()=>bootReader(),startupDelay);
 startupDelay=Math.min(4000,startupDelay*2);
}
async function bootReader(){
 if(bootPromise)return bootPromise;
 bootPromise=(async()=>{try{await openReader()}catch(e){
  if(e.status===401){handleSyncError(e);$('login-error').textContent='请验证访问密钥。配对与待同步批注已保留。';return}
  if(S.state&&!$('main').hidden){S.cached=true;setConnection(false);scheduleFallback(1300);retryOutbox(5000);return}
  $('main').hidden=true;$('login').hidden=true;$('initial-skeleton').hidden=false;$('skeleton-status').textContent='正在连接…';retryStartup();
 }finally{bootPromise=null}})();return bootPromise;
}
// Called only after the Android app has downloaded and verified a new
// static UI shell. Preserve the exact reading position, pending local saves
// and drafts; never swap a page while an editor or selection is active.
window.paperreaderPrepareUiUpdate=()=>{
 const selection=window.getSelection();
 if(S.drawer||outboxRunning||fileDrag?.active||fileOrderBusy||S.manualSelection||(selection&&!selection.isCollapsed)||!$('pdf-preview').hidden)return false;
 remember();return true;
};
window.paperreaderTransportRestored=()=>{
 if(S.state&&!$('main').hidden){if(!S.event||S.event.readyState===2)connectEvents();refresh().then(()=>queuePendingRetry()).catch(()=>{});retryOutbox(0);return true}
 clearTimeout(startupTimer);startupTimer=null;startupDelay=700;bootReader();return false;
};
window.paperreaderTransportLost=()=>{if(S.state){clearTimeout(transportLossTimer);transportLossTimer=setTimeout(()=>{refresh().catch(()=>{});scheduleFallback(1000)},1500)}};
$('connection').onclick=()=>{if(S.state&&!$('main').hidden){refresh().catch(()=>{});scheduleFallback(200)}else window.paperreaderTransportRestored()};
async function authenticate(token,remember=false){
 try{
  await post('/api/auth',{token,remember});authRequired=false;history.replaceState(null,'',location.pathname);$('token').value='';
  await bootReader();
 }catch(e){
  $('initial-skeleton').hidden=true;$('main').hidden=true;$('login').hidden=false;
  $('login-error').textContent=e.status===401?'访问密钥无效。':'暂时无法连接，原配对与笔记仍保留；网络恢复后重试。';
  history.replaceState(null,'',location.pathname);
 }
}
window.addEventListener('scroll',readPosition,{passive:true});
document.addEventListener('visibilitychange',()=>{if(document.hidden){remember();if(S.drawer==='comment')persistDraftDescriptor();if(S.event){S.event.close();S.event=null}clearTimeout(fallbackTimer);fallbackTimer=null;return}if(authRequired)return;if(S.state&&!$('main').hidden){connectEvents();refresh().then(()=>{refreshFigureImages();scheduleFigurePrefetch()}).catch(()=>{});retryOutbox(0)}else bootReader()});
window.addEventListener('online',()=>{if(authRequired)return;if(S.state&&!$('main').hidden){refresh().catch(()=>{});retryOutbox(0)}else bootReader()});
document.addEventListener('selectionchange',()=>setTimeout(checkSelection,20));
for(const id of ['selection-note','selection-clear','current-comment']){
 $(id).addEventListener('pointerdown',e=>{
  const a=selectionFromDOM()||selectedAnchor();if(a){selectionAction={id,anchor:a,at:Date.now()};e.preventDefault()}
 });
 $(id).addEventListener('pointercancel',()=>{selectionAction=null});
}
$('selection-note').onclick=()=>{const a=selectionAtAction('selection-note');if(a)setComment('note',a)};
$('selection-clear').onclick=()=>{S.manualSelection=false;renderFormulaSelection(null);S.selection=null;selectionAction=null;lastSelected=null;window.getSelection()?.removeAllRanges();$('selection-tip').hidden=true};
$('current-comment').onclick=()=>{const a=selectionAtAction('current-comment');if(a)setComment('note',a);else commentEntry('note',currentAnchor())};
$('files').onclick=()=>drawer('files');
let dragStart=null;
const handle=$('drawer-handle');handle.addEventListener('pointerdown',e=>{dragStart={y:e.clientY,t:Date.now()};try{handle.setPointerCapture(e.pointerId)}catch(_){}$('drawer').classList.add('dragging')});
window.addEventListener('pointermove',e=>{if(dragStart)$('drawer').style.transform='translate(-50%,'+Math.max(0,e.clientY-dragStart.y)+'px)'});
function endDrag(e){if(!dragStart)return;const dy=e.clientY-dragStart.y;const dt=Date.now()-dragStart.t;dragStart=null;$('drawer').classList.remove('dragging');$('drawer').style.transform='';if(dy>65||(dy>28&&dt<220)||Math.abs(dy)<4)closeDrawer()}
window.addEventListener('pointerup',endDrag);window.addEventListener('pointercancel',()=>{dragStart=null;$('drawer').style.transform=''});handle.onkeydown=e=>{if(e.key==='Enter'||e.key===' ')closeDrawer()};
$('search-library').onclick=async()=>{const q=$('library-search').value.trim();if(!q)return;const r=$('library-results');r.hidden=false;r.replaceChildren(elem('p','','正在检索…'));try{const d=await get('/api/search?q='+encodeURIComponent(q));r.replaceChildren();for(const h of d.matches){const item=elem('button','search-hit');item.append(titleElem('strong','',h.title+' · '+h.section),elem('p','',h.snippet));item.onclick=async()=>{closeDrawer();await loadRevision(h.revision,{position:h.paragraph,language:h.lang});locate(h.paragraph)};r.append(item)}if(!d.matches.length)r.append(elem('p','','未找到匹配内容。'))}catch(e){r.replaceChildren(elem('p','','检索暂不可用。'))}};
$('library-search').onkeydown=e=>{if(e.key==='Enter')$('search-library').click()};$('library-search').oninput=()=>{cancelFileDrag();if(!$('library-search').value.trim()){$('library-results').hidden=true;$('library-results').replaceChildren()}};
$('import-file').onchange=()=>{const f=$('import-file').files?.[0];$('import-submit').disabled=!f;$('import-status').textContent=f?f.name+' · '+(f.size/1024/1024).toFixed(2)+' MiB，点击导入确认。':'仅导入你明确选中的文件，保存于家中电脑。'};
$('import-submit').onclick=async()=>{
 const f=$('import-file').files?.[0];if(!f)return;const limit=/\.pdf$/i.test(f.name)?25*1024*1024:2*1024*1024;
 if(!/\.(pdf|md|markdown)$/i.test(f.name)||f.size<=0||f.size>limit){$('import-status').textContent='仅支持 PDF≤25 MiB、Markdown≤2 MiB。';return}
 $('import-submit').disabled=true;$('import-status').textContent='正在导入并校验文档规范…';
 const ctrl=new AbortController(),timer=setTimeout(()=>ctrl.abort(),120000);
 try{
  const r=await fetch('/api/import',{method:'POST',headers:{'Content-Type':'application/octet-stream','X-PaperReader-File':encodeURIComponent(f.name)},body:f,signal:ctrl.signal});
  const d=await r.json();if(!r.ok)throw Error(d.error||'导入未完成');
  $('import-file').value='';$('import-status').textContent=d.duplicate?'已有相同文件，已打开。':'导入成功。';closeDrawer();await loadRevision(d.revision);
 }catch(e){$('import-status').textContent='未导入：'+e.message;$('import-submit').disabled=false}finally{clearTimeout(timer)}
};
function renderPageMarks(){
 if(!S.state)return;
 const saved=new Set(visibleNotes().filter(n=>n.rev===S.revision&&n.lang===S.lang&&n.status!=='deleted'&&wholeScope(n)).flatMap(anchorIds));
 const a=S.drawer==='comment'?S.anchor:null,active=new Set(a?.revision===S.revision&&a.lang===S.lang&&wholeScope(a)?anchorIds(a):[]);
 document.querySelectorAll('.para').forEach(e=>{e.classList.toggle('page-annotated',saved.has(e.dataset.id));e.classList.toggle('page-anchor-active',active.has(e.dataset.id))});
}
// Compatibility for text returned by an older app's already-started recording.
// There is no new recording entry point, microphone access or ASR submission.
window.paperreaderVoiceResult=(id,text)=>{
 let ticket;try{ticket=JSON.parse(localStorage.getItem('pr-voice-ticket-'+id))}catch(e){}
 if(!ticket||typeof text!=='string'||!text.trim())return true;
 const key=composerKey(ticket.anchor,ticket.kind,ticket.edit||null),old=localStorage.getItem(key)??ticket.edit?.text??'';
 try{
  const value=(old+(old?'\n':'')+text.trim()).slice(0,2000);localStorage.setItem(key,value);
  localStorage.setItem(ACTIVE_DRAFT,JSON.stringify({anchor:ticket.anchor,kind:ticket.kind,edit:ticket.edit||null,key}));
  localStorage.removeItem('pr-voice-ticket-'+id);
  if(S.drawer==='comment'&&composerKey()===key){$('note-text').value=value;updateComposerActions()}
  return true;
 }catch(e){return false}
};
window.addEventListener('beforeunload',()=>{remember();if(S.drawer==='comment')persistDraftDescriptor()});
$('page-comment').onclick=()=>setComment('note',currentPageAnchor());
$('drawer-close').onclick=closeDrawer;$('settings').onclick=()=>drawer('settings');$('notes').onclick=()=>{S.notesScope=null;drawer('notes')};
$('paragraph-history').onclick=()=>{if(S.anchor)openParagraphNotes(S.anchor,S.kind)};
$('paragraph-notes-new').onclick=()=>{if(S.notesScope)setComment('note',S.notesScope.anchor)};
$('note-text').oninput=()=>{
 if(S.anchor){const value=$('note-text').value,key=composerKey();if(S.edit&&value.trim()===S.edit.text||!S.edit&&!value)localStorage.removeItem(key);else localStorage.setItem(key,value)}
 $('note-status').textContent='';persistDraftDescriptor();updateComposerActions();
};
$('draft-chip').onclick=()=>{if(S.draftAnchor)setComment(S.draftKind,S.draftAnchor,S.draftEdit||null)};
$('note-detail-delete').onclick=async()=>{
 const edit=S.edit,n=edit&&!edit.localPending&&visibleNotes().find(n=>n.id===edit.id&&n.status!=='deleted');if(!n)return;
 if(!window.confirm('删除这条批注？删除后仍可在“已删除”中恢复。'))return;
 const key=composerKey();savingComposers.add(key);updateComposerActions();
 try{await deleteNote(n,{detail:true})}finally{savingComposers.delete(key);updateComposerActions()}
};
let toastTimer=null;
function shortFeedback(text){clearTimeout(toastTimer);$('status-toast').textContent=text;$('status-toast').hidden=false;toastTimer=setTimeout(()=>$('status-toast').hidden=true,1800)}
$('note-save').onclick=()=>{
 const text=$('note-text').value.trim();if(!text||$('note-save').disabled)return;
 const anchor={...S.anchor},kind=S.kind,edit=S.edit?{...S.edit}:null,draftKey=composerKey(anchor,kind,edit);
 try{
  persistDraftDescriptor();savingComposers.add(draftKey);updateComposerActions();
  const payload=edit?{id:edit.id,text,expected:edit.text}:{...anchor,kind,text};
  const queued=outboxEntries(),existing=queued.find(e=>e.type===(edit?'edit':'create')&&(edit?JSON.stringify(e.payload)===JSON.stringify(payload):JSON.stringify({...e.payload,id:undefined})===JSON.stringify(payload)));
  const id=existing?.id||(globalThis.crypto?.randomUUID?.()||('note-'+Date.now()+'-'+Math.random().toString(36).slice(2)));
  const created=existing?.created||Math.max(Date.now(),...queued.map(e=>e.created+1),...ackEntries().map(e=>e.created+1));
  const record={id,type:edit?'edit':'create',created,payload:edit?payload:{...payload,id},anchor,kind,draftKey,state:'pending'};
  putOutbox(record);
  // Always return to reading immediately after durable local persistence,
  // even while offline. Server delivery is a separate process.
  const val=localStorage.getItem(draftKey);if(val===null||val.trim()===text)localStorage.removeItem(draftKey);
  $('note-text').value='';persistDraftDescriptor();remember();closeDrawer();shortFeedback('已保存在手机');
  syncDraftChip();outboxStatusChanged();retryOutbox(0);
 }catch(e){$('note-status').textContent='未能保存到本机，草稿仍在，请勿关闭：'+e.message}
 finally{savingComposers.delete(draftKey);updateComposerActions()}
};
$('prev').onclick=()=>{const i=S.state.doc.paragraphs.findIndex(x=>x.id===S.current);if(i>0)locate(S.state.doc.paragraphs[i-1].id,'smooth')};
$('next').onclick=()=>{const i=S.state.doc.paragraphs.findIndex(x=>x.id===S.current);if(i+1<S.state.doc.paragraphs.length)locate(S.state.doc.paragraphs[i+1].id,'smooth')};
function changeSize(v){const id=S.current;S.size=Math.max(16,Math.min(30,v));applyPrefs();if(id)requestAnimationFrame(()=>locate(id))}
$('font-minus').onclick=()=>changeSize(S.size-1);$('font-plus').onclick=()=>changeSize(S.size+1);$('font-size').oninput=e=>changeSize(Number(e.target.value));$('line-height').oninput=e=>{const id=S.current;S.line=Number(e.target.value);applyPrefs();if(id)requestAnimationFrame(()=>locate(id))};
for(const align of ['justify','start'])$('align-'+align).onclick=()=>{remember();let saved;try{saved=JSON.parse(localStorage.getItem('pr-position-'+S.revision+'-'+S.lang))}catch(e){}const id=S.current;S.align=align;applyPrefs();if(id)requestAnimationFrame(()=>restorePosition(id,saved));};
for(const lang of ['zh','en'])$('lang-'+lang).onclick=()=>{remember();render(S.current,lang)};

document.querySelectorAll('button[data-theme]').forEach(e=>e.onclick=()=>{S.theme=e.dataset.theme;applyPrefs()});
for(const f of ['all','open','done','deleted'])$('notes-'+f).onclick=()=>{S.filter=f;renderNotes()};
$('revision-picker').onchange=async e=>{closeDrawer();await loadRevision(e.target.value)};
$('update-btn').onclick=async()=>{const id=S.current;closeDrawer();await loadRevision(S.state.latest);if(id&&getPara(id))locate(id)};
$('logout').onclick=async()=>{await post('/api/logout',{});authRequired=true;S.event?.close();await clearReadingCache();location.reload()};
$('login-form').onsubmit=e=>{e.preventDefault();authenticate($('token').value,$('remember-session')?.checked===true)};
(async()=>{
 migratePendingOutbox();outboxDisplay();
 const token=new URLSearchParams(location.hash.slice(1)).get('key');
 if(token){await authenticate(token);return}
 await bootReader()
})();

// Native app only: exact URL intercepted locally by the Android reader; no JS bridge.
const mobileConnection=$('mobile-connection');
if(mobileConnection&&/PaperReaderAndroid\/0\.2/.test(navigator.userAgent)){
  mobileConnection.hidden=false;
  mobileConnection.onclick=()=>{window.location.href='paperreader://connection/settings'};
}

// Original PDF page, rendered on demand from an approved immutable local snapshot.
let originalPage=1,originalLang='zh';
function showOriginalPage(page){
 const d=S.state?.doc,info=d?.pdfs?.[originalLang];if(!info)return;
 originalPage=Math.max(1,Math.min(info.count,page||1));
 $('pdf-caption').textContent='原版 '+(originalLang==='zh'?'中文':'English')+' · '+originalPage+' / '+info.count;
 $('pdf-img').src='/api/original-page?rev='+encodeURIComponent(d.revision)+'&lang='+originalLang+'&page='+originalPage;
 $('pdf-prev').disabled=originalPage<=1;$('pdf-next').disabled=originalPage>=info.count;
 $('pdf-preview').hidden=false;
}
$('pdf-link').addEventListener('click',e=>{
 if(!S.state?.doc.pdfs)return;
 e.preventDefault();
 const p=getPara(S.current)||S.state.doc.paragraphs[0],lang=paraLang(p);
 originalLang=S.state.doc.pdfs[lang]?lang:Object.keys(S.state.doc.pdfs)[0];
 showOriginalPage(pageFor(p,originalLang)||1);
});
$('pdf-close').onclick=()=>{$('pdf-preview').hidden=true;$('pdf-img').removeAttribute('src')};
$('pdf-prev').onclick=()=>showOriginalPage(originalPage-1);
$('pdf-next').onclick=()=>showOriginalPage(originalPage+1);
