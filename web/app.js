const $ = (id) => document.getElementById(id);
const kinds = {tasks:'任务',checkpoints:'检查点',knowledge:'知识',evidence:'证据'};
const labels = {in_progress:'进行中',blocked:'受阻',completed:'已完成',abandoned:'已放弃',candidate:'候选',active:'已接受',disputed:'有争议',superseded:'已替代',retracted:'已撤回',available:'可读取',purged:'正文已清除',missing:'记录缺失',unknown:'待核验',unchanged:'未变化',changed:'已变化',ownership_changed:'归属已变化',planned:'计划中',executed_unverified:'已执行待验证',verified:'已验证',failed:'失败',known:'已知',consistent_for_observed_files:'已观测文件一致'};
const fields = {goal:'目标',scope:'范围',stage:'阶段',completion_conditions:'完成条件',progress:'进展',attempts:'尝试记录',verifications:'验证',unresolved_operations:'未结操作',blockers:'阻碍',next_steps:'下一步',no_references_reason:'无固定引用的原因',workspace:'保存时工作区',workspace_id:'工作区 ID',schema_version:'快照版本',description:'说明',state:'状态',artifacts:'产物',conditions:'适用条件',method:'方法',reason:'原因',result:'结果',verification_refs:'验证引用',evidence_ids:'证据 ID',host:'宿主',operation_id:'操作 ID',possible_side_effects:'可能影响',verification_method:'验证方式',observed_at:'观测时间',branch:'分支',head:'提交',base_commit:'基准提交',related_files:'相关文件',consistency:'一致性',value:'内容',path:'路径',sha256:'SHA-256',source:'来源',observation:'观测内容',origin_observation_id:'来源观测 ID',purpose:'用途',selection:'采用方式',content_sha256:'内容 SHA-256',knowledge_id:'知识 ID',evidence_id:'证据 ID',source_revision:'来源版本',revision:'版本',path_prefix:'路径范围',claim:'知识正文',metadata:'元数据',acceptance_basis:'接受依据',rationale:'理由',agent_report:'代理报告',status:'状态',created_at:'保存时间',key:'知识标识',id:'ID',replaces:'替代记录',evidence_refs:'证据引用',reported_by_workflow:'提交工作流',accepted_by_workflow:'接受工作流',search_tags:'检索标签',source_kind:'来源类型'};
const statusOptions = {tasks:['in_progress','blocked','completed','abandoned'],knowledge:['candidate','active','disputed','superseded','retracted'],evidence:['available','purged']};
const projectNames = new Map();
let state = readRoute(), listController, detailController, projectController, activeListKey = '', nextCursor = null, projectCursor = null, projectBusy = false, projectSearchTimer, searchTimer, toastTimer;
let sourceReady = false;
function el(tag, className, text) { const node = document.createElement(tag); if(className) node.className=className; if(text!==undefined) node.textContent=String(text); return node; }
function button(text, action, className='') {const b=el('button',className,text);b.type='button';b.addEventListener('click',action);return b;}
function readRoute() { const p=new URLSearchParams(location.hash.slice(1));return {project:p.get('project')||'',kind:kinds[p.get('kind')]?p.get('kind'):'tasks',q:p.get('q')||'',status:p.get('status')||'',workspace:p.get('workspace')||'',history:p.get('history')==='true',id:p.get('id')||'',recordProject:p.get('recordProject')||p.get('project')||'',revision:p.get('revision')||''}; }
function navigate(patch, replace=false) { clearTimeout(searchTimer);const next={...state,...patch};const p=new URLSearchParams();for(const [key,value] of Object.entries(next))if(value) p.set(key,String(value));const hash='#'+p.toString();if(replace) {history.replaceState(null,'',hash);route();}else if(location.hash!==hash)location.hash=hash;else route(); }
function filtersKey(s) {return JSON.stringify([s.project,s.kind,s.q,s.status,s.workspace,s.history]);}
function url(path,query={}) {const u=new URL(path,location.origin);for(const [key,value] of Object.entries(query)) if(value!==undefined&&value!==null&&value!=='')u.searchParams.set(key,String(value));return u;}
async function api(path,query={},signal) {const response=await fetch(url('/api/v1/'+path,query),{signal,cache:'no-store'});let body;try {body=await response.json();}catch(e) {if(e.name==='AbortError')throw e;throw new Error('服务返回了无法读取的响应');}if(!response.ok)throw new Error(body.error||('请求失败：'+response.status));return body;}
function date(value) {if(!value)return '尚无保存时间';const d=new Date(value);return Number.isNaN(d.getTime())?String(value):d.toLocaleString('zh-CN',{hour12:false});}
function badge(value) {return el('span','badge'+(['purged','missing','unknown','disputed','retracted','failed'].includes(value)?' warn':''),labels[value]||value);}
function message(target,text,error=false) {target.replaceChildren(el('div','notice'+(error?' error':''),text));}
function toast(text) {clearTimeout(toastTimer);$('toast').textContent=text;$('toast').hidden=false;toastTimer=setTimeout(()=>$('toast').hidden=true,2600);}
async function copy(text) {try {await navigator.clipboard.writeText(text);toast('已复制');}catch {toast('浏览器未允许复制，请选中文本复制');}}
function emptySelection() {return {id:'',recordProject:'',revision:''};}
function openRecord(item,kind=state.kind) {navigate({...kind!==state.kind?{status:'',workspace:'',history:kind==='knowledge'}:{},id:item.id,recordProject:item.project_id,kind,revision:['knowledge','evidence'].includes(kind)?String(item.revision||''):''});if(innerWidth<=900)window.scrollTo({top:0});}
function projectName(id) {return projectNames.get(id)||id;}
async function loadProjects(reset=true) {
  if(!sourceReady)return;
  if(reset){projectController?.abort();projectController=new AbortController();projectCursor=null;$('projects').replaceChildren();}else if(projectBusy)return;
  const signal=projectController.signal;projectBusy=true;$('more-projects').disabled=true;
  try {
    const page=await api('projects',{q:$('project-search').value,limit:50,cursor:projectCursor},signal);
    for(const p of page.items){projectNames.set(p.id,p.name);const b=button('',()=>navigate({project:p.id,workspace:'',...emptySelection()}),'project');b.dataset.project=p.id;b.title=p.location;b.append(el('strong','',p.name),el('small','',p.location),el('small','',p.task_count+' 个任务 · '+p.workspace_count+' 个工作区'));$('projects').append(b);}
    if(reset&&!page.items.length)$('projects').append(el('div','empty','没有匹配的项目'));
    projectCursor=page.next_cursor;$('more-projects').hidden=!page.has_more;markSelected();
  }catch(e){if(e.name!=='AbortError'){message($('projects'),e.message,true);$('more-projects').hidden=true;}}
  finally{if(!signal.aborted){projectBusy=false;$('more-projects').disabled=false;}}
}
function markSelected() {
  $('all-projects').classList.toggle('selected',!state.project);$('all-projects').setAttribute('aria-current',String(!state.project));
  for(const b of document.querySelectorAll('[data-project]')){const selected=b.dataset.project===state.project;b.classList.toggle('selected',selected);b.setAttribute('aria-current',String(selected));}
  for(const b of document.querySelectorAll('[data-record]')){const selected=b.dataset.record===state.recordProject+':'+state.id+':'+state.revision;b.classList.toggle('selected',selected);b.setAttribute('aria-current',String(selected));}
}
function fillFilters() {
  $('query').value=state.q;
  $('status').replaceChildren(new Option('全部状态',''),...(statusOptions[state.kind]||[]).map(s=>new Option(labels[s]||s,s)));
  $('status').value=state.status;$('status').parentElement.hidden=!statusOptions[state.kind];
  $('workspace').parentElement.hidden=!state.project||state.kind==='evidence';
  $('history-label').hidden=state.kind!=='knowledge';$('history').checked=state.history;
  for(const b of document.querySelectorAll('[data-kind]'))b.setAttribute('aria-current',String(b.dataset.kind===state.kind));
  $('list-caption').textContent=kinds[state.kind]+' · '+(state.q?'字面搜索':'按记录 ID 排序');
}
async function projectMetadata(signal) {
  $('project-title').textContent=state.project?projectName(state.project):'全部项目';
  $('project-info').hidden=!state.project;$('project-metadata').replaceChildren();$('workspace').replaceChildren(new Option('全部工作区',''));
  if(!state.project)return;
  const p=await api('projects/'+encodeURIComponent(state.project),{},signal);
  projectNames.set(p.id,p.name);$('project-title').textContent=p.name;
  if(p.merged_into){const n=el('div','notice','该项目已于 '+date(p.merged_into.merged_at)+' 合并，记录已移至目标项目。');n.append(document.createElement('br'),button('打开合并后的项目',()=>navigate({project:p.merged_into.target_project_id,workspace:'',...emptySelection()}),'subtle'));$('project-metadata').append(n);$('project-info').open=true;}
  $('project-metadata').append(el('p','text-value','登记时间：'+date(p.created_at)),el('p','text-value','项目 ID：'+p.id));
  for(const l of p.locations)$('project-metadata').append(el('p','text-value',l.identity_key));
  for(const w of p.workspaces){$('workspace').append(new Option(w.root,w.id));$('project-metadata').append(el('p','text-value',w.root+'\n'+w.id));}
  $('workspace').value=state.workspace;
}
function recordElement(item) {
  const b=button('',()=>openRecord(item),'record');b.dataset.record=item.project_id+':'+item.id+':'+(['knowledge','evidence'].includes(state.kind)?item.revision:'');
  b.append(el('div','record-title',item.title),el('p','record-preview',item.preview));
  const meta=el('div','record-meta');if(item.status)meta.append(badge(item.status));if(item.revision)meta.append(el('span','', (state.kind==='checkpoints'?'检查点 #':'修订 ')+item.revision));if(item.saved_at)meta.append(el('span','',date(item.saved_at)));else if(state.kind==='tasks')meta.append(el('span','','尚无检查点'));
  b.append(meta);if(!state.project)b.append(el('div','record-project',projectName(item.project_id)));return b;
}
async function loadRecords(reset=false) {
  const controller=listController,signal=controller.signal;
  $('more').disabled=true;
  try {
    const page=await api('records',{kind:state.kind,project_id:state.project,q:state.q,status:state.status,workspace_id:state.workspace,history:state.history,limit:50,cursor:reset?null:nextCursor},signal);
    if(reset)$('records').replaceChildren();
    for(const item of page.items)$('records').append(recordElement(item));
    if(reset&&!page.items.length)$('records').append(el('div','empty',state.q?'没有匹配的记忆。可以缩短关键词或切换类型。':'这里还没有'+kinds[state.kind]+'。'));
    nextCursor=page.next_cursor;$('more').hidden=!page.has_more;$('count').textContent=$('records').querySelectorAll('.record').length+' 条'+(page.has_more?' · 还有更多':'');markSelected();
  }catch(e){if(e.name!=='AbortError'){message($('records'),e.message,true);$('more').hidden=true;$('count').textContent='';activeListKey='';}}
  finally{if(!signal.aborted)$('more').disabled=false;}
}
async function route(force=false) {
  state=readRoute();markSelected();document.body.classList.toggle('reading',Boolean(state.id));fillFilters();
  if(!sourceReady)return;
  const key=filtersKey(state);
  if(force||key!==activeListKey||listController?.signal.aborted){listController?.abort();listController=new AbortController();activeListKey=key;nextCursor=null;$('more').hidden=true;$('count').textContent='';$('records').replaceChildren(el('div','empty','正在读取记忆…'));
    projectMetadata(listController.signal).catch(e=>{if(e.name!=='AbortError')message($('project-metadata'),e.message,true);});
    loadRecords(true);
  }
  detailController?.abort();detailController=new AbortController();const signal=detailController.signal;
  if(!state.id){$('detail').replaceChildren();const w=el('div','welcome');w.append(el('span','welcome-icon','◎'),el('h2','','让上下文留在这里'),el('p','','选择一条记忆，查看完整内容、历史版本与保存时的依据。'));$('detail').append(w);return;}
  $('detail').replaceChildren(el('div','empty','正在读取完整内容…'));
  try {const item=await api('projects/'+encodeURIComponent(state.recordProject)+'/'+state.kind+'/'+encodeURIComponent(state.id),{revision:state.revision},signal);renderDetail(item,signal);markSelected();$('detail').scrollTop=0;}
  catch(e){if(e.name!=='AbortError'){$('detail').replaceChildren(button('返回列表',()=>navigate(emptySelection()),'back-to-list'));messageDetail(e.message);}}
}
function messageDetail(text) {$('detail').append(el('div','notice error',text));}
function section(title,child) {const s=el('section','detail-section');s.append(el('h3','',title));if(child)s.append(child);return s;}
function meta(pairs) {const dl=el('dl','meta-grid');for(const [key,value] of pairs){if(value===undefined)continue;dl.append(el('dt','',key),el('dd','',value===null?'—':value));}return dl;}
// 所有正文只进入 textContent；HTML、链接与命令均作为历史文本展示。
function tree(value,depth=0) {
  if(value===null||typeof value!=='object')return el('p','text-value',value===null?'—':typeof value==='boolean'?(value?'是':'否'):String(value));
  if(Array.isArray(value)){const out=el('div');if(!value.length)out.append(el('p','muted','无'));for(const item of value){const entry=el('div','array-item');entry.append(tree(item,depth+1));out.append(entry);}return out;}
  const out=el('div');
  for(const [key,item] of Object.entries(value)){
    if(item!==null&&typeof item==='object') {const d=el('details','tree');d.open=depth<1;d.append(el('summary','',fields[key]||key));const body=el('div','tree-body');let rendered=false;const render=()=>{if(d.open&&!rendered){body.append(tree(item,depth+1));rendered=true;}};d.addEventListener('toggle',render);d.append(body);render();out.append(d);}
    else {out.append(el('div','field-label',fields[key]||key),tree(key==='state'||key==='status'?(labels[item]||item):item,depth+1));}
  }return out;
}
function rawView(item) {const d=el('details','tree');d.append(el('summary','','完整原始 JSON'));let built=false;d.addEventListener('toggle',()=>{if(d.open&&!built){d.append(button('复制 JSON',()=>copy(JSON.stringify(item,null,2)),'subtle'),el('pre','raw',JSON.stringify(item,null,2)));built=true;}});return d;}
function renderDetail(item,signal) {
  const root=$('detail');root.replaceChildren();const toolbar=el('div','detail-toolbar');toolbar.append(button('← 返回列表',()=>navigate(emptySelection()),'back-to-list'),badge(kinds[item.kind]),button('复制 ID',()=>copy(item.id),'subtle'));
  const bodyText=item.claim??item.observation??(item.snapshot?JSON.stringify(item.snapshot,null,2):[item.goal,item.scope].filter(Boolean).join('\n\n'));toolbar.append(button('复制正文',()=>copy(typeof bodyText==='string'?bodyText:JSON.stringify(bodyText,null,2)),'subtle'));
  root.append(toolbar,el('h2','',item.goal||item.key||item.snapshot?.goal||item.source?.source||'证据详情'),el('p','detail-id',projectName(item.project_id)+'\n'+item.id));
  if(item.availability&&item.availability!=='available')root.append(el('div','notice',item.availability==='unknown'?'正文哈希核验异常，请核对来源。':labels[item.availability]||item.availability));
  if(item.kind==='tasks'){
    root.append(meta([['状态',labels[item.status]||item.status],['任务版本',item.revision],['归属代次',item.ownership_epoch],['工作区',item.workspace_id],['工作流',item.owner_workflow_id]]),section('任务范围',tree(item.scope)));
    if(item.parent_task_id)root.append(button('查看父任务',()=>openRecord({id:item.parent_task_id,project_id:item.project_id},'tasks'),'subtle'));
    const history=section('检查点历史');root.append(history);loadRelated(history,{kind:'checkpoints',project_id:item.project_id,parent_id:item.id},signal);
  }else if(item.kind==='checkpoints'){
    root.append(meta([['检查点序号',item.sequence],['保存时间',date(item.created_at)],['保存时任务版本',item.task_revision],['任务与保存时相比',labels[item.task_change]||item.task_change]]),button('查看所属任务',()=>openRecord({id:item.task_id,project_id:item.project_id},'tasks'),'subtle'));
    const snapshot=item.snapshot||{};const order=['goal','scope','stage','progress','next_steps','blockers','completion_conditions','attempts','verifications','unresolved_operations','workspace','no_references_reason'];for(const key of new Set([...order,...Object.keys(snapshot)]))if(key in snapshot)root.append(section(fields[key]||key,tree(snapshot[key])));
    root.append(section('保存时的现场观测',tree(item.service_observation)));
    root.append(referenceSection('当时固定的知识',item.knowledge_refs,'knowledge',item.project_id),referenceSection('当时固定的证据',item.evidence_refs,'evidence',item.project_id));
  }else if(item.kind==='knowledge'){
    root.append(meta([['查看的版本',item.revision],['该版本状态',labels[item.status]||item.status],['当前版本',item.current_revision],['当前状态',labels[item.current_status]||item.current_status],['保存时间',date(item.created_at)]]));
    if(item.revision!==item.current_revision)root.append(el('div','notice','正在阅读历史版本。当时的正文和当前状态分别保留。'),button('查看当前版本',()=>openRecord({id:item.id,project_id:item.project_id,revision:item.current_revision},'knowledge'),'subtle'));
    root.append(section('知识正文',tree(item.claim)),section('适用范围',tree(item.scope)),section('来源与修订元数据',tree(item.metadata)));
    const history=section('全部修订');root.append(history);loadRelated(history,{kind:'knowledge',project_id:item.project_id,parent_id:item.id,history:true},signal);
  }else if(item.kind==='evidence'){
    root.append(meta([['来源版本',item.revision],['内容哈希',item.content_hash],['来源观测 ID',item.origin_observation_id]]),section('观测内容',tree(item.observation)),section('来源',tree(item.source)));
    const history=section('证据版本');root.append(history);loadRelated(history,{kind:'evidence',project_id:item.project_id,parent_id:item.id},signal);
  }
  root.append(rawView(item));
}
function referenceSection(title,refs,kind,project) {
  const s=section(title);if(!refs?.length){s.append(el('p','muted','未固定此类引用'));return s;}
  for(const ref of refs){const r=el('div','reference');r.append(el('div','detail-id',ref.object_id+' · 版本 '+ref.revision),badge(ref.availability));if(ref.current_change)r.append(document.createTextNode(' '),badge(ref.current_change));if(ref.current_revision)r.append(el('p','text-value','当前版本：'+ref.current_revision));if(ref.ref?.purpose)r.append(el('p','text-value',ref.ref.purpose));if(ref.availability!=='missing')r.append(button('阅读当时版本',()=>openRecord({id:ref.object_id,project_id:project,revision:ref.revision},kind),'subtle'));r.append(rawView(ref));s.append(r);}return s;
}
async function loadRelated(target,query,signal) {
  const list=el('div');target.append(list);const more=button('加载更多',load,'load-more');target.append(more);let cursor=null;
  async function load(){more.disabled=true;try {const page=await api('records',{...query,limit:50,cursor},signal);for(const item of page.items){const b=button('',()=>openRecord(item,query.kind),'version');b.append(el('strong','',(query.kind==='checkpoints'?'检查点 #':'版本 ')+item.revision),el('div','muted',date(item.saved_at)),el('div','',item.preview));list.append(b);}if(!cursor&&!page.items.length)list.append(el('p','muted','暂无记录'));cursor=page.next_cursor;more.hidden=!page.has_more;}catch(e){if(e.name!=='AbortError'){list.append(el('p','notice error',e.message));more.textContent='重试';}}finally {if(!signal.aborted)more.disabled=false;}}
  await load();
}
async function refresh(){clearTimeout(searchTimer);listController?.abort();detailController?.abort();projectController?.abort();$('refresh').disabled=true;$('global-message').hidden=true;try {const source=await api('source');sourceReady=source.state==='ready';$('data-dir').textContent=source.data_dir;$('source-state').textContent=sourceReady?'本地连接 · 只读':'尚无记忆数据库';if(!sourceReady){$('global-message').hidden=false;message($('global-message'),'此数据目录尚无记忆数据库。请使用已经保存过记忆的数据目录，然后刷新。');$('projects').replaceChildren();$('records').replaceChildren();$('detail').replaceChildren();$('more').hidden=true;$('more-projects').hidden=true;return;}await loadProjects();await route(true);}catch(e){sourceReady=false;$('global-message').hidden=false;message($('global-message'),e.message,true);$('source-state').textContent='连接不可用';}finally{$('refresh').disabled=false;}}
$('all-projects').addEventListener('click',()=>navigate({project:'',workspace:'',...emptySelection()}));
$('project-search').addEventListener('input',()=>{clearTimeout(projectSearchTimer);projectController?.abort();projectSearchTimer=setTimeout(()=>loadProjects(),220);});
$('more-projects').addEventListener('click',()=>loadProjects(false));
for(const b of document.querySelectorAll('[data-kind]'))b.addEventListener('click',()=>navigate({kind:b.dataset.kind,status:'',workspace:'',history:false,...emptySelection()}));
$('query').addEventListener('input',()=>{clearTimeout(searchTimer);listController?.abort();searchTimer=setTimeout(()=>navigate({q:$('query').value,...emptySelection()},true),250);});
$('filters').addEventListener('submit',e=>{e.preventDefault();navigate({q:$('query').value,...emptySelection()},true);});
$('status').addEventListener('change',()=>navigate({status:$('status').value,...emptySelection()}));
$('workspace').addEventListener('change',()=>navigate({workspace:$('workspace').value,...emptySelection()}));
$('history').addEventListener('change',()=>navigate({history:$('history').checked,...emptySelection()}));
$('more').addEventListener('click',()=>loadRecords());$('refresh').addEventListener('click',refresh);
try {const theme=localStorage.getItem('retenixa-theme');if(theme==='light'||theme==='dark')document.documentElement.dataset.theme=theme;}catch{}
$('theme').addEventListener('click',()=>{const current=document.documentElement.dataset.theme||(matchMedia('(prefers-color-scheme:dark)').matches?'dark':'light');const next=current==='dark'?'light':'dark';document.documentElement.dataset.theme=next;try{localStorage.setItem('retenixa-theme',next);}catch{}});
window.addEventListener('hashchange',()=>{clearTimeout(searchTimer);route();});
window.addEventListener('keydown',e=>{if(e.key==='Escape'&&state.id){navigate(emptySelection());$('records').focus();}});
refresh();
