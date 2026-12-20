/* APEX OPONY – aplikacja dla klientów. Dane i ceny z serwera warsztatu. */
(function(){
'use strict';
const SLUG='apex-opony';
const $=id=>document.getElementById(id);
const esc=s=>String(s??'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
const zl=g=>(g/100).toLocaleString('pl-PL',{minimumFractionDigits:g%100?2:0,maximumFractionDigits:2})+' zł';
const pad=n=>String(n).padStart(2,'0');
const ymd=d=>d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate());
const parse=s=>{const[y,m,d]=s.split('-').map(Number);return new Date(y,m-1,d)};
const DN=['Nd','Pon','Wt','Śr','Czw','Pt','Sob'];
const DL=['niedziela','poniedziałek','wtorek','środa','czwartek','piątek','sobota'];
const MN=['stycznia','lutego','marca','kwietnia','maja','czerwca','lipca','sierpnia','września','października','listopada','grudnia'];
const dLong=s=>{const d=parse(s);return DL[d.getDay()]+', '+d.getDate()+' '+MN[d.getMonth()]};
const VEH={car:'Osobowy',suv:'SUV',van:'Dostawczy',ev:'Elektryczny'};
const ST={new:'ZAREZERWOWANE',pending:'CZEKA NA POTWIERDZENIE',confirmed:'POTWIERDZONE',arrived:'JESTEŚ W WARSZTACIE',in_progress:'W REALIZACJI',ready:'DO ODBIORU',done:'ZAKOŃCZONE',cancelled:'ODWOŁANE',no_show:'NIEOBECNOŚĆ'};

async function api(method,path,body){
  const r=await fetch('/api/public/'+SLUG+path,{method,headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  let j={};try{j=await r.json()}catch(e){}
  if(!r.ok){const e=new Error(j.message||'Coś poszło nie tak. Spróbuj ponownie.');e.code=j.error;throw e}
  return j;
}
let tt;function toast(m){$('toastT').textContent=m;$('toast').classList.add('on');clearTimeout(tt);tt=setTimeout(()=>$('toast').classList.remove('on'),4200)}

// Moje rezerwacje: tylko jednorazowe linki zarządzania, zapisane w tym telefonie
const MY_KEY='apex_my';
const myTokens=()=>{try{return JSON.parse(localStorage.getItem(MY_KEY)||'[]')}catch(e){return[]}};
const saveTokens=t=>{try{localStorage.setItem(MY_KEY,JSON.stringify(t.slice(-10)))}catch(e){}};

const S={cfg:null,service:'tire_change',vehicle:'car',rim:'steel',r:16,storage:false,rf:false,quote:null,storageGr:null,date:null,time:null,days:[],cur:null,token:null};

function show(id){
  document.querySelectorAll('.scr').forEach(s=>s.classList.toggle('on',s.id==='s-'+id));
  window.scrollTo(0,0);
  if(id==='price')renderPrice();
  if(id==='term')renderTerm();
  if(id==='start')renderStart();
}
document.addEventListener('click',e=>{const g=e.target.closest('[data-go]');if(g)show(g.dataset.go)});

/* START */
async function renderStart(){
  const h=new Date().getHours();
  $('greet').textContent=h<12?'DZIEŃ DOBRY':h<18?'MIŁEGO DNIA':'DOBRY WIECZÓR';
  $('hero').classList.remove('go');
  const box=$('mybook');box.style.display='none';
  const toks=myTokens();if(!toks.length)return;
  const today=ymd(new Date());
  for(const t of toks.slice().reverse()){
    try{const b=await api('GET','/manage/'+encodeURIComponent(t));
      if(b.canChange&&b.date>=today){box.style.display='block';box.innerHTML='<div class="lbl">TWOJA WIZYTA</div><div class="num" style="font-weight:800;font-size:22px;margin-top:4px">'+esc(b.time)+'</div><div class="tiny">'+esc(dLong(b.date))+' · '+esc(b.lines[0]?.label||'')+'</div><button class="tiny" style="min-height:40px;color:var(--or);text-align:left;padding:0" id="openMy">Szczegóły →</button>';$('openMy').onclick=()=>openBooking(t,b);return}
    }catch(e){}
  }
}
$('goPrice').onclick=()=>{
  const hero=$('hero');
  if(hero.classList.contains('go'))return;
  if(matchMedia('(prefers-reduced-motion: reduce)').matches){show('price');return}
  hero.classList.add('go');setTimeout(()=>show('price'),1000);
};
$('goMine').onclick=async e=>{
  e.preventDefault();
  const toks=myTokens();
  if(!toks.length){toast('Na tym telefonie nie ma jeszcze Twojej rezerwacji. Link do wizyty znajdziesz w potwierdzeniu.');return}
  const t=toks[toks.length-1];
  try{openBooking(t,await api('GET','/manage/'+encodeURIComponent(t)))}catch(err){toast(err.message)}
};

/* WYCENA – liczy serwer warsztatu */
function setSeg(id,val){$(id).querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.v===val))}
$('segUsl').onclick=e=>{const b=e.target.closest('button');if(b){S.service=b.dataset.v;if(S.service!=='tire_change')S.rf=false;renderPrice()}};
$('segFel').onclick=e=>{const b=e.target.closest('button');if(b){S.rim=b.dataset.v;renderPrice()}};
$('segVeh').onclick=e=>{const b=e.target.closest('button');if(b){S.vehicle=b.dataset.v;renderPrice()}};
$('rMinus').onclick=()=>{const rs=S.cfg.rimSizes;S.r=rs[Math.max(0,rs.indexOf(S.r)-1)];renderPrice()};
$('rPlus').onclick=()=>{const rs=S.cfg.rimSizes;S.r=rs[Math.min(rs.length-1,rs.indexOf(S.r)+1)];renderPrice()};
$('tPrz').onclick=()=>{S.storage=!S.storage;renderPrice()};
$('tRf').onclick=()=>{if(S.service==='tire_change'){S.rf=!S.rf;renderPrice()}};
const qInput=()=>({service:S.service,vehicle:S.vehicle,rim:S.rim,rimSize:S.r,wheels:4,options:S.rf?['runflat']:[]});
let qSeq=0;
async function renderPrice(){
  if(!S.cfg)return;
  setSeg('segUsl',S.service);setSeg('segFel',S.rim);
  $('segVeh').innerHTML=S.cfg.vehicleTypes.filter(v=>VEH[v.code]).map(v=>'<button data-v="'+v.code+'" class="'+(v.code===S.vehicle?'on':'')+'">'+VEH[v.code]+'</button>').join('');
  $('rozm').textContent='R'+S.r;
  $('tPrz').setAttribute('aria-pressed',S.storage);$('tRf').setAttribute('aria-pressed',S.rf);
  $('tRf').disabled=S.service!=='tire_change';$('tRf').style.opacity=S.service==='tire_change'?1:.35;
  const rf=S.cfg.options.find(o=>o.code==='runflat');
  $('rfInfo').textContent=S.service==='tire_change'?'Dopłata '+zl(rf.amount_gr*(rf.per_wheel?4:1)):'Dotyczy tylko przełożenia opon';
  if(S.storageGr!=null)$('przCena').textContent='+'+Math.round(S.storageGr/100);
  const my=++qSeq;
  try{
    const q=await api('POST','/quote',qInput());if(my!==qSeq)return;
    S.quote=q;
    const lines=q.lines.map(l=>'<div><span>'+esc(l.label)+'</span><b>'+zl(l.amount_gr)+'</b></div>');
    if(S.storage&&S.storageGr!=null)lines.push('<div><span>Przechowanie opon (płatne w warsztacie)</span><b>'+zl(S.storageGr)+'</b></div>');
    $('lines').innerHTML=lines.join('');
    $('suma').textContent=zl(q.total_gr+(S.storage?S.storageGr||0:0));
    $('czas').textContent=q.minutes;
  }catch(e){$('lines').innerHTML='<div><span>'+esc(e.message)+'</span></div>'}
}

/* TERMIN */
function nextDays(){
  const open=new Set(S.cfg.hours.map(h=>h.dow));const out=[];const d=new Date();
  for(let i=0;out.length<12&&i<30;i++){const x=new Date(d.getFullYear(),d.getMonth(),d.getDate()+i);if(open.has(x.getDay()))out.push(ymd(x))}
  return out;
}
async function renderTerm(){
  if(!S.quote){show('price');return}
  $('tSum').innerHTML=esc(S.quote.lines[0].label)+(S.storage?'<br><span class="tiny">+ przechowanie</span>':'')+'<br><span class="tiny">ok. '+S.quote.minutes+' min</span>';
  $('tCena').textContent=zl(S.quote.total_gr+(S.storage?S.storageGr||0:0));
  S.days=nextDays();if(!S.days.includes(S.date))S.date=S.days[0];
  $('days').innerHTML=S.days.map(d=>{const x=parse(d);return '<button data-d="'+d+'" class="'+(d===S.date?'on':'')+'">'+DN[x.getDay()]+'<b>'+x.getDate()+'</b></button>'}).join('');
  $('days').querySelectorAll('[data-d]').forEach(b=>b.onclick=()=>{S.date=b.dataset.d;S.time=null;renderTerm()});
  $('slotHead').textContent='WOLNE GODZINY · '+dLong(S.date).toUpperCase();
  $('slots').innerHTML='<span class="tiny">Sprawdzam wolne godziny…</span>';$('noSlots').style.display='none';
  updBook();
  try{
    const r=await api('POST','/availability',{date:S.date,quote:qInput()});
    const free=r.times.filter(t=>t.free>0);
    $('slots').innerHTML=free.map(t=>'<button type="button" data-t="'+t.time+'" class="'+(t.time===S.time?'on':'')+'">'+t.time+'</button>').join('');
    $('noSlots').style.display=free.length?'none':'block';
    $('slots').querySelectorAll('[data-t]').forEach(b=>b.onclick=()=>{S.time=b.dataset.t;$('slots').querySelectorAll('button').forEach(x=>x.classList.toggle('on',x===b));updBook()});
  }catch(e){$('slots').innerHTML='<span class="err">'+esc(e.message)+'</span>'}
}
function updBook(){const b=$('book');b.disabled=!S.time;b.textContent=S.time?'Rezerwuję '+DN[parse(S.date).getDay()].toLowerCase()+' '+S.time:'Wybierz godzinę'}
$('form').onsubmit=async e=>{
  e.preventDefault();$('fErr').textContent='';
  if(!S.time)return;
  if(!$('fOk').checked){$('fErr').textContent='Zaznacz zgodę na regulamin i przetwarzanie danych.';return}
  const b=$('book');b.disabled=true;b.textContent='Rezerwuję…';
  try{
    const r=await api('POST','/bookings',{date:S.date,time:S.time,quote:qInput(),customer:{name:$('fImie').value,phone:$('fTel').value,plate:$('fRej').value,email:$('fMail').value,acceptTerms:true,marketingConsent:$('fMkt').checked,notes:S.storage?'Klient chce zostawić opony na przechowanie':'',source:'aplikacja'}});
    const toks=myTokens();toks.push(r.manageToken);saveTokens(toks);
    const v=await api('GET','/manage/'+encodeURIComponent(r.manageToken));
    openBooking(r.manageToken,v,true);
  }catch(err){$('fErr').textContent=err.message;updBook();if(err.code==='SLOT_TAKEN'){S.time=null;renderTerm()}}
};

/* POTWIERDZENIE / MOJA WIZYTA */
function openBooking(token,b,fresh){
  S.token=token;S.cur=b;
  $('okStatus').textContent=ST[b.status]||'REZERWACJA';
  $('okTime').textContent=b.time;$('okDate').textContent=dLong(b.date);
  $('okKv').innerHTML='<div><span>Numer</span><b>'+esc(b.number)+'</b></div>'+b.lines.map(l=>'<div><span>'+esc(l.label)+'</span><b>'+zl(l.amount_gr)+'</b></div>').join('')+(fresh&&S.storage&&S.storageGr?'<div><span>Przechowanie opon (płatne w warsztacie)</span><b>'+zl(S.storageGr)+'</b></div>':'')+'<div><span>Razem za wizytę</span><b class="num" style="color:var(--or)">'+zl(b.total_gr)+'</b></div><div><span>Warsztat</span><b style="text-align:right">'+esc(b.workshop.name)+'<br><span class="tiny">'+esc(b.workshop.address)+'</span></b></div>';
  const link=location.origin+'/#w='+encodeURIComponent(token);
  $('okLink').innerHTML=(fresh?'<b style="color:var(--ink)">Gotowe! Zapisz ten link</b> – pod nim zobaczysz lub odwołasz wizytę:<br>':'Link do tej wizyty:<br>')+'<a href="'+esc(link)+'" style="color:var(--or);word-break:break-all">'+esc(link)+'</a>';
  $('callBtn').href='tel:'+String(b.workshop.phone).replace(/\s/g,'');$('callBtn').textContent='Zadzwoń';
  const cb=$('cancelBtn');cb.style.display=b.canChange?'':'none';cb.textContent='Odwołaj wizytę';delete cb.dataset.sure;
  document.querySelectorAll('.scr').forEach(s=>s.classList.toggle('on',s.id==='s-ok'));window.scrollTo(0,0);
}
$('cancelBtn').onclick=async()=>{
  const cb=$('cancelBtn');
  if(!cb.dataset.sure){cb.dataset.sure=1;cb.textContent='Na pewno odwołać?';return}
  try{const b=await api('POST','/manage/'+encodeURIComponent(S.token)+'/cancel',{});toast('Wizyta odwołana. Termin wrócił do kalendarza.');openBooking(S.token,b)}catch(e){toast(e.message)}
};

/* INTRO */
(function(){
  const box=$('intro'),v=$('introV'),brand=$('brand');
  if(/^#w=/.test(location.hash)){box.remove();return}
  document.documentElement.style.overflow='hidden';
  let shown=false;
  const reveal=()=>{if(shown)return;shown=true;box.classList.add('show')};
  if(matchMedia('(prefers-reduced-motion: reduce)').matches){v.removeAttribute('autoplay');v.pause();v.poster='intro-end.jpg';reveal()}
  else{
    v.addEventListener('timeupdate',()=>{if(v.currentTime>=4.3)reveal()});
    v.addEventListener('ended',reveal);
    const p=v.play();p&&p.catch(()=>{v.poster='intro-end.jpg';reveal()});
    setTimeout(reveal,7500);
  }
  brand.onclick=()=>{
    if(!shown)return;
    box.classList.add('go');setTimeout(()=>box.classList.add('out'),250);
    setTimeout(()=>{box.remove();document.documentElement.style.overflow=''},1000);
  };
})();

/* START APLIKACJI */
(async function init(){
  try{
    S.cfg=await api('GET','/config');
    if(!S.cfg.rimSizes.includes(S.r))S.r=S.cfg.rimSizes[Math.floor(S.cfg.rimSizes.length/2)];
    api('POST','/quote',{service:'storage',vehicle:'car'}).then(q=>{S.storageGr=q.total_gr;if($('s-price').classList.contains('on'))renderPrice()}).catch(()=>{});
  }catch(e){toast('Nie udało się połączyć z warsztatem. Odśwież stronę.')}
  if(!(await fromHash()))renderStart();
})();
async function fromHash(){
  const m=/^#w=([\w-]+)/.exec(location.hash);if(!m)return false;
  document.getElementById('intro')?.remove();document.documentElement.style.overflow='';
  try{openBooking(m[1],await api('GET','/manage/'+m[1]));const t=myTokens();if(!t.includes(m[1])){t.push(m[1]);saveTokens(t)}}catch(e){toast(e.message);show('start')}
  return true;
}
addEventListener('hashchange',fromHash);
/* DYM SPOD KOŁA – animacja na ekranie startowym */
(function(){
  const cv=$('smoke'),img=$('heroImg'),hero=$('hero');
  if(!cv||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
  const ctx=cv.getContext('2d');
  let W=0,H=0,dpr=1,parts=[],last=0,acc=0,burst=0;
  // miękkie kłęby dymu (szare i czerwone od świateł), rysowane raz
  function puff(r,g,b){
    const c=document.createElement('canvas');c.width=c.height=128;const x=c.getContext('2d');
    for(let i=0;i<11;i++){
      const px=30+Math.random()*68,py=34+Math.random()*60,pr=10+Math.random()*30;
      const gr=x.createRadialGradient(px,py,0,px,py,pr);
      gr.addColorStop(0,`rgba(${r},${g},${b},.45)`);gr.addColorStop(1,`rgba(${r},${g},${b},0)`);
      x.fillStyle=gr;x.beginPath();x.arc(px,py,pr,0,7);x.fill();
    }
    return c;
  }
  const SPR=[puff(205,205,210),puff(170,170,178),puff(225,225,230),puff(230,40,40),puff(200,30,35)];
  function fit(){
    // płótno dokładnie na zdjęciu, żeby dym wychodził spod opony
    dpr=Math.min(2,devicePixelRatio||1);
    W=img.offsetWidth;H=img.offsetHeight;
    cv.style.left=img.offsetLeft+'px';cv.style.top=img.offsetTop+'px';cv.style.width=W+'px';cv.style.height=H+'px';
    cv.width=Math.round(W*dpr);cv.height=Math.round(H*dpr);
  }
  function spawn(){
    const k=H/846; // skala względem zdjęcia
    const red=Math.random()<.32;
    parts.push({
      x:W*(.64+Math.random()*.13), y:H*(.80+Math.random()*.07),
      vx:-(60+Math.random()*170)*k*(1+burst), vy:-(4+Math.random()*30)*k,
      r:(12+Math.random()*20)*k, g:(60+Math.random()*110)*k,
      a:0, peak:red?.26:.13+Math.random()*.12, t:0, life:2.2+Math.random()*2.2,
      rot:Math.random()*6.28, vr:(Math.random()-.5)*.8, s:red?SPR[3+(Math.random()*2|0)]:SPR[Math.random()*3|0]
    });
  }
  function frame(now){
    requestAnimationFrame(frame);
    if(document.hidden||!hero.offsetParent){last=now;return}
    const dt=Math.min(.05,(now-last)/1000||0);last=now;
    if(!W||img.offsetWidth!==W)fit();
    const going=hero.classList.contains('go');
    burst=going?Math.min(2.5,burst+dt*4):Math.max(0,burst-dt*2);
    acc+=dt*(going?0:52)*(1+burst*1.5)+(going&&burst<2.4?dt*90:0);
    while(acc>=1&&parts.length<220){spawn();acc--}
    ctx.setTransform(dpr,0,0,dpr,0,0);ctx.clearRect(0,0,W,H);
    ctx.globalCompositeOperation='screen';
    parts=parts.filter(p=>{
      p.t+=dt;if(p.t>p.life)return false;
      const f=p.t/p.life;
      p.x+=p.vx*dt;p.y+=p.vy*dt;p.vx*=1-.35*dt;p.vy-=6*dt*(H/846);p.rot+=p.vr*dt;
      const rad=p.r+p.g*f;
      ctx.globalAlpha=p.peak*(f<.15?f/.15:1-(f-.15)/.85);
      ctx.save();ctx.translate(p.x,p.y);ctx.rotate(p.rot);ctx.drawImage(p.s,-rad,-rad*.7,rad*2,rad*1.4);ctx.restore();
      return true;
    });
    ctx.globalAlpha=1;
  }
  addEventListener('resize',()=>{W=0});
  img.complete?fit():img.addEventListener('load',fit);
  requestAnimationFrame(t=>{last=t;frame(t)});
})();
})();
