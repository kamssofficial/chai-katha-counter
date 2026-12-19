const CACHE = 'chaiapp-v899-1';

// Safari refuses a navigation whose response came back through a redirect
// ("Response served by service worker has redirections"). Pages answers
// /index.html with a 308 to /, so anything fetched by that name is redirected.
// Anything we store or return to the page is rebuilt as a plain response first.
async function ckPlain(res){
  if(!res || !res.redirected) return res;
  try{
    const body = await res.blob();
    const h = new Headers(res.headers);
    h.delete('content-encoding');
    h.delete('content-length');
    return new Response(body, {status: res.status, statusText: res.statusText, headers: h});
  }catch(e){
    return new Response(await res.text(), {status: res.status, statusText: res.statusText, headers: res.headers});
  }
}

// Shown only when the network itself fails. Never a cache entry, never a
// response that went through a redirect.
const OFFLINE = '<!doctype html><html lang="en"><head><meta charset="utf-8">'
 + '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">'
 + '<title>Chai Katha - offline</title><style>'
 + 'html,body{margin:0;height:100%;background:#171717;color:#f5f5f4;'
 + 'font:16px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,sans-serif;'
 + 'display:flex;align-items:center;justify-content:center;text-align:center}'
 + 'div{padding:28px;max-width:22rem}h1{font-size:19px;margin:0 0 8px}'
 + 'p{margin:0;color:#a8a29e;font-size:14px}button{margin-top:20px;padding:12px 22px;'
 + 'border:0;border-radius:12px;background:#f5f5f4;color:#171717;font-size:15px;font-weight:700}'
 + '</style></head><body><div><h1>No connection</h1>'
 + '<p>Chai Katha could not reach the kitchen. Check the Wi-Fi or data, then try again.</p>'
 + '<button onclick="location.reload()">Try again</button></div></body></html>';

/* 882: the exact shell the page loads, stamped at build time. Parsing index.html at install was
   the failure point - when that fetch timed out, only the images landed and a cold start had no
   CSS and no JS at all. */
const SHELL = /*CK_SHELL*/["./app.css?v=899", "./fonts.css?v=790", "./qr.js?v=741", "./app.js?v=899", "./supabase.min.js"]/*CK_SHELL_END*/;

const ASSETS = [
  './manifest.webmanifest',
  './icon.png',
  './chai-logo-145.png',
  './chai-mark-256.png',
  './icon-mono.png',
  './logo-letter-white.png',
  './logo-letter-dark.png',
  './menu-bhel-puri.webp',
  './menu-chicken-burger.webp',
  './menu-dahi-puri.webp',
  './menu-dynamite-momos.webp',
  './menu-green-apple.webp',
  './menu-kadak-chai.webp',
  './menu-pacha-manga.webp',
  './menu-pani-puri.webp',
  './menu-dahi-papadi-chaat.webp',
  './menu-papaya.webp',
  './menu-peri-peri-momos.webp',
  './menu-pineapple-mint.webp',
  './menu-watermelon.webp',
  'https://fonts.googleapis.com/css2?family=Fraunces:opsz,wght@9..144,600;9..144,800&family=Inter:wght@400;500;600;700&display=swap',
  './supabase.min.js',
  './index.html'
];


/* 885: a launch that closes early can leave the precache half-finished. Whatever is missing gets
   fetched on the next start, and on the next navigation, instead of waiting for a new build. */
let ckTopUpAt=0;
async function ckTopUp(force){
  try{
    const now=Date.now();
    if(!force && now-ckTopUpAt<30000) return;
    ckTopUpAt=now;
    const c=await caches.open(CACHE);
    for(const u of SHELL){
      const hit=await c.match(u);
      if(hit) continue;
      try{
        const r=await ckPlain(await fetch(u,{cache:'no-store',redirect:'follow',signal:AbortSignal.timeout(8000)}));
        if(r&&r.ok) await c.put(u,r);
      }catch(_){}
    }
  }catch(_){}
}
self.addEventListener('install', e => {
  e.waitUntil((async()=>{
    const c=await caches.open(CACHE);
    /* 840: the shell itself (index.html) references app.js, app.css, fonts.css, qr.js and the
       fonts with their build query strings. Precache exactly what the page asks for, read from the
       page, so a cold start straight after install has everything and not just the images. */
    let shellText='';
    try{
      const r=await ckPlain(await fetch('./index.html',{cache:'no-store',redirect:'follow',signal:AbortSignal.timeout(8000)}));
      if(r&&r.ok){shellText=await r.clone().text();await c.put('./index.html',r);}
    }catch(_){}
    try{
      const r2=await ckPlain(await fetch('./',{cache:'no-store',redirect:'follow',signal:AbortSignal.timeout(8000)}));
      if(r2&&r2.ok&&!shellText){shellText=await r2.clone().text();}
    }catch(_){}
    const shellUrls=new Set();
    try{
      const re=/(?:href|src)="([^"]+)"/g;let m;
      while((m=re.exec(shellText))){
        const u=m[1];
        if(!u||/^https?:|^data:|^#|^mailto:/.test(u))continue;
        shellUrls.add(u.startsWith('./')||u.startsWith('/')?u:'./'+u);
      }
    }catch(_){}
    const all=[...new Set([...SHELL,...ASSETS,...shellUrls])];
    await Promise.allSettled(all.map(async a=>{
      try{
        const prior=await caches.match(a);if(prior){await c.put(a,prior);return;}
        const r=await ckPlain(await fetch(a,{signal:AbortSignal.timeout(6000),redirect:'follow'}));
        if(r&&r.ok)await c.put(a,r);
      }catch(_){}
    }));
    await self.skipWaiting();
    try{ await self.clients.claim(); }catch(_){}
  })());
});

