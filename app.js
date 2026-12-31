"use strict";
const $=s=>document.querySelector(s),$$=s=>[...document.querySelectorAll(s)];
const el=(t,p={},...kids)=>{const e=Object.assign(document.createElement(t),p);e.append(...kids);return e};

/* ====== CONSTANTS ====== */
const LANGS={Hindi:'hi',Bengali:'bn',Tamil:'ta',Telugu:'te',Marathi:'mr',Kannada:'kn',Gujarati:'gu',Malayalam:'ml',Urdu:'ur',Punjabi:'pa',Odia:'or',Nepali:'ne',Assamese:'as',Bodo:'brx',Dogri:'doi','Konkani (Goan)':'gom',Kashmiri:'kas',Maithili:'mai',Manipuri:'mni',Sanskrit:'san',Santali:'sat',Sindhi:'snd'};
const EMO=['neutral','happy','excited','sarcasm','angry','sad','surprised','disgust'];
const PTAGS=['laugh','sigh','cough','breath','filler','pause','throat_clear','whisper','crying','overlap'];
const ATAGS=['crowd_murmur','music','tv','traffic','phone_ring','door','keyboard','fan_hum','wind','static'];
const FORMATS=['Spoken (unnormalised)','Written (normalised)','Paired (both)'];
const RULE_NAMES={rate:'Sample rate (Hz)',bits:'Bit depth',channels:'Channels per file',minDur:'Min duration (sec)',maxDur:'Max duration (sec)',maxSeg:'Max segment (sec)',targetMin:'Auto cut target from (sec)'};
const STATUS_CLASSES={Uploaded:'badge-uploaded','In Progress':'badge-progress',Submitted:'badge-submitted','Under Review':'badge-review',Approved:'badge-approved',Rework:'badge-rework'};

/* ====== STATE ====== */
let currentUser=null, userLanguage='', rules={rate:48000,bits:24,channels:1,minDur:180,maxDur:360,maxSeg:40,targetMin:30};
let spk=[null,null], pad=[0,0], total=0, segs=[], cur=0, quiet=[], voiced=[[],[]], peaks=[[],[]], urls={};
let meta={conv:{},spk:[{},{}],ok:{}};
let stopAt=null, focusBox=null, currentConvId=null, uploadedFileIds={};
const au=$('#au'), FR=0.02, T=s=>`${Math.floor(s/60)}:${(s%60).toFixed(1).padStart(4,'0')}`;

/* ====== API ====== */
const sleep=ms=>new Promise(r=>setTimeout(r,ms));
// Warm up Apps Script on page load (kills cold start delay)
let _warmDone=false;
if(API_URL){fetch(API_URL,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify({action:'ping'})}).then(()=>{_warmDone=true}).catch(()=>{})}

async function api(body,tries=4){
  if(!API_URL){throw Error('Server not set up. Ask admin to follow SETUP.md.')}
  for(let i=0;;i++){let j;
    try{
      const ctrl=new AbortController();const tid=setTimeout(()=>ctrl.abort(),60000); // 60s timeout
      const r=await fetch(API_URL,{method:'POST',headers:{'Content-Type':'text/plain;charset=utf-8'},body:JSON.stringify(body),signal:ctrl.signal});
      clearTimeout(tid);j=await r.json()}
    catch(e){j={ok:false,retry:true,error:e.name==='AbortError'?'Request timed out — server busy, retrying...':'Network error — check your connection'}}
    if(j.ok)return j;if(!j.retry||i>=tries-1)throw Error(j.error||'Server error');
    await sleep(Math.min(8000,1000*2**i)*(.5+Math.random()))}}

/* ====== SMALL HELPERS: notices, busy guard, cached pages ====== */
function toast(text,cls){
  let t=$('#toast');if(!t){t=document.createElement('div');t.id='toast';t.setAttribute('role','status');document.body.append(t)}
  t.textContent=text;t.className='show '+(cls||'');clearTimeout(toast.t);toast.t=setTimeout(()=>{t.className=''},6000)}
/* While an upload or a save runs, the page's audio, text and ID belong to that
   conversation. Opening another one then used to mix the two. */
let busyJob='';
/* again = what to do by itself once an automatic save is through */
function busyBlock(again){if(!busyJob)return false;
  if(autoRun&&again){toast('Saving your work first...');autoRun.then(again);return true}
  toast(busyJob+' Please wait until it finishes.','warn');return true}
addEventListener('beforeunload',e=>{if(busyJob&&!autoRun){e.preventDefault();e.returnValue=''}});
/* An unexpected error must not look like a dead page */
function onCrash(m){m=String(m||'');
  if(/ResizeObserver|Script error|AbortError|interrupted by|play\(\)|NotAllowedError/i.test(m))return;
  console.error('[app]',m);try{if(currentConvId&&segs.length)saveLocal()}catch(e){}
  if(Date.now()-(onCrash.t||0)>15000){onCrash.t=Date.now();toast('Something went wrong, but your typing is saved in this browser. If the page misbehaves, refresh it.','warn')}}
addEventListener('error',e=>{if(e.message)onCrash(e.message)});
addEventListener('unhandledrejection',e=>onCrash(e.reason&&(e.reason.name+' '+e.reason.message)||e.reason));
/* Pages show what they had last time at once, then refresh from the server.
   Only the newest request of a page may draw, so late answers cannot. */
const pageData={},pageTurn={};
async function showCached(page,key,body,draw,wait,fail){
  const turn=pageTurn[page]=(pageTurn[page]||0)+1,hit=pageData[key];
  if(hit)draw(hit.r);else wait();
  try{const r=await api(body),j=JSON.stringify(r);
    const same=pageData[key]&&pageData[key].j===j;pageData[key]={r,j};
    if(turn===pageTurn[page]&&!(hit&&same))draw(r)}
  catch(e){if(turn!==pageTurn[page])return;if(hit)toast('Could not refresh: '+e.message,'warn');else fail(e)}}
/* keep the lists right after a save, without waiting for the server */
function patchList(convId,ch){for(const k in pageData){const L=pageData[k].r.conversations;if(!L)continue;
  const c=L.find(x=>x.convId===convId);if(c){Object.assign(c,ch);pageData[k].j=''}}}
const skeleton=(n,cols)=>Array.from({length:n},()=>`<tr class="skel">${'<td><i></i></td>'.repeat(cols)}</tr>`).join('');
/* on phones each table row becomes a card; the cell needs its column name */
function labelCells(table){const h=[...table.querySelectorAll('thead th')].map(x=>x.textContent);
  table.querySelectorAll('tbody tr').forEach(tr=>[...tr.children].forEach((td,i)=>{td.dataset.label=h[i]||''}))}
const breathe=()=>new Promise(r=>setTimeout(r,0));

/* ====== LOGIN ====== */
let selectedLoginLang='';

// Build searchable language dropdown
(function buildLangDropdown(){
  const list=$('#langOptionsList');if(!list)return;
  renderLangOptions('');
})();

function renderLangOptions(filter){
  const list=$('#langOptionsList');if(!list)return;
  list.innerHTML='';
  const f=filter.toLowerCase();
  Object.entries(LANGS).filter(([name,code])=>!f||name.toLowerCase().includes(f)||code.includes(f)).forEach(([name,code])=>{
    const opt=el('div',{className:'lang-opt'+(selectedLoginLang===name?' selected':'')});
    opt.innerHTML=name+' <span class="lang-code">'+code+'</span>';
    opt.onclick=()=>{
      selectedLoginLang=name;
      const btn=$('#langSelectBtn');
      $('#langSelectText').textContent=name;
      btn.classList.add('has-val');
      closeLangDropdown();
      $('#langError').style.display='none';
    };
    list.append(opt);
  });
}
function filterLangOptions(v){renderLangOptions(v)}

function toggleLangDropdown(){
  const dd=$('#langDropdown'),btn=$('#langSelectBtn');
  if(dd.classList.contains('show')){closeLangDropdown()}
  else{dd.classList.add('show');btn.classList.add('open');const si=$('#langSearchInput');si.value='';renderLangOptions('');si.focus()}
}
function closeLangDropdown(){
  const dd=$('#langDropdown');if(dd)dd.classList.remove('show');
  const btn=$('#langSelectBtn');if(btn)btn.classList.remove('open');
}
document.addEventListener('click',e=>{if(!e.target.closest('.lang-select-wrap'))closeLangDropdown()});

// Login tab switching
window.switchLoginTab=function(t){
  $('#tabAnnotator').classList.toggle('on',t==='annotator');
  $('#tabAdmin').classList.toggle('on',t==='admin');
  $('#loginTabAnnotator').style.display=t==='annotator'?'block':'none';
  $('#loginTabAdmin').style.display=t==='admin'?'block':'none';
};

// Annotator login
$('#loginBtn').onclick=async()=>{
  const uid=$('#loginId').value.trim();
  if(!uid){$('#loginErr').textContent='Please enter your centre email';return}
  if(!selectedLoginLang){$('#langError').style.display='block';return}

  if(!API_URL){$('#loginErr').textContent='Server not set up. Ask admin to follow SETUP.md.';return}
  $('#loginBtn').disabled=true;$('#loginBtn').innerHTML='<span class="spinner"></span> Logging in...';$('#loginErr').textContent='';
  try{
    const r=await api({action:'login',userId:uid,language:selectedLoginLang});
    currentUser=r.user;rules=r.rules||rules;
    userLanguage=selectedLoginLang;
    localStorage.setItem('aap_userId',uid);
    localStorage.setItem('aap_userLang',userLanguage);
    localStorage.removeItem('aap_adminCode');
    showApp();
  }catch(e){$('#loginErr').textContent=e.message}
  $('#loginBtn').disabled=false;$('#loginBtn').innerHTML='Login'};
$('#loginId').onkeydown=e=>{if(e.key==='Enter')$('#loginBtn').click()};

// Admin login
$('#adminLoginBtn').onclick=async()=>{
  const uid=$('#adminLoginId').value.trim();
  const code=$('#adminLoginCode').value.trim();
  if(!uid){$('#adminLoginErr').textContent='Please enter admin email';return}
  if(!code){$('#adminLoginErr').textContent='Please enter admin code';return}

  if(!API_URL){$('#adminLoginErr').textContent='Server not set up. Ask admin to follow SETUP.md.';return}
  $('#adminLoginBtn').disabled=true;$('#adminLoginBtn').innerHTML='<span class="spinner"></span> Logging in...';$('#adminLoginErr').textContent='';
  try{
    const r=await api({action:'login',userId:uid,adminCode:code});
    currentUser=r.user;rules=r.rules||rules;
    userLanguage=''; // Admin sees all languages
    localStorage.setItem('aap_userId',uid);
    localStorage.setItem('aap_userLang','');
    localStorage.setItem('aap_adminCode',code);
    showApp();
  }catch(e){$('#adminLoginErr').textContent=e.message}
  $('#adminLoginBtn').disabled=false;$('#adminLoginBtn').innerHTML='Login as Admin'};
$('#adminLoginCode').onkeydown=e=>{if(e.key==='Enter')$('#adminLoginBtn').click()};

// Logout
$('#logoutBtn').onclick=()=>logout();
function logout(tried){if(!tried)autoSave('leave');if(busyBlock(()=>logout(true)))return;
  /* the next person on this computer must start clean */
  if(currentConvId&&segs.length)saveLocal();
  openSeq++;upOpen=false;resetAudio();spk=[null,null];currentConvId=null;srv={id:null,sig:null,status:''};idNote=null;longUndo=null;
  for(const k in pageData)delete pageData[k];for(const k in pageTurn)pageTurn[k]++;
  try{for(const k of ['aap_lastConv','aap_page','aap_seg'])sessionStorage.removeItem(k)}catch(e){}$('#navAnnotate').style.display='none';$('#dataViewer').style.display='none';
  currentUser=null;userLanguage='';selectedLoginLang='';localStorage.removeItem('aap_userId');localStorage.removeItem('aap_userLang');localStorage.removeItem('aap_adminCode');$('#app').style.display='none';$('#loginPage').style.display='flex';$('#langSelectText').textContent='Choose your language...';$('#langSelectBtn').classList.remove('has-val')};

// Auto-login
(async()=>{const uid=localStorage.getItem('aap_userId');if(uid&&API_URL){
  try{
    const savedAdmin=localStorage.getItem('aap_adminCode')||'';
    const body={action:'login',userId:uid};
    if(savedAdmin)body.adminCode=savedAdmin;
    else body.language=localStorage.getItem('aap_userLang')||'';
    const r=await api(body);currentUser=r.user;rules=r.rules||rules;
    userLanguage=localStorage.getItem('aap_userLang')||'';showApp()}
  catch(e){}}})();

function showApp(){
  $('#loginPage').style.display='none';$('#app').style.display='block';
  $('#userName').textContent=currentUser.name||currentUser.userId;
  $('#userRole').textContent=currentUser.role;
  // Language tag in topbar
  const isAdmin=currentUser.role==='admin';
  $('#topLang').textContent=userLanguage||'All Languages';
  $('#topLang').style.display=isAdmin&&!userLanguage?'none':'';
  // Sidebar language label
  $('#sidebarLang').textContent=userLanguage?userLanguage.toUpperCase():'ALL LANGUAGES';
  // Show/hide admin nav
  if(isAdmin){$('#navUsers').style.display='';$('#navExport').style.display='';$('#navRules').style.display='';$('#adminSep').style.display=''}
  // Dashboard title
  $('#dashTitle').textContent=isAdmin&&!userLanguage?'Admin Dashboard':'Dashboard — '+userLanguage;
  // Populate lang filters
  const sel=$('#filterLang');sel.innerHTML='<option value="">All Languages</option>';
  if(isAdmin){Object.keys(LANGS).forEach(l=>sel.append(el('option',{value:l,textContent:l})))}
  else{sel.innerHTML=`<option value="${userLanguage}">${userLanguage}</option>`;sel.disabled=true}
  let back=null;try{if(sessionStorage.getItem('aap_page')==='annotate'&&!sessionStorage.getItem('aap_back'))back=sessionStorage.getItem('aap_lastConv');
    sessionStorage.removeItem('aap_back')}catch(e){}
  navTo('dashboard');
  /* refreshed while annotating: open the same conversation at the same segment.
     The mark stays if that very step breaks the page, so it cannot loop. */
  if(back){try{sessionStorage.setItem('aap_back','1');backSeg=+sessionStorage.getItem('aap_seg')||0}catch(e){}
    openAnnotation(back).finally(()=>setTimeout(()=>{try{sessionStorage.removeItem('aap_back')}catch(e){}},3000))}
  /* fetch My Work in the background so it opens at once */
  setTimeout(()=>{if(!currentUser)return;const q=convQuery();if(!pageData[q.key])api(q.body).then(r=>{if(!pageData[q.key]&&currentUser&&q.body.userId===currentUser.userId)pageData[q.key]={r,j:JSON.stringify(r)}}).catch(()=>{})},400);
}

/* ====== RESPONSIVE SIDEBAR ====== */
$('#menuToggle').onclick=()=>{$('#sidebar').classList.toggle('open')};
// Close sidebar when clicking outside on mobile
document.addEventListener('click',e=>{
  if(window.innerWidth<=900&&$('#sidebar').classList.contains('open')&&
    !$('#sidebar').contains(e.target)&&!$('#menuToggle').contains(e.target))
    $('#sidebar').classList.remove('open')});

/* ====== HELP PANEL ====== */
$('#helpToggle').onclick=()=>{const p=$('#helpPanel');p.style.display=p.style.display==='block'?'none':'block'};
document.addEventListener('click',e=>{
  if(!$('#helpPanel').contains(e.target)&&!$('#helpToggle').contains(e.target))
    $('#helpPanel').style.display='none'});

/* ====== NAVIGATION ====== */
function navTo(page,tried){
  const was=[...$$('.page')].find(p=>p.style.display!=='none');
  if(was&&was.id==='pg-annotate'&&page!=='annotate'&&!tried)autoSave('leave');
  if(page==='upload'&&autoRun&&!upOpen){busyBlock(()=>navTo('upload',true));return}
  try{sessionStorage.setItem('aap_page',page)}catch(e){}
  $$('.page').forEach(p=>p.style.display='none');
  const pg=$('#pg-'+page);if(pg)pg.style.display='';
  $$('.sidebar button').forEach(b=>b.classList.toggle('on',b.dataset.page===page));
  if(window.innerWidth<=900)$('#sidebar').classList.remove('open');
  if(page==='dashboard')loadDashboard();
  if(page==='conversations')loadConversations();
  if(page==='upload'){
    /* files and details already filled in stay there when you look at another page */
    const started=upOpen&&(spk[0]||spk[1]);
    if(!busyJob&&(!started||(was&&was.id==='pg-upload'&&confirm('Clear the loaded files and start over?'))))initUpload()}
  if(page==='rules')initRules();
  if(page==='users')loadUsers();
  if(page==='export')initExport();
}
$$('.sidebar button[data-page]').forEach(b=>b.onclick=()=>{
  /* "Upload New" clears the working state, so coming back to Annotate must
     reopen the conversation (audio from this browser + saved typing),
     not show the old screen with nothing behind it. */
  if(b.dataset.page==='annotate'&&busyJob&&!currentConvId){busyBlock();return}
  if(b.dataset.page==='annotate'&&(!currentConvId||!spk[0])){
    let last=null;try{last=sessionStorage.getItem('aap_lastConv')}catch(e){}
    if(last){openAnnotation(last);return}
  }
  navTo(b.dataset.page)});

/* ====== DASHBOARD ====== */
function loadDashboard(){
  const body={action:'dashboard',userId:currentUser.userId,language:userLanguage};
  return showCached('dashboard',JSON.stringify(body),body,drawDashboard,
    ()=>{$('#topStats').innerHTML='<div class="stat skel"><i></i></div>'.repeat(4);$('#langEmpty').style.display='none'},
    e=>{$('#topStats').innerHTML=`<div class="bad">${esc(e.message)}</div>`})}
function drawDashboard(r){
    const stats=r.stats||{};
    // Filter by user's language if not admin
    const langs=Object.keys(stats).filter(l=>!userLanguage||l===userLanguage);
    // Top stats
    let totalConv=0,totalApproved=0,totalSubmitted=0,totalInProg=0;
    langs.forEach(l=>{const s=stats[l];totalConv+=s.total;totalApproved+=s.approved;totalSubmitted+=s.submitted;totalInProg+=s.inProgress});
    $('#topStats').innerHTML='';
    [{num:totalConv,label:'Total Conversations'},{num:totalApproved,label:'Approved'},{num:totalSubmitted,label:'Awaiting Review'},{num:totalInProg,label:'In Progress'},
     ...(currentUser.role==='admin'?[{num:r.totalUsers||0,label:'Active Users'}]:[])]
      .forEach(s=>{$('#topStats').append(el('div',{className:'stat',innerHTML:`<div class="num">${s.num}</div><div class="label">${s.label}</div>`}))});
    // Language progress
    const lp=$('#langProgress');lp.innerHTML='';$('#langEmpty').style.display=langs.length?'none':'';
    langs.sort().forEach(l=>{const s=stats[l],pct=s.total?Math.round(s.approved/s.total*100):0;
      lp.append(el('div',{className:'lang-card',innerHTML:`<h3>${l}</h3><div style="font-size:24px;font-weight:700;color:var(--p)">${s.approved}/${s.total}</div><div class="bar"><div class="bar-fill" style="width:${pct}%"></div></div><div class="counts"><span>Approved: ${s.approved}</span><span>Pending: ${s.total-s.approved}</span></div>`}))});
    // Recent (admin or user's own)
    const recent=r.recentConversations?.filter(c=>!userLanguage||c.language===userLanguage);
    if(recent&&recent.length){
      $('#recentCard').style.display='';
      const tb=$('#recentTable tbody');tb.innerHTML='';
      recent.forEach(c=>{
        const tr=el('tr');tr.innerHTML=`<td>${esc(c.convId)}</td><td>${esc(c.language)}</td><td><span class="badge ${STATUS_CLASSES[c.status]||''}">${esc(c.status)}</span></td><td>${esc(c.annotatorId)}</td><td>${c.uploadDate?new Date(c.uploadDate).toLocaleDateString():''}</td>`;
        tb.append(tr)});
      labelCells($('#recentTable'));
    }else{$('#recentCard').style.display='none'}}
function esc(s){const d=document.createElement('div');d.textContent=s||'';return d.innerHTML}

/* ====== CONVERSATIONS LIST ====== */
function convQuery(){const body={action:'myConversations',userId:currentUser.userId,language:userLanguage||$('#filterLang').value,status:$('#filterStatus').value};
  return{body,key:JSON.stringify(body)}}
async function loadConversations(){
  const q=convQuery(),btn=$('#refreshConvs');btn.classList.add('spin');
  await showCached('conversations',q.key,q.body,drawConversations,
    ()=>{$('#convEmpty').style.display='none';$('#convTable tbody').innerHTML=skeleton(5,8)},
    e=>{$('#convTable tbody').innerHTML='';$('#convEmpty').textContent=e.message;$('#convEmpty').style.display=''});
  btn.classList.remove('spin')}
function drawConversations(r){
    const tb=$('#convTable tbody');tb.innerHTML='';$('#convEmpty').style.display=r.conversations.length?'none':'';$('#convEmpty').textContent=$('#filterStatus').value?'No conversations with this status.':'No conversations found. Upload your first audio.';
    r.conversations.forEach(c=>{
      const tr=el('tr');
      tr.innerHTML=`<td><b>${esc(c.convId)}</b></td><td>${esc(c.language)}</td><td>${esc(c.topic)}</td><td><span class="badge ${STATUS_CLASSES[c.status]||''}">${esc(c.status)}</span></td><td>${esc(c.annotatorId)}</td><td>${c.duration?T(c.duration):'-'}</td><td>${c.segCount||'-'}</td><td></td>`;
      const cell=tr.lastChild,slots=[0,1,2].map(()=>el('span'));   // same three places on every row
      const td=el('div',{className:'acts'},...slots);cell.append(td);
      if(['Uploaded','In Progress','Rework'].includes(c.status)&&(currentUser.role==='admin'||c.annotatorId===currentUser.userId)){
        const btn=el('button',{className:'btn',textContent:'Annotate'});
        btn.onclick=()=>openAnnotation(c.convId);slots[0].append(btn)}
      if(['Submitted','Under Review'].includes(c.status)&&(currentUser.role==='admin'||currentUser.role==='reviewer')){
        const btn=el('button',{className:'btn',textContent:'Review'});
        btn.onclick=()=>openReview(c.convId);slots[0].append(btn)}
      if(c.status==='Approved'){
        const btn=el('button',{className:'btn',textContent:'View'});
        btn.onclick=()=>openAnnotation(c.convId);slots[0].append(btn)}
      // View Data button — always show if segments exist
      if(c.segCount>0){
        const vbtn=el('button',{className:'btn',textContent:'View Data'});
        vbtn.style.cssText='background:#6366f1;color:#fff';
        vbtn.onclick=()=>openDataViewer(c.convId,c.language,c.status);slots[1].append(vbtn)}
      if(currentUser.role==='admin'||c.annotatorId===currentUser.userId){
        const dbtn=el('button',{className:'btn btn-danger',textContent:'Delete'});
        dbtn.style.cssText='background:#e74c3c;color:#fff';
        dbtn.onclick=async()=>{if(!confirm('Are you sure you want to delete "'+c.convId+'"? Drive files will also be deleted.')){return}
          dbtn.disabled=true;dbtn.textContent='Deleting';
          try{await api({action:'deleteConversation',userId:currentUser.userId,convId:c.convId});
            for(const k in pageData){const L=pageData[k].r.conversations;if(L){pageData[k].r.conversations=L.filter(x=>x.convId!==c.convId);pageData[k].j=''}}
            loadConversations()}catch(e){alert(e.message);dbtn.disabled=false;dbtn.textContent='Delete'}};
        slots[2].append(dbtn)}
      /* work typed in this browser that the server does not have */
      if(['Uploaded','In Progress','Rework'].includes(c.status)&&c.annotatorId===currentUser.userId){
        const d=restoreLocal(c.convId),n=d?filledSegs(d.segs):0;
        if(n&&!(d.saved&&c.segCount>0))cell.append(el('div',{className:'warn unsaved',style:'font-size:12px;margin-top:4px;white-space:normal',
          textContent:`⚠ ${n} of ${d.segs.length} segments are only on this computer. Press Annotate: they will be saved by themselves.`}))}
      tb.append(tr)});
  labelCells($('#convTable'))}
