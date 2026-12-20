/* APEX – porównywarka warsztatów. Wszystkie ceny i terminy liczą serwery warsztatów. */
(function(){
'use strict';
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
const dShort=s=>{const t=ymd(new Date()),tm=ymd(new Date(Date.now()+864e5));return s===t?'dziś':s===tm?'jutro':DN[parse(s).getDay()].toLowerCase()+' '+parse(s).getDate()+'.'+pad(parse(s).getMonth()+1)};
const VEH=[['car','Osobowy'],['suv','SUV'],['van','Dostawczy'],['ev','Elektryczny']];
const SIZES=[13,14,15,16,17,18,19,20,21,22];
// Środki miast do wyboru bez GPS (współrzędne publiczne)
const CITY={'Jastrzębie-Zdrój':[49.9566,18.5845],'Rybnik':[50.0971,18.5418],'Żory':[50.0449,18.7003],'Wodzisław Śląski':[50.0036,18.4614],'Pszczyna':[49.979,18.954],'Racibórz':[50.0919,18.2193],'Katowice':[50.2649,19.0238],'Gliwice':[50.2945,18.6714],'Bielsko-Biała':[49.8224,19.0584]};

async function api(method,path,body){
  const r=await fetch('/api'+path,{method,headers:body?{'content-type':'application/json'}:{},body:body?JSON.stringify(body):undefined});
  let j={};try{j=await r.json()}catch(e){}
  if(!r.ok){const e=new Error(j.message||'Coś poszło nie tak. Spróbuj ponownie.');e.code=j.error;throw e}
  return j;
}
let tt;function toast(m){$('toastT').textContent=m;$('toast').classList.add('on');clearTimeout(tt);tt=setTimeout(()=>$('toast').classList.remove('on'),4200)}
function show(id){document.querySelectorAll('.scr').forEach(s=>s.classList.toggle('on',s.id==='s-'+id));window.scrollTo(0,0);if(id==='res')setTimeout(()=>S.map&&S.map.invalidateSize(),50)}
document.addEventListener('click',e=>{const g=e.target.closest('[data-go]');if(g)show(g.dataset.go)});

const S={pos:null,posLabel:'',service:'tire_change',vehicle:'car',rim:'steel',r:16,rf:false,sort:'km',res:null,ws:null,date:null,time:null,map:null};
const qIn=()=>({service:S.service,vehicle:S.vehicle,rim:S.rim,rimSize:S.r,wheels:4,options:S.rf?['runflat']:[]});

/* SZUKANIE */
function setSeg(id,v){$(id).querySelectorAll('button').forEach(b=>b.classList.toggle('on',b.dataset.v===v))}
function renderFind(){
  setSeg('mSvc',S.service);setSeg('mRim',S.rim);
  $('mVeh').innerHTML=VEH.map(v=>'<button data-v="'+v[0]+'" class="'+(v[0]===S.vehicle?'on':'')+'">'+v[1]+'</button>').join('');
  $('mSize').textContent='R'+S.r;$('mRf').setAttribute('aria-pressed',S.rf);
  $('mRf').disabled=S.service!=='tire_change';$('mRf').style.opacity=S.service==='tire_change'?1:.35;
  $('cities').innerHTML=Object.keys(CITY).map(c=>'<button data-c="'+esc(c)+'" class="'+(S.posLabel===c?'on':'')+'">'+esc(c)+'</button>').join('');
  $('goSearch').disabled=!S.pos;
  $('locInfo').textContent=S.pos?('Szukam w pobliżu: '+S.posLabel):'Wybierz miasto albo użyj lokalizacji telefonu.';
}
$('mSvc').onclick=e=>{const b=e.target.closest('button');if(b){S.service=b.dataset.v;if(S.service!=='tire_change')S.rf=false;renderFind()}};
$('mRim').onclick=e=>{const b=e.target.closest('button');if(b){S.rim=b.dataset.v;renderFind()}};
$('mVeh').onclick=e=>{const b=e.target.closest('button');if(b){S.vehicle=b.dataset.v;renderFind()}};
$('cities').onclick=e=>{const b=e.target.closest('button');if(b){S.pos=CITY[b.dataset.c];S.posLabel=b.dataset.c;renderFind()}};
$('mMinus').onclick=()=>{S.r=SIZES[Math.max(0,SIZES.indexOf(S.r)-1)];renderFind()};
$('mPlus').onclick=()=>{S.r=SIZES[Math.min(SIZES.length-1,SIZES.indexOf(S.r)+1)];renderFind()};
$('mRf').onclick=()=>{if(S.service==='tire_change'){S.rf=!S.rf;renderFind()}};
$('useGps').onclick=()=>{
  if(!navigator.geolocation){toast('Ten telefon nie udostępnia lokalizacji. Wybierz miasto.');return}
  $('locInfo').textContent='Sprawdzam lokalizację…';
  navigator.geolocation.getCurrentPosition(p=>{S.pos=[p.coords.latitude,p.coords.longitude];S.posLabel='Twoja lokalizacja';renderFind();search()},
    ()=>{toast('Nie udało się pobrać lokalizacji. Wybierz miasto z listy.');renderFind()},{enableHighAccuracy:false,timeout:10000,maximumAge:300000});
};
$('goSearch').onclick=search;

async function search(){
  if(!S.pos)return;
  const b=$('goSearch');b.disabled=true;b.textContent='Szukam…';
  try{
    S.res=await api('POST','/market/search',{lat:S.pos[0],lng:S.pos[1],quote:qIn()});
    show('res');renderRes();
  }catch(e){toast(e.message)}
  b.textContent='Pokaż warsztaty';b.disabled=!S.pos;
}

/* WYNIKI */
$('mSort').onclick=e=>{const b=e.target.closest('button');if(b){S.sort=b.dataset.v;renderRes()}};
const firstKey=f=>f?f.date+' '+pad(f.time.split(':')[0])+':'+f.time.split(':')[1]:'9999';
function renderRes(){
  setSeg('mSort',S.sort);
  const list=S.res.results.filter(r=>r.price);
  const cmp={km:(a,b)=>a.km-b.km,price:(a,b)=>a.price.total_gr-b.price.total_gr||a.km-b.km,time:(a,b)=>firstKey(a.first).localeCompare(firstKey(b.first))||a.km-b.km}[S.sort];
  list.sort(cmp);
  $('resInfo').textContent=list.length+' w promieniu '+S.res.radiusKm+' km · '+S.posLabel;
  const cheapest=Math.min(...list.map(r=>r.price.total_gr)),fastest=list.map(r=>firstKey(r.first)).sort()[0];
  $('resList').innerHTML=list.length?list.map(r=>'<button class="card rescard" data-ws="'+esc(r.slug)+'"><div class="top"><div><div style="font-weight:700;font-size:17px">'+esc(r.name)+'</div><div class="tiny">'+esc(r.city)+' · '+String(r.km).replace('.',',')+' km</div></div><div class="pr">'+zl(r.price.total_gr)+'</div></div>'+
    '<div class="row" style="flex-wrap:wrap;gap:6px">'+(r.first?'<span class="pill'+(firstKey(r.first)===fastest?' best':'')+'">Wolne: '+esc(dShort(r.first.date))+', '+esc(r.first.time)+'</span>':'<span class="pill">Brak wolnych terminów w 14 dni</span>')+(r.price.total_gr===cheapest&&list.length>1?'<span class="pill best">Najtaniej</span>':'')+'<span class="pill">ok. '+r.price.minutes+' min</span></div></button>').join('')
    :'<div class="card tiny">W tej okolicy nie ma jeszcze warsztatów w APEX. Wybierz inne miasto.</div>';
  $('resList').querySelectorAll('[data-ws]').forEach(b=>b.onclick=()=>openWs(b.dataset.ws));
  drawMap(list);
}
function drawMap(list){
  const el=$('map');
  if(!window.L){el.style.display='none';return}
  if(!S.map){S.map=L.map(el,{zoomControl:false,attributionControl:true});L.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png',{maxZoom:18,attribution:'© OpenStreetMap'}).addTo(S.map);S.layer=L.layerGroup().addTo(S.map)}
  S.layer.clearLayers();
  const pts=[S.pos];
  L.circleMarker(S.pos,{radius:7,color:'#fff',weight:3,fillColor:'#3B82F6',fillOpacity:1}).addTo(S.layer);
  list.forEach(r=>{pts.push([r.lat,r.lng]);
    L.marker([r.lat,r.lng],{icon:L.divIcon({className:'',html:'<div class="dot" style="background:'+(r.accent||'#FF5B1F')+'"></div>',iconSize:[16,16]})}).addTo(S.layer)
     .bindPopup('<b>'+esc(r.name)+'</b><br>'+zl(r.price.total_gr)).on('click',()=>{})});
  S.map.fitBounds(L.latLngBounds(pts).pad(.2));
  setTimeout(()=>S.map.invalidateSize(),60);
}

/* WARSZTAT I REZERWACJA */
function openWs(slug){
  const r=S.res.results.find(x=>x.slug===slug);if(!r)return;
  S.ws=r;S.date=r.first?.date||null;S.time=null;
  $('wsCity').textContent=(r.city+' · '+String(r.km).replace('.',',')+' km').toUpperCase();
  $('wsName').textContent=r.name;$('wsAbout').textContent=r.about||'';
  const H=['Nd','Pn','Wt','Śr','Cz','Pt','Sb'];
  $('wsInfo').innerHTML='<div><span>Adres</span><b style="text-align:right">'+esc(r.address)+'</b></div><div><span>Telefon</span><a href="tel:'+esc(r.phone.replace(/\s/g,''))+'" style="color:var(--or);font-weight:600">'+esc(r.phone)+'</a></div><div style="flex-direction:column;align-items:flex-start;gap:4px;padding-top:6px"><span>Godziny</span><b style="font-size:13px;line-height:1.6">'+[1,2,3,4,5,6,0].map(d=>{const h=r.hours.find(x=>x.dow===d);return H[d]+' '+(h?h.open+'–'+h.close:'zamknięte')}).join(' · ')+'</b></div>';
  $('tSum').innerHTML=esc(r.price.lines[0].label)+'<br><span class="tiny">ok. '+r.price.minutes+' min</span>';
  $('tCena').textContent=zl(r.price.total_gr);
  $('fOkTxt').textContent='Akceptuję regulamin i zgadzam się na przetwarzanie moich danych przez '+r.name+' w celu obsługi wizyty.';
  show('ws');renderDays();
}
function nextDays(){const open=new Set(S.ws.hours.map(h=>h.dow));const out=[];const d=new Date();for(let i=0;out.length<12&&i<30;i++){const x=new Date(d.getFullYear(),d.getMonth(),d.getDate()+i);if(open.has(x.getDay()))out.push(ymd(x))}return out}
async function renderDays(){
  const days=nextDays();if(!days.includes(S.date))S.date=days[0];
  $('days').innerHTML=days.map(d=>{const x=parse(d);return '<button data-d="'+d+'" class="'+(d===S.date?'on':'')+'">'+DN[x.getDay()]+'<b>'+x.getDate()+'</b></button>'}).join('');
  $('days').querySelectorAll('[data-d]').forEach(b=>b.onclick=()=>{S.date=b.dataset.d;S.time=null;renderDays()});
  $('slotHead').textContent='WOLNE GODZINY · '+dLong(S.date).toUpperCase();
  $('slots').innerHTML='<span class="tiny">Sprawdzam…</span>';$('noSlots').style.display='none';updBook();
  try{
    const r=await api('POST','/public/'+S.ws.slug+'/availability',{date:S.date,quote:qIn()});
    const free=r.times.filter(t=>t.free>0);
    $('slots').innerHTML=free.map(t=>'<button type="button" data-t="'+t.time+'">'+t.time+'</button>').join('');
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
    const slug=S.ws.slug;
    const r=await api('POST','/public/'+slug+'/bookings',{date:S.date,time:S.time,quote:qIn(),customer:{name:$('fImie').value,phone:$('fTel').value,plate:$('fRej').value,email:$('fMail').value,acceptTerms:true,source:'porownywarka'}});
    try{const k='apex_my_'+slug;const t=JSON.parse(localStorage.getItem(k)||'[]');t.push(r.manageToken);localStorage.setItem(k,JSON.stringify(t.slice(-10)))}catch(_){}
    $('okTime').textContent=r.time;$('okDate').textContent=dLong(r.date);
    $('okKv').innerHTML='<div><span>Warsztat</span><b style="text-align:right">'+esc(S.ws.name)+'<br><span class="tiny">'+esc(S.ws.address)+'</span></b></div><div><span>Numer</span><b>'+esc(r.number)+'</b></div>'+r.lines.map(l=>'<div><span>'+esc(l.label)+'</span><b>'+zl(l.amount_gr)+'</b></div>').join('')+'<div><span>Razem</span><b class="num" style="color:var(--or)">'+zl(r.total_gr)+'</b></div>';
    const link=location.origin+'/w/'+slug+'/#w='+encodeURIComponent(r.manageToken);
    $('okLink').innerHTML='<b style="color:var(--ink)">Gotowe! Zapisz ten link</b> – pod nim zobaczysz lub odwołasz wizytę:<br><a href="'+esc(link)+'" style="color:var(--or);word-break:break-all;text-transform:none">'+esc(link)+'</a>';
    $('callBtn').href='tel:'+S.ws.phone.replace(/\s/g,'');
    show('ok2');
  }catch(err){$('fErr').textContent=err.message;if(err.code==='SLOT_TAKEN'){S.time=null;renderDays()}else updBook()}
};

/* INTRO (jak na stronach warsztatów) */
(function(){
  const box=$('intro'),v=$('introV'),brand=$('brand');
  document.documentElement.style.overflow='hidden';
  let shown=false;
  const reveal=()=>{if(shown)return;shown=true;box.classList.remove('tap');box.classList.add('show')};
  v.muted=true;v.defaultMuted=true;v.playsInline=true;
  v.addEventListener('timeupdate',()=>{if(v.currentTime>=4.3)reveal()});
  v.addEventListener('ended',reveal);
  const start=()=>{const p=v.play();if(p&&p.catch)p.catch(()=>box.classList.add('tap'))};
  start();
  box.addEventListener('pointerdown',()=>{if(!shown&&v.paused){box.classList.remove('tap');start()}});
  setTimeout(()=>{if(v.paused&&!shown&&v.readyState>=2)box.classList.add('tap')},2500);
  setTimeout(reveal,15000);
  brand.onclick=()=>{if(!shown)return;box.classList.add('go');setTimeout(()=>box.classList.add('out'),250);setTimeout(()=>{box.remove();document.documentElement.style.overflow=''},1000)};
})();
renderFind();
})();
