// Offline cache for the app shell. Bump VERSION on every deploy.
const VERSION = 'wd-plus-v3.11.0';
// Plus shares the domain with the free app: touch only our own caches (prefix wd-plus-).
const SHELL = ['./', 'index.html', 'styles.css', 'theme.js', 'config.js', 'qr.js', 'maps.js', 'fun.js', 'team.js', 'app.js', 'manifest.webmanifest', 'icon.svg', 'logo.svg', 'icon-192.png', 'apple-touch-icon.png'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(VERSION).then(c => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', e => {
  e.waitUntil(caches.keys().then(keys => Promise.all(keys.filter(k => k.startsWith('wd-plus-') && k !== VERSION).map(k => caches.delete(k)))).then(() => self.clients.claim()));
});
// Same-origin GET: network first (fresh code), cache as fallback when offline.
// Everything else (Supabase API, fonts) goes straight to the network.
self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith(
    // no-cache = always revalidate with GitHub Pages, so a new deploy shows up right away
    fetch(url.href, { cache: 'no-cache', credentials: 'same-origin' }).then(res => {
      if (res.ok) { const copy = res.clone(); caches.open(VERSION).then(c => c.put(e.request, copy)); }
      return res;
    }).catch(() => caches.match(e.request, { ignoreSearch: true }).then(r => r || caches.match('index.html')))
  );
});

// Notifications (Web Push). The text arrives encrypted with the group key; the key for each
// subscription id (sid) sits in IndexedDB, put there by the app when notifications were switched on.
const b64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((s.length + 3) % 4)), c => c.charCodeAt(0));
function pushKey(sid) {
  return new Promise(ok => {
    const r = indexedDB.open('whodrives-plus-push', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('subs');
    r.onerror = () => ok(null);
    r.onsuccess = () => {
      const db = r.result, q = db.transaction('subs').objectStore('subs').get(sid);
      q.onsuccess = () => { db.close(); ok(q.result?.key || null); };
      q.onerror = () => { db.close(); ok(null); };
    };
  });
}
async function readPush(data) {
  try {
    const { s, e } = data.json(), key = await pushKey(s), raw = b64(e);
    if (!key) return null;
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: raw.slice(0, 12), additionalData: new TextEncoder().encode('push') }, key, raw.slice(12));
    const n = JSON.parse(new TextDecoder().decode(pt));
    return { t: String(n.t || '').slice(0, 120), b: String(n.b || '').slice(0, 300), g: String(n.g || '').slice(0, 60), tag: String(n.tag || 'wd').slice(0, 64) };
  } catch (err) { return null; }
}
self.addEventListener('push', e => {
  e.waitUntil((async () => {
    const n = e.data && await readPush(e.data);
    const title = n ? n.t : 'WhoDrives', opts = {
      body: n ? (n.g ? `${n.b}${n.b ? '\n' : ''}${n.g}` : n.b) : 'Něco nového ve skupině',
      tag: n ? n.tag : 'wd', renotify: true, icon: 'icon-192.png', badge: 'icon-192.png', data: { url: './' },
    };
    return self.registration.showNotification(title, opts);
  })());
});
self.addEventListener('notificationclick', e => {
  e.notification.close();
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(list => {
    const w = list.find(c => c.url.startsWith(self.registration.scope));
    return w ? w.focus() : self.clients.openWindow(self.registration.scope);
  }));
});