$('#refreshConvs').onclick=loadConversations;
$('#filterLang').onchange=$('#filterStatus').onchange=loadConversations;

/* ====== LIVE DATA VIEWER ====== */
let _viewerData=null;
async function openDataViewer(convId,language,status){
  const viewer=$('#dataViewer'),turn=pageTurn.viewer=(pageTurn.viewer||0)+1;viewer.style.display='';
  $('#dataViewerTitle').textContent='Stored Data: '+convId;
  $('#dataViewerSummary').innerHTML='<span style="color:var(--t3)">Loading data from server...</span>';
  $('#dataViewerTable').innerHTML='';
  viewer.scrollIntoView({behavior:'smooth'});

  try{
    const [r,c]=await Promise.all(['getAnnotation','getConversation'].map(a=>api({action:a,userId:currentUser.userId,convId})));
    if(turn!==pageTurn.viewer)return;
    const ann=r.annotation;
    const conv=c.conversation;
    const speakers=c.speakers||[];

    if(!ann||!ann.segments||!ann.segments.length){
      $('#dataViewerSummary').innerHTML='<div style="padding:20px;text-align:center;color:var(--t3)"><b>No annotation data saved yet.</b><br>Open this conversation, annotate the segments, and click "Save Draft" to see data here.</div>';
      _viewerData=null;return}

    // Summary bar
    let totalSegs=ann.segments.length,totalSpk=0,filledEmo=0,filledText=0,emptyText=0,emptyEmo=0;
    ann.segments.forEach(seg=>(seg.speakers||[]).forEach(sp=>{
      totalSpk++;
      if(sp.emotion)filledEmo++;else emptyEmo++;
      if(sp.text&&sp.text.trim())filledText++;else emptyText++}));

    const pctEmo=totalSpk?Math.round(filledEmo/totalSpk*100):0;
    const pctText=totalSpk?Math.round(filledText/totalSpk*100):0;
    const allDone=emptyEmo===0&&emptyText===0;

    let summaryHtml=`<div style="display:flex;gap:16px;flex-wrap:wrap;align-items:center">`;
    summaryHtml+=`<span><b>Language:</b> ${esc(language)}</span>`;
    summaryHtml+=`<span><b>Status:</b> <span class="badge ${STATUS_CLASSES[status]||''}">${esc(status)}</span></span>`;
    summaryHtml+=`<span><b>Segments:</b> ${totalSegs}</span>`;
    summaryHtml+=`<span><b>Duration:</b> ${conv.duration?T(conv.duration):'-'}</span>`;
    summaryHtml+=`</div>`;

    // Progress bars
    summaryHtml+=`<div style="display:flex;gap:20px;margin-top:10px;flex-wrap:wrap">`;
    summaryHtml+=`<div style="flex:1;min-width:200px"><div style="font-size:12px;margin-bottom:4px"><b>Emotions:</b> ${filledEmo}/${totalSpk} (${pctEmo}%)</div><div style="background:#e5e7eb;border-radius:4px;height:8px;overflow:hidden"><div style="background:${pctEmo===100?'#22c55e':'#f59e0b'};height:100%;width:${pctEmo}%;transition:width .3s"></div></div></div>`;
    summaryHtml+=`<div style="flex:1;min-width:200px"><div style="font-size:12px;margin-bottom:4px"><b>Transcripts:</b> ${filledText}/${totalSpk} (${pctText}%)</div><div style="background:#e5e7eb;border-radius:4px;height:8px;overflow:hidden"><div style="background:${pctText===100?'#22c55e':'#f59e0b'};height:100%;width:${pctText}%;transition:width .3s"></div></div></div>`;
    summaryHtml+=`</div>`;

    if(allDone)summaryHtml+=`<div style="margin-top:8px;padding:8px 12px;background:#dcfce7;border:1px solid #bbf7d0;border-radius:8px;font-size:13px;color:#166534"><b>All segments annotated!</b> This data is ready for the client.</div>`;
    else summaryHtml+=`<div style="margin-top:8px;padding:8px 12px;background:#fef9c3;border:1px solid #fde68a;border-radius:8px;font-size:13px;color:#854d0e"><b>${emptyEmo+emptyText} fields missing.</b> Fill all emotions and transcripts before submitting.</div>`;

    $('#dataViewerSummary').innerHTML=summaryHtml;

    // Build data table
    let html='<table style="width:100%;font-size:12px;border-collapse:collapse">';
    html+='<thead><tr style="background:var(--bg)">';
    ['#','Start','End','Dur','Speaker','Emotion','Transcript'].forEach(h=>{
      html+=`<th style="padding:8px;text-align:left;border:1px solid var(--border);white-space:nowrap;position:sticky;top:0;background:var(--bg)">${h}</th>`});
    html+='</tr></thead><tbody>';

    const csvRows=[['Segment','Start (sec)','End (sec)','Duration (sec)','Speaker','Emotion','Transcript']];
    ann.segments.forEach(seg=>{
      (seg.speakers||[]).forEach(sp=>{
        const dur=(seg.end-seg.start).toFixed(1);
        const hasEmo=!!sp.emotion;
        const hasText=!!(sp.text&&sp.text.trim());
        const emoCell=hasEmo?`<span style="background:#dbeafe;padding:2px 8px;border-radius:4px;font-size:11px">${esc(sp.emotion)}</span>`:`<span style="background:#fee2e2;color:#dc2626;padding:2px 8px;border-radius:4px;font-size:11px">empty</span>`;
        const textCell=hasText?`<span style="direction:auto">${esc(sp.text)}</span>`:`<span style="color:#dc2626;font-style:italic">empty</span>`;
        const rowBg=(!hasEmo||!hasText)?'background:#fef2f2':'';
        html+=`<tr style="${rowBg}">`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border);font-weight:600">${seg.segment}</td>`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border)">${T(seg.start)}</td>`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border)">${T(seg.end)}</td>`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border)">${dur}s</td>`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border)">Speaker ${sp.speaker}</td>`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border)">${emoCell}</td>`;
        html+=`<td style="padding:6px 8px;border:1px solid var(--border);max-width:350px;word-break:break-word">${textCell}</td>`;
        html+=`</tr>`;
        csvRows.push([seg.segment,seg.start,seg.end,dur,'Speaker '+sp.speaker,sp.emotion||'',sp.text||''])})});
    html+='</tbody></table>';
    $('#dataViewerTable').innerHTML=html;

    // Store for download
    _viewerData={convId,csvRows};
  }catch(e){if(turn!==pageTurn.viewer)return;
    $('#dataViewerSummary').innerHTML=`<div style="color:#dc2626">Error loading data: ${esc(e.message)}</div>`;
    _viewerData=null}
}

$('#dataViewerDownload').onclick=()=>{
  if(!_viewerData)return;
  if(!window.XLSX){alert('The Excel tool is still loading. Try again in a few seconds.');return}
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet(_viewerData.csvRows);
  // Auto column widths
  if(_viewerData.csvRows.length){
    const colW=_viewerData.csvRows[0].map((_,i)=>{
      let max=0;_viewerData.csvRows.forEach(r=>{const v=String(r[i]??'');if(v.length>max)max=v.length});
      return{wch:Math.min(max+2,50)}});
    ws['!cols']=colW}
  XLSX.utils.book_append_sheet(wb,ws,'Segment Data');
  XLSX.writeFile(wb,_viewerData.convId+'_data.xlsx')};

$('#dataViewerClose').onclick=()=>{$('#dataViewer').style.display='none'};

/* ====== WAV PARSER ====== */
async function readWav(file){
  const buf=await file.arrayBuffer(),v=new DataView(buf),id=o=>String.fromCharCode(...new Uint8Array(buf,o,4));
  if(buf.byteLength<44||id(0)!=='RIFF'||id(8)!=='WAVE')throw Error('Not a valid WAV file');
  let o=12,fmt,off,len;
  while(o+8<=buf.byteLength){const k=id(o),n=v.getUint32(o+4,true);
    if(k==='fmt '){let tag=v.getUint16(o+8,true),real=0;if(tag===0xFFFE&&n>=26){real=v.getUint16(o+26,true);tag=v.getUint16(o+32,true)}
      fmt={tag,channels:v.getUint16(o+10,true),rate:v.getUint32(o+12,true),bits:v.getUint16(o+22,true),real};
      /* the size of one sample decides, if a program wrote a wrong bit number in the header */
      const box=v.getUint16(o+20,true)*8/(fmt.channels||1);
      if(tag===1&&[16,24,32].includes(box)&&box!==fmt.bits&&v.getUint32(o+16,true)===fmt.rate*fmt.channels*box/8){fmt.wrong=true;fmt.real=fmt.bits;fmt.bits=box}}
    if(k==='data'){off=o+8;len=Math.min(n,buf.byteLength-o-8)}o+=8+n+(n&1)}
  if(!fmt||off===undefined)throw Error('WAV file is corrupted');
  const w={file,...fmt,bytes:new Uint8Array(buf,off,len),n:Math.floor(len/(fmt.channels*fmt.bits/8))};
  /* 24-bit sound stored in 32-bit boxes (some editors do this): repack it, every sample stays the same */
  if(w.tag===1&&w.bits===32&&w.real===24&&rules.bits===24){const m=w.n*w.channels,out=new Uint8Array(m*3),b=w.bytes;
    for(let i=0,a=0,c=0;i<m;i++,a+=4){out[c++]=b[a+1];out[c++]=b[a+2];out[c++]=b[a+3]}
    w.bits=24;w.bytes=out;w.file=new File([wavHeader(out.length,w.rate,24,w.channels),out],file.name,{type:'audio/wav'})}
  else if(w.wrong&&w.bits===24)w.file=new File([wavHeader(w.bytes.length,w.rate,24,w.channels),w.bytes],file.name,{type:'audio/wav'});
  return w}
/* "Assamese_Speaker1.wav" while logged in for Hindi: the work would be filed under the wrong language */
const langOfName=n=>Object.keys(LANGS).find(l=>new RegExp('(^|[^a-z])'+l.split(' ')[0]+'([^a-z]|$)','i').test(n||''))||'';
const wrongLang=()=>{const c=meta.conv.language;for(const k of [0,1]){const l=spk[k]&&spk[k].file&&langOfName(spk[k].file.name);if(l&&c&&l!==c)return l}return ''};
const mb=x=>(x/1048576).toFixed(1)+' MB';
/* ====== SAY EXACTLY WHAT IS WRONG ======
   One card for each major problem: what is wrong, and what to do now. "stop" =
   cannot be uploaded, "warn" = can, but read it. Small things (a little noise, a
   soft filter, a faint trace) are not shown: those files simply pass. */
const ISSUES={"l_problem": "Problem",
 "l_fix": "What to do",
 "l_stop": "Cannot be uploaded",
 "l_warn": "Warning",
 "l_copy": "Copy this report",
 "l_copied": "Copied. Paste it in WhatsApp or email.",
 "l_good": "Both files are fine. You can upload.",
 "l_found": "{n} problem(s) found in these files. Read them below.",
 "notwav_p": "This is not a WAV file.",
 "notwav_f": "Choose the .wav file that came out of the recorder.",
 "broken_p": "This file is damaged or not complete.",
 "broken_f": "Download or copy it again, then choose it again.",
 "bits_p": "This file is {bits}-bit. We need 24-bit. It is {size}, but a 24-bit file of this length is {need}.",
 "bits_f": "Upload the original 24-bit file. If the recorder was set to {bits}-bit, set it to 24-bit and record again. Converting does not help.",
 "float_p": "This file is saved as 32-bit float. We need 24-bit.",
 "float_f": "Open it in Audacity and export it as WAV, Signed 24-bit PCM.",
 "rate_p": "The sample rate is {rate} Hz. We need {need} Hz.",
 "rate_f": "Upload the original file recorded at 48 kHz. If there is none, record again at 48 kHz. Do not convert.",
 "ch_p": "This file has {n} channels. Both speakers may be in one file.",
 "ch_f": "Upload one mono file for each speaker.",
 "short_p": "The recording is {len}. It must be at least {min}.",
 "short_f": "Record a longer conversation. Do not add silence to make it longer.",
 "long_p": "The recording is {len}. The maximum is {max}.",
 "long_f": "Ask your admin before you cut it.",
 "fake24_p": "This is a 16-bit recording saved as 24-bit. The label says 24, but the fine detail of the sound is missing and cannot come back.",
 "fake24_f": "Upload the original 24-bit file from the recorder. If there is none, record again in 24-bit.",
 "fake48_p": "This file says 48 kHz, but its sound has only {r} kHz quality. It is not a real 48 kHz recording.",
 "fake48_f": "Choose the first file that came out of the recorder, before any editing or tool. If you see this message again, set the recorder to 48 kHz and record again.",
 "wall_p": "The sound quality of this file is lower than a real 48 kHz recording. This happens with MP3, WhatsApp or a Bluetooth mic.",
 "wall_f": "Upload the original file if you have it. For the next recording use a wired mic.",
 "bleed_p": "Speaker {b}'s voice is in the Speaker {a} file.",
 "bleed_f": "Record again. Sit in separate rooms and both wear wired earphones.",
 "late_p": "Speaker {b}'s voice seems to come into the Speaker {a} file from about {t}.",
 "late_f": "Listen to that part. If you hear Speaker {b}, record again.",
 "leak_p": "The other person's voice is {how}in the Speaker {a} file, about {db} dB below, {from}.",
 "leak_f": "Listen before you go on. Record again if you can hear it.",
 "empty_p": "Nobody talks from {t1} to {t2} ({s} seconds). The real conversation is only {len} long.",
 "empty_f": "Ask your admin for approval before you upload or annotate this file.",
 "shift_p": "Speaker 2 is moved by {s} seconds, but both files have the same length, so they were probably started together.",
 "shift_f": "Play both speakers together. If the answers do not fit the questions, stop and tell your admin.",
 "lang_p": "The file name says {x}, but you are working in {y}.",
 "lang_f": "Press Logout, choose {x}, log in again, then upload.",
 "notpcm_p": "The sound in this file is compressed. We need a plain WAV (PCM).",
 "notpcm_f": "Open it in Audacity and export it as WAV, Signed 24-bit PCM."};
const issueText=(key,p)=>(ISSUES[key]||key).replace(/\{(\w+)\}/g,(m,x)=>p&&p[x]!==undefined?p[x]:'');
function issueCard(sev,key,p,file){const d=el('div',{className:'issue '+(sev==='stop'?'bad':'warn')});d.issue={sev,key,p:p||{},file:file||''};
  d.append(el('b',{textContent:(sev==='stop'?'⛔ '+issueText('l_stop'):'⚠ '+issueText('l_warn'))}),
    el('div',{},el('span',{className:'il',textContent:issueText('l_problem')+': '}),issueText(key+'_p',p)),
    el('div',{},el('span',{className:'il',textContent:issueText('l_fix')+': '}),issueText(key+'_f',p)));return d}
/* one line on top of the report, with a button that copies everything for the vendor or admin */
function paintSummary(){const box=$('#report');if(!box)return;const old=$('#qcSum');if(old)old.remove();
  const L=[...box.querySelectorAll('.issue')],both=spk[0]&&spk[1];if(!L.length&&!both)return;
  const d=el('div',{id:'qcSum',className:L.length?(L.some(x=>x.issue.sev==='stop')?'bad':'warn'):'ok'},el('b',{textContent:L.length?issueText('l_found',{n:L.length}):'✓ '+issueText('l_good')}));
  if(L.length){const b=el('button',{type:'button',className:'btn',id:'copyIssues',textContent:'📋 '+issueText('l_copy')});b.onclick=()=>copyIssues(L);d.append(b)}
  box.prepend(d)}
function copyIssues(L){
  const by={};L.forEach(x=>{(by[x.issue.file]=by[x.issue.file]||[]).push(x.issue)});let out='';
  for(const f in by){if(f)out+=(out?'\n':'')+'📁 '+f+'\n';else out+=out?'\n':'';
    by[f].forEach((i,n)=>{out+=`${n+1}. ${i.sev==='stop'?'⛔':'⚠'} ${issueText(i.key+'_p',i.p)}\n   ➜ ${issueText(i.key+'_f',i.p)}\n`})}
  const done=()=>toast(issueText('l_copied'),'ok'),hand=()=>{const t=el('textarea',{value:out});document.body.append(t);t.select();try{document.execCommand('copy');done()}finally{t.remove()}};
  if(navigator.clipboard&&navigator.clipboard.writeText)navigator.clipboard.writeText(out).then(done,hand);else hand()}

/* ====== IS IT REALLY 24-BIT? ======
   Saving a 16-bit recording as 24-bit changes the label, not the sound. A true
   24-bit file uses every fine level; a converted one can only stand on every
   256th (or, if the volume was changed too, on another regular step), so most
   levels stay empty no matter how many samples there are. We count them among the
   quiet samples. Empty levels are proof; full levels are not proof of the
   opposite (a file that was also filtered or resampled looks full).
   Returns null when it cannot be judged. */
function realDepth(w){
  if(w.bits!==24||w.tag!==1||w.channels!==1)return null;
  const b=w.bytes,n=w.n,R=4096,hist=new Uint32Array(2*R+1);let m256=0,nz=0;
  for(let i=0,p=0;i<n;i++,p+=3){const v=(b[p]|b[p+1]<<8|b[p+2]<<16)<<8>>8;
    if(v>=-R&&v<=R)hist[v+R]++;if(v){nz++;if(!(v&255))m256++}
    }
  /* the widest range around zero that has plenty of samples for every level */
  const cum=r=>{let c=0;for(let v=-r;v<=r;v++)if(v)c+=hist[v+R];return c};
  let r=R;while(r>=512&&cum(r)<12*2*r)r/=2;
  if(r<512)return nz>rules.rate&&m256/nz>.99?{ok:false,fill:1/256,step:256,ours:false}:null;   // too few quiet samples, but every one is a 16-bit value
  let used=0,groups=0,last=-9;const seen=[];
  for(let v=-r;v<=r;v++)if(hist[v+R]){used++;if(v-last>1){groups++;seen.push(v)}last=v}
  const fill=used/(2*r+1);
  if(fill>.6)return{ok:true,fill};
  const step=groups>1?(seen[groups-1]-seen[0])/(groups-1):2*r;
  return{ok:false,fill,step,
    ours:ourPage(hist,R,r)}}
/* Our recording page rounds in its own way: every level below zero is written one
   smaller than its twin above zero (+256 / -255). Then nobody converted this file:
   the browser itself handed over 16-bit sound. */
function ourPage(hist,R,r){const up=[],dn=[];
  for(let v=2;v<=r&&up.length<12;v++)if(hist[R+v])up.push(v);
  for(let v=2;v<=r&&dn.length<12;v++)if(hist[R-v])dn.push(v);
  const n=Math.min(up.length,dn.length);if(n<3)return false;
  let ok=0;for(let i=0;i<n;i++)if(up[i]-dn[i]===1)ok++;return ok/n>.9}
/* MP3, WhatsApp and Bluetooth cut the sound off like a wall at some pitch, and
   that stays visible after converting back to WAV. Returns that pitch in Hz, or 0.
   A microphone rolls off gently, so only a steep edge with nothing above counts. */
const HANN=new Float64Array(4096).map((_,i)=>.5-.5*Math.cos(2*Math.PI*i/4095));
async function spectrum(x,rate){
  const N=4096,bands=N/32,acc=new Float64Array(bands),step=Math.max(N,Math.floor(x.length/40)),re=new Float64Array(N),im=new Float64Array(N);let c=0;
  for(let s=0;s+N<=x.length;s+=step){let e=0;
    for(let i=0;i<N;i++){const v=x[s+i];e+=v*v;re[i]=v*HANN[i];im[i]=0}
    if(e<1e-9)continue;fft(re,im);for(let k=1;k<N/2;k++)acc[k>>4]+=re[k]*re[k]+im[k]*im[k];
    if(++c%10===0)await breathe()}
  const hz=rate/N*16;let all=0,hi=0;acc.forEach((v,i)=>{all+=v;if(i*hz>10000)hi+=v});
  return{wall:soundWall(acc,hz),high:10*Math.log10((hi+1e-20)/(all+1e-20))}}
function soundWall(acc,hz){
  const db=[...acc].map(v=>10*Math.log10(v+1e-20)),avg=(a,b)=>{let t=0;for(let i=a;i<b;i++)t+=db[i];return t/(b-a)};
  let best=0,at=0;
  for(let i=Math.ceil(3300/hz);i<20300/hz;i++){const drop=avg(i-3,i)-avg(i+2,i+7);if(drop>best){best=drop;at=i}}
  if(best<18)return 0;
  const top=avg(at-3,at);for(let i=at+7;i<21500/hz;i++)if(db[i]>top-14)return 0;   // sound comes back above: not a wall
  return Math.round(at*hz/100)*100}
function formatIssues(w){const e=[],len=w.n/w.rate,add=(key,p)=>e.push({key,p});
  if(w.tag!==1)add(w.tag===3?'float':'notpcm');
  else if(w.bits!==rules.bits)add('bits',{bits:w.bits,size:mb(w.bytes.length),need:mb(w.n*w.channels*rules.bits/8)});
  if(w.rate!==rules.rate)add('rate',{rate:w.rate,need:rules.rate});
  if(w.channels!==rules.channels)add('ch',{n:w.channels});
  if(len<rules.minDur)add('short',{len:T(len),min:T(rules.minDur)});else if(len>rules.maxDur)add('long',{len:T(len),max:T(rules.maxDur)});
  return e}
const formatErrors=w=>formatIssues(w).map(i=>issueText(i.key+'_p',i.p)+' '+issueText(i.key+'_f',i.p));
function toFloat(w){const b=w.bytes,B=w.bits/8,step=B*w.channels,x=new Float32Array(w.n);
  for(let i=0,p=0;i<w.n;i++,p+=step){let s=0;
    if(B===2)s=((b[p]|b[p+1]<<8)<<16>>16)/32768;else if(B===3)s=((b[p]|b[p+1]<<8|b[p+2]<<16)<<8>>8)/8388608;
    else if(B===4)s=(b[p]|b[p+1]<<8|b[p+2]<<16|b[p+3]<<24)/2147483648;x[i]=s}return x}
function wavHeader(len,rate,bits,ch){const h=new DataView(new ArrayBuffer(44)),s=(o,t)=>[...t].forEach((c,i)=>h.setUint8(o+i,c.charCodeAt(0)));
  s(0,'RIFF');h.setUint32(4,36+len,true);s(8,'WAVE');s(12,'fmt ');h.setUint32(16,16,true);h.setUint16(20,1,true);h.setUint16(22,ch,true);
  h.setUint32(24,rate,true);h.setUint32(28,rate*ch*bits/8,true);h.setUint16(32,ch*bits/8,true);h.setUint16(34,bits,true);s(36,'data');h.setUint32(40,len,true);return new Uint8Array(h.buffer)}

/* ====== ANALYSIS ====== */
function fft(re,im,inv){const n=re.length;for(let i=1,j=0;i<n;i++){let b=n>>1;for(;j&b;b>>=1)j^=b;j^=b;if(i<j){let t=re[i];re[i]=re[j];re[j]=t;t=im[i];im[i]=im[j];im[j]=t}}
  for(let L=2;L<=n;L<<=1){const a=(inv?2:-2)*Math.PI/L,wr=Math.cos(a),wi=Math.sin(a);for(let i=0;i<n;i+=L){let cr=1,ci=0;for(let k=0;k<L/2;k++){
    const p=i+k,q=p+L/2,tr=re[q]*cr-im[q]*ci,ti=re[q]*ci+im[q]*cr;re[q]=re[p]-tr;im[q]=im[p]-ti;re[p]+=tr;im[p]+=ti;const c=cr*wr-ci*wi;ci=cr*wi+ci*wr;cr=c}}}}

