/* 离线缓存：让「添加到主屏幕」之后断网也能打开。
   数据本身在 IndexedDB，与本缓存无关；这里只缓存界面外壳。
   改动界面后把 CACHE 版本号 +1，手机下次联网打开时会自动换新。 */
const CACHE = 'jizhang-v214';
/* 版本号同时用于给 localdb.js 加查询串：HTML 里的引用一变，
   旧 Service Worker 的缓存必然 miss，从而强制回源拿新代码。
   必须与 build_mobile.py::sw_ver() 提取的纯数字一致（?v=29），
   否则预缓存的是一个页面永远不会请求的无效 key。 */
const VER = CACHE.replace('jizhang-v', '');
/* 跨版本共用的静态资源缓存：文件名带内容哈希（app.*.js）或长期不变
   （图表库、图标、manifest），换代时不该重下。
   以前它们被放在版本缓存里，activate 一清就得重新下载 330KB，
   首屏还要等阻塞脚本下载完才出内容，表现为「打开变慢 / 一直加载」。 */
const STATIC = 'jizhang-assets-v1';

/* 导航请求的缓存键固定成 scope 根：不管页面被带上什么查询串打开，
   都命中同一份外壳，不会每次换 URL 就多存一份。 */
const NAV_KEY = './';

/* 跟着外壳一起预缓存的静态资源：体积大或每次都要用。 */
const STATIC_ASSETS = [
  './lib/chart.umd.min.js',
  './lib/inter-num.woff2',
  './avatar-180.jpg',
  './avatar-512.jpg',
  './manifest.webmanifest'
];

/* 这些文件名不带内容哈希：换了图标或 manifest，URL 却没变，
   必须每次换代强制重取，否则主屏幕会一直显示旧图标。 */
const FRESH_ASSETS = ['avatar-180.jpg', 'avatar-512.jpg', 'manifest.webmanifest'];

function abs(p){ return new URL(p, self.registration.scope).href; }

/* 页面里引用的内容哈希脚本（app.<hash>.js）：名字变了才需要重新下载。 */
function appScriptOf(html){
  var m = /src="(app\.[A-Za-z0-9]+\.js)"/.exec(html || '');
  return m ? m[1] : '';
}

/* 旧版本缓存里还有的资源先搬过来：升级到本版时不必重新下载图表库那 200KB。 */
function pickFromOld(url){
  return caches.keys().then(function (keys) {
    return Promise.all(keys.filter(function (k) {
      return /^jizhang-v\d+$/.test(k);
    }).map(function (k) {
      return caches.open(k).then(function (c) { return c.match(url); })
        .then(function (r) { return r || null; })
        .catch(function () { return null; });
    }));
  }).then(function (list) {
    for (var i = 0; i < list.length; i++) if (list[i]) return list[i];
    return null;
  }).catch(function () { return null; });
}

/* 取资源时强制绕过 HTTP 缓存：GitHub Pages 给所有文件 max-age=600，
   而 install 里的 c.add() 默认走 HTTP 缓存，会把「旧的外壳」写进新版本缓存，
   结果就是新 SW 装好了、刷新回来页面还是上一版。 */
function fetchFresh(url){
  return fetch(url, {cache:'no-store'});
}
/* 把新外壳写进版本缓存，并确认拿到的确实是这一版：
   CDN 有时仍返回上一版，这时换成带时间戳的地址再要一次。 */
async function fetchShell(){
  for (var suffix of ['', '?shell=' + Date.now()]){
    var res = await fetchFresh(abs('./') + suffix);
    if (!res.ok) continue;
    var html = await res.text();
    var version = /app-version"\s+content="(\d+)"/.exec(html);
    var db = /href="localdb\.js\?v=(\d+)" data-sha256="([a-f0-9]{64})"/.exec(html);
    if (version && version[1] === VER && db && db[1] === VER && appScriptOf(html)){
      return {html:html, dbHash:db[2], app:appScriptOf(html)};
    }
  }
  throw Error('新版首页尚未就绪');
}

async function checkedScript(response, hash){
  if (!response || !response.ok) return false;
  // Git 检出的 CRLF 与部署的 LF 对应同一份源码。
  var content = (await response.clone().text()).replace(/\r\n/g, '\n');
  var digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(content));
  var hex = Array.from(new Uint8Array(digest), function(b){ return b.toString(16).padStart(2, '0'); }).join('');
  return hex.startsWith(hash);
}