self.addEventListener('activate', e => {
  /* 871: take the new build live immediately instead of waiting for every tab to close */
  e.waitUntil((async()=>{
    try{ await self.clients.claim(); }catch(e){}
    try{ await ckTopUp(true); }catch(_){}
    /* 884: never delete the previous build's cache until this one holds the whole shell. A build
       change between an online load and a cold start used to leave a device with nothing to serve. */
    let complete=true;
    try{
      const mine=await caches.open(CACHE);
      for(const u of SHELL){ const hit=await mine.match(u); if(!hit){complete=false;break} }
    }catch(_){complete=false}
    if(complete){
      const ks = await caches.keys();
      await Promise.all(ks.filter(k => k.startsWith('chaiapp-') && k !== CACHE).map(k => caches.delete(k)));
    }
    try{
      const c=await caches.open(CACHE);
      for(const req of await c.keys()){
        const r=await c.match(req);
        if(r&&r.redirected){await c.delete(req);}
      }
    }catch(_){}
    await self.clients.claim();
  })());
});

// Navigations are network only. A cached page is never served for a navigation,
// so an old copy - including one that went through a redirect - cannot come back.
async function handleNavigation(req){
  const log={requestUrl:req.url,status:0,redirected:null,finalUrl:null,path:'',at:Date.now()};
  let res=null;
  try{
    res=await fetch(req,{cache:'no-store',redirect:'follow'});
  }catch(err){
    log.path='network-error';log.error=String(err&&err.message||err);
  }
  if(res){
    log.status=res.status;log.redirected=res.redirected;log.finalUrl=res.url;
    if(res.status===200 && !res.redirected && res.url===req.url){
      log.path='passthrough';
      self.__ckNavLog=log;
      try{const c=await caches.open(CACHE);await c.put('./index.html',res.clone());}catch(_){}
      return res;
    }
    if(res.ok){
      try{
        const plain=await ckPlain(res);
        try{const c=await caches.open(CACHE);await c.put('./index.html',plain.clone());}catch(_){}
        log.path='rebuilt';
        log.status=plain.status;log.redirected=plain.redirected;log.finalUrl=plain.url;
        self.__ckNavLog=log;
        return plain;
      }catch(_){ log.path='rebuild-failed'; }
    } else { log.path='http-'+res.status; }
  }
  /* 829: with no network a navigation must open the app itself. The cached shell is
     rebuilt without redirects so Safari accepts it; the offline card is the last resort. */
  try{
    const c=await caches.open(CACHE);
    let hit=await c.match('./index.html');
    if(!hit)hit=await c.match(new URL('./',self.location).href);
    if(hit){
      const plain=await ckPlain(hit);
      log.path='cached-shell';
      self.__ckNavLog=log;
      return plain;
    }
  }catch(_){}
  log.path=log.path||'offline';
  self.__ckNavLog=log;
  return new Response(OFFLINE,{status:200,statusText:'OK',
    headers:{'Content-Type':'text/html; charset=utf-8','Cache-Control':'no-store'}});
}

self.addEventListener('fetch', e => {
  try{ if(e.request.mode==='navigate') ckTopUp(false); }catch(_){}
  const u=new URL(e.request.url);
  if (e.request.method !== 'GET' || u.origin !== self.location.origin) return;
  if(u.pathname.endsWith('/version.json')){e.respondWith(fetch(e.request,{cache:'no-store'}));return;}
  if(e.request.mode==='navigate'){
    e.respondWith(handleNavigation(e.request));
    return;
  }
  // A build's asset URL carries ?v=<build>. Those must never be answered from
  // an older copy, so they are network-first (bypassing the browser cache too),
  // and only fall back to the stored copy when the network is gone.
  if(u.searchParams.has('v')){
    e.respondWith((async()=>{
      const c=await caches.open(CACHE);
      try{
        const live=await ckPlain(await fetch(e.request,{cache:'no-store',redirect:'follow'}));
        if(live&&live.ok)try{await c.put(e.request,live.clone());}catch(_){}
        return live;
      }catch(_){
        const hit=await c.match(e.request);
        if(hit)return await ckPlain(hit);
        return new Response('',{status:504,statusText:'offline'});
      }
    })());
    return;
  }
  e.respondWith((async()=>{
    const c=await caches.open(CACHE);
    const hit=await c.match(e.request);
    if(hit)return await ckPlain(hit);
    const live=await ckPlain(await fetch(e.request,{redirect:'follow'}));
    if(live&&live.ok)try{await c.put(e.request,live.clone());}catch(_){}
    return live;
  })());
});

self.addEventListener('message',e=>{
  const d=e.data||{};
  if((d.type==='CK_CACHE_VERSION'||d.type==='CK_NAV_LOG')&&e.ports[0]){
    e.ports[0].postMessage({cache:CACHE, nav:self.__ckNavLog||null});
  }
});