/* ====== SMART AUDIO ANALYSIS ====== */
// Frame-level energy array (dB) for combined audio — used by smart cutter
let energy=[];
// Compute per-frame RMS energy (dB) combining both speakers
function computeEnergy(){
  if(!spk[0]||!spk[1])return;
  const h=Math.round(FR*rules.rate),n=Math.floor(total/FR);
  energy=new Float32Array(n);
  for(let i=0;i<n;i++){
    let e=0,cnt=0;
    for(const k of [0,1]){
      const o=Math.round(pad[k]/h);
      if(i>=o&&(i-o)<spk[k].lv.db.length){
        // Use linear energy, not dB, for proper averaging
        e+=Math.pow(10,spk[k].lv.db[i-o]/10);cnt++}}
    energy[i]=cnt>0?10*Math.log10(e/cnt+1e-12):-80}
}

// Find the quietest point (minimum energy) within a time range [a,b] in seconds
function quietestPoint(a,b){
  const fa=Math.floor(a/FR),fb=Math.floor(b/FR);
  let minE=Infinity,minI=fa;
  for(let i=Math.max(0,fa);i<=Math.min(fb,energy.length-1);i++){
    if(energy[i]<minE){minE=energy[i];minI=i}}
  return minI*FR}

// Find zero-crossing closest to time t (in seconds) within ±50ms
function snapToZeroCrossing(t){
  if(!spk[0]&&!spk[1])return t;
  const sr=rules.rate,margin=Math.round(0.05*sr);// ±50ms
  const center=Math.round(t*sr);
  let bestDist=Infinity,bestSample=center;
  // Check both speakers, pick closest zero-crossing
  for(const k of [0,1]){
    if(!spk[k])continue;
    const x=spk[k].x,o=pad[k];
    for(let i=Math.max(1,center-o-margin);i<Math.min(x.length-1,center-o+margin);i++){
      if((x[i-1]>=0&&x[i]<0)||(x[i-1]<0&&x[i]>=0)){
        const d=Math.abs(i+o-center);
        if(d<bestDist){bestDist=d;bestSample=i+o}}}}
  return bestSample/sr}

// Smart pause detection: finds pauses with energy scoring
// Returns array of {start, end, duration, score} sorted by score (best first)
function smartPauses(a,b,minDur){
  minDur=minDur||0.15; // minimum pause duration in seconds (was 10 frames = 0.2s, now 0.15s)
  const minFrames=Math.ceil(minDur/FR);
  const fa=Math.floor(a/FR),fb=Math.floor(b/FR);
  const out=[];let ps=-1;
  for(let i=fa;i<=fb;i++){
    if(i<fb&&quiet[i]){if(ps<0)ps=i}
    else{if(ps>=0&&i-ps>=minFrames){
      // Calculate average energy during this pause
      let avgE=0;for(let j=ps;j<i;j++)avgE+=energy[j]||0;avgE/=(i-ps);
      // Score: longer pauses + quieter = better cut points
      const dur=(i-ps)*FR;
      // Bonus for pauses where BOTH speakers are quiet (not just one)
      let bothQuiet=0;for(let j=ps;j<i;j++){
        if(!voiced[0][j]&&!voiced[1][j])bothQuiet++}
      const bothRatio=bothQuiet/(i-ps);
      // Score formula: duration weight + quietness weight + both-speakers-quiet bonus
      const score=dur*2 + Math.max(0,-avgE-30)*0.1 + bothRatio*3;
      out.push({start:ps,end:i,duration:dur,energy:avgE,score})}
      ps=-1}}
  out.sort((a,b)=>b.score-a.score);
  return out}

// Snap a cut time to the best nearby quiet point
function snapToQuiet(t,radius){
  radius=radius||1.0; // ±1 second search radius
  const a=Math.max(0,t-radius),b=Math.min(total,t+radius);
  // First try: find a real pause nearby
  const p=smartPauses(a,b,0.1);
  if(p.length){
    // Pick the pause closest to t (among top scored ones)
    const top=p.slice(0,Math.min(5,p.length));
    let best=top[0],bestDist=Infinity;
    for(const pp of top){
      const mid=(pp.start+pp.end)/2*FR;
      const d=Math.abs(mid-t);
      if(d<bestDist){bestDist=d;best=pp}}
    // Cut at the quietest point within this pause
    const qp=quietestPoint(best.start*FR,best.end*FR);
    return snapToZeroCrossing(qp)}
  // Fallback: just find quietest point in range
  const qp=quietestPoint(a,b);
  return snapToZeroCrossing(qp)}
/* Two files of the same length were started and stopped together: nothing to shift.
   Otherwise a shift can only be measured from sound that is in BOTH files. Clean
   files share none, and matching their turns of talking gives a wrong answer of
   many seconds, so weak or lonely matches are refused (null = leave it at 0). */
const sameLength=()=>Math.abs(spk[0].n-spk[1].n)<rules.rate*.5;
function findOffset(){
  if(sameLength())return 0;
  // === SMART OFFSET DETECTION ===
  // Uses energy envelope cross-correlation (like Premiere Pro) instead of raw waveform.
  // Energy envelopes are much more robust — they match the loudness pattern
  // rather than individual samples, so background noise doesn't confuse them.

  const sr=rules.rate;
  const h=Math.round(FR*sr); // frame size in samples (0.02s = 960 samples at 48kHz)

  // Step 1: Build energy envelopes (RMS per frame) for both speakers
  const n0=spk[0].lv.db.length, n1=spk[1].lv.db.length;
  const env0=new Float64Array(n0), env1=new Float64Array(n1);
  for(let i=0;i<n0;i++) env0[i]=Math.pow(10,spk[0].lv.db[i]/20); // linear RMS
  for(let i=0;i<n1;i++) env1[i]=Math.pow(10,spk[1].lv.db[i]/20);

  // Step 2: Normalize envelopes (zero mean, unit variance)
  const normalize=arr=>{
    let m=0;for(let i=0;i<arr.length;i++)m+=arr[i];m/=arr.length;
    let v=0;for(let i=0;i<arr.length;i++){arr[i]-=m;v+=arr[i]*arr[i]}
    v=Math.sqrt(v/arr.length)||1;
    for(let i=0;i<arr.length;i++)arr[i]/=v};
  normalize(env0);normalize(env1);

  // Step 3: Cross-correlate using FFT on multiple overlapping windows
  const maxLagFrames=Math.floor(30/FR); // search ±30 seconds
  const results=[];

  // Try multiple windows across the audio for robustness
  const minLen=Math.min(n0,n1);
  const winSize=Math.min(Math.floor(45/FR),Math.floor(minLen*0.8)); // 45s or 80% of shorter
  if(winSize<Math.floor(5/FR))return null; // too short to analyze

  const positions=[0, 0.2, 0.4, 0.6, 0.8];
  for(const pos of positions){
    const s=Math.floor(pos*(minLen-winSize));
    if(s<0||s+winSize>n0||s+winSize>n1)continue;

    // Extract windows
    const a=env0.slice(s,s+winSize);
    const b=env1.slice(s,s+winSize);

    // FFT cross-correlation
    let N=1;while(N<2*winSize)N*=2;
    const ar=new Float64Array(N),ai=new Float64Array(N);
    const br=new Float64Array(N),bi=new Float64Array(N);
    ar.set(a);br.set(b);

    let ea=0,eb=0;
    for(let i=0;i<winSize;i++){ea+=a[i]*a[i];eb+=b[i]*b[i]}

    fft(ar,ai);fft(br,bi);
    for(let i=0;i<N;i++){
      const r=ar[i]*br[i]+ai[i]*bi[i];
      const m=ai[i]*br[i]-ar[i]*bi[i];
      ar[i]=r;ai[i]=m}
    fft(ar,ai,true);

    // Find peak in valid lag range
    let best=0,lag=0;
    const M=Math.min(maxLagFrames,winSize-1);
    for(let l=-M;l<=M;l++){
      const c=ar[(l+N)%N]/N;
      if(c>best){best=c;lag=l}}

    const norm=Math.sqrt(ea*eb)+1e-12;
    const score=best*N/norm; // normalized correlation coefficient (0-1)
    results.push({d:lag*FR, score, lag})
  }

  if(results.length<2)return null;

  // Step 4: Cluster results — find the most agreed-upon offset
  // Sort by score descending
  results.sort((a,b)=>b.score-a.score);

  // Take top results with score > 0.15 (stricter threshold)
  const good=results.filter(r=>r.score>0.4);
  if(good.length<3)return null;

  // Find the offset that most results agree on (within ±100ms)
  let bestCluster=[],bestCount=0;
  for(const r of good){
    const cluster=good.filter(g=>Math.abs(g.d-r.d)<0.1);
    if(cluster.length>bestCount){bestCount=cluster.length;bestCluster=cluster}}

  if(bestCluster.length<3)return null;

  // Average the cluster
  let avg=0;for(const r of bestCluster)avg+=r.d;avg/=bestCluster.length;

  // Step 5: If offset is very small (< 30ms), recordings are likely from same device
  // RØDE Reporter records both tracks simultaneously — offset should be ~0
  if(Math.abs(avg)<0.03)return 0;

  // Step 6: Fine-tune at sample level using raw waveform near the found offset
  // This gives sub-frame precision
  const coarseOffset=Math.round(avg*sr);
  const searchRange=Math.round(0.05*sr); // ±50ms fine search
  const fineLen=Math.min(Math.round(5*sr),spk[0].n-Math.abs(coarseOffset)-searchRange,spk[1].n-Math.abs(coarseOffset)-searchRange);
  if(fineLen>sr){ // only if we have at least 1 second
    let bestCorr=-Infinity,bestFine=coarseOffset;
    for(let d=coarseOffset-searchRange;d<=coarseOffset+searchRange;d++){
      let corr=0;const o0=d>0?0:-d, o1=d>0?d:0;
      const count=Math.min(fineLen,spk[0].n-o0,spk[1].n-o1);
      if(count<sr)continue;
      // Sample every 6th sample for speed (at 48kHz this is 8kHz effective)
      for(let i=0;i<count;i+=6)corr+=spk[0].x[o0+i]*spk[1].x[o1+i];
      if(corr>bestCorr){bestCorr=corr;bestFine=d}}
    return bestFine/sr}

  return avg}
const pct=(a,p)=>{const s=Float32Array.from(a).sort();return s[Math.floor(p*(s.length-1))]};
function levels(x){const h=Math.round(FR*rules.rate),n=Math.floor(x.length/h),db=new Float32Array(n),pk=new Float32Array(n);let clip=0;
  for(let i=0;i<n;i++){let e=0,m=0;for(let k=i*h;k<(i+1)*h;k++){const v=x[k];e+=v*v;const a=Math.abs(v);if(a>m)m=a;if(a>=.999)clip++}db[i]=10*Math.log10(e/h+1e-12);pk[i]=m}
  const floor=pct(db,.1),loud=pct(db,.95);return{db,pk,clip,floor,loud,thr:floor+.3*(loud-floor)}}

/* ====== UPLOAD PAGE ====== */
let backSeg=0,upOpen=false,openSeq=0;   // upOpen: the shared audio state belongs to the Upload page
function initUpload(){
  openSeq++;upOpen=true;resetAudio();uploadedFileIds={};currentConvId=null;savedLen=0;
  /* nothing from the previous conversation may reach this upload: a leftover
     Speaker 2 used to count as "both files loaded" */
  spk=[null,null];preUploadedSpk2={fileId:'',convId:''};$('#f0').value='';$('#f1').value='';
  meta={conv:{language:userLanguage,dialect:'',id:'',topic:'',date:new Date().toISOString().slice(0,10),format:FORMATS[0],annotator:currentUser.userId},spk:[{country:'India'},{country:'India'}],ok:{}};
  updateUploadSteps(0);
  $('#ruleText').textContent=`Accepted: ${rules.rate/1000} kHz, ${rules.bits}-bit, ${rules.channels===1?'mono':rules.channels+' ch'} WAV, ${rules.minDur/60}-${rules.maxDur/60} min`;
  $('#report').innerHTML='';$('#syncCard').style.display='none';$('#detailsCard').style.display='none';$('#uploadActions').style.display='none';$('#uploadMsg').textContent='';
  buildConvForm();buildSpkForms();
  const cb=$('#soloMode');if(cb)cb.checked=soloMode;
  const hb=$('#handoffBanner');if(hb){hb.style.display='none';hb.innerHTML=''}
  applySoloUI();
  pickUpHandoff().catch(()=>{});
}

function updateUploadSteps(step){
  const steps=$$('#uploadSteps .step-item');
  steps.forEach((s,i)=>{s.classList.remove('active','done');if(i<step)s.classList.add('done');if(i===step)s.classList.add('active')})}

function buildConvForm(){
  const box=$('#convForm');box.innerHTML='';const c=meta.conv;
  if(currentUser.role==='admin'||!userLanguage){
    formField(box,c,'language','Language *',Object.keys(LANGS));
  }else{
    // Non-admin: language is fixed
    c.language=userLanguage;
    const wrap=el('div');wrap.append(el('label',{textContent:'Language'}));
    wrap.append(el('input',{value:userLanguage,disabled:true}));box.append(wrap);
  }
  formField(box,c,'dialect','Dialect / Region (optional)');
  formField(box,c,'id','Conversation ID * (e.g. HI-CONV-001)');
  const nx=nextId();if(nx&&!c.id){const b=el('button',{type:'button',id:'nextIdBtn',textContent:'Use next: '+nx});
    b.onclick=()=>{const i=box.querySelector('[data-f=id]');i.value=nx;i.oninput();b.remove()};box.lastChild.append(b)}
  formField(box,c,'topic','Topic * (write the subject of conversation)');
  formField(box,c,'date','Recording Date',null,'date');
  c.format=FORMATS[2]; // Always Paired (both spoken + normalised) as per client SOP
}
function buildSpkForms(){
  for(const k of [0,1]){const box=$('#spkForm'+k);box.innerHTML='';const s=meta.spk[k];
    const idBox=formField(box,s,'userId','Speaker ID * (do not use real name)'),P=people();
    if(!s.native&&!s.age)s.native=meta.conv.language||'';   // almost always the same; can be changed
    if(Object.keys(P).length){const dl=el('datalist',{id:'people'+k},...Object.keys(P).reverse().map(v=>el('option',{value:v})));box.append(dl);idBox.setAttribute('list','people'+k)}
    idBox.onchange=()=>{const v=people()[idBox.value.trim()];if(!v)return;let n=0;
      for(const f of ['age','gender','state','country','native']){const i=box.querySelector('[data-f="'+f+'"]');if(i&&v[f]&&(!i.value||f==='native'||f==='country')){i.value=v[f];i.oninput();n++}}
      if(n)toast('Details of '+idBox.value.trim()+' filled in from last time. Please check them.','ok')};
    formField(box,s,'age','Age *');
    formField(box,s,'gender','Gender *',['Male','Female','Other']);
    formField(box,s,'native','Mother Tongue *',Object.keys(LANGS));
    formField(box,s,'state','State *');
    formField(box,s,'country','Country *')}}
function formField(box,obj,key,label,opts,type){
  const wrap=el('div');const lab=el('label',{textContent:label});let inp;
  if(opts){inp=el('select',{},el('option',{value:'',textContent:'-- Select --'}),...opts.map(o=>el('option',{value:o,textContent:o})))}
  else inp=el('input',{type:type||'text'});
  inp.dataset.f=key;inp.value=obj[key]||'';inp.oninput=()=>{obj[key]=inp.value;saveLocal()};
  wrap.append(lab,inp);box.append(wrap);return inp}

/* ====== AUDIO LOAD ====== */
async function loadAudio(k,file){
  if(!file)return;spk[k]=null;resetAudio();
  const box=$('#report');const id='rep'+k;const old=document.getElementById(id);if(old)old.remove();
  const r=el('div',{id});r.append(el('b',{textContent:`Speaker ${k+1}: ${file.name}`}));box.append(r);
  const line=(t,c)=>r.append(el('div',{className:c,style:'font-size:13px;margin:2px 0',textContent:t}));
  const card=(sev,key,p)=>r.append(issueCard(sev,key,p,file.name)),done=()=>paintSummary();
  if(!/\.wav$/i.test(file.name)){card('stop','notwav');done();return}
  const seq=openSeq,turn=pageTurn['f'+k]=(pageTurn['f'+k]||0)+1,stale=()=>seq!==openSeq||turn!==pageTurn['f'+k];
  try{const w=await readWav(file),err=formatIssues(w);if(stale())return;
    if(err.length){err.forEach(i=>card('stop',i.key,i.p));done();return}
    await breathe();w.x=toFloat(w);await breathe();w.lv=levels(w.x);await breathe();w.ev=voiceEnv(w.x,w.rate);await breathe();if(stale())return;spk[k]=w;
    line(`✓ ${w.rate} Hz / ${w.bits}-bit / ${T(w.n/w.rate)}`,'ok');
    const d=w.depth=realDepth(w);
    if(d&&!d.ok&&!d.ours)card('stop','fake24');
    {const l=langOfName(file.name),c=meta.conv.language;if(l&&c&&l!==c&&![...box.querySelectorAll('.issue')].some(i=>i.issue.key==='lang'))card('warn','lang',{x:l,y:c})}
    await breathe();{const{wall,high:hb}=await spectrum(w.x,w.rate);if(stale())return;
      if(wall&&hb<-95)card('warn','fake48',{r:[8,11,12,16,22,24,32,44].find(r=>r*500>=wall)||44});
      else if(hb<-70||(wall&&wall<8600))card('warn','wall')}
    done();
  }catch(e){if(stale())return;console.warn('[app] audio',e);card('stop','broken');done();return}
  if(soloMode&&spk[0]&&!spk[1])makeSoloPartner();
  if(spk[0]&&spk[1])onBothLoaded()}
/* Both files can be chosen together, and "_spk1/_spk2" in the name decides the box */
const spkOfName=n=>{const m=/[_-]spk([12])(?:\s*\(\d+\))?\.wav$/i.exec(n||'');return m?+m[1]-1:-1};
async function pickFiles(k,list){
  const f=[...list];if(!f.length)return;
  if(f.length>2){alert('Choose two files only: one for each speaker.');return}
  if(soloMode||(f.length===1&&(spkOfName(f[0].name)<0||spkOfName(f[0].name)===k))){fillId(f[0].name);return loadAudio(k,f[0])}
  if(f.length===1){const o=1-k;toast(`"${f[0].name}" is Speaker ${o+1}'s file, so it was put in the Speaker ${o+1} box.`,'ok');$('#f'+k).value='';fillId(f[0].name);return loadAudio(o,f[0])}
  if(spkOfName(f[0].name)===1||spkOfName(f[1].name)===0)f.reverse();
  fillId(f[0].name);await loadAudio(0,f[0]);await loadAudio(1,f[1]);
  if(spkOfName(f[0].name)<0)toast(`Check: Speaker 1 = ${f[0].name}, Speaker 2 = ${f[1].name}`,'warn')}
$('#f0').onchange=e=>pickFiles(0,e.target.files);
$('#f1').onchange=e=>pickFiles(1,e.target.files);
function setField(box,key,v){const i=document.querySelector(box+' [data-f="'+key+'"]');if(i&&!i.value&&v){i.value=v;i.oninput();return true}return false}
/* <conversation>_spk1.wav carries its ID */
const idOfName=n=>{const m=/^([\w-]{3,60})_spk[12](?:\s*\(\d+\))?\.wav$/i.exec(n||'');return m&&/\d/.test(m[1])?m[1]:''};
function fillId(name){const id=idOfName(name),i=document.querySelector('#convForm [data-f=id]');
  if(id&&i&&(!i.value||i.value===fillId.last)){i.value=fillId.last=id;i.oninput()}}
/* the next number after this person's last conversation: offered, never filled in by itself */
function nextId(){
  let best=null;for(const k in pageData)for(const c of pageData[k].r.conversations||[]){
    if(c.annotatorId!==currentUser.userId||(userLanguage&&c.language!==userLanguage))continue;
    const m=/^(.*?)(\d+)$/.exec(String(c.convId).replace(/-V\d+$/i,''));if(!m)continue;
    if(!best||+m[2]>best.n)best={pre:m[1],n:+m[2],w:m[2].length}}
  return best?best.pre+String(best.n+1).padStart(best.w,'0'):''}
/* people already entered on this computer: typing their ID brings the rest */
const people=()=>{try{return JSON.parse(localStorage.getItem('aap_people'))||{}}catch(e){return{}}};
function rememberPeople(){try{const P=people();(soloMode?meta.spk.slice(0,1):meta.spk).forEach(s=>{if(s.userId&&s.age)P[s.userId]={age:s.age,gender:s.gender,native:s.native,state:s.state,country:s.country}});
  localStorage.setItem('aap_people',JSON.stringify(Object.fromEntries(Object.entries(P).slice(-200))))}catch(e){}}
/* what must be filled before an upload (a blank Topic used to block Submit later, with no place left to type it) */
const NEED={userId:'Speaker ID',age:'Age',gender:'Gender',native:'Mother Tongue',state:'State',country:'Country'};
function missingDetails(){const out=[],c=meta.conv;
  for(const [k,n] of [['language','Language'],['id','Conversation ID'],['topic','Topic']])if(!String(c[k]||'').trim())out.push({box:'#convForm',f:k,name:n});
  (soloMode?meta.spk.slice(0,1):meta.spk).forEach((s,k)=>{for(const f in NEED)if(!String(s[f]||'').trim())out.push({box:'#spkForm'+k,f,name:`Speaker ${k+1}: ${NEED[f]}`})});
  return out}
function showField(m){const i=document.querySelector(m.box+' [data-f="'+m.f+'"]');if(!i)return;
  i.scrollIntoView({behavior:'smooth',block:'center'});i.focus({preventScroll:true});i.classList.add('need');setTimeout(()=>i.classList.remove('need'),4000)}
/* the same fields on the Annotate page, only when an older upload lacks them */
function renderFix(){const box=$('#fixDetails');if(!box)return;box.innerHTML='';box.style.display='none';
  if(LOCKED.includes(meta.conv.status))return;const L=missingDetails().filter(m=>m.f!=='id'&&m.f!=='language');if(!L.length)return;
  box.append(el('h2',{textContent:'Details still missing'}));
  for(const b of ['#convForm','#spkForm0','#spkForm1']){const mine=L.filter(m=>m.box===b);if(!mine.length)continue;
    const g=el('div',{className:'form-grid'});box.append(g);
    mine.forEach(m=>formField(g,b==='#convForm'?meta.conv:meta.spk[+b.slice(-1)],m.f,m.name+' *',m.f==='gender'?['Male','Female','Other']:m.f==='native'?Object.keys(LANGS):null))}
  box.querySelectorAll('input,select').forEach(i=>i.addEventListener('input',checksSoon));box.style.display=''}

$('#soloMode')?.addEventListener('change',e=>{
  soloMode=e.target.checked;applySoloUI();
  if(!soloMode&&spk[1]&&spk[1].silent){spk[1]=null;resetAudio();
    $('#syncCard').style.display='none';$('#detailsCard').style.display='none';$('#uploadActions').style.display='none'}
  if(soloMode&&spk[0]&&!spk[1]){makeSoloPartner();onBothLoaded()}
  if(typeof renderChecks==='function'&&segs.length)renderChecks();
});

/* ===== HANDOFF FROM THE RECORDING TOOL =====
   record.html parks the finished WAV(s) in IndexedDB and navigates here.
   Pick them up, drop them through the normal loadAudio() path so every
   format check still runs, then clear the handoff so a refresh does not
   reload stale audio. */