async function installVersion(){
  var shell = await fetchShell();
  var appUrl = abs('./' + shell.app), dbUrl = abs('./localdb.js?v=' + VER);
  var [cache, shared] = await Promise.all([caches.open(CACHE), caches.open(STATIC)]);
  var [dbRes, appRes] = await Promise.all([fetchFresh(dbUrl), shared.match(appUrl)]);
  var appHash = shell.app.split('.')[1];
  if (!await checkedScript(dbRes, shell.dbHash)) throw Error('新版数据层未下载完整');
  if (!await checkedScript(appRes, appHash)){
    appRes = await fetchFresh(appUrl);
    if (!await checkedScript(appRes, appHash)) throw Error('新版主脚本未下载完整');
    await shared.put(appUrl, appRes);
  }
  await cache.put(dbUrl, dbRes);
  await Promise.all(STATIC_ASSETS.map(async function(p){
    var url = abs(p), fresh = FRESH_ASSETS.includes(p.slice(2));
    try {
      var hit = await shared.match(url);
      if (!fresh && hit && hit.ok) return;
      var old = !fresh && await pickFromOld(url);
      var res = old && old.ok ? old : await fetchFresh(url);
      if (res.ok) await shared.put(url, res);
      else if (!hit || !hit.ok) throw Error('离线资源下载失败');
    } catch(e){
      /* 图表参与首屏渲染。缺图表库时继续使用上一版，字体和图标允许联网后补齐。 */
      if (p === './lib/chart.umd.min.js') throw e;
    }
  }));
  await cache.put(NAV_KEY, new Response(shell.html, {headers:{'Content-Type':'text/html; charset=utf-8'}}));
  await self.skipWaiting();
}

self.addEventListener('install', function(e){ e.waitUntil(installVersion()); });

self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      /* 只清本应用的旧版本缓存，跨版本的静态缓存和其它站点数据一律不碰 */
      return Promise.all(keys.map(function (k) {
        if (k === CACHE || k === STATIC) return null;
        return /^jizhang-v\d+$/.test(k) ? caches.delete(k) : null;
      }));
    }).then(function () {
      /* 静态缓存里的旧 app.*.js 留着没用（文件名带哈希，永远命中同一个），
         只保留当前外壳引用的那个，避免每发一版多占 130KB。 */
      return caches.open(CACHE).then(function (c) { return c.match(NAV_KEY); })
        .then(function (res) { return res ? res.text() : ''; })
        .then(function (html) {
          var keep = appScriptOf(html);
          if (!keep) return null; /* 没读到外壳就保守跳过清理 */
          keep = abs('./' + keep);
          /* 图标/manifest 也算一遍：换名字（png→jpg）后旧条目会一直占着几十上百 KB */
          var keepAssets = STATIC_ASSETS.map(function (p) { return abs(p); });
          return caches.open(STATIC).then(function (c) {
            return c.keys().then(function (reqs) {
              return Promise.all(reqs.map(function (r) {
                if (/\/app\.[A-Za-z0-9]+\.js$/.test(r.url) && r.url !== keep) return c.delete(r);
                if (/\/(avatar|icon)-[^/]+\.(png|jpg|jpeg|webp)$/i.test(r.url) &&
                    keepAssets.indexOf(r.url) < 0) return c.delete(r);
                return null;
              }));
            });
          });
        });
    }).then(function () { return self.clients.claim(); })
  );
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url;
  try { url = new URL(req.url); } catch (err) { return; }
  if (url.origin !== self.location.origin) return;
  /* 版本探测请求（?probe=时间戳）只用于「问服务器现在是什么版本」，
     不写缓存，否则每点一次检查更新就往静态缓存里塞一份 HTML。 */
  if (url.search.indexOf('probe=') >= 0) return;

  if (req.mode === 'navigate') {
    /* 外壳只由 install 写入版本缓存，这里不再「后台把网络结果写回」：
       否则旧版本装着的时候会把新版本 HTML 写进旧缓存，出现
       「HTML 是新的、它引用的 app.js 还没下载」的半更新，首屏会一直等脚本。
       换版完全交给 SW 生命周期：新版本 install 时外壳与 app.js 一起就位。 */
    e.respondWith(
      caches.match(NAV_KEY, {cacheName:CACHE}).then(function (hit) {
        return hit || fetch(req);
      })
    );
    return;
  }

  /* 数据层同样缓存优先：它带着 ?v=版本号，换代时版本号一变 URL 就变，
     旧条目天然命中不到，所以不存在「拿到旧代码把账算错」的风险。 */
  if (/\/localdb\.js$/.test(url.pathname)) {
    e.respondWith(
      caches.match(req).then(function (hit) {
        return hit || fetch(req);
      })
    );
    return;
  }

  /* 其余静态资源（app.js、图表库、图标）：命中就用，没命中取回来放进
     跨版本缓存，下一次换代不用重下。 */
  e.respondWith(
    caches.match(req).then(function (hit) {
      if (hit && hit.ok) return hit;
      return fetch(req).then(function (res) {
        if (res && res.status === 200 && res.type === 'basic') {
          var copy = res.clone();
          e.waitUntil(caches.open(STATIC).then(function (c) { return c.put(req, copy); }).catch(function () {}));
        }
        return res;
      });
    })
  );
});