const HANDOFF_DB='vc_handoff',HANDOFF_STORE='files',HANDOFF_KEY='pending';
function handoffRead(){
  return new Promise(resolve=>{
    let req;try{req=indexedDB.open(HANDOFF_DB,1)}catch(e){return resolve(null)}
    req.onupgradeneeded=()=>{const db=req.result;
      if(!db.objectStoreNames.contains(HANDOFF_STORE))db.createObjectStore(HANDOFF_STORE,{keyPath:'id'})};
    req.onerror=()=>resolve(null);
    req.onsuccess=()=>{const db=req.result;
      let tx;try{tx=db.transaction(HANDOFF_STORE,'readonly')}catch(e){db.close();return resolve(null)}
      const g=tx.objectStore(HANDOFF_STORE).get(HANDOFF_KEY);
      g.onsuccess=()=>{db.close();resolve(g.result||null)};
      g.onerror=()=>{db.close();resolve(null)}}});
}
function handoffClear(){
  try{const req=indexedDB.open(HANDOFF_DB,1);
    req.onsuccess=()=>{const db=req.result;
      try{db.transaction(HANDOFF_STORE,'readwrite').objectStore(HANDOFF_STORE).delete(HANDOFF_KEY)}catch(e){}
      setTimeout(()=>db.close(),200)}}catch(e){}
}
async function pickUpHandoff(){
  const rec=await handoffRead();
  if(!rec||!rec.spk1||!rec.spk1.blob)return;
  if(Date.now()-(rec.ts||0)>6*60*60*1000){handoffClear();return}
  const banner=$('#handoffBanner');
  if(banner){banner.style.display='';banner.className='help';
    banner.innerHTML='<b>Recording tool se files aayi hain</b><br>'+
      (rec.spk2?'Dono speakers ki WAV load ho rahi hain — download/upload ki zaroorat nahi.'
       :rec.spk2FileId?'Speaker 2 ki file pehle hi Drive pe chadh chuki hai. Sirf Speaker 1 upload hogi.'
               :'Ek speaker ki WAV load ho rahi hai (single-speaker mode).')}
  preUploadedSpk2={fileId:rec.spk2FileId||'',convId:rec.convId||''};
  if(rec.convId&&meta.conv&&!meta.conv.id){meta.conv.id=rec.convId;setField('#convForm','id',rec.convId)}
  /* the recorder's own profile and the partner's name are already known */
  if(rec.spk1.speaker&&!/^spk\d$/.test(rec.spk1.speaker)&&setField('#spkForm0','userId',rec.spk1.speaker)){
    document.querySelector('#spkForm0 [data-f=userId]').onchange();
    if(localStorage.getItem('vc_speakerName')===rec.spk1.speaker){const g=localStorage.getItem('vc_gender')||'';
      setField('#spkForm0','gender',g&&g[0].toUpperCase()+g.slice(1));setField('#spkForm0','state',localStorage.getItem('vc_state'))}}
  if(rec.spk2&&rec.spk2.speaker&&!/^spk\d$/.test(rec.spk2.speaker)&&setField('#spkForm1','userId',rec.spk2.speaker))document.querySelector('#spkForm1 [data-f=userId]').onchange();
  if(!rec.spk2&&!preUploadedSpk2.fileId){
    soloMode=true;const cb=$('#soloMode');if(cb)cb.checked=true;applySoloUI();
  }
  const f1=new File([rec.spk1.blob],rec.spk1.name||'speaker1.wav',{type:'audio/wav'});
  await loadAudio(0,f1);
  if(!rec.spk2&&preUploadedSpk2.fileId&&spk[0]&&!spk[1]){
    /* Speaker 2's audio is on Drive, not in this browser. Stand it in so
       the workflow runs; the real file is already uploaded and is what
       the annotator will load when they open the conversation. */
    makeSoloPartner();onBothLoaded();
  }
  if(rec.spk2&&rec.spk2.blob){
    const f2=new File([rec.spk2.blob],rec.spk2.name||'speaker2.wav',{type:'audio/wav'});
    await loadAudio(1,f2);
  }
  if(rec.lang&&meta.conv&&!meta.conv.language){
    const name=Object.keys(LANGS).find(k=>LANGS[k]===rec.lang);
    if(name)meta.conv.language=name;
  }
  handoffClear();
  if(banner)banner.innerHTML='<b>\u2713 Files load ho gayi</b><br>Ab neeche details bharo aur upload karo.';
}

/* ===== SOLO (single-speaker) MODE =====
   Rather than branch the 19 places that assume two speakers, solo mode
   substitutes a silent track of the same length for speaker 2. Align,
   mixing and auto-cut then behave correctly on their own. Only the
   places where a fake speaker would reach the client - the Drive
   upload, the metadata form and the exported record - are guarded. */
let soloMode=false;
/* Speaker 2 may already be on Drive: the recording tool can hand the
   guest an upload session so their file goes straight to Drive instead
   of crossing the peer link. When that happened we must not upload it
   a second time. */
let preUploadedSpk2={fileId:'',convId:''};
function makeSoloPartner(){
  const a=spk[0];if(!a||spk[1])return;
  const x=new Float32Array(a.n);
  spk[1]={tag:1,rate:a.rate,bits:a.bits,channels:a.channels,n:a.n,x,file:null,silent:true,lv:levels(x)};
}
function applySoloUI(){
  const f=$('#spk2Field'),h=$('#spk2Head'),fm=$('#spkForm1');
  if(f)f.style.display=soloMode?'none':'';
  if(h)h.style.display=soloMode?'none':'';
  if(fm)fm.style.display=soloMode?'none':'';
}

function resetAudio(){segs=[];total=0;au.pause();au.removeAttribute('src');Object.values(urls).forEach(URL.revokeObjectURL);urls={}}
/* ====== CROSS-TALK (BLEED) CHECK ======
   Each speaker's file must hold only that speaker. If the other voice
   reached this mic (laptop/phone speaker, loud earphones), this file's
   quiet floor rises whenever the other person talks. Same method and
   threshold as the recording tool's QC, but here we have both files, so
   we also search the playback delay (network + speaker, 0-600 ms). */
const BLEED_DB=8, BLEED_FAINT=-30, BLEED_NONE=-45, BLEED_FR=0.04;   // other voice within 30 dB of own = re-record; 30-40 dB below = listen
const LEAK_SURE=-29, LEAK_FAINT=-42;   // speech-band check: only warns, never blocks
function bleedEnv(x,rate){const h=Math.round(rate*BLEED_FR),n=Math.floor(x.length/h),o=new Float32Array(n);
  for(let i=0;i<n;i++){let e=0;for(let k=i*h;k<(i+1)*h;k++)e+=x[k]*x[k];o[i]=Math.sqrt(e/h)}return o}
function pctOf(arr,p){if(!arr.length)return 0;const a=Float64Array.from(arr).sort();return a[Math.min(a.length-1,Math.max(0,Math.floor(a.length*p)))]}
function bleedAt(loc,rem,shift){
  const L=[],R=[];for(let i=0;i<loc.length;i++){const j=i+shift;if(j>=0&&j<rem.length){L.push(loc[i]);R.push(rem[j])}}
  if(L.length<300)return null;
  const loud=pctOf(R,.80),quiet=pctOf(R,.35);if(loud<=0)return null;
  const wl=[],wq=[];for(let i=0;i<L.length;i++){if(R[i]>=loud)wl.push(L[i]);else if(R[i]<=quiet)wq.push(L[i])}
  if(wl.length<15||wq.length<15)return null;
  const fl=pctOf(wl,.2),fq=pctOf(wq,.2),own=pctOf(L,.95),e=1e-9;
  return{db:20*Math.log10((fl+e)/(fq+e)),ratioDb:20*Math.log10((fl+e)/(own+e))}}
function measureBleed(k){
  const o=1-k;if(!spk[k]||!spk[o]||spk[o].silent||spk[k].silent)return null;
  const rate=rules.rate,h=Math.round(rate*BLEED_FR);
  const env=w=>w.env||(w.env=bleedEnv(w.x,w.rate||rate)),loc=env(spk[k]),rem=env(spk[o]);
  const d=Math.round((pad[k]-pad[o])/h);let best=null;
  for(let lag=0;lag<=Math.round(0.6/BLEED_FR);lag++){const r=bleedAt(loc,rem,d-lag);if(r&&(!best||r.db>best.db))best={...r,lagMs:lag*BLEED_FR*1000}}
  return best}
/* The measure above needs most of the file to leak. This one looks at 30 s
   stretches; two neighbours must agree at the same delay. */
function bleedStretch(k){
  const o=1-k;if(!spk[k]||!spk[o]||spk[o].silent||spk[k].silent)return null;
  const h=Math.round(rules.rate*BLEED_FR),q=(a,p)=>{const s=Float32Array.from(a).sort();return s[Math.min(s.length-1,Math.floor(s.length*p))]||0};
  const env=w=>w.env||(w.env=bleedEnv(w.x,w.rate||rules.rate)),d=Math.round((pad[k]-pad[o])/h);
  let L=env(spk[k]),R=env(spk[o]);if(d>0)R=R.subarray(Math.min(d,R.length));else if(d<0)L=L.subarray(Math.min(-d,L.length));
  const n=Math.min(L.length,R.length),W=750,H=250;if(n<W+H)return null;const own=q(L,.95),top=q(R,.95);if(!own||!top)return null;
  /* where does the other one really talk, and from which level on */
  const win=[];for(let s=0;s+W<=n;s+=H){const r=Float32Array.from(R.subarray(s,s+W)).sort(),v=p=>r[Math.floor(W*p)];win.push(v(.85)>top*.25?[v(.8),v(.35)]:null)}
  let found=null;const wl=new Float32Array(W),wq=new Float32Array(W);
  for(const lag of [0,3,6,9,12,16,20,-4,-8]){let run=0,from=0,db=0;
    win.forEach((lim,j)=>{let hit=false,a=0,b=0;const s=j*H;
      if(lim){for(let i=Math.max(0,-lag);i<W&&s+i+lag<L.length;i++){const r=R[s+i];if(r>=lim[0])wl[a++]=L[s+i+lag];else if(r<=lim[1])wq[b++]=L[s+i+lag]}
        if(a>=15&&b>=15){const fl=q(wl.subarray(0,a),.2),fq=q(wq.subarray(0,b),.2);db=20*Math.log10((fl+1e-9)/own);hit=20*Math.log10((fl+1e-9)/(fq+1e-9))>=BLEED_DB+2&&db>-30}}
      if(hit){if(!run)from=s;run++}else run=0;
      if(run>=2&&(!found||from<found.from))found={from,db}})}
  return found&&{db:found.db,sec:found.from*BLEED_FR+(d<0?-d*BLEED_FR:0)+pad[k]/rules.rate}}
/* Mains hum (50 Hz) can hide a weak leak from the two checks above, so this one
   hears only the speech band, 400-3400 Hz. While this speaker is silent, does the
   sound here follow the other voice? r = how well, level = dB against the own
   voice. Same as the recording tool (leakFit in record.js). */
function voiceEnv(x,rate){const h=Math.round(rate*BLEED_FR),n=Math.floor(x.length/h),o=new Float32Array(n),
    [A,B,C]=[[1,400,.5412],[1,400,1.3066],[0,3400,.7071]].map(([hp,f,Q])=>{const w=2*Math.PI*f/rate,al=Math.sin(w)/2/Q,c=Math.cos(w),g=1+al,k=(hp?1+c:1-c)/2;return[k/g,(hp?-2:2)*k/g,-2*c/g,(1-al)/g]});
  let a=0,b=0,c=0,d=0,e=0,f=0;
  for(let i=0,j=0;i<n;i++){let s=0;for(const z=j+h;j<z;j++){
      let u=x[j],y=A[0]*u+a;a=A[1]*u-A[2]*y+b;b=A[0]*u-A[3]*y;
      u=y;y=B[0]*u+c;c=B[1]*u-B[2]*y+d;d=B[0]*u-B[3]*y;
      u=y;y=C[0]*u+e;e=C[1]*u-C[2]*y+f;f=C[0]*u-C[3]*y;s+=y*y}
    o[i]=Math.sqrt(s/h)}
  return o}
function leakFit(loc,rem,need,cut){
  const own=pctOf(loc,.95),voice=pctOf(rem,.95),N=loc.length,mine=new Uint8Array(N);let best=null;
  if(!(own>.002)||!(voice>.0004))return null;
  for(let m=0;m<N;m++)if(loc[m]>own*cut)mine.fill(1,Math.max(0,m-2),m+8);   // own voice and its room echo
  for(let lag=-10;lag<=30;lag++){let n=0,x=0,y=0,xx=0,yy=0,xy=0,hi=0,hn=0,hq=0,lo=0,ln=0,lq=0;
    for(let i=Math.max(0,lag);i<N&&i-lag<rem.length;i++){if(mine[i])continue;
      const a=rem[i-lag],b=loc[i];n++;x+=a;y+=b;xx+=a*a;yy+=b*b;xy+=a*b;
      if(a>voice*.4){hi+=b*b;hq+=a*a;hn++}else if(a<voice*.08){lo+=b*b;lq+=a*a;ln++}}
    if(n<need||hn<need/6||ln<need/6)continue;
    const r=(n*xy-x*y)/(Math.sqrt((n*xx-x*x)*(n*yy-y*y))+1e-18);
    if(!best||r>best.r)best={r,gain:(hi/hn-lo/ln)/(hq/hn-lq/ln)}}
  return{r:best?best.r:0,level:best&&best.r>=.5&&best.gain>0?10*Math.log10(best.gain*voice*voice/(own*own)):-99}}
/* the whole file, then 40 s stretches for a leak in one part only: two neighbours
   or one very clear one. The second pass finds a leak so loud that it was taken
   for the own voice. */
function voiceLeak(k){
  const o=1-k,ev=w=>w.ev||(w.ev=voiceEnv(w.x,w.rate||rules.rate)),d=Math.round((pad[k]-pad[o])/Math.round(rules.rate*BLEED_FR));
  let L=ev(spk[k]),R=ev(spk[o]);if(d>0)R=R.subarray(Math.min(d,R.length));else if(d<0)L=L.subarray(Math.min(-d,L.length));
  const f=leakFit(L,R,300,.2),all=f&&f.level>LEAK_SURE?f.level:0;let part=null;
  for(const cut of all?[.2]:[.2,.5]){let last=null;
    for(let s=0;s+500<=L.length&&!part;s+=500){const g=leakFit(L.subarray(s,s+1000),R.subarray(s,s+1000),160,cut),hit=g&&g.level>LEAK_SURE?g:null;
      if(hit&&(last||hit.r>.8))part={s:last?s-500:s,level:hit.level};last=hit}
    if(part)break}
  return{sure:!!(all||part),level:all||(part?part.level:f?f.level:-99),none:!all&&!part&&!!f&&f.r>0&&f.r<.3,
    from:!part?'in many places':part.s?'from '+T(part.s*BLEED_FR+(d<0?-d*BLEED_FR:0)+pad[k]/rules.rate).slice(0,-2):'from the start'}}
/* same files, same offset: same answer, so work it out once */
function bleedReport(){const c=bleedReport.c;if(c&&c.v===waveVer&&c.a===spk[0]&&c.b===spk[1])return c.r;
  const r=bleedReport2();bleedReport.c={v:waveVer,a:spk[0],b:spk[1],r};return r}
function bleedReport2(){
  const out=[];
  for(const k of [0,1]){const r=measureBleed(k);if(!r)continue;
    const me='Speaker '+(k+1),them='Speaker '+(2-k);
    const late=r.db<BLEED_DB||r.ratioDb<=BLEED_FAINT?bleedStretch(k):null,v=voiceLeak(k),old=r.db>=BLEED_DB&&r.ratioDb>BLEED_FAINT;
    const seen=r.db>=BLEED_DB&&r.ratioDb>=BLEED_NONE;
    if((old||late)&&v.none&&(late?late.db:r.ratioDb)<-22)out.push({cls:'ok',k,text:`✓ ${me} file: clean — ${them}'s voice not found`,r});   // nothing here follows the other voice: it was only noise
    else if(!old&&!late&&v.sure)out.push({cls:'warn',k,iss:['warn','leak',{a:k+1,b:2-k,how:v.level<-20?'faintly ':'',db:Math.max(1,Math.round(-v.level)),from:v.from}],text:`⚠ ${me} file: ${them}'s voice is in this file, about ${Math.round(-v.level)} dB below ${me}. Listen before you go on.`,r});
    else if(!old&&!late&&!seen&&v.level>LEAK_FAINT)out.push({cls:'warn',k,text:`⚠ ${me} file: ${them}'s voice is faintly audible (${Math.round(-v.level)} dB below ${me}) — listen once before submitting`,r});
    else if(late)out.push({cls:'warn',k,iss:['warn','late',{a:k+1,b:2-k,t:T(late.sec)}],text:`⚠ ${me} file: ${them}'s voice seems to come in from about ${T(late.sec)}. Listen to that part. If you hear ${them}, record again.`,r});
    else if(r.db<BLEED_DB||r.ratioDb<BLEED_NONE)out.push({cls:'ok',k,text:`✓ ${me} file: clean — ${them}'s voice not found`,r});
    else if(r.ratioDb<=BLEED_FAINT)out.push({cls:'warn',k,text:`⚠ ${me} file: ${them}'s voice is faintly audible (${Math.abs(r.ratioDb).toFixed(0)} dB below ${me}) — listen once before submitting`,r});
    else out.push({cls:'bad',k,iss:['stop','bleed',{a:k+1,b:2-k}],text:`✗ ${me} file: ${them}'s voice is in this file (only ${Math.abs(r.ratioDb).toFixed(0)} dB below ${me}) — cross-channel bleed, re-record ${me} with wired earphones`,r})}
  return out}
function showBleed(box){
  if(!box)return;const old=box.querySelector('#bleedRep');if(old)old.remove();
  const rows=bleedReport();if(!rows.length)return;
  const d=el('div',{id:'bleedRep',style:'margin-top:8px'});d.append(el('b',{textContent:'Cross-channel bleed'}));
  rows.forEach(x=>d.append(x.iss?issueCard(...x.iss,spk[x.k].file&&spk[x.k].file.name):el('div',{className:x.cls,style:'font-size:13px;margin:2px 0',textContent:x.text})));
  box.append(d)}

/* ====== LONG EMPTY PART ======
   One speaker being quiet while the other talks is normal. Only time in which
   NOBODY talks counts, so both files are read together, after alignment. */
const EMPTY_SEC=10;
function emptyParts(){const c=emptyParts.c;if(c&&c.v===waveVer&&c.a===spk[0]&&c.b===spk[1])return c.r;
  const r=emptyParts2();emptyParts.c={v:waveVer,a:spk[0],b:spk[1],r};return r}
function emptyParts2(){
  if(!spk[0]||!spk[1])return null;
  const h=Math.round(rules.rate*BLEED_FR),n=Math.floor(total/BLEED_FR),talk=new Uint8Array(n);
  for(const k of [0,1]){const w=spk[k];if(w.silent)continue;
    const e=w.env||(w.env=bleedEnv(w.x,w.rate||rules.rate)),top=pctOf(e,.97),thr=Math.max(.0005,Math.min(top*.06,Math.max(top*.02,pctOf(e,.1)*3))),o=Math.round(pad[k]/h);
    /* a click is not talking: at least 5 of 8 neighbouring frames */
    let c=0;for(let i=0;i<e.length;i++){c+=e[i]>thr;if(i>=8)c-=e[i-8]>thr;if(c>=5)for(let j=Math.max(0,i-7);j<=i;j++)if(j+o<n)talk[j+o]=1}}
  const parts=[];let s=0,first=-1,last=-1;
  for(let i=0;i<=n;i++){if(i<n&&!talk[i])continue;if((i-s)*BLEED_FR>=EMPTY_SEC)parts.push([s*BLEED_FR,i*BLEED_FR]);s=i+1;if(i<n){if(first<0)first=i;last=i}}
  if(!parts.length||first<0)return null;
  return{parts,talkLen:(last-first)*BLEED_FR}}
const emptyIssue=e=>{const [a,b]=e.parts.reduce((m,x)=>x[1]-x[0]>m[1]-m[0]?x:m);return{t1:T(a),t2:T(b),s:Math.round(b-a),len:T(e.talkLen)}};
function showEmpty(box){
  if(!box)return;const old=box.querySelector('#emptyRep');if(old)old.remove();
  const e=emptyParts();if(!e)return;
  const d=issueCard('warn','empty',emptyIssue(e));d.id='emptyRep';box.append(d)}

function onBothLoaded(){
  updateUploadSteps(1);
  $('#syncCard').style.display='';$('#detailsCard').style.display='';$('#uploadActions').style.display='';
  const d=findOffset();
  if(d===null){
    $('#syncMsg').className='warn';
    $('#syncMsg').textContent='The offset is 0. That is right if both recordings were started together. If they were not, listen and type the offset (in seconds).';
  }else if(d===0||Math.abs(d)<0.03){
    $('#syncMsg').className='ok';
    $('#syncMsg').textContent='✓ Both recordings were started together. No offset needed.';
  }else{
    $('#syncMsg').className='ok';
    $('#syncMsg').textContent='✓ Speaker 2 starts '+d.toFixed(3)+' seconds '+(d>0?'later':'earlier')+'. Auto-aligned. Play both together and check that questions and answers fit. If not, type 0 and press Apply.';
  }
  $('#offset').value=d===null?0:(d||0).toFixed(3);applyOffset();   // also shows the bleed result
  updateUploadSteps(2);}

let waveVer=0;
function applyOffset(keep){
  waveVer++;
  const d=Math.round((+$('#offset').value||0)*rules.rate);pad=d>0?[0,d]:[-d,0];
  total=Math.max(spk[0].n+pad[0],spk[1].n+pad[1])/rules.rate;
  const h=Math.round(FR*rules.rate),n=Math.floor(total/FR);quiet=new Uint8Array(n);
  for(const k of [0,1]){voiced[k]=new Uint8Array(n);peaks[k]=new Float32Array(n);const o=Math.round(pad[k]/h),l=spk[k].lv;
    for(let i=0;i<l.db.length&&i+o<n;i++){voiced[k][i+o]=l.db[i]>l.thr;peaks[k][i+o]=l.pk[i]}}
  for(let i=0;i<n;i++)quiet[i]=!voiced[0][i]&&!voiced[1][i];
  Object.values(urls).forEach(URL.revokeObjectURL);urls={};setSrc($('#srcSelect').value);
  computeEnergy();
  if(!keep)autoCut();
  if($('#pg-upload')&&$('#pg-upload').style.display!=='none'){showBleed($('#report'));showEmpty($('#report'));paintSummary()}}
$('#autoSync').onclick=()=>{if(confirm('Auto align will rebuild all cuts and clear your text. Continue?')){
  const d=findOffset();
  if(d===null){$('#syncMsg').className='warn';$('#syncMsg').textContent='Auto align failed. Set offset manually.'}
  else if(Math.abs(d)<0.03){$('#syncMsg').className='ok';$('#syncMsg').textContent='✓ Already in sync — no offset needed.'}
  else{$('#syncMsg').className='ok';$('#syncMsg').textContent='✓ Speaker 2 is '+d.toFixed(3)+' sec '+(d>0?'late':'early')+'. Applied.'}
  $('#offset').value=(d||0).toFixed(3);applyOffset()}};
$('#applyOff').onclick=()=>{if(confirm('This will rebuild all cuts. Continue?'))applyOffset()};

/* ====== UPLOAD TO DRIVE ====== */
const b64=u=>new Promise(r=>{const f=new FileReader();f.onload=()=>r(f.result.split(',')[1]);f.readAsDataURL(new Blob([u]))});
const CHUNK=4*1024*1024;

/* Is this ID already used? Checks the exact ID and its usual upper/lower-case
   spellings (conv-003, CONV-003, Ml-CONV-003). */
async function idTaken(id){
  const U=id.toUpperCase(),forms=[...new Set([id,U,id.toLowerCase(),U[0]+U.slice(1).replace(/^[A-Z]+/,m=>m.toLowerCase())])];
  const hit=await Promise.all(forms.map(async f=>{
    try{const r=await api({action:'getConversation',userId:currentUser.userId,convId:f},2);
      return r&&r.conversation?{convId:f,status:r.conversation.status,annotatorId:r.conversation.annotatorId}:null}
    catch(e){if(!/not found/i.test(e.message))throw e;return null}}));
  return hit.find(Boolean)||null}
/* ====== TWO TEAMS, ONE ID ======
   The same conversation can be recorded or annotated twice (in-house and
   vendor). The second one never replaces the first: it gets the next free
   name, CONV-003 -> CONV-003-V2 -> CONV-003-V3, with its own audio files. */
async function freeId(id){
  const base=id.replace(/-V\d+$/i,'').slice(0,55);
  for(let n=2;n<100;n++){const c=base+'-V'+n;if(!await idTaken(c))return c}
  throw new Error('No free name left for '+base)}
async function uploadAudio(language,convId,onProg){
  const files=[[1,new Uint8Array(await spk[0].file.arrayBuffer())]];
  if(!soloMode&&spk[1]&&spk[1].file)files.push([2,new Uint8Array(await spk[1].file.arrayBuffer())]);
  const all=files.reduce((a,f)=>a+f[1].length,0),out={};let done=0;
  for(const [n,data] of files){
    const name=`${convId}_spk${n}.wav`;
    const{id}=await api({action:'startUpload',userId:currentUser.userId,language,conv:convId,name,size:data.length});
    for(let o=0;o<data.length;o+=CHUNK){
      const part=data.subarray(o,o+CHUNK),r=await api({action:'chunk',id,offset:o,data:await b64(part)});
      if(r.fileId)out['spk'+n]=r.fileId;done+=part.length;onProg(name,done/all)}}
  return out}
/* Typed work saved in this browser under ANOTHER ID for these very same
   audio files (e.g. typed under a wrong ID): offer to carry it to this ID. */
async function sameAudio(a,b){
  if(!a||!b||a.size!==b.size)return false;
  /* same length is not enough: compare real samples at three places */
  for(const p of [0.1,0.5,0.9]){const o=Math.floor(a.size*p),n=65536;
    const x=new Uint8Array(await a.slice(o,o+n).arrayBuffer()),y=new Uint8Array(await b.slice(o,o+n).arrayBuffer());
    for(let i=0;i<x.length;i++)if(x[i]!==y[i])return false}
  return true}
/* Is the audio this browser holds for that ID the audio loaded right now? null = none held */
async function cachedAudioMatches(id){
  const a0=await audioCacheGet(id,0),a1=await audioCacheGet(id,1);
  if(!a0&&!a1)return null;
  const f=k=>spk[k]&&!spk[k].silent?spk[k].file:null;
  if(!await sameAudio(a0,f(0)))return false;
  return f(1)?await sameAudio(a1,f(1)):!a1}
async function audioCacheDrop(id){
  const d=await audioDb();if(!d)return;
  await new Promise(res=>{try{const tx=d.transaction(AUDIO_STORE,'readwrite'),st=tx.objectStore(AUDIO_STORE);
    st.delete(id+'|0');st.delete(id+'|1');tx.oncomplete=tx.onerror=tx.onabort=()=>res()}catch(e){res()}});
  d.close()}
async function offerDraftMove(newId){
  if(restoreLocal(newId)){
    /* typing kept under this ID but for a different recording: set it aside, never mix it in */
    if(await cachedAudioMatches(newId)===false){
      localStorage.setItem('aap_old:'+draftKey(newId)+':'+Date.now(),localStorage.getItem(draftKey(newId)));
      localStorage.removeItem(draftKey(newId))}
    else return}
  const pre=draftKey(''),ids=[];
  for(let i=0;i<localStorage.length;i++){const k=localStorage.key(i);if(k&&k.startsWith(pre))ids.push(k.slice(pre.length))}
  for(const oldId of ids){
    if(oldId===newId||await cachedAudioMatches(oldId)!==true)continue;
    if(!confirm(`Your typed work for these same audio files is saved in this browser under "${oldId}".\n\nMove it to "${newId}"?`))return;
    /* a real move: leaving it behind would put this text and audio back into
       the other conversation the next time that one is opened here */
    localStorage.setItem(draftKey(newId),localStorage.getItem(draftKey(oldId)));
    localStorage.removeItem(draftKey(oldId));await audioCacheDrop(oldId);
    return}
  }

$('#uploadDriveBtn').onclick=async()=>{
  const c=meta.conv;
  if(!c.language){$('#uploadMsg').textContent='Please select a language';$('#uploadMsg').className='bad';return}
  if(!c.id||!/^[\w-]{1,60}$/.test(c.id)){$('#uploadMsg').textContent='Enter a Conversation ID (letters, numbers, dashes only)';$('#uploadMsg').className='bad';return}
  if(!spk[0]||(!soloMode&&!spk[1])){$('#uploadMsg').textContent='Load both audio files first';$('#uploadMsg').className='bad';return}
  {const miss=missingDetails();if(miss.length){$('#uploadMsg').className='bad';$('#uploadMsg').textContent='Please fill: '+miss.map(m=>m.name).join(', ');showField(miss[0]);return}
   const a=idOfName(spk[0].file&&spk[0].file.name),b=idOfName(spk[1]&&spk[1].file&&spk[1].file.name);
   if(!soloMode&&a&&b&&a.toLowerCase()!==b.toLowerCase()&&!confirm(`The Speaker 1 file is from "${a}" but the Speaker 2 file is from "${b}".\n\nAre these two really one conversation?`))return}
  /* leak-proof: a file that carries the other speaker's voice never enters the dataset */
  const leak=bleedReport().filter(x=>x.cls==='bad');
  if(leak.length){$('#uploadMsg').className='bad';
    $('#uploadMsg').textContent='⛔ Upload blocked: '+leak.map(x=>'Speaker '+(x.k+1)+' file has Speaker '+(2-x.k)+"'s voice").join('; ')+'. Record this conversation again with wired earphones.';return}
  {const l=wrongLang();if(l&&!confirm(`The file name says ${l}, but this will be saved under ${c.language}.\n\nCancel = stop and log in with ${l}\nOK = the name is wrong, it really is ${c.language}`))return}
  /* a converted file never enters the dataset; nobody should annotate it for nothing */
  const fake=[0,1].filter(k=>spk[k]&&!spk[k].silent&&spk[k].depth&&!spk[k].depth.ok&&!spk[k].depth.ours);
  if(fake.length){const who=fake.map(k=>'Speaker '+(k+1)).join(' and ');
    if(currentUser.role!=='admin'||!confirm(`${who}: 16-bit sound saved as 24-bit. The client can reject it.\n\nUpload anyway? (admin only)`)){
      $('#uploadMsg').className='bad';$('#uploadMsg').textContent=`⛔ Upload stopped: the ${who} file is 16-bit sound saved as 24-bit. Upload the original recording.`;return}}
  {const e=emptyParts();if(e&&!confirm('⚠ '+issueText('empty_p',emptyIssue(e))+'\n'+issueText('empty_f')+(currentUser.role==='admin'?'\n\nApprove and upload?':'\n\nHas your admin approved this file?\n\nOK = yes, approved, upload it\nCancel = stop, I will ask the admin first'))){
    $('#uploadMsg').className='warn';$('#uploadMsg').textContent='Upload stopped. Ask your admin about the empty part, then press the button again.';return}}
  if(busyBlock())return;
  updateUploadSteps(3);
  const unlock=()=>{busyJob='';$$('#pg-upload .card').forEach(x=>{x.inert=false})};
  busyJob=`"${c.id}" is uploading.`;$$('#pg-upload .card').forEach(x=>{x.inert=true});
  $('#uploadDriveBtn').disabled=true;$('#uploadProg').style.display='';$('#uploadMsg').className='';
  try{
    $('#uploadMsg').textContent='Checking the Conversation ID...';
    const typedId=c.id,dup=await idTaken(typedId);let note='',again=false;
    if(dup){
      if(dup.annotatorId===currentUser.userId&&await cachedAudioMatches(dup.convId)===true){
        if(confirm(`You already uploaded this same recording as "${dup.convId}".\n\nOK = open it and continue\nCancel = upload it again as a separate conversation`)){
          updateUploadSteps(2);$('#uploadDriveBtn').disabled=false;$('#uploadProg').style.display='none';$('#uploadMsg').textContent='';
          unlock();upOpen=false;spk=[null,null];openAnnotation(dup.convId);return}
        again=true}
      c.id=await freeId(dup.convId);
      note=`"${dup.convId}" already exists (${dup.annotatorId||'?'}, ${dup.status||'?'}). It was not changed. This recording is saved separately as "${c.id}".`}
    if(!again)await offerDraftMove(c.id);
    if(preUploadedSpk2.fileId&&preUploadedSpk2.convId===typedId){
      uploadedFileIds.spk2=preUploadedSpk2.fileId;preUploadedSpk2.convId=c.id}   // already on Drive
    for(let turn=0;;turn++){
      const got=await uploadAudio(c.language,c.id,(name,f)=>{$('#uploadMsg').textContent=(note?note+' ':'')+'Uploading: '+name+' ...';$('#uploadProg').value=f});
      Object.assign(uploadedFileIds,got);
      /* another team may have taken the same ID while this was uploading */
      const now=await idTaken(c.id);if(!now||turn>2)break;
      const old=c.id;c.id=await freeId(old);if(preUploadedSpk2.convId===old)preUploadedSpk2.convId=c.id;
      note=`"${old}" was just taken by someone else (${now.annotatorId||'?'}). This recording is saved separately as "${c.id}".`}
    rememberPeople();currentConvId=c.id;
    cacheLoadedAudio(c.id);
    srv={id:c.id,sig:null,status:'Uploaded'};idNote=note?{id:c.id,text:note}:null;
    // Save conversation record
    await api({action:'saveConversation',userId:currentUser.userId,
      record:{conversation:c,
        speakers:(soloMode&&!preUploadedSpk2.fileId)?meta.spk.slice(0,1):meta.spk,
        speakerCount:(soloMode&&!preUploadedSpk2.fileId)?1:2,durationSec:+total.toFixed(3),segments:[]},
      spk1FileId:uploadedFileIds.spk1,
      spk2FileId:preUploadedSpk2.fileId&&preUploadedSpk2.convId===c.id?preUploadedSpk2.fileId
                 :(soloMode?'':uploadedFileIds.spk2),status:'Uploaded'});
    $('#uploadMsg').className='ok';$('#uploadMsg').textContent='✓ Upload complete! '+(note?note+' ':'')+'Opening annotation page...';
    // Show annotate nav
    $('#navAnnotate').style.display='';
    {const id=c.id,mine=openSeq;unlock();upOpen=false;
      setTimeout(()=>{   // only if they are still here
        if(mine===openSeq&&$('#pg-upload').style.display!=='none')openAnnotation(id);
        else if(mine===openSeq)toast(`"${id}" is uploaded. Click Annotate to start.`,'ok')},note?3500:1000);
      try{sessionStorage.setItem('aap_lastConv',id)}catch(e){}}
  }catch(e){$('#uploadMsg').className='bad';$('#uploadMsg').textContent='✗ '+e.message+' Your files are still loaded. Press the button to try again.'}
  unlock();$('#uploadDriveBtn').disabled=false};

/* ====== ANNOTATION WORKSPACE ====== */
async function openAnnotation(convId,tried){
  if(!tried&&convId!==currentConvId&&unsaved())autoSave('leave');
  if(busyBlock(()=>openAnnotation(convId,true)))return;
  if(upOpen&&(spk[0]||spk[1])&&meta.conv.id!==convId&&!confirm(`The files loaded in Upload New are not uploaded yet. Opening "${convId}" clears them. Continue?`))return;
  const seq=++openSeq,gone=()=>seq!==openSeq;upOpen=false;
  try{if(!backSeg)sessionStorage.removeItem('aap_seg');sessionStorage.setItem('aap_lastConv',convId)}catch(e){}
  lastSaved='';autoStop='';if(convId!==currentConvId)savedLen=0;showSaved.at='';currentConvId=convId;$('#navAnnotate').style.display='';navTo('annotate');
  $('#annotateTitle').textContent='Annotate: '+convId;$('#annotateStatus').textContent='Loading...';
  /* a submitted one may have been sent back since: ask the server again */
  if(spk[0]&&spk[1]&&meta.conv.id===convId&&!LOCKED.includes(meta.conv.status)&&!(soloMode&&spk[1]&&!spk[1].silent)){
    /* work saved in this browser for this ID (re-upload after a loss, or moved from a wrong ID) */
    const draft=restoreLocal(convId);
    if(draft&&draft.segs&&draft.segs.length){segs=draft.segs;if(draft.ok)meta.ok=draft.ok;
      /* cuts were made with this offset, so use the same one */
      if(draft.offset!=null&&+draft.offset!==+$('#offset').value){$('#offset').value=draft.offset;applyOffset(true)}
      saveLocal()}
    $('#annotateStatus').textContent=(draft?'✓ Audio loaded — your saved work is back.':'Audio loaded. Start annotating below.')
      +(idNote&&idNote.id===convId?' ⚠ '+idNote.text:'');$('#annotateStatus').className='ok';
    setupAnnotateWorkspace();return}
  try{
    /* start clean: nothing from a previously opened conversation carries over */
    resetAudio();spk=[null,null];cur=0;meta.ok={};
    for(const id of ['editors','cutList','segBar','checks'])$('#'+id).innerHTML='';
    if($('#offset'))$('#offset').value=0;
    drawWave.key='';$('#segInfo').textContent='';$('#timeDisplay').textContent='0:00.0 / 0:00.0';$('#submitAnnotation').disabled=true;
    {const w=$('#wave');w.width=w.width}
    /* everything at once: details, saved text, and the audio this browser holds */
    const ask=a=>api({action:a,userId:currentUser.userId,convId});
    const annP=ask('getAnnotation').catch(e=>({err:e})),c0P=audioCacheGet(convId,0),c1P=audioCacheGet(convId,1);
    const r=await ask('getConversation');
    if(gone())return;
    meta.conv={...r.conversation,id:convId,language:r.conversation.language};
    srv={id:convId,sig:null,status:r.conversation.status};
    /* A solo conversation stores one Speakers row and leaves spk2FileId
       empty, so either signal identifies it. Both are required to be
       meaningful before trusting them, so a malformed response cannot
       turn a normal two-speaker conversation into a solo one. */
    const savedSolo = r.speakerCount===1
      || (Array.isArray(r.speakers) && r.speakers.length===1)
      || (r.audioUrls && r.audioUrls.spk1 && !r.audioUrls.spk2);
    soloMode=!!savedSolo;
    /* The Speakers sheet stores the language as "nativeLang" (and cells can
       come back as numbers); the form and the checks use "native". Without
       this, every conversation reopened from My Work failed "native is
       required" and Submit stayed disabled with no way to fix it. */
    const spkFromSheet=x=>{x=x||{};const o={};for(const k of Object.keys(x))o[k]=x[k]===null||x[k]===undefined?'':String(x[k]);
      if(!o.native&&o.nativeLang)o.native=o.nativeLang;return o};
    const rows=(r.speakers||[]).slice().sort((a,b)=>(+a.channel||0)-(+b.channel||0));
    if(rows.length>=2){meta.spk=[spkFromSheet(rows[0]),spkFromSheet(rows[1])]}
    else if(rows.length===1){meta.spk=[spkFromSheet(rows[0]),{country:'India'}]}
    if(r.hasAnnotation){
      const ann=await annP;
      if(gone())return;if(ann.err)throw ann.err;
      if(ann.annotation){
        srv.sig=sigOf(ann.annotation.segments);
        if(ann.annotation.segments)segs=ann.annotation.segments.map(s=>({
          start:s.start,checked:true,...(s.needsCheck?{split:true}:{}),
          /* a speaker with no text is left out of the saved record, so place
             each one by its speaker number, never by its position */
          spk:[1,2].map(n=>{const d=(s.speakers||[]).find(x=>+x.speaker===n)||{};
            return{emo:d.emotion||'',text:d.text||'',norm:d.normalised||''}})
        }));
        savedLen=textLen(segs);
        /* the cuts were made with this alignment */
        if($('#offset'))$('#offset').value=+ann.annotation.speaker2StartOffsetSec||0;
        if(ann.annotation.confirmations)meta.ok=ann.annotation.confirmations;
        for(const f of ['topic','dialect'])if(!meta.conv[f]&&(ann.annotation.conversation||{})[f])meta.conv[f]=ann.annotation.conversation[f];
      }
    }
    $('#annotateStatus').innerHTML='<div class="guide-banner"><b>Load your audio file'+(soloMode?'':'s')+' to begin</b><p style="margin:4px 0">The audio is not saved in this browser yet. <b>1.</b> Download '+(soloMode?'the file':'both files')+' below. <b>2.</b> Choose '+(soloMode?'it':'them')+' here. You only do this once on this computer.'+(soloMode?' This conversation was recorded with a single speaker.':'')+'</p></div><div class="form-grid" style="margin-top:8px"><div><label>Speaker 1 WAV</label><input type="file" id="af0" accept=".wav"></div>'+(soloMode?'':'<div><label>Speaker 2 WAV</label><input type="file" id="af1" accept=".wav"></div>')+'</div>';
    [0,1].forEach(k=>{const inp=$('#af'+k);if(!inp)return;
      inp.onchange=e=>{const f=e.target.files[0];if(!f)return;
        const why=wrongFile(f.name,convId,k);if(why&&!confirm(why+'\n\nUse this file anyway?')){e.target.value='';return}
        loadAudioForAnnotate(k,f)};
      const url=r.audioUrls&&r.audioUrls['spk'+(k+1)];
      if(url&&/^https:\/\//.test(url))inp.parentElement.insertBefore(
        el('a',{href:url,target:'_blank',rel:'noopener',className:'btn',id:'dl'+k,style:'margin:4px 0 8px;display:inline-flex',textContent:'⬇ Download Speaker '+(k+1)}),inp)});
    /* work typed since the last Save Draft (kept on every edit) */
    const draft=['Approved','Submitted'].includes(meta.conv.status)?null:pickDraft(convId,segs);
    if(draft){segs=draft.segs;if(draft.ok)meta.ok=draft.ok}
    if(draft&&draft.offset!=null&&$('#offset'))$('#offset').value=draft.offset;
    /* audio this browser already has: load it without asking */
    const c0=await c0P,c1=soloMode?null:await c1P;
    if(gone())return;
    if(c0||c1){
      $('#annotateStatus').insertAdjacentHTML('afterbegin','<div class="ok" id="cacheMsg" style="margin-bottom:6px">\u2713 Audio is saved in this browser \u2014 loading it again'+(c0&&(c1||soloMode)?'':' (load the missing file below)')+'...</div>');
      if(c0)await loadAudioForAnnotate(0,c0);
      if(c1&&!gone())await loadAudioForAnnotate(1,c1);
    }
  }catch(e){if(gone())return;$('#annotateStatus').textContent='Error: '+e.message;$('#annotateStatus').className='bad'}}

/* Files from Drive are named <conversation>_spk1.wav / _spk2.wav, so a swapped
   or wrong file can be caught by name. Recordings can carry another name, so
   this asks instead of refusing. */
function wrongFile(name,convId,k){
  const m=/^(.+)_spk([12])(?:\s*\(\d+\))?\.wav$/i.exec(name);if(!m)return '';
  if(m[1].toLowerCase()!==String(convId).toLowerCase())return `The file name says "${m[1]}", but "${convId}" is open.`;
  if(+m[2]!==k+1)return `The file name says Speaker ${m[2]}, but this is the Speaker ${k+1} box.`;
  return ''}
/* Play pressed with no audio in the page: say so instead of doing nothing */
function audioReady(){
  if(spk[0]&&spk[1]&&total)return true;
  alert('Audio is not loaded yet. At the top of this page, download the audio and choose the file'+(soloMode?'':'s')+' first.');
  const b=$('#af0');if(b)b.scrollIntoView({block:'center'});
  return false}

async function loadAudioForAnnotate(k,file){
  if(!file)return;
  if(!/\.wav$/i.test(file.name)){alert('Only .wav files are accepted. This file is: .'+file.name.split('.').pop());return}
  const seq=openSeq,conv=currentConvId;   // a late file must not land in another conversation
  try{const w=await readWav(file),err=formatErrors(w);if(seq!==openSeq)return;
    if(err.length){alert('File rejected: '+err.join(', '));return}
    await breathe();w.x=toFloat(w);await breathe();w.lv=levels(w.x);await breathe();w.ev=voiceEnv(w.x,w.rate);await breathe();if(seq!==openSeq)return;spk[k]=w;
    if(conv)audioCachePut(conv,k,file);
    if(soloMode&&spk[0]&&!spk[1])makeSoloPartner();
    if(spk[0]&&spk[1]){
      applyOffset(segs.length>0);
      if(!segs.length)autoCut();
      $('#annotateStatus').textContent='✓ Audio loaded. Start annotating.';$('#annotateStatus').className='ok';
      showBleed($('#annotateStatus'));showEmpty($('#annotateStatus'));
      {const sh=Math.abs(pad[1]-pad[0])/rules.rate;if(!soloMode&&sh>1&&sameLength())$('#annotateStatus').append(issueCard('warn','shift',{s:sh.toFixed(1)}))}
      [0,1].forEach(j=>{const x=spk[j],d=x&&!x.silent&&(x.depth=x.depth||realDepth(x));
        if(d&&!d.ok&&!d.ours)$('#annotateStatus').append(issueCard('warn','fake24',{},x.file&&x.file.name))});
      setupAnnotateWorkspace()}}catch(e){alert(e.message)}}

function setupAnnotateWorkspace(){
  cur=Math.min(backSeg,Math.max(0,segs.length-1));backSeg=0;if(cur)au.currentTime=segs[cur].start;lastSaved=srv.sig&&sigOf(buildRecord().segments)===srv.sig?workKey():lastSaved;renderFix();buildConfirms();buildTagButtons();renderAnnotate();
  $('#timeDisplay').textContent=`${T(au.currentTime)} / ${T(total)}`;
  const status=meta.conv.status||'';
  if(status==='Approved'||status==='Submitted'){
    $('#submitAnnotation').disabled=true;$('#saveAnnotation').disabled=status==='Approved';
  }else{$('#saveAnnotation').disabled=false;renderChecks()}}
$('#leftInfo').onclick=()=>$('#checks').scrollIntoView({behavior:'smooth',block:'center'});

/* ====== WAVEFORM & PLAYBACK ====== */
function setSrc(v){if(!spk[0]||!spk[1])return;const t=au.currentTime,playing=!au.paused;
  if(!urls[v]){const n=Math.round(total*rules.rate),out=new Int16Array(n);
    if(v==='mix'){
      // Smart mix: each speaker gets 0.65 of full scale at their peak, to leave headroom for overlap
      for(const k of [0,1]){
        const x=spk[k].x,o=pad[k],pk=spk[k].lv.pk;let m=0;for(let i=0;i<pk.length;i++)if(pk[i]>m)m=pk[i];
        for(let i=pk.length?pk.length*Math.round(FR*rules.rate):0;i<x.length;i++){const a=x[i]<0?-x[i]:x[i];if(a>m)m=a}
        const g=(m>0?0.65/m:0.65)*32767,e=Math.min(x.length,n-o);
        if(!k)for(let i=0;i<e;i++)out[i+o]=x[i]*g;
        else for(let i=0;i<e;i++){const s=out[i+o]+x[i]*g;out[i+o]=s>32767?32767:s<-32768?-32768:s}}
    }else{
      // Single speaker — full volume
      const x=spk[+v].x,o=pad[+v],e=Math.min(x.length,n-o);
      for(let i=0;i<e;i++){const s=x[i]*32767;out[i+o]=s>32767?32767:s<-32768?-32768:s}}
    urls[v]=URL.createObjectURL(new Blob([wavHeader(n*2,rules.rate,16,1),out],{type:'audio/wav'}))}
  au.src=urls[v];au.currentTime=t||0;au.playbackRate=+$('#rateSelect').value;if(playing)au.play()}
$('#srcSelect').onchange=e=>setSrc(e.target.value);
$('#rateSelect').onchange=e=>{au.playbackRate=+e.target.value};

function drawWave(){const c=$('#wave');if(!c||!c.clientWidth||!total)return;
  /* same audio, same cuts, same width: the picture is still right */
  const key=[c.clientWidth,total,waveVer,segs.map(s=>s.start)].join();
  if(key===drawWave.key&&c.width===c.clientWidth*2){drawHead();return}drawWave.key=key;
  const back=drawWave.pic||(drawWave.pic=document.createElement('canvas')),W=back.width=c.clientWidth*2,H=back.height=280,g=back.getContext('2d');
  g.scale(2,2);const w=W/2,h=H/2,n=quiet.length;
  g.fillStyle='#0f172a';g.fillRect(0,0,w,h);
  // Draw quiet/silence regions as subtle highlight so user can see good cut zones
  for(let x=0;x<w;x++){
    let qCount=0,tCount=0;
    for(let i=Math.floor(x*n/w),e=Math.floor((x+1)*n/w);i<e;i++){if(quiet[i])qCount++;tCount++}
    if(tCount>0&&qCount/tCount>0.5){
      g.fillStyle='rgba(52,211,153,0.08)';g.fillRect(x,0,1,h)}} // subtle green tint for quiet zones
  // Draw waveforms
  for(const k of [0,1]){g.fillStyle=k?'#fb923c':'#60a5fa';const mid=h/4+k*h/2;
    let mx=0;for(let i=0;i<n;i++)if(peaks[k][i]>mx)mx=peaks[k][i];if(mx<.01)mx=1;
    for(let x=0;x<w;x++){let m=0;for(let i=Math.floor(x*n/w),e=Math.floor((x+1)*n/w);i<e;i++)if(peaks[k][i]>m)m=peaks[k][i];
      const s=m/mx;g.fillRect(x,mid-s*h/4,1,Math.max(1,s*h/2))}}
  // Draw cut lines — green for quiet cuts, yellow for speech cuts
  segs.forEach((s,i)=>{if(!i)return;g.fillStyle=inSpeech(i)?'#fbbf24':'#34d399';g.fillRect(s.start/total*w-1,0,3,h)});
  c.width=W;c.height=H;drawHead()}
function drawHead(){const c=$('#wave'),p=drawWave.pic;if(!c||!p||!total||!p.width)return;
  if(p.width!==c.clientWidth*2){if(c.clientWidth)drawWave();return}
  const g=c.getContext('2d');g.setTransform(1,0,0,1,0,0);g.drawImage(p,0,0);
  g.fillStyle='#fff';g.fillRect(au.currentTime/total*p.width,0,4,p.height)}

let drag=-1,dragFrom=null;
function waveAt(e){const r=$('#wave').getBoundingClientRect();return Math.max(0,Math.min(1,(e.clientX-r.left)/r.width))*total}
$('#wave').onpointerdown=e=>{if(!total)return;const t=waveAt(e),tol=total*10/$('#wave').clientWidth;
  drag=segs.findIndex((s,i)=>i&&Math.abs(s.start-t)<tol);if(drag<0)au.currentTime=t;else{dragFrom=segs[drag].start;$('#wave').setPointerCapture(e.pointerId)}drawWave()};
$('#wave').onpointermove=e=>{if(drag<1)return;segs[drag].start=Math.max(segs[drag-1].start+1,Math.min(end(drag)-1,waveAt(e)));segs[drag].checked=false;drawWave()};
$('#wave').onpointerup=$('#wave').onpointercancel=()=>{if(drag>0){
  // Smart snap: when user releases drag, snap to nearest quiet point
  const t=segs[drag].start;
  const snapped=snapToQuiet(t,0.5); // ±0.5s snap radius
  const was=dragFrom,d0=drag;
  segs[drag].start=Math.max(segs[drag-1].start+0.5,Math.min(end(drag)-0.5,snapped));
  if(was!==null&&(isLong(d0-1)||isLong(d0))){const now=segs[d0].start,after=Math.max(len(d0-1),len(d0));segs[d0].start=was;
    const before=Math.max(len(d0-1),len(d0));
    if(before>=rules.maxSeg&&after<before)segs[d0].start=now; // it was already too long and this improves it
    else alert(`That would make a segment longer than ${rules.maxSeg} seconds, so the cut was put back.`)}
  dragFrom=null;
  drag=-1;saveLocal();renderAnnotate()}};

function tick(){if(stopAt!==null&&au.currentTime>=stopAt){au.pause();stopAt=null}
  $('#timeDisplay').textContent=`${T(au.currentTime)} / ${T(total)}`;
  if($('#pg-annotate').style.display!=='none')drawHead();if(!au.paused)requestAnimationFrame(tick)}
au.onplay=tick;au.onseeked=au.onpause=()=>{if(au.paused)tick()};

$('#playPause').onclick=()=>{if(!audioReady())return;stopAt=null;au.paused?au.play():au.pause()};
$('#backBtn').onclick=()=>{au.currentTime=Math.max(0,au.currentTime-2)};

/* ====== CUTS ====== */
const blank=start=>({start,checked:false,spk:[{emo:'',text:'',norm:''},{emo:'',text:'',norm:''}]});
// Legacy pauses function (kept for compatibility)
function pauses(a,b){const out=[];let s=-1;for(let i=Math.floor(a/FR);i<=Math.floor(b/FR);i++){
  if(i<Math.floor(b/FR)&&quiet[i]){if(s<0)s=i}else{if(s>=0&&i-s>=10)out.push([s,i]);s=-1}}return out}

function autoCut(){
  segs=[blank(0)];let s=0;
  while(total-s>=rules.maxSeg){
    const max=rules.maxSeg-1; // 39s
    // Strategy 1: Find best pause in ideal range (targetMin to maxSeg) = 30-40s
    let p=smartPauses(s+rules.targetMin,s+max,0.12);
    // Strategy 2: Try slightly earlier range (20s to targetMin) if nothing good found
    if(!p.length) p=smartPauses(s+20,s+rules.targetMin,0.12);
    // Strategy 3: Try even earlier (10s to 20s) — short segments but clean cuts
    if(!p.length) p=smartPauses(s+10,s+20,0.1);
    // Strategy 4: Relax pause requirements — look for ANY quiet moment in full range
    if(!p.length) p=smartPauses(s+5,s+max,0.08);

    if(p.length){
      // Pick the best-scored pause
      const best=p[0];
      // Cut at the quietest point within the pause, then snap to zero-crossing
      const cutTime=quietestPoint(best.start*FR,best.end*FR);
      s=snapToZeroCrossing(cutTime);
    }else{
      // No pause found at all — hard cut at max, but try to find quietest point
      const cutTime=quietestPoint(s+max-2,s+max);
      s=snapToZeroCrossing(cutTime);
    }
    segs.push(blank(s));
  }
  cur=0;saveLocal()}
/* ====== FIX SEGMENTS OVER THE LIMIT, KEEPING THE TEXT ======
   Auto Cut starts over with empty boxes. This one re-cuts only the stretches
   that are too long and carries the typed text along: each word is placed by
   how much of that speaker's speech has passed in its old segment. That is an
   estimate, so every changed segment is marked and cannot be submitted until
   someone has listened to it and ticked it. */
let longUndo=null;
const isLong=i=>len(i)>=rules.maxSeg;
function speechBetween(k,a,b){let v=0;const n=voiced[k]?voiced[k].length:0;for(let i=Math.max(0,Math.floor(a/FR)),e=Math.min(n,Math.floor(b/FR));i<e;i++)v+=voiced[k][i];return v}
function evenCuts(a,b){
  const max=rules.maxSeg-1,n=Math.max(2,Math.ceil((b-a)/Math.min(37,max-1))),out=[];let prev=a;
  for(let left=n;left>1;left--){
    const want=prev+(b-prev)/left,lo=Math.max(prev+2,b-max*(left-1),want-7),hi=Math.min(prev+max,b-2,want+7);
    let p=smartPauses(lo,hi,0.25);if(!p.length)p=smartPauses(lo,hi,0.1);
    let t;
    if(p.length){p.sort((x,y)=>(y.score-Math.abs((y.start+y.end)/2*FR-want)*.3)-(x.score-Math.abs((x.start+x.end)/2*FR-want)*.3));
      t=quietestPoint(p[0].start*FR,p[0].end*FR)}
    else t=quietestPoint(lo,hi);
    t=Math.max(lo,Math.min(hi,snapToZeroCrossing(t)));out.push(t);prev=t}
  return out}
/* split text at the given fractions (0..1), at a word gap, at a sentence end if one is near */
function splitText(text,fr){
  const w=(text||'').trim().match(/\S+/g)||[];if(!w.length)return fr.concat(1).map(()=>'');
  const tot=w.reduce((n,x)=>n+x.length,0),pos=[0];w.forEach(x=>pos.push(pos[pos.length-1]+x.length/tot));
  const idx=[];let last=0;
  for(const f of fr){let best=last,bd=9;
    for(let i=last;i<=w.length;i++){const stop=i>0&&i<w.length&&/[.?!।॥۔؟]["')\]]*$/.test(w[i-1]);
      const d=Math.abs(pos[i]-f)-(stop?.05:0);if(d<bd){bd=d;best=i}}
    if(f<=0)best=last;if(f>=1)best=w.length;
    idx.push(best);last=best}
  const out=[];let a=0;for(const i of idx.concat(w.length)){out.push(w.slice(a,i).join(' '));a=i}
  return out}
function fixLongSegments(){
  const old=segs.map((s,i)=>({...s,end:end(i),long:isLong(i)}));
  if(!old.some(s=>s.long))return 0;
  const made=[];
  for(let i=0;i<old.length;){
    if(!old[i].long){const{end:_e,long:_l,...keep}=old[i];made.push(keep);i++;continue}
    let j=i;while(j<old.length&&old[j].long)j++;
    const a=old[i].start,b=old[j-1].end,starts=[a,...evenCuts(a,b)],ends=[...starts.slice(1),b];
    const fresh=starts.map((st,n)=>({...blank(st),checked:n===0&&!!old[i].checked,split:true,_t:[[],[]]}));
    for(let m=i;m<j;m++)for(const k of [0,1]){
      const o=old[m],inner=starts.filter(x=>x>o.start+.001&&x<o.end-.001),all=speechBetween(k,o.start,o.end);
      const parts=splitText(o.spk[k].text,inner.map(x=>all?speechBetween(k,o.start,x)/all:(x-o.start)/(o.end-o.start)));
      const edges=[o.start,...inner,o.end];
      parts.forEach((t,q)=>{const mid=(edges[q]+edges[q+1])/2,n=ends.findIndex(e=>mid<e);
        if(t)fresh[n]._t[k].push({t,emo:o.spk[k].emo})})}
    fresh.forEach(f=>{for(const k of [0,1]){const L=f._t[k];f.spk[k].text=L.map(x=>x.t).join(' ');
        /* one emotion per speaker: the one that covers most of the text */
        const c={};L.forEach(x=>{if(x.emo)c[x.emo]=(c[x.emo]||0)+x.t.length});f.spk[k].emo=Object.keys(c).sort((x,y)=>c[y]-c[x])[0]||''}
      delete f._t;made.push(f)});
    i=j}
  try{localStorage.setItem('aap_old:'+draftKey(currentConvId)+':'+Date.now(),JSON.stringify({segs,ok:meta.ok,offset:$('#offset')?.value,ts:Date.now()}))}catch(e){}
  longUndo={id:currentConvId,segs};segs=made;cur=Math.max(0,segs.findIndex(x=>x.split));saveLocal();renderAnnotate();
  return segs.filter(x=>x.split).length}
function renderLongBar(){
  const box=$('#longBar');if(!box)return;box.innerHTML='';
  const n=segs.filter((s,i)=>isLong(i)).length,todo=segs.filter(s=>s.split).length;
  const editable=!['Submitted','Approved','Under Review'].includes(meta.conv.status);
  if(n&&editable&&spk[0]&&spk[1]){
    box.append(el('div',{className:'bad',style:'font-size:13px;margin-bottom:6px',textContent:`${n} segment${n>1?'s are':' is'} over ${rules.maxSeg} seconds and cannot be submitted. No need to type again.`}));
    const b=el('button',{className:'btn btn-p',id:'fixLongBtn',textContent:'✂ Fix long segments (keep my text)'});
    b.onclick=()=>{if(confirm('Long segments will be cut again at pauses and your text will be divided between them.\n\nAfter that, listen to each changed segment and correct the first and last words. Continue?'))fixLongSegments()};
    box.append(b)}
  if(todo)box.append(el('div',{className:'warn',id:'splitTodo',style:'font-size:13px;margin:6px 0',textContent:`⚠ ${todo} segment${todo>1?'s':''} still to check: listen, correct the first and last words, then tick the box above the text.`}));
  if(longUndo&&longUndo.id===currentConvId){const u=el('button',{className:'btn',id:'undoLongBtn',textContent:'↩ Undo the re-cut'});
    u.onclick=()=>{if(!confirm('Go back to the cuts and text from before? Corrections made after the re-cut will be lost.'))return;segs=longUndo.segs;longUndo=null;cur=0;saveLocal();renderAnnotate()};box.append(u)}}

const end=i=>i+1<segs.length?segs[i+1].start:total,len=i=>end(i)-segs[i].start;
const inSpeech=i=>{
  const f=Math.round(segs[i].start/FR);
  // Check a wider window (±5 frames = ±100ms) for more accurate speech detection
  let qCount=0;
  for(let j=Math.max(0,f-5);j<=Math.min(quiet.length-1,f+5);j++){if(quiet[j])qCount++}
  return qCount<7; // If less than 7 out of 11 frames are quiet, it's in speech
};
function addCut(t){if(!segs.length||segs.some(s=>Math.abs(s.start-t)<1)||t>total-1)return;segs.push(blank(t));segs.sort((a,b)=>a.start-b.start);saveLocal();renderAnnotate()}
function removeCut(i){if(i<1)return;
  if(end(i)-segs[i-1].start>=rules.maxSeg&&!confirm(`Removing this cut makes a ${(end(i)-segs[i-1].start).toFixed(0)} second segment. The limit is ${rules.maxSeg} seconds. Remove it anyway?`))return;
  if(segs[i].split)segs[i-1].split=true;const a=segs[i-1],b=segs[i];for(const k of [0,1]){for(const f of ['text','norm'])a.spk[k][f]=[a.spk[k][f],b.spk[k][f]].filter(Boolean).join(' ');a.spk[k].emo||=b.spk[k].emo}
  segs.splice(i,1);cur=Math.min(cur,segs.length-1);saveLocal();renderAnnotate()}
$('#autoCutBtn').onclick=()=>{if(spk[0]&&spk[1]&&confirm(filledSegs(segs)?`Auto Cut starts over: the text in ${filledSegs(segs)} segments will be removed from the boxes. (You can undo it.) Continue?`:'Auto Cut will rebuild all segments. Continue?')){if(filledSegs(segs)){try{localStorage.setItem('aap_old:'+draftKey(currentConvId)+':'+Date.now(),JSON.stringify({segs,ok:meta.ok,offset:$('#offset')?.value,ts:Date.now()}))}catch(e){}longUndo={id:currentConvId,segs}}autoCut();renderAnnotate()}};
$('#cutHereBtn').onclick=()=>{
  // Smart cut: snap to nearest quiet point within ±0.5s of playhead
  const snapped=snapToQuiet(au.currentTime,0.5);
  addCut(snapped)};
$('#delCutBtn').onclick=()=>{let i=segs.length-1;while(i>0&&segs[i].start>au.currentTime)i--;removeCut(i)};

function playSeg(){if(!audioReady()||!segs.length)return;if(!au.paused){au.pause();return}const s=segs[cur].start,e=end(cur);
  if(au.currentTime<s||au.currentTime>=e-.05)au.currentTime=s;stopAt=e;au.play()}
$('#segPlayBtn').onclick=playSeg;
$('#prevSeg').onclick=()=>goSeg(cur-1);$('#nextSeg').onclick=()=>goSeg(cur+1);
function goSeg(i){if(i<0||i>=segs.length)return;cur=i;try{sessionStorage.setItem('aap_seg',i)}catch(e){}au.pause();au.currentTime=segs[i].start;renderAnnotate()}

/* ====== ANNOTATION EDITORS ====== */
function renderAnnotate(){renderLongBar();drawWave();renderCutList();renderSegBar();renderEditors();renderChecks()}

function renderSegBar(){
  const bar=$('#segBar');bar.innerHTML='';
  segs.forEach((s,i)=>{const b=el('button',{textContent:`${i+1} · ${len(i).toFixed(1)}s`,
    className:(len(i)>=rules.maxSeg?'over':segErrors(i).length?'':'done')+(i===cur?' on':'')});
    b.onclick=()=>goSeg(i);bar.append(b)});
  $('#segInfo').textContent=segs.length?`Segment ${cur+1}/${segs.length}: ${T(segs[cur].start)} – ${T(end(cur))}`:''}

function renderCutList(){
  const box=$('#cutList');box.innerHTML='';
  segs.forEach((s,i)=>{if(!i)return;
    const row=el('div',{className:'cut-row'});
    row.append(el('span',{className:'cut-label '+(len(i)>=rules.maxSeg?'bad':''),textContent:`Cut ${i}: ${T(s.start)} (${len(i).toFixed(1)}s)`}));
    /* checkbox (when shown) sits between the label and the buttons, so Listen and ✕ stay in the same place on every row */
    if(inSpeech(i)){const c=el('input',{type:'checkbox',checked:s.checked});c.onchange=()=>{s.checked=c.checked;saveLocal();renderAnnotate()};
      row.append(el('label',{className:'cut-check'},c,'I checked — no word is cut'))}
    const pb=el('button',{className:'btn',textContent:'▶ Listen',style:'font-size:11px;padding:3px 6px'});pb.onclick=()=>{au.currentTime=Math.max(0,s.start-2);stopAt=s.start+2;au.play()};row.append(pb);
    const x=el('button',{className:'btn',textContent:'✕',style:'font-size:11px;padding:3px 6px'});x.onclick=()=>removeCut(i);row.append(x);
    box.append(row)})}

function renderEditors(){
  const box=$('#editors');box.innerHTML='';focusBox=null;if(!segs.length)return;
  const s=segs[cur];
  if(s.split){const c=el('input',{type:'checkbox',id:'splitOk',style:'width:auto;min-height:0;margin:0;flex:0 0 auto'});
    c.onchange=()=>{if(c.checked){delete s.split;saveLocal();renderAnnotate()}};
    box.append(el('div',{className:'card',style:'border-color:#f59e0b'},el('label',{style:'display:flex;gap:8px;align-items:center;font-size:13px;cursor:pointer'},c,
      `Segment ${cur+1}: this text was divided automatically. Press Play Segment, correct the first and last words and the emotion for both speakers, then tick here.`)))}
  for(const k of [0,1]){const d=s.spk[k];
    const a=Math.floor(s.start/FR),b=Math.floor(end(cur)/FR);let v=0;for(let i=a;i<b;i++)v+=voiced[k][i]||0;
    const speaks=v*FR>.4;
    const card=el('div',{className:'card'});
    card.append(el('h3',{textContent:`Speaker ${k+1}`+(speaks?'':' (may not speak in this segment)')}));
    // Emotion chips
    const chips=el('div',{className:'chips',style:'margin-bottom:8px'});
    EMO.forEach((m,n)=>{const c=el('button',{textContent:m,title:`Alt+${n+1}`,className:d.emo===m?'on':''});
      c.onclick=()=>{d.emo=d.emo===m?'':m;[...chips.children].forEach(x=>x.className=x.textContent===d.emo?'on':'');saveLocal();renderSegBar();checksSoon()};chips.append(c)});
    card.append(chips);
    // Transcript
    const t=el('textarea',{className:'transcript',dir:'auto',placeholder:'Write exactly as spoken (include fillers, [laugh], [pause] etc.)',value:d.text||'',spellcheck:false});
    t.dataset.k=k;t.oninput=()=>{d.text=t.value;saveLocal();renderSegBar();checksSoon()};t.onfocus=()=>{focusBox=t};card.append(t)
    box.append(card)}}

function insertTag(tag){const t=focusBox;if(!t){alert('Place your cursor in a text box first');return}
  const a=t.selectionStart,pre=t.value.slice(0,a),ins=(pre&&!pre.endsWith(' ')?' ':'')+`[${tag}] `;
  t.setRangeText(ins,a,t.selectionEnd,'end');t.dispatchEvent(new Event('input'));t.focus()}

function buildTagButtons(){
  const pb=$('#ptagBtns'),ab=$('#atagBtns');pb.innerHTML='';ab.innerHTML='';
  PTAGS.forEach(t=>{const b=el('button',{textContent:`[${t}]`});b.onpointerdown=e=>e.preventDefault();b.onclick=()=>insertTag(t);pb.append(b)});
  ATAGS.forEach(t=>{const b=el('button',{textContent:`[${t}]`});b.onpointerdown=e=>e.preventDefault();b.onclick=()=>insertTag(t);ab.append(b)})}

/* ====== CONFIRMATIONS & CHECKS ====== */
function buildConfirms(){
  const box=$('#confirms');box.innerHTML='';
  for(const [k,t] of Object.entries({
    natural:'Conversation is natural — not read from a script',
    codeswitch:'Code-switching is present (languages are mixed naturally)',
    prosody:'Natural pitch and rhythm in speech',
    nopii:'No personal info (names, phone numbers, addresses, health details)',
    bleed:'No cross-channel bleed (other speaker not heard in this file)',
    quality:'No clipping, dropouts, heavy noise, or echo'
  })){
    const inp=el('input',{type:'checkbox',checked:!!meta.ok[k]});
    inp.onchange=()=>{meta.ok[k]=inp.checked;saveLocal();renderChecks()};
    box.append(el('label',{style:'display:flex;gap:8px;align-items:center;margin:6px 0;font-size:13px'},inp,t))}}

const strip=t=>t.replace(/\[[a-z_]+\]/g,'').trim();
function segErrors(i){const e=[],s=segs[i];let any=false;
  for(const k of [0,1]){const d=s.spk[k],has=d.text?.trim();if(has){any=true;
    if(!d.emo)e.push(`Speaker ${k+1}: emotion not selected`);
    const bad=(d.text||'').match(/\[[^\]]*\]/g)?.filter(x=>![...PTAGS,...ATAGS].includes(x.slice(1,-1)));
    if(bad?.length)e.push(`Invalid tag ${bad[0]}`)}}
  if(!any)e.push('Transcript is empty');
  if(s.split)e.push('text was divided automatically — listen and tick the box above the text');return e}

function problems(){const p=[],c=meta.conv;
  if(!spk[0])return[soloMode?'Load the audio file first':'Load both audio files first'];
  if(!soloMode&&!spk[1])return['Load both audio files first'];
  for(const [k,n] of Object.entries({language:'Language',id:'Conversation ID',topic:'Topic'}))if(!c[k])p.push(n+' is required');
  (soloMode?meta.spk.slice(0,1):meta.spk).forEach((s,k)=>{for(const f of ['userId','age','gender','native','state','country'])if(!s[f])p.push(`Speaker ${k+1}: ${f} is required`)});
  segs.forEach((s,i)=>{if(len(i)>=rules.maxSeg)p.push(`Segment ${i+1} is over ${rules.maxSeg} seconds`);
    if(i&&inSpeech(i)&&!s.checked)p.push(`Cut ${i} is in speech — listen and tick the box`);
    segErrors(i).forEach(e=>p.push(`Seg ${i+1}: ${e}`));
    if(s.spk.some(d=>/\d{6,}/.test(d.text||'')))p.push(`Seg ${i+1}: long number detected (possible PII)`)});
  if(Object.values(meta.ok).filter(Boolean).length<6)p.push('Tick all boxes in Quality Checklist');return p}

function checksSoon(){clearTimeout(checksSoon.t);checksSoon.t=setTimeout(()=>{if(segs.length)renderChecks()},300)}
function renderChecks(){const p=problems(),done=LOCKED.includes(meta.conv.status);
  const left=$('#leftInfo');if(left){left.textContent=done||!p.length?'':`${p.length} thing${p.length>1?'s':''} left before Submit`;left.style.display=done||!p.length?'none':''}
  $('#checks').innerHTML='';
  if(p.length){p.slice(0,40).forEach(t=>$('#checks').append(el('div',{className:'bad',style:'font-size:13px;margin:2px 0',textContent:'✗ '+t})))}
  else{$('#checks').append(el('div',{className:'ok',textContent:'✓ All checks passed. You can submit.'}))}
  $('#submitAnnotation').disabled=done||!!p.length||!API_URL}

/* ====== SAVE & SUBMIT ====== */
function buildRecord(){const c=meta.conv;return{conversation:{...c,languageCode:LANGS[c.language]},
  speakers:soloMode?meta.spk.slice(0,1):meta.spk,speakerCount:soloMode?1:2,
  speaker2StartOffsetSec:soloMode?0:(pad[1]-pad[0])/rules.rate,sampleRate:rules.rate,bitDepth:rules.bits,durationSec:+total.toFixed(3),confirmations:meta.ok,
  segments:segs.map((s,i)=>({segment:i+1,start:+s.start.toFixed(3),end:+end(i).toFixed(3),...(s.split?{needsCheck:true}:{}),
    speakers:s.spk.map((d,k)=>({speaker:k+1,emotion:d.emo,text:(d.text||'').trim(),...((d.norm||'').trim()?{normalised:(d.norm||'').trim()}:{})})).filter(d=>d.text)}))}}

function buildCsv(r){const q=v=>{let s=String(v??'');if(/^[=+\-@]/.test(s))s="'"+s;return`"${s.replace(/"/g,'""')}"`};
  const rows=[['segment','start','end','speaker','emotion','text','normalised']];
  r.segments.forEach(s=>s.speakers.forEach(d=>rows.push([s.segment,s.start,s.end,d.speaker,d.emotion,d.text,d.normalised])));
  return'\ufeff'+rows.map(x=>x.map(q).join(',')).join('\n')}

/* ====== SURVIVE A REFRESH ======
   Audio lives only in memory, so a refresh used to lose it and the
   annotator had to download the WAVs from Drive and load them again.
   We keep each conversation's WAVs in this browser (IndexedDB) and load
   them back automatically. The typed work is kept per user in
   localStorage on every edit and restored too. */
const AUDIO_DB='aap_audio',AUDIO_STORE='wav',AUDIO_KEEP=6;
function audioDb(){return new Promise(res=>{let q;try{q=indexedDB.open(AUDIO_DB,1)}catch(e){return res(null)}
  q.onupgradeneeded=()=>{const d=q.result;if(!d.objectStoreNames.contains(AUDIO_STORE))d.createObjectStore(AUDIO_STORE)};
  q.onsuccess=()=>res(q.result);q.onerror=()=>res(null);q.onblocked=()=>res(null)})}
async function audioCachePut(convId,k,file){
  if(!convId||!file||!(file instanceof Blob))return;
  const d=await audioDb();if(!d)return;
  try{if(navigator.storage&&navigator.storage.persist)navigator.storage.persist().catch(()=>{})}catch(e){}
  await new Promise(res=>{try{const tx=d.transaction(AUDIO_STORE,'readwrite');
    tx.objectStore(AUDIO_STORE).put({blob:file,name:file.name||('speaker'+(k+1)+'.wav'),ts:Date.now()},convId+'|'+k);
    tx.oncomplete=tx.onerror=tx.onabort=()=>res()}catch(e){res()}});
  /* keep only the most recent conversations so the browser does not fill up */
  await new Promise(res=>{try{const tx=d.transaction(AUDIO_STORE,'readwrite'),st=tx.objectStore(AUDIO_STORE),rows=[];
    st.openCursor().onsuccess=e=>{const c=e.target.result;if(c){rows.push([c.key,c.value.ts||0]);c.continue();return}
      const last={};rows.forEach(([key,ts])=>{const id=String(key).split('|')[0];last[id]=Math.max(last[id]||0,ts)});
      const keep=new Set(Object.keys(last).sort((a,b)=>last[b]-last[a]).slice(0,AUDIO_KEEP));
      rows.forEach(([key])=>{if(!keep.has(String(key).split('|')[0]))st.delete(key)})};
    tx.oncomplete=tx.onerror=tx.onabort=()=>res()}catch(e){res()}});
  d.close()}
async function audioCacheGet(convId,k){
  const d=await audioDb();if(!d)return null;
  const v=await new Promise(res=>{try{const q=d.transaction(AUDIO_STORE).objectStore(AUDIO_STORE).get(convId+'|'+k);
    q.onsuccess=()=>res(q.result||null);q.onerror=()=>res(null)}catch(e){res(null)}});
  d.close();
  return v&&v.blob?new File([v.blob],v.name||('speaker'+(k+1)+'.wav'),{type:'audio/wav'}):null}
function cacheLoadedAudio(convId){[0,1].forEach(k=>{const w=spk[k];if(w&&w.file&&!w.silent)audioCachePut(convId,k,w.file)})}

function draftKey(convId){return 'aap:'+((currentUser&&currentUser.userId)||'')+':'+convId}
function saveLocal(){if(!currentConvId||!segs.length)return;
  const key=draftKey(currentConvId),val=JSON.stringify({segs,ok:meta.ok,offset:$('#offset')?.value,ts:Date.now(),
    ...(srv.id===currentConvId?{base:srv.sig,...(srv.sent?{sent:srv.sent}:{})}:{})});
  for(;;){try{localStorage.setItem(key,val);return}catch(e){
    /* full: drop the oldest set-aside copies first, never current work */
    const old=Object.keys(localStorage).filter(k=>k.startsWith('aap_old:')).sort((a,b)=>(+a.split(':').pop())-(+b.split(':').pop()))[0];
    if(!old){if(Date.now()-(saveLocal.t||0)>60000){saveLocal.t=Date.now();toast('This browser has no space left to keep your typing. Press Save Draft now.','warn')}return}
    localStorage.removeItem(old)}}}
function restoreLocal(convId){try{const s=JSON.parse(localStorage.getItem(draftKey(convId)));if(!s||!Array.isArray(s.segs)||!s.segs.length)return null;return s}catch(e){return null}}

/* how many segments have anything written in them */
const filledSegs=a=>(a||[]).filter(s=>(s.spk||[]).some(d=>d&&((d.text||'').trim()||d.emo))).length;
const segWork=a=>JSON.stringify((a||[]).map(s=>(s.spk||[]).map(d=>[(d.text||'').trim(),(d.text||'').trim()?d.emo||'':''])));
/* Short fingerprint of a saved annotation, to notice that someone else changed it */
function sigOf(a){const t=JSON.stringify((a||[]).map(s=>[+s.start,+s.end,(s.speakers||[]).map(d=>[+d.speaker,d.emotion||'',d.text||'',d.normalised||''])]));
  let h1=0xdeadbeef,h2=0x41c6ce57;for(let i=0;i<t.length;i++){const c=t.charCodeAt(i);h1=Math.imul(h1^c,2654435761);h2=Math.imul(h2^c,1597334677)}
  return t.length+'.'+(h1>>>0).toString(36)+(h2>>>0).toString(36)}
/* The server version this page's work is based on. sig null = nothing saved there yet */
let srv={id:null,sig:null,status:''},idNote=null;
const LOCKED=['Submitted','Under Review','Approved'];
/* The server now holds this draft (unless it was edited meanwhile) */
function markSaved(convId,before,sig){try{const k=draftKey(convId),v=localStorage.getItem(k);if(!v)return true;
  const d=JSON.parse(v),same=JSON.stringify(d.segs)===before;
  localStorage.setItem(k,JSON.stringify({...d,base:sig,...(same?{saved:true}:{})}));return same}catch(e){return true}}
/* Which work to open: this browser's draft or the server's? Returns the draft to use, or null for the server's. */
function pickDraft(convId,serverSegs){
  const d=restoreLocal(convId);if(!d)return null;
  const mine=filledSegs(d.segs),theirs=filledSegs(serverSegs);
  if(!theirs)return d;
  if(!mine||d.saved)return null;                 // nothing here, or already on the server
  if(segWork(d.segs)===segWork(serverSegs))return d;
  if('base' in d&&(d.base===srv.sig||(d.sent&&d.sent===srv.sig)))return d;     // my own newer typing on top of what is saved there
  const ask=convId+'|'+srv.sig;if(pickDraft.ok===ask){if('base' in d)srv.sig=d.base;return d}   // already answered
  const when=d.ts?new Date(d.ts).toLocaleString('en-IN',{day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}):'unknown time';
  if(confirm(`${convId}: two different versions found.\n\nThis computer: ${mine} of ${d.segs.length} segments filled, last edited ${when}\nServer (last Save): ${theirs} of ${serverSegs.length} segments filled\n\nOK = continue with this computer's work${'base' in d?' (it will be saved as a separate copy)':''}\nCancel = use the server version`)){
    pickDraft.ok=ask;if('base' in d)srv.sig=d.base;return d}
  try{localStorage.setItem('aap_old:'+draftKey(convId)+':'+Date.now(),localStorage.getItem(draftKey(convId)));localStorage.removeItem(draftKey(convId))}catch(e){}
  return null}

function ensureOpenForSave(){
  if(currentConvId&&spk[0]&&spk[1]&&total&&segs.length)return true;
  if(currentConvId&&segs.length&&$('#af0')){audioReady();return false}   // one file still to choose
  let last=null;try{last=sessionStorage.getItem('aap_lastConv')}catch(e){}
  $('#annotateStatus').className='bad';
  if(last){$('#annotateStatus').textContent='Reopening '+last+' — your typed work is kept in this browser. Click Save again once it has loaded.';openAnnotation(last)}
  else $('#annotateStatus').textContent='No conversation is open — open it from My Work.';
  return false}
/* ====== SAVES BY ITSELF ======
   Every few minutes, when the tab is hidden and when the Annotate page is
   left, work that changed goes to the server. If someone else changed the
   conversation it stops and leaves the decision to the person. */
let autoRun=null,autoStop='',lastSaved='',lastAuto=Date.now(),lastKey=0;
const AUTO_MS=(window.__AUTO_MS||180000)*(.85+Math.random()*.5);   // spread out, so all centres do not save together
const workKey=()=>JSON.stringify([segs.map(s=>[s.start,s.split,s.spk]),meta.ok,meta.spk,meta.conv.topic]);
const canSave=()=>!!(currentUser&&currentConvId&&meta.conv.id===currentConvId&&!upOpen&&spk[0]&&spk[1]&&total&&segs.length&&!LOCKED.includes(meta.conv.status)&&filledSegs(segs));
const unsaved=()=>canSave()&&workKey()!==lastSaved;
const textLen=a=>(a||[]).reduce((n,s)=>n+(s.spk||[]).reduce((m,d)=>m+((d&&d.text)||'').trim().length,0),0);
let savedLen=0;   // how much text the server holds
function autoSave(why){
  if(autoRun||busyJob||autoStop===currentConvId||!unsaved())return autoRun;
  /* a big part of the text is gone (Auto Cut, a slip): never replace the good copy without being asked */
  if(savedLen>150&&textLen(segs)<savedLen*.6){showSaved('A lot of text was removed, so this is not saved by itself. Press Save Draft if it is right.');return null}
  lastAuto=Date.now();
  autoRun=saveWork('In Progress',true).then(()=>{showSaved()},e=>{
    if(e.conflict){autoStop=currentConvId;showSaved('Not saved by itself: someone else changed this conversation. Press Save Draft to keep yours separately.')}
    else showSaved('Could not reach the server. Your typing is kept on this computer; trying again soon.')}).finally(()=>{autoRun=null});
  showSaved();return autoRun}
function showSaved(warn){const b=$('#saveState');if(!b)return;
  if(warn!==undefined)showSaved.warn=warn;else if(!unsaved()||autoRun||(/^A lot/.test(showSaved.warn||'')&&textLen(segs)>=savedLen*.6))showSaved.warn='';
  const t=showSaved.warn||(autoRun?'Saving...':!canSave()?'':unsaved()?'Changes will be saved by themselves':showSaved.at?'✓ Saved '+showSaved.at:'✓ Saved');
  if(b.textContent!==t)b.textContent=t;b.className=showSaved.warn?'warn':''}
document.addEventListener('input',()=>{lastKey=Date.now()},true);
document.addEventListener('visibilitychange',()=>{if(document.hidden)autoSave('hidden')});
setInterval(()=>{showSaved();
  if(Date.now()-lastAuto>AUTO_MS&&Date.now()-lastKey>2500)autoSave('timer')},1500);

async function saveWork(status,auto){
  if(busyJob)throw new Error(busyJob+' Please wait.');
  busyJob=`"${currentConvId}" is being saved.`;
  try{return await saveWork2(status,auto)}finally{busyJob=''}}
async function saveWork2(status,auto){
  saveLocal();
  const before=JSON.stringify(segs),r=buildRecord(),wk=workKey();   // exactly what is on the page now
  let id=currentConvId,ids=null,note='';
  const ask=a=>api({action:a,userId:currentUser.userId,convId:id},auto?1:4).catch(e=>{if(/not found/i.test(e.message))return null;throw e});
  const [gc,ga]=await Promise.all([ask('getConversation'),ask('getAnnotation')]);
  const base=srv.id===id?srv:{sig:null,status:''},theirs=ga&&ga.annotation?sigOf(ga.annotation.segments):null;
  const gone=!gc,changed=theirs!==null&&theirs!==base.sig&&theirs!==base.sent&&theirs!==sigOf(r.segments),
    locked=gc&&LOCKED.includes(gc.conversation.status)&&!LOCKED.includes(base.status);
  if(auto&&(gone||changed||locked)){const e=new Error('conflict');e.conflict=true;throw e}
  if(gone||changed||locked){
    /* deleted meanwhile: same ID again with its audio. Otherwise: a separate copy */
    const nid=gone?id:await freeId(id);
    ids=await uploadAudio(meta.conv.language,nid,(n,f)=>{$('#annotateStatus').textContent=(gone?`"${id}" is no longer on the server. Uploading it again`:`Someone else has saved "${id}". Saving your work separately as "${nid}"`)+' ... '+Math.round(f*100)+'%'});
    if(soloMode&&gc&&gc.audioUrls&&gc.audioUrls.spk2)ids.spk2=(/[?&]id=([\w-]+)/.exec(gc.audioUrls.spk2)||[])[1]||'';
    if(!gone){
      note=`Someone else had already saved "${id}", so it was left unchanged. Your work is in "${nid}".`;
      localStorage.removeItem(draftKey(id));
      meta.conv.id=nid;if(meta.conv.convId)meta.conv.convId=nid;currentConvId=nid;
      try{sessionStorage.setItem('aap_lastConv',nid)}catch(e){}
      $('#annotateTitle').textContent='Annotate: '+nid;cacheLoadedAudio(nid)}
    id=nid;srv={id,sig:null,status:''};r.conversation.id=id;if(r.conversation.convId)r.conversation.convId=id;saveLocal()}
  /* if the answer gets lost on the way, this is how we know the server copy is our own */
  if(!ids){if(theirs)srv.sig=theirs;srv.sent=sigOf(r.segments);saveLocal()}
  await api({action:'saveConversation',userId:currentUser.userId,
    record:r,annotationJson:JSON.stringify(r,null,2),transcriptCsv:buildCsv(r),status,...(ids?{spk1FileId:ids.spk1,spk2FileId:ids.spk2||''}:{})},auto?1:4);
  const sig=sigOf(r.segments);srv={id,sig,status};meta.conv.status=status;lastSaved=wk;savedLen=textLen(JSON.parse(before));autoStop='';lastAuto=Date.now();
  showSaved.at=new Date().toLocaleTimeString('en-IN',{hour:'numeric',minute:'2-digit'});
  if(!markSaved(id,before,sig)&&!auto)note+=' You typed more while it was saving: press Save Draft once more.';
  patchList(id,{status,segCount:r.segments.length,duration:r.durationSec});
  return note}

$('#saveAnnotation').onclick=async()=>{
  if(autoRun)await autoRun;
  if(!ensureOpenForSave())return;
  $('#saveAnnotation').disabled=true;$('#annotateStatus').textContent='Saving...';$('#annotateStatus').className='';
  try{const note=await saveWork('In Progress');
    $('#annotateStatus').textContent='✓ Draft saved! '+note;$('#annotateStatus').className='ok';
  }catch(e){$('#annotateStatus').textContent='Save failed: '+e.message;$('#annotateStatus').className='bad'}
  $('#saveAnnotation').disabled=false};

$('#submitAnnotation').onclick=async()=>{
  if(autoRun)await autoRun;
  if(!ensureOpenForSave())return;
  if(problems().length){alert('Fix all issues first');return}
  if(!confirm('Submit for review? You will not be able to edit until the reviewer sends it back.'))return;
  $('#submitAnnotation').disabled=true;$('#annotateStatus').textContent='Submitting...';
  try{const note=await saveWork('Submitted');
    await api({action:'submitForReview',userId:currentUser.userId,convId:currentConvId});
    $('#annotateStatus').textContent='✓ Submitted! A reviewer will check it. '+note;$('#annotateStatus').className='ok';
  }catch(e){$('#annotateStatus').textContent='Submit failed: '+e.message;$('#annotateStatus').className='bad'}};

/* ====== DATA PREVIEW ====== */
$('#previewDataBtn').onclick=()=>{
  if(!currentConvId||!segs.length){alert('No annotation data to preview');return}
  const r=buildRecord();
  const c=r.conversation;
  // Build preview table
  let html='<div style="margin-bottom:12px"><b>Conversation:</b> '+esc(c.id)+' &nbsp;|&nbsp; <b>Language:</b> '+esc(c.language)+' &nbsp;|&nbsp; <b>Duration:</b> '+(r.durationSec?T(r.durationSec):'-')+' &nbsp;|&nbsp; <b>Segments:</b> '+r.segments.length+'</div>';
  html+='<div style="margin-bottom:8px"><b>Speakers:</b></div><table style="width:100%;font-size:13px;border-collapse:collapse;margin-bottom:16px"><tr style="background:var(--bg)"><th style="padding:6px 8px;text-align:left;border:1px solid var(--border)">Speaker</th><th style="padding:6px 8px;text-align:left;border:1px solid var(--border)">ID</th><th style="padding:6px 8px;text-align:left;border:1px solid var(--border)">Age</th><th style="padding:6px 8px;text-align:left;border:1px solid var(--border)">Gender</th><th style="padding:6px 8px;text-align:left;border:1px solid var(--border)">Native Lang</th></tr>';
  (r.speakers||[]).forEach((s,i)=>{
    html+='<tr><td style="padding:6px 8px;border:1px solid var(--border)">Speaker '+(i+1)+'</td><td style="padding:6px 8px;border:1px solid var(--border)">'+esc(s.userId||'-')+'</td><td style="padding:6px 8px;border:1px solid var(--border)">'+esc(s.age||'-')+'</td><td style="padding:6px 8px;border:1px solid var(--border)">'+esc(s.gender||'-')+'</td><td style="padding:6px 8px;border:1px solid var(--border)">'+esc(s.native||'-')+'</td></tr>';
  });
  html+='</table>';
  // Segments table (the main client data)
  html+='<div style="margin-bottom:8px"><b>Segment-wise Annotation Data (Client Format):</b></div>';
  html+='<table style="width:100%;font-size:12px;border-collapse:collapse"><tr style="background:var(--bg)">';
  ['Seg #','Start','End','Duration','Speaker','Emotion','Transcript'].forEach(h=>{
    html+='<th style="padding:6px 8px;text-align:left;border:1px solid var(--border);white-space:nowrap">'+h+'</th>'});
  html+='</tr>';
  let rowCount=0;
  r.segments.forEach(seg=>{
    seg.speakers.forEach(sp=>{
      rowCount++;
      const dur=(seg.end-seg.start).toFixed(1);
      const bg=rowCount%2===0?'background:#f9fafb':'';
      html+='<tr style="'+bg+'">';
      html+='<td style="padding:6px 8px;border:1px solid var(--border)">'+seg.segment+'</td>';
      html+='<td style="padding:6px 8px;border:1px solid var(--border)">'+T(seg.start)+'</td>';
      html+='<td style="padding:6px 8px;border:1px solid var(--border)">'+T(seg.end)+'</td>';
      html+='<td style="padding:6px 8px;border:1px solid var(--border)">'+dur+'s</td>';
      html+='<td style="padding:6px 8px;border:1px solid var(--border)">Speaker '+sp.speaker+'</td>';
      html+='<td style="padding:6px 8px;border:1px solid var(--border)">'+(sp.emotion?'<span style="background:#dbeafe;padding:2px 6px;border-radius:4px;font-size:11px">'+esc(sp.emotion)+'</span>':'<span style="color:#ef4444">missing</span>')+'</td>';
      html+='<td style="padding:6px 8px;border:1px solid var(--border);direction:auto;max-width:300px;word-break:break-word">'+esc(sp.text||'(empty)')+'</td>';
      html+='</tr>'})});
  html+='</table>';
  html+='<div style="margin-top:8px;font-size:12px;color:var(--t3)">Total rows: '+rowCount+' ('+r.segments.length+' segments × speakers with text)</div>';
  // Check for issues
  const issues=[];
  r.segments.forEach(seg=>{
    if(seg.end-seg.start>40)issues.push('Segment '+seg.segment+': duration '+(seg.end-seg.start).toFixed(1)+'s exceeds 40s limit');
    seg.speakers.forEach(sp=>{
      if(!sp.emotion)issues.push('Segment '+seg.segment+' Speaker '+sp.speaker+': emotion not selected');
      if(!sp.text||!sp.text.trim())issues.push('Segment '+seg.segment+' Speaker '+sp.speaker+': transcript is empty')})});
  if(issues.length){
    html+='<div style="margin-top:12px;padding:10px;background:#fef2f2;border:1px solid #fecaca;border-radius:8px"><b style="color:#dc2626">Issues found ('+issues.length+'):</b><ul style="margin:4px 0 0;padding-left:20px;font-size:12px;color:#991b1b">';
    issues.forEach(x=>html+='<li>'+esc(x)+'</li>');html+='</ul></div>'}
  $('#previewContent').innerHTML=html;
  $('#previewModal').style.display='block';
};

$('#previewDownloadCsv').onclick=()=>{
  if(!currentConvId||!segs.length)return;
  const r=buildRecord();
  // Build Excel from preview data
  const headers=['Segment #','Start','End','Duration','Speaker','Emotion','Transcript'];
  const rows=[headers];
  r.segments.forEach(seg=>{
    seg.speakers.forEach(sp=>{
      rows.push([seg.segment,T(seg.start),T(seg.end),(seg.end-seg.start).toFixed(1)+'s','Speaker '+sp.speaker,sp.emotion||'',sp.text||''])})});
  if(!window.XLSX){alert('The Excel tool is still loading. Try again in a few seconds.');return}
  const wb=XLSX.utils.book_new();
  const ws=XLSX.utils.aoa_to_sheet(rows);
  const colW=headers.map((_,i)=>{let max=0;rows.forEach(r=>{const v=String(r[i]??'');if(v.length>max)max=v.length});return{wch:Math.min(max+2,50)}});
  ws['!cols']=colW;
  XLSX.utils.book_append_sheet(wb,ws,'Preview Data');
  XLSX.writeFile(wb,currentConvId+'_preview.xlsx')};

/* ====== REVIEW ====== */
async function openReview(convId){
  navTo('review');$('#reviewTitle').textContent='Review: '+convId;
  const box=$('#reviewContent'),turn=pageTurn.review=(pageTurn.review||0)+1;box.innerHTML='<div class="empty">Loading...</div>';
  try{
    const aP=api({action:'getAnnotation',userId:currentUser.userId,convId}).catch(e=>({err:e}));
    const r=await api({action:'getConversation',userId:currentUser.userId,convId});
    const c=r.conversation;let ann=null;
    if(r.hasAnnotation){const a=await aP;if(a.err)throw a.err;ann=a.annotation}
    if(turn!==pageTurn.review)return;
    box.innerHTML='';
    // Conversation info
    const info=el('div',{className:'card'});
    info.innerHTML=`<h2>Conversation Details</h2>
      <div class="table-wrap"><table><tr><td><b>Language</b></td><td>${esc(c.language)}</td><td><b>Topic</b></td><td>${esc(c.topic)}</td></tr>
      <tr><td><b>Annotator</b></td><td>${esc(c.annotatorId)}</td><td><b>Duration</b></td><td>${c.duration?T(c.duration):'-'}</td></tr>
      <tr><td><b>Segments</b></td><td>${c.segCount||'-'}</td><td><b>Status</b></td><td><span class="badge ${STATUS_CLASSES[c.status]||''}">${esc(c.status)}</span></td></tr></table></div>`;
    box.append(info);
    // Audio download links
    if(r.audioUrls){const au=el('div',{className:'card'});au.innerHTML=`<h2>Audio Files</h2><p style="font-size:13px;color:var(--t2)">Download and listen to verify:</p>`;
      if(r.audioUrls.spk1)au.append(el('a',{href:r.audioUrls.spk1,target:'_blank',className:'btn',style:'margin:4px',textContent:'Download Speaker 1'}));
      if(r.audioUrls.spk2)au.append(el('a',{href:r.audioUrls.spk2,target:'_blank',className:'btn',style:'margin:4px',textContent:'Download Speaker 2'}));
      au.append(el('div',{style:'margin-top:12px',innerHTML:'<p style="font-size:12px;color:var(--t3)">Or load files here to play in browser:</p><div class="form-grid"><div><label>Speaker 1</label><input type="file" id="rf0" accept=".wav"></div><div><label>Speaker 2</label><input type="file" id="rf1" accept=".wav"></div></div>'}));
      box.append(au);
      setTimeout(()=>{
        const rf0=$('#rf0'),rf1=$('#rf1');
        [rf0,rf1].forEach(inp=>{if(inp)inp.onchange=e=>{const f=e.target.files[0];if(!f)return;
          let p=inp.parentElement.querySelector('audio');if(p)URL.revokeObjectURL(p.src);else{p=el('audio',{controls:true,style:'width:100%;margin-top:6px'});inp.parentElement.append(p)}
          p.src=URL.createObjectURL(f)}});
      },100);
    }
    // Annotation data
    if(ann&&ann.segments){
      const segCard=el('div',{className:'card'});segCard.append(el('h2',{textContent:`Segments (${ann.segments.length})`}));
      ann.segments.forEach(seg=>{
        const row=el('div',{style:'border:1px solid var(--border);border-radius:8px;padding:12px;margin:8px 0'});
        row.append(el('div',{style:'font-size:12px;color:var(--t3)',textContent:`Segment ${seg.segment}: ${T(seg.start)} – ${T(seg.end)} (${(seg.end-seg.start).toFixed(1)}s)`}));
        (seg.speakers||[]).forEach(sp=>{
          const spDiv=el('div',{style:'margin:6px 0;padding:8px;background:#f8fafc;border-radius:6px'});
          spDiv.append(el('div',{style:'font-size:12px;font-weight:600',textContent:`Speaker ${sp.speaker} — ${sp.emotion||'no emotion'}`}));
          spDiv.append(el('div',{style:'font-size:14px;margin-top:4px;direction:auto',textContent:sp.text||'(empty)'}));
          if(sp.normalised)spDiv.append(el('div',{style:'font-size:13px;color:var(--t2);margin-top:2px',textContent:'Normalised: '+sp.normalised}));
          row.append(spDiv)});
        segCard.append(row)});
      box.append(segCard)}
    // Review actions
    if(['Submitted','Under Review'].includes(c.status)&&(currentUser.role==='reviewer'||currentUser.role==='admin')){
      const rbox=el('div',{className:'review-box'});
      rbox.append(el('h3',{textContent:'Your Review'}));
      const ta=el('textarea',{placeholder:'Write your comments here (required for rework)'});rbox.append(ta);
      const btns=el('div',{style:'display:flex;gap:8px;margin-top:8px;flex-wrap:wrap'});
      const appBtn=el('button',{className:'btn btn-g',textContent:'✓ Approve'});
      const rejBtn=el('button',{className:'btn btn-r',textContent:'✗ Send Back for Rework'});
      appBtn.onclick=async()=>{if(!confirm('Approve this annotation?'))return;
        try{await api({action:'reviewAction',userId:currentUser.userId,convId,reviewAction:'approve',comments:ta.value});
          patchList(convId,{status:'Approved'});toast('Approved','ok');navTo('conversations')}catch(e){alert(e.message)}};
      rejBtn.onclick=async()=>{if(!ta.value.trim()){alert('Please write what needs to be fixed');return}
        if(!confirm('Send back for rework?'))return;
        try{await api({action:'reviewAction',userId:currentUser.userId,convId,reviewAction:'rework',comments:ta.value});
          patchList(convId,{status:'Rework'});toast('Sent back for rework','ok');navTo('conversations')}catch(e){alert(e.message)}};
      btns.append(appBtn,rejBtn);rbox.append(btns);box.append(rbox)}
  }catch(e){if(turn===pageTurn.review)box.innerHTML=`<div class="bad">${esc(e.message)}</div>`}}

/* ====== USERS PAGE ====== */
async function loadUsers(){
  try{const r=await api({action:'dashboard',userId:currentUser.userId});
    if(!r.users){$('#userTable tbody').innerHTML='<tr><td colspan=5>Admin access required</td></tr>';return}
    const tb=$('#userTable tbody');tb.innerHTML='';
    r.users.forEach(u=>{const tr=el('tr');tr.innerHTML=`<td>${esc(u.userId)}</td><td>${esc(u.name)}</td><td><span class="badge">${esc(u.role)}</span></td><td>${esc(u.languages)}</td><td>${esc(u.status)}</td>`;tb.append(tr)})}
  catch(e){}}
$('#addUserBtn').onclick=()=>{$('#addUserForm').style.display=$('#addUserForm').style.display==='none'?'':'none'};
$('#addUserSubmit').onclick=async()=>{
  try{await api({action:'addUser',admin:$('#addUserAdmin').value,userId:$('#newUserId').value,name:$('#newUserName').value,role:$('#newUserRole').value,languages:$('#newUserLangs').value});
    $('#addUserMsg').textContent='User added!';$('#addUserMsg').className='ok';loadUsers()}
  catch(e){$('#addUserMsg').textContent=e.message;$('#addUserMsg').className='bad'}};

/* ====== RULES PAGE ====== */
function initRules(){
  const box=$('#ruleForm');box.innerHTML='';
  for(const [k,n] of Object.entries(RULE_NAMES)){
    const wrap=el('div');wrap.append(el('label',{textContent:n}));
    const inp=el('input',{type:'number',value:rules[k]});inp.dataset.r=k;wrap.append(inp);box.append(wrap)}}
$('#saveRulesBtn').onclick=async()=>{
  const next={};$$('[data-r]').forEach(i=>next[i.dataset.r]=+i.value);
  try{const r=await api({action:'setRules',admin:$('#ruleAdmin').value,rules:next});
    rules=r.rules;$('#ruleMsg').textContent='✓ Rules saved!';$('#ruleMsg').className='ok'}
  catch(e){$('#ruleMsg').textContent=e.message;$('#ruleMsg').className='bad'}};

/* ====== SEGMENT WAV EXPORT ====== */
function segmentWav(k,s,e){const w=spk[k],B=w.channels*w.bits/8,a=Math.round(s*w.rate),b=Math.round(e*w.rate),out=new Uint8Array((b-a)*B);
  const from=Math.max(a,pad[k]),to=Math.min(b,pad[k]+w.n);if(to>from)out.set(w.bytes.subarray((from-pad[k])*B,(to-pad[k])*B),(from-a)*B);
  const h=wavHeader(out.length,w.rate,w.bits,w.channels),f=new Uint8Array(44+out.length);f.set(h);f.set(out,44);return f}

/* ====== KEYBOARD SHORTCUTS ====== */
document.onkeydown=e=>{
  if($('#pg-annotate').style.display==='none')return;
  const typing=/INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName);
  if(e.ctrlKey&&e.code==='Space'){e.preventDefault();playSeg()}
  else if(e.ctrlKey&&e.key==='ArrowLeft'){e.preventDefault();au.currentTime-=2}
  else if(e.altKey&&/^Digit[1-8]$/.test(e.code)&&focusBox){e.preventDefault();const k=+focusBox.dataset.k;$$('.chips')[k]?.children[+e.code.slice(5)-1]?.click()}
  else if(!typing&&e.key.toLowerCase()==='c')addCut(au.currentTime)};

onresize=()=>{cancelAnimationFrame(drawWave.r);drawWave.r=requestAnimationFrame(()=>{if($('#pg-annotate').style.display!=='none')drawWave()})};

/* ====== EXPORT DATA ====== */
let _exportLangsBuilt=false;
function initExport(){
  if(_exportLangsBuilt)return;_exportLangsBuilt=true;
  const list=$('#exportLangList'), allCb=$('#exportLangAll'), btn=$('#exportLangBtn'), drop=$('#exportLangDrop'), lbl=$('#exportLangLabel');
  // Build checkboxes
  Object.keys(LANGS).forEach(l=>{
    const lab=document.createElement('label');
    lab.style.cssText='display:flex;align-items:center;padding:5px 12px;cursor:pointer;font-size:14px';
    const cb=document.createElement('input');cb.type='checkbox';cb.value=l;cb.className='lang-cb';cb.style.marginRight='8px';
    lab.append(cb,l);list.append(lab);
    cb.onchange=()=>{updateLangLabel();if(!cb.checked)allCb.checked=false;
      if($$('.lang-cb').every(c=>c.checked))allCb.checked=true};
  });
  allCb.onchange=()=>{$$('.lang-cb').forEach(c=>c.checked=allCb.checked);updateLangLabel()};
  btn.onclick=()=>{drop.style.display=drop.style.display==='none'?'block':'none'};
  document.addEventListener('click',e=>{if(!btn.contains(e.target)&&!drop.contains(e.target))drop.style.display='none'});
  function updateLangLabel(){
    const sel=$$('.lang-cb').filter(c=>c.checked).map(c=>c.value);
    if(sel.length===0||allCb.checked)lbl.textContent='All Languages';
    else if(sel.length<=3)lbl.textContent=sel.join(', ');
    else lbl.textContent=sel.length+' languages selected';
  }
}
function getSelectedExportLangs(){
  const all=$('#exportLangAll');
  if(all&&all.checked)return '';
  const sel=$$('.lang-cb').filter(c=>c.checked).map(c=>c.value);
  return sel.length===0?'':sel.join(',');
}

$('#exportExcelBtn').onclick=async()=>{
  const code=$('#exportAdmin').value.trim();
  if(!code){$('#exportMsg').textContent='Enter admin code';$('#exportMsg').className='bad';return}
  $('#exportExcelBtn').disabled=true;$('#exportMsg').textContent='Loading data...';$('#exportMsg').className='';
  try{
    const st0=$('#exportStatus').value,sel0=getSelectedExportLangs().split(',').filter(Boolean),ask=(language,statusFilter)=>api({action:'exportData',admin:code,language,statusFilter});
    const r=await ask(sel0.join(','),st0);r.rows=r.rows||[];
    /* My Work is the full list. Whatever the answer above left out is asked for once more, so nothing is missing without being told */
    const rowKey=x=>[x.convId,x.language,x.annotatorId].join('|');
    const inLang=((await api({action:'myConversations',userId:currentUser.userId,language:'',status:''})).conversations||[]).filter(c=>!sel0.length||sel0.includes(c.language)),want=inLang.filter(c=>!st0||c.status===st0);
    const lost=()=>{const h=new Set(r.rows.map(rowKey));return want.filter(c=>!h.has(rowKey(c)))};
    for(const p of new Set(lost().map(c=>c.language+'|'+c.status))){const [l,s]=p.split('|');$('#exportMsg').textContent=`Loading ${l}, ${s}...`;
      const more=(await ask(l,s)).rows||[],h=new Set(r.rows.map(rowKey));r.rows.push(...more.filter(x=>!h.has(rowKey(x))))}
    const gone=lost().map(c=>c.convId),byKey=new Map(r.rows.map(x=>[rowKey(x),x])),withText=new Set(r.rows.filter(x=>x.segment||x.segment===0).map(rowKey));
    const noText=want.filter(c=>+c.segCount>0&&byKey.has(rowKey(c))&&!withText.has(rowKey(c))).map(c=>c.convId);
    const count=a=>Object.entries(a.reduce((o,c)=>(o[c.status]=(o[c.status]||0)+1,o),{})).map(([k,n])=>n+' '+k).join(', ');
    const out=inLang.filter(c=>st0&&c.status!==st0);r.totalConversations=byKey.size;r.totalRows=r.rows.length;
    if(!r.rows||!r.rows.length){$('#exportMsg').textContent='No data found for the selected filters.';$('#exportMsg').className='warn';$('#exportExcelBtn').disabled=false;return}

    if(!window.XLSX){alert('The Excel tool is still loading. Try again in a few seconds.');return}
  const wb=XLSX.utils.book_new();

    // ---- 1) SUMMARY SHEET ----
    // Group by language
    const byLang={};
    r.rows.forEach(row=>{
      const lang=row.language||'Unknown';
      if(!byLang[lang])byLang[lang]={convIds:new Set(),segments:0,approved:0,submitted:0,inProgress:0,uploaded:0,rework:0,rows:[]};
      const g=byLang[lang];
      if(g.convIds.has(rowKey(row))){if(row.segment)g.segments++;g.rows.push(row);return}      // each conversation is counted once
      g.convIds.add(rowKey(row));
      if(row.segment)g.segments++;
      g.rows.push(row);
      const st=(row.status||'').toLowerCase();
      if(st==='approved')g.approved++;
      else if(st==='submitted')g.submitted++;
      else if(st==='in progress')g.inProgress++;
      else if(st==='uploaded')g.uploaded++;
      else if(st==='rework')g.rework++;
    });

    const sumData=[
      ['Conversational Audio Collection — Export Report'],
      ['Generated on: '+new Date().toLocaleString()],
      [],
      ['Language','Total Conversations','Total Segments','Uploaded','In Progress','Submitted','Approved','Rework']
    ];
    let totalConv=0,totalSeg=0;
    Object.keys(byLang).sort().forEach(lang=>{
      const g=byLang[lang];
      const convCount=g.convIds.size;
      totalConv+=convCount;totalSeg+=g.segments;
      sumData.push([lang,convCount,g.segments,g.uploaded,g.inProgress,g.submitted,g.approved,g.rework]);
    });
    sumData.push([]);
    sumData.push(['TOTAL',totalConv,totalSeg]);

    const sumWs=XLSX.utils.aoa_to_sheet(sumData);
    sumWs['!cols']=[{wch:20},{wch:20},{wch:16},{wch:12},{wch:14},{wch:12},{wch:12},{wch:12}];
    // Merge title row
    sumWs['!merges']=[{s:{r:0,c:0},e:{r:0,c:7}},{s:{r:1,c:0},e:{r:1,c:7}}];
    XLSX.utils.book_append_sheet(wb,sumWs,'Summary');

    // ---- 2) CONVERSATION-WISE SHEET (all data) ----
    const convHeaders=['Conversation ID','Language','Dialect','Topic','Status','Annotator','Reviewer',
      'Upload Date','Total Duration (sec)','Total Segments',
      'Audio Speaker 1 Link','Audio Speaker 2 Link','Annotation File Link','Transcript File Link'];
    const convKeys=['convId','language','dialect','topic','status','annotatorId','reviewerId',
      'uploadDate','duration','segCount',
      'audioSpk1','audioSpk2','annotationFile','transcriptFile'];
    // Unique conversations
    const seenConv=new Set();const convRows=[];
    r.rows.forEach(row=>{
      const k=rowKey(row);if(!seenConv.has(k)){seenConv.add(k);convRows.push(row)}
    });
    const convData=[convHeaders];
    convRows.forEach(row=>{convData.push(convKeys.map(k=>{
      const v=row[k]??'';
      if(k==='uploadDate'&&v)return String(v).slice(0,10);
      return v;
    }))});
    const convWs=XLSX.utils.aoa_to_sheet(convData);
    convWs['!cols']=convHeaders.map((h,i)=>{
      let max=h.length;convRows.forEach(row=>{const v=String(row[convKeys[i]]??'');if(v.length>max)max=v.length});
      return{wch:Math.min(max+2,45)}});
    XLSX.utils.book_append_sheet(wb,convWs,'All Conversations');

    // ---- 3) SEGMENT-WISE SHEET (the main client data) ----
    const segHeaders=['Conversation ID','Language','Dialect','Segment #','Start Time','End Time','Duration (sec)',
      'Speaker','Emotion Tag','Transcript (Spoken)',
      'Speaker ID','Age','Gender','Native Language','State','Country',
      'Status','Topic',
      'Full Audio Speaker 1','Full Audio Speaker 2','Annotation JSON','Transcript CSV'];
    const segData=[segHeaders];
    r.rows.forEach(row=>{
      if(!row.segment&&row.segment!==0)return; // skip rows without segment data
      const start=row.segStart??'';
      const end=row.segEnd??'';
      const dur=(typeof start==='number'&&typeof end==='number')?(end-start).toFixed(1):'';
      segData.push([
        row.convId,row.language,row.dialect||'',row.segment,
        typeof start==='number'?T(start):start,
        typeof end==='number'?T(end):end,
        dur,
        row.speaker?'Speaker '+row.speaker:'',
        row.emotion||'',
        row.transcript||'',
        row.spkUserId||'',row.spkAge||'',row.spkGender||'',row.spkNativeLang||'',
        row.spkState||'',row.spkCountry||'',
        row.status||'',row.topic||'',
        row.audioSpk1||'',row.audioSpk2||'',
        row.annotationFile||'',row.transcriptFile||''
      ]);
    });
    const segWs=XLSX.utils.aoa_to_sheet(segData);
    segWs['!cols']=[{wch:18},{wch:12},{wch:12},{wch:10},{wch:10},{wch:10},{wch:12},
      {wch:12},{wch:14},{wch:50},
      {wch:14},{wch:6},{wch:8},{wch:16},{wch:14},{wch:10},
      {wch:12},{wch:16},
      {wch:45},{wch:45},{wch:45},{wch:45}];
    XLSX.utils.book_append_sheet(wb,segWs,'Segment Data');

    // ---- 4) PER-LANGUAGE SHEETS ----
    Object.keys(byLang).sort().forEach(lang=>{
      const g=byLang[lang];
      const sheetName=lang.length>28?lang.slice(0,28):lang;
      const langData=[
        [lang+' — Annotation Data'],
        ['Conversations: '+g.convIds.size,'Segments: '+g.segments],
        [],
        ['Conv ID','Dialect','Segment #','Start','End','Duration','Speaker','Emotion','Transcript',
         'Speaker ID','Age','Gender','Native Language','State','Country','Topic','Status',
         'Audio Speaker 1','Audio Speaker 2']
      ];
      g.rows.forEach(row=>{
        const start=row.segStart??'';const end=row.segEnd??'';
        const dur=(typeof start==='number'&&typeof end==='number')?(end-start).toFixed(1):'';
        langData.push([
          row.convId,row.dialect||'',row.segment||'',
          typeof start==='number'?T(start):start,
          typeof end==='number'?T(end):end,
          dur,
          row.speaker?'Speaker '+row.speaker:'',
          row.emotion||'',row.transcript||'',
          row.spkUserId||'',row.spkAge||'',row.spkGender||'',row.spkNativeLang||'',
          row.spkState||'',row.spkCountry||'',row.topic||'',row.status||'',
          row.audioSpk1||'',row.audioSpk2||''
        ]);
      });
      const langWs=XLSX.utils.aoa_to_sheet(langData);
      langWs['!cols']=[{wch:18},{wch:12},{wch:10},{wch:10},{wch:10},{wch:10},{wch:12},{wch:14},{wch:50},
        {wch:14},{wch:6},{wch:8},{wch:16},{wch:14},{wch:10},{wch:16},{wch:12},{wch:45},{wch:45}];
      langWs['!merges']=[{s:{r:0,c:0},e:{r:0,c:18}}];
      XLSX.utils.book_append_sheet(wb,langWs,sheetName);
    });

    // Download
    const langVal=getSelectedExportLangs();
    const lang=langVal?langVal.replace(/,/g,'_'):'all';
    const status=$('#exportStatus').value||'all';
    XLSX.writeFile(wb,`annotation_export_${lang}_${status}_${new Date().toISOString().slice(0,10)}.xlsx`);
    const box=$('#exportMsg'),line=(cls,t)=>box.append(el('div',{className:cls,textContent:t}));box.className='';box.textContent='';
    line('ok',`✓ Downloaded: ${byKey.size} conversations (${count([...byKey.values()])}), ${r.totalRows} rows.`);
    if(out.length)line('warn',`${out.length} more are NOT in this file, because the status filter is "${st0}": ${count(out)}. For all of them choose "All statuses".`);
    if(gone.length)line('bad','Missing, please export again: '+gone.join(', '));
    if(noText.length)line('bad','The text of these could not be read, please export again: '+noText.join(', '));
  }catch(e){$('#exportMsg').textContent='Error: '+e.message;$('#exportMsg').className='bad'}
  $('#exportExcelBtn').disabled=false};

/* ====== FIX COLUMN SHIFT (one-time migration) ====== */
$('#fixColumnBtn').onclick=async()=>{
  const code=$('#fixAdmin').value.trim();
  if(!code){$('#fixMsg').textContent='Admin code daalo pehle';$('#fixMsg').style.color='#e74c3c';return}
  $('#fixColumnBtn').disabled=true;$('#fixMsg').textContent='Fixing data... wait karo...';$('#fixMsg').style.color='#2563eb';
  try{
    const r=await api({action:'fixColumnShift',admin:code});
    $('#fixMsg').textContent=`✅ Done! ${r.fixed||0} rows fixed out of ${r.total||0} total.`;$('#fixMsg').style.color='#16a34a';
  }catch(e){$('#fixMsg').textContent='❌ Error: '+e.message;$('#fixMsg').style.color='#e74c3c'}
  $('#fixColumnBtn').disabled=false};

$('#loadFoldersBtn').onclick=async()=>{
  const code=$('#folderAdmin').value.trim();
  if(!code){$('#driveFoldersList').innerHTML='<div class="bad">Enter admin code</div>';return}
  $('#loadFoldersBtn').disabled=true;$('#driveFoldersList').innerHTML='<div>Loading...</div>';
  try{
    const r=await api({action:'getDriveFolders',admin:code});
    const box=$('#driveFoldersList');box.innerHTML='';
    if(!r.folders||!r.folders.length){box.innerHTML='<div class="empty">No language folders found yet. Upload some conversations first.</div>';$('#loadFoldersBtn').disabled=false;return}
    r.folders.sort((a,b)=>a.name.localeCompare(b.name)).forEach(f=>{
      const row=el('div',{style:'display:flex;align-items:center;justify-content:space-between;padding:10px 12px;border:1px solid var(--border);border-radius:8px;margin-bottom:6px;background:var(--card)'});
      row.innerHTML=`<div><b>${esc(f.name)}</b> <span style="color:var(--t3);font-size:12px">(${f.conversations} conversations)</span></div>`;
      const btns=el('div',{style:'display:flex;gap:6px'});
      const openBtn=el('a',{href:f.url,target:'_blank',className:'btn',textContent:'Open Folder',style:'font-size:12px;padding:5px 10px;text-decoration:none'});
      const copyBtn=el('button',{className:'btn',textContent:'Copy Link',style:'font-size:12px;padding:5px 10px'});
      copyBtn.onclick=()=>{navigator.clipboard.writeText(f.url).then(()=>{copyBtn.textContent='✓ Copied!';setTimeout(()=>{copyBtn.textContent='Copy Link'},2000)}).catch(()=>{prompt('Copy this link:',f.url)})};
      btns.append(openBtn,copyBtn);row.append(btns);box.append(row)});
    $('#driveRootLink').innerHTML=`<b>Root folder:</b> <a href="${r.rootUrl}" target="_blank" style="color:var(--p)">Open in Google Drive</a> — Download entire folder: open in Drive → select all → right-click → Download (auto ZIP)`;
  }catch(e){$('#driveFoldersList').innerHTML='<div class="bad">'+esc(e.message)+'</div>'}
  $('#loadFoldersBtn').disabled=false};

/* ====== INIT ====== */
if(API_URL){fetch(API_URL).then(r=>r.json()).then(j=>{if(j.rules)rules=j.rules}).catch(()=>{})}
try{if(localStorage.getItem('aap_guideOff'))$('#annotateGuide').style.display='none'}catch(e){}
