'use strict';
const VERSION = '1.0.7';
const KL = [3.1478, 101.6953];
const MAX_SIDE = 1600, THUMB_SIDE = 320, ACC_WARN = 30, BACKUP_DAYS = 7;
const $ = (s) => document.querySelector(s);

/* ---------- IndexedDB ---------- */
let dbp;
function db() {
  if (!dbp) dbp = new Promise((res, rej) => {
    const r = indexedDB.open('klmista', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('points', { keyPath: 'id' });
      const ph = d.createObjectStore('photos', { keyPath: 'id' });
      ph.createIndex('pointId', 'pointId');
      d.createObjectStore('meta', { keyPath: 'key' });
    };
    r.onsuccess = () => {
      const d = r.result;
      d.onclose = () => { dbp = null; };
      d.onversionchange = () => { d.close(); dbp = null; };
      res(d);
    };
    r.onerror = () => { dbp = null; rej(r.error); };
    r.onblocked = () => { dbp = null; rej(new Error('Databáze je blokovaná, zavři aplikaci a otevři ji znovu.')); };
  });
  return dbp;
}
// iOS Safari po návratu z fotoaparátu / z pozadí občas zavře spojení s DB → otevřít znovu a zopakovat
async function withTx(stores, mode) {
  for (let i = 0; i < 3; i++) {
    try { return (await db()).transaction(stores, mode); }
    catch (e) {
      if (e && (e.name === 'InvalidStateError' || /clos/i.test(e.message || '')) && i < 2) {
        try { (await dbp).close(); } catch (x) {}
        dbp = null; continue;
      }
      throw e;
    }
  }
}
async function tx(stores, mode, fn) {
  const t = await withTx(stores, mode);
  return new Promise((res, rej) => {
    let out;
    t.oncomplete = () => res(out);
    t.onerror = () => rej(t.error);
    t.onabort = () => rej(t.error || new Error('abort'));
    out = fn(t);
  });
}
const reqP = (r) => new Promise((res, rej) => { r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function getAll(store) { return reqP((await withTx(store, 'readonly')).objectStore(store).getAll()); }
async function getOne(store, key) { return reqP((await withTx(store, 'readonly')).objectStore(store).get(key)); }
const putPoint = (p) => tx(['points'], 'readwrite', (t) => { p.updatedAt = Date.now(); t.objectStore('points').put(p); });
async function getMeta(k) { const r = await getOne('meta', k); return r ? r.value : null; }
const setMeta = (k, v) => tx(['meta'], 'readwrite', (t) => t.objectStore('meta').put({ key: k, value: v }));

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));

/* ---------- obrázky ---------- */
function loadImg(src) {
  return new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = () => rej(new Error('Fotku nejde načíst')); i.src = src; });
}
function toJpeg(img, maxSide, q) {
  const w0 = img.naturalWidth, h0 = img.naturalHeight;
  const s = Math.min(1, maxSide / Math.max(w0, h0));
  const c = document.createElement('canvas');
  c.width = Math.round(w0 * s); c.height = Math.round(h0 * s);
  c.getContext('2d').drawImage(img, 0, 0, c.width, c.height);
  return new Promise((res) => c.toBlob((b) => res(b), 'image/jpeg', q));
}
async function makePhoto(file, pointId) {
  const url = URL.createObjectURL(file);
  try {
    const img = await loadImg(url);
    const full = await toJpeg(img, MAX_SIDE, 0.82);
    const thumb = await toJpeg(img, THUMB_SIDE, 0.7);
    return { id: uid(), pointId, createdAt: Date.now(), data: await full.arrayBuffer(), thumb: await thumb.arrayBuffer() };
  } finally { URL.revokeObjectURL(url); }
}
const thumbUrls = new Map();
function thumbUrl(ph) {
  if (!thumbUrls.has(ph.id)) thumbUrls.set(ph.id, URL.createObjectURL(new Blob([ph.thumb], { type: 'image/jpeg' })));
  return thumbUrls.get(ph.id);
}
async function firstThumb(p) {
  if (!p.photoIds || !p.photoIds.length) return null;
  const ph = await getOne('photos', p.photoIds[0]);
  return ph ? thumbUrl(ph) : null;
}

/* ---------- GPS ---------- */
const geo = {
  watchId: null, best: null, err: null, subs: new Set(), timer: null,
  start(ms = 180000) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.stop(), ms);
    if (this.watchId != null || !navigator.geolocation) return;
    this.err = null; this.best = null;
    this.watchId = navigator.geolocation.watchPosition((pos) => {
      const f = { lat: pos.coords.latitude, lng: pos.coords.longitude, acc: Math.round(pos.coords.accuracy), t: pos.timestamp || Date.now() };
      if (!this.best || f.acc <= this.best.acc || f.t - this.best.t > 10000) this.best = f;
      this.err = null;
      this.subs.forEach((fn) => fn());
    }, (e) => { this.err = e; this.subs.forEach((fn) => fn()); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 30000 });
  },
  restart() {
    const keep = this.best;
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
    this.start();
    this.best = keep;
    // záložní jednorázový dotaz – i přibližná poloha je lepší než žádná
    const since = Date.now() - 5000;
    getPosOnce(0).then((f) => {
      if (f && f.t < since) f = null;
      if (!f) { if (!this.best) { this.err = lastPosErr; this.subs.forEach((fn) => fn()); } return; }
      if (!this.best || f.acc <= this.best.acc || f.t - this.best.t > 10000) { this.best = f; this.err = null; this.subs.forEach((fn) => fn()); }
    });
  },
  stop() {
    clearTimeout(this.timer);
    if (this.watchId != null) navigator.geolocation.clearWatch(this.watchId);
    this.watchId = null;
  },
  fresh() { return this.best && Date.now() - this.best.t < 120000 ? this.best : null; }
};
function geoErrText(e) {
  if (!e) return '';
  if (e.code === 1) return 'Poloha je pro tuto stránku zakázaná (kód 1). Nastavení › Aplikace › Safari › Poloha → „Zeptat se“ nebo „Povolit“, a Nastavení › Soukromí › Polohové služby › Weby Safari → „Při používání“. Pak aplikaci úplně zavři a otevři znovu.';
  if (e.code === 2) return 'Poloha teď není dostupná (kód 2). Zkus to venku, čekám dál…';
  if (e.code === 3) return 'GPS zatím neodpovídá (kód 3), čekám…';
  return 'Chyba polohy: ' + (e.message || e.code);
}
let lastPosErr = null;
function getPosOnceRaw(opts) {
  return new Promise((res) => {
    navigator.geolocation.getCurrentPosition(
      (p) => res({ lat: p.coords.latitude, lng: p.coords.longitude, acc: Math.round(p.coords.accuracy), t: p.timestamp || Date.now() }),
      (e) => { lastPosErr = e; res(null); }, opts);
  });
}
// nejdřív přesně, když to nejde, aspoň přibližně (Wi-Fi / síť)
async function getPosOnce(maxAge = 30000) {
  if (!navigator.geolocation) { lastPosErr = { code: 2, message: 'Prohlížeč nepodporuje polohu' }; return null; }
  lastPosErr = null;
  const p = await getPosOnceRaw({ enableHighAccuracy: true, maximumAge: maxAge, timeout: 12000 });
  if (p || (lastPosErr && lastPosErr.code === 1)) return p;
  return getPosOnceRaw({ enableHighAccuracy: false, maximumAge: maxAge ? 300000 : 0, timeout: 10000 });
}

/* ---------- pomocné ---------- */
function distM(a, b) {
  const R = 6371000, r = Math.PI / 180;
  const dLat = (b.lat - a.lat) * r, dLng = (b.lng - a.lng) * r;
  const x = Math.sin(dLat / 2) ** 2 + Math.cos(a.lat * r) * Math.cos(b.lat * r) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.sqrt(x));
}
const fmtDist = (m) => (m < 1000 ? Math.round(m / 10) * 10 + ' m' : (m / 1000).toFixed(m < 10000 ? 1 : 0).replace('.', ',') + ' km');
const fmtDate = (t) => new Date(t).toLocaleString('cs-CZ', { day: 'numeric', month: 'numeric', year: 'numeric', hour: '2-digit', minute: '2-digit' });
const fmtDay = (t) => new Date(t).toLocaleDateString('cs-CZ', { day: 'numeric', month: 'numeric' });
const esc = (s) => String(s || '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const hasPos = (p) => typeof p.lat === 'number' && typeof p.lng === 'number';
const navUrl = (p) => `https://www.google.com/maps/dir/?api=1&destination=${p.lat},${p.lng}&travelmode=walking`;
const busy = (on, txt) => { $('#busy').textContent = txt || 'Ukládám…'; $('#busy').classList.toggle('hidden', !on); };
const pinIcon = (p, big) => L.divIcon({ className: '', html: `<div class="pin ${p.visited ? 'done' : 'todo'} ${big ? 'big' : ''}">${p.visited ? '✓' : ''}</div>`, iconSize: big ? [40, 40] : [30, 30], iconAnchor: big ? [20, 20] : [15, 15] });
function tiles() {
  return L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', {
    maxZoom: 19, crossOrigin: true, attribution: '© OpenStreetMap'
  });
}

/* ---------- trvalé úložiště ---------- */
async function askPersist() {
  try { if (navigator.storage && navigator.storage.persist && !(await navigator.storage.persisted())) await navigator.storage.persist(); } catch (e) {}
}

/* ---------- MAPA ---------- */
let map, markers = L.layerGroup(), meMarker = null, meCircle = null;
function initMap() {
  map = L.map('map', { zoomControl: false, attributionControl: true }).setView(KL, 14);
  tiles().addTo(map);
  markers.addTo(map);
  $('#btn-locate').onclick = locateMe;
}
async function locateMe() {
  $('#btn-locate').textContent = '…';
  const p = await getPosOnce();
  $('#btn-locate').textContent = '◎';
  if (!p) { alert('Polohu se nepodařilo zjistit. ' + geoErrText(lastPosErr)); return; }
  if (meMarker) { meMarker.remove(); meCircle.remove(); }
  meCircle = L.circle([p.lat, p.lng], { radius: p.acc, color: '#1971C2', weight: 1, fillOpacity: 0.12 }).addTo(map);
  meMarker = L.marker([p.lat, p.lng], { icon: L.divIcon({ className: '', html: '<div class="me-dot"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), interactive: false }).addTo(map);
  map.setView([p.lat, p.lng], Math.max(map.getZoom(), 16));
}
async function renderMap() {
  const pts = await getAll('points');
  markers.clearLayers();
  for (const p of pts) {
    if (!hasPos(p)) continue;
    const m = L.marker([p.lat, p.lng], { icon: pinIcon(p) });
    m.bindPopup(() => {
      const div = document.createElement('div');
      div.className = 'pop';
      div.innerHTML = `<div class="ph"></div><div>${esc((p.note || '').slice(0, 80)) || '<i>bez poznámky</i>'}</div>
        <div class="muted small">${fmtDate(p.createdAt)} · ${p.visited ? 'navštíveno' : 'nenavštíveno'}</div>
        <button class="btn primary">Otevřít</button>`;
      firstThumb(p).then((u) => { if (u) div.querySelector('.ph').innerHTML = `<img src="${u}" alt="">`; });
      div.querySelector('button').onclick = () => go('p/' + p.id);
      return div;
    });
    markers.addLayer(m);
  }
}

/* ---------- SEZNAM ---------- */
let filter = 'todo', myPos = null, myPosAt = 0;
async function renderList(refreshPos) {
  const pts = await getAll('points');
  const q = $('#search').value.trim().toLowerCase();
  let rows = pts.filter((p) => (filter === 'all' || (filter === 'done') === !!p.visited) && (!q || (p.note || '').toLowerCase().includes(q)));
  if (myPos) rows.forEach((p) => (p._d = hasPos(p) ? distM(myPos, p) : Infinity));
  rows.sort(myPos ? (a, b) => a._d - b._d : (a, b) => b.createdAt - a.createdAt);
  $('#list-info').textContent = myPos ? `Seřazeno podle vzdálenosti (±${myPos.acc} m)` : 'Zjišťuji polohu… zatím řazeno od nejnovějších';
  const ul = $('#list');
  ul.innerHTML = rows.length ? '' : `<li class="empty">${pts.length ? 'Nic neodpovídá filtru.' : 'Zatím žádná místa. Přidej první tlačítkem +.'}</li>`;
  for (const p of rows) {
    const li = document.createElement('li');
    li.className = 'sw';
    li.innerHTML = `<div class="sw-bg"><span class="sw-l">${p.visited ? '↺ Nenavštíveno' : '✓ Navštíveno'}</span><span class="sw-r">🗑 Smazat</span></div>
      <div class="sw-fg"><div class="noimg"></div><div class="t">
      <div class="dist"><span class="dot ${p.visited ? 'done' : 'todo'}"></span>${myPos && hasPos(p) ? fmtDist(p._d) : (hasPos(p) ? '' : 'bez polohy')}</div>
      <div class="note">${esc(p.note) || '<span class="muted">bez poznámky</span>'}</div>
      <div class="muted small">${fmtDate(p.createdAt)}</div></div></div>`;
    attachSwipe(li, p);
    ul.appendChild(li);
    firstThumb(p).then((u) => { const n = li.querySelector('.noimg'); if (u && n) n.outerHTML = `<img src="${u}" alt="">`; });
  }
  if (refreshPos && listPosReq) {
    const req = listPosReq; listPosReq = null;
    const p = await req;
    if (p) { myPos = p; myPosAt = Date.now(); if (route().name === 'list') renderList(false); }
    else if (!myPos) $('#list-info').textContent = 'Poloha nedostupná – řazeno od nejnovějších. ' + geoErrText(lastPosErr);
  } else if (!myPos) $('#list-info').textContent = 'Klepni na „Seznam“ dole pro seřazení podle vzdálenosti';
}
// swipe v seznamu: doprava = navštíveno (přepnout), doleva = smazat (s potvrzením)
const SW_TRIG = 90;
function attachSwipe(li, p) {
  const fg = li.querySelector('.sw-fg');
  let x0 = 0, y0 = 0, dx = 0, mode = null, id = null;
  const reset = (anim = true) => { fg.style.transition = anim ? 'transform .2s' : ''; fg.style.transform = ''; li.classList.remove('dir-l', 'dir-r', 'arm'); };
  li.addEventListener('pointerdown', (e) => { id = e.pointerId; x0 = e.clientX; y0 = e.clientY; dx = 0; mode = null; fg.style.transition = ''; });
  li.addEventListener('pointermove', (e) => {
    if (e.pointerId !== id) return;
    const mx = e.clientX - x0, my = e.clientY - y0;
    if (!mode) { if (Math.abs(mx) > 10 && Math.abs(mx) > Math.abs(my) * 1.3) { mode = 'h'; try { li.setPointerCapture(id); } catch (x) {} } else if (Math.abs(my) > 10) mode = 'v'; }
    if (mode !== 'h') return;
    dx = mx;
    fg.style.transform = `translateX(${dx}px)`;
    li.classList.toggle('dir-r', dx > 0); li.classList.toggle('dir-l', dx < 0);
    li.classList.toggle('arm', Math.abs(dx) > SW_TRIG);
  });
  const end = async (e) => {
    if (e.pointerId !== id) return;
    id = null;
    if (mode !== 'h') { if (!mode && e.type === 'pointerup') go('p/' + p.id); reset(false); return; }
    const d = dx; mode = null;
    if (d > SW_TRIG) {
      reset();
      p.visited = !p.visited; p.visitedAt = p.visited ? Date.now() : null;
      await putPoint(p); renderMap(); renderList(false);
    } else if (d < -SW_TRIG) {
      fg.style.transform = 'translateX(-40%)';
      const ok = confirm('Smazat tento bod i s fotkami? Nejde to vrátit.');
      reset();
      if (ok) {
        const ids = p.photoIds || [];
        await tx(['points', 'photos'], 'readwrite', (t) => { t.objectStore('points').delete(p.id); ids.forEach((i) => t.objectStore('photos').delete(i)); });
        renderMap(); renderList(false);
      }
    } else reset();
  };
  li.addEventListener('pointerup', end);
  li.addEventListener('pointercancel', (e) => { if (e.pointerId === id) { id = null; mode = null; reset(); } });
}
// iOS 26: o polohu žádat jen přímo při klepnutí (user gesture), jinak ji aplikace z plochy může odmítnout bez dotazu
let listPosReq = null;

/* ---------- DETAIL ---------- */
let cur = null, dMap = null, dMarker = null, moving = false, isNew = false, manualPos = false;
async function renderDetail(id, fresh) {
  const p = await getOne('points', id);
  if (!p) { go('map'); return; }
  cur = p; isNew = !!fresh; manualPos = false; moving = false;
  $('#d-title').textContent = isNew ? 'Nový bod' : fmtDay(p.createdAt);
  $('#d-new').classList.toggle('hidden', !isNew);
  $('#d-new-done').classList.toggle('hidden', !isNew);
  $('.sheet-body').classList.toggle('isnew', isNew);
  $('#d-note').value = p.note || '';
  await renderPhotos();
  renderDetailState();
  // mapa
  if (!dMap) {
    dMap = L.map('d-map', { zoomControl: false }).setView(KL, 17);
    tiles().addTo(dMap);
  }
  if (dMarker) { dMarker.remove(); dMarker = null; }
  setTimeout(() => { dMap.invalidateSize(); placeDetailMarker(); }, 50);
  $('#view-detail').scrollTop = 0;
  if (isNew) { geo.subs.add(onGeoNew); onGeoNew(); }
}
function placeDetailMarker() {
  if (!cur) return;
  if (!hasPos(cur)) { if (dMarker) { dMarker.remove(); dMarker = null; } return; }
  const ll = [cur.lat, cur.lng];
  if (!dMarker) {
    dMarker = L.marker(ll, { icon: pinIcon(cur, true), draggable: true }).addTo(dMap);
    dMarker.on('dragend', async () => {
      const g = dMarker.getLatLng();
      cur.lat = g.lat; cur.lng = g.lng; cur.acc = null; cur.posSource = 'manual'; manualPos = true;
      await putPoint(cur); renderDetailState(); renderMap();
    });
    dMap.setView(ll, 18);
  } else { dMarker.setLatLng(ll); dMarker.setIcon(pinIcon(cur, true)); }
  if (dMarker.dragging) (isNew || moving) ? dMarker.dragging.enable() : dMarker.dragging.disable();
}
function renderDetailState() {
  const p = cur;
  const v = $('#d-visited');
  v.className = 'btn visit ' + (p.visited ? 'done' : 'todo');
  v.textContent = p.visited ? '✓ Navštíveno (klepni pro zrušení)' : 'Označit jako navštívené';
  const nav = $('#d-nav');
  nav.classList.toggle('hidden', !hasPos(p));
  if (hasPos(p)) nav.href = navUrl(p);
  $('#btn-move').classList.toggle('hidden', isNew || !hasPos(p));
  $('#btn-move').textContent = moving ? 'Hotovo s posunem' : 'Posunout špendlík';
  $('#btn-here').classList.toggle('hidden', isNew);
  $('#d-map').classList.toggle('hidden', !hasPos(p));
  const pos = hasPos(p) ? `${p.lat.toFixed(6)}, ${p.lng.toFixed(6)}` + (p.posSource === 'manual' ? ' (upraveno ručně)' : (p.acc != null ? ` (±${p.acc} m)` : '')) : 'bez polohy';
  $('#d-meta').innerHTML = `Uloženo: ${fmtDate(p.createdAt)}<br>Poloha: ${pos}${p.visited && p.visitedAt ? '<br>Navštíveno: ' + fmtDate(p.visitedAt) : ''}`;
  if (isNew) renderGpsBox();
}
function renderGpsBox() {
  const el = $('#d-gps');
  const p = cur;
  if (manualPos || p.posSource === 'manual') { el.className = 'gps ok'; el.textContent = 'Poloha upravena ručně.'; return; }
  if (!hasPos(p)) { el.className = 'gps bad'; el.textContent = geo.err ? geoErrText(geo.err) : 'Čekám na GPS… (bod je uložený, poloha se doplní)'; return; }
  if (p.acc > ACC_WARN) { el.className = 'gps bad'; el.textContent = `⚠ Nepřesná poloha ±${p.acc} m. Počkej chvíli, nebo přetáhni špendlík na správné místo.`; }
  else { el.className = 'gps ok'; el.textContent = `Přesnost GPS ±${p.acc} m`; }
  if (geo.watchId != null) el.textContent += ' · zpřesňuji…';
}
async function onGeoNew() {
  if (!cur || !isNew) return;
  if (manualPos) { renderGpsBox(); return; }
  const b = geo.best;
  if (b && b.t >= cur.createdAt - 60000 && (!hasPos(cur) || cur.acc == null || b.acc <= cur.acc || b.t - (cur.posT || 0) > 15000)) {
    cur.lat = b.lat; cur.lng = b.lng; cur.acc = b.acc; cur.posT = b.t; cur.posSource = 'gps';
    await putPoint(cur);
    renderDetailState(); placeDetailMarker();
  } else renderGpsBox();
}
function leaveDetail() {
  geo.subs.delete(onGeoNew);
  if (isNew) geo.stop();
  isNew = false; moving = false;
}
async function renderPhotos() {
  const box = $('#d-photos');
  box.innerHTML = '';
  for (const pid of cur.photoIds || []) {
    const ph = await getOne('photos', pid);
    if (!ph) continue;
    const img = document.createElement('img');
    img.src = thumbUrl(ph);
    img.onclick = () => openViewer(ph);
    box.appendChild(img);
  }
}
let viewerUrl = null;
function openViewer(ph) {
  viewerUrl = URL.createObjectURL(new Blob([ph.data], { type: 'image/jpeg' }));
  $('#viewer-img').src = viewerUrl;
  $('#viewer').classList.remove('hidden');
}
$('#viewer').onclick = () => { $('#viewer').classList.add('hidden'); $('#viewer-img').src = ''; if (viewerUrl) URL.revokeObjectURL(viewerUrl); };

let noteTimer;
$('#d-note').addEventListener('input', () => {
  clearTimeout(noteTimer);
  noteTimer = setTimeout(saveNote, 600);
});
$('#d-note').addEventListener('blur', saveNote);
async function saveNote() {
  clearTimeout(noteTimer);
  if (!cur) return;
  const v = $('#d-note').value;
  if (v === (cur.note || '')) return;
  cur.note = v; await putPoint(cur); renderMap();
}
$('#d-visited').onclick = async () => {
  cur.visited = !cur.visited; cur.visitedAt = cur.visited ? Date.now() : null;
  await putPoint(cur); renderDetailState(); placeDetailMarker(); renderMap();
};
$('#btn-move').onclick = () => { moving = !moving; renderDetailState(); placeDetailMarker(); };
$('#btn-here').onclick = async () => {
  busy(true, 'Zjišťuji polohu…');
  const p = await getPosOnce();
  busy(false);
  if (!p) { alert('Polohu se nepodařilo zjistit. ' + geoErrText(lastPosErr)); return; }
  if (hasPos(cur) && !confirm(`Nahradit polohu bodu tvou aktuální polohou (±${p.acc} m)?`)) return;
  Object.assign(cur, { lat: p.lat, lng: p.lng, acc: p.acc, posSource: 'gps' });
  await putPoint(cur); renderDetailState(); placeDetailMarker(); renderMap();
};
$('#btn-done').onclick = async () => { leaveDetail(); await saveNote(); go('map'); };
$('#btn-back').onclick = async () => { leaveDetail(); await saveNote(); go(lastTab); };
$('#btn-delete').onclick = async () => {
  if (!confirm('Opravdu smazat tento bod i s fotkami? Nejde to vrátit.')) return;
  const id = cur.id, ids = cur.photoIds || [];
  await tx(['points', 'photos'], 'readwrite', (t) => { t.objectStore('points').delete(id); ids.forEach((i) => t.objectStore('photos').delete(i)); });
  cur = null; renderMap(); go(lastTab);
};
$('#add-photo').onchange = async (e) => {
  const files = [...e.target.files]; e.target.value = '';
  if (!files.length || !cur) return;
  busy(true);
  try {
    for (const f of files) {
      const ph = await makePhoto(f, cur.id);
      cur.photoIds = [...(cur.photoIds || []), ph.id];
      await tx(['points', 'photos'], 'readwrite', (t) => { t.objectStore('photos').put(ph); cur.updatedAt = Date.now(); t.objectStore('points').put(cur); });
    }
  } catch (err) { alert('Chyba při ukládání fotky: ' + err.message); }
  busy(false);
  renderPhotos(); renderMap();
};

/* ---------- RYCHLÝ ZÁZNAM ---------- */
$('#btn-add').addEventListener('click', () => { geo.start(); });
$('#cam').addEventListener('cancel', () => { if (!isNew) geo.stop(); });
$('#cam').onchange = async (e) => {
  const file = e.target.files[0]; e.target.value = '';
  if (!file) return;
  busy(true);
  try {
    const id = uid();
    const ph = await makePhoto(file, id);
    const b = geo.fresh();
    const p = { id, createdAt: Date.now(), updatedAt: Date.now(), note: '', visited: false, visitedAt: null, photoIds: [ph.id],
      lat: b ? b.lat : null, lng: b ? b.lng : null, acc: b ? b.acc : null, posT: b ? b.t : 0, posSource: b ? 'gps' : null };
    await tx(['points', 'photos'], 'readwrite', (t) => { t.objectStore('photos').put(ph); t.objectStore('points').put(p); });
    geo.restart();
    busy(false);
    askPersist();
    renderMap();
    go('p/' + id + '/new');
  } catch (err) { busy(false); alert('Uložení se nepovedlo: ' + err.message); }
};

/* ---------- ZÁLOHA ---------- */
let exportFile = null;
function kml(points) {
  const x = (s) => String(s || '').replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
  const pm = points.filter(hasPos).map((p) => {
    const name = (p.note || '').split('\n')[0].slice(0, 60) || 'Místo ' + fmtDay(p.createdAt);
    return `<Placemark><name>${x(name)}</name><description>${x((p.note || '') + '\n' + fmtDate(p.createdAt) + ' · ' + (p.visited ? 'navštíveno' : 'nenavštíveno'))}</description><styleUrl>#${p.visited ? 'navstiveno' : 'nenavstiveno'}</styleUrl><Point><coordinates>${p.lng},${p.lat},0</coordinates></Point></Placemark>`;
  }).join('\n');
  const st = (id, href) => `<Style id="${id}"><IconStyle><Icon><href>${href}</href></Icon></IconStyle></Style>`;
  return `<?xml version="1.0" encoding="UTF-8"?>\n<kml xmlns="http://www.opengis.net/kml/2.2"><Document><name>Místa KL</name>
${st('nenavstiveno', 'http://maps.google.com/mapfiles/kml/paddle/red-circle.png')}${st('navstiveno', 'http://maps.google.com/mapfiles/kml/paddle/grn-circle.png')}
${pm}\n</Document></kml>`;
}
async function buildZip() {
  const pts = await getAll('points');
  const zip = new JSZip();
  const out = [];
  for (const p of pts) {
    const photos = [];
    for (const pid of p.photoIds || []) {
      const ph = await getOne('photos', pid);
      if (!ph) continue;
      const name = `fotky/${pid}.jpg`;
      zip.file(name, ph.data, { compression: 'STORE' });
      photos.push({ id: pid, file: name, createdAt: ph.createdAt });
    }
    const { _d, ...clean } = p;
    out.push({ ...clean, photos });
  }
  zip.file('data.json', JSON.stringify({ app: 'mista-kl', version: 1, exportedAt: new Date().toISOString(), points: out }, null, 1));
  zip.file('mista.kml', kml(pts));
  const blob = await zip.generateAsync({ type: 'blob', compression: 'DEFLATE', mimeType: 'application/zip' });
  const d = new Date(), pad = (n) => String(n).padStart(2, '0');
  const fname = `mista-kl-${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}.zip`;
  return { file: new File([blob], fname, { type: 'application/zip' }), count: pts.length };
}
$('#btn-export').onclick = async () => {
  busy(true, 'Připravuji zálohu…');
  try {
    const r = await buildZip();
    exportFile = r.file;
    $('#bk-export-msg').textContent = `Záloha připravena: ${r.count} bodů, ${(r.file.size / 1048576).toFixed(1).replace('.', ',')} MB. Klepni na „Uložit zálohu…“ a vyber „Uložit do Souborů“.`;
    $('#btn-share').classList.remove('hidden');
  } catch (err) { alert('Záloha se nepovedla: ' + err.message); }
  busy(false);
};
$('#btn-share').onclick = async () => {
  if (!exportFile) return;
  let ok = false;
  if (navigator.canShare && navigator.canShare({ files: [exportFile] })) {
    try { await navigator.share({ files: [exportFile] }); ok = true; }
    catch (err) { if (err.name !== 'AbortError') alert('Sdílení selhalo: ' + err.message); }
  } else {
    const a = document.createElement('a');
    a.href = URL.createObjectURL(exportFile); a.download = exportFile.name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 30000);
    ok = true;
  }
  if (ok) {
    await setMeta('lastExport', Date.now());
    $('#bk-export-msg').textContent = 'Záloha uložena.';
    $('#btn-share').classList.add('hidden');
    exportFile = null;
    renderBackup(); checkReminder();
  }
};
$('#import-file').onchange = async (e) => {
  const f = e.target.files[0]; e.target.value = '';
  if (!f) return;
  busy(true, 'Načítám zálohu…');
  try {
    const zip = await JSZip.loadAsync(f);
    const dj = zip.file('data.json');
    if (!dj) throw new Error('V ZIPu chybí data.json – není to záloha z této aplikace.');
    const data = JSON.parse(await dj.async('string'));
    if (data.app !== 'mista-kl' || !Array.isArray(data.points)) throw new Error('Neznámý formát zálohy.');
    busy(false);
    const existing = new Set((await getAll('points')).map((p) => p.id));
    const nNew = data.points.filter((p) => !existing.has(p.id)).length;
    if (!confirm(`Záloha obsahuje ${data.points.length} bodů (${nNew} nových, ${data.points.length - nNew} se přepíše verzí ze zálohy). Pokračovat?`)) return;
    busy(true, 'Obnovuji…');
    let nPh = 0;
    for (const p of data.points) {
      const photos = [];
      for (const ph of p.photos || []) {
        const zf = zip.file(ph.file);
        if (!zf) continue;
        const buf = await zf.async('arraybuffer');
        const img = await loadImg(URL.createObjectURL(new Blob([buf], { type: 'image/jpeg' })));
        const thumb = await (await toJpeg(img, THUMB_SIDE, 0.7)).arrayBuffer();
        URL.revokeObjectURL(img.src);
        photos.push({ id: ph.id, pointId: p.id, createdAt: ph.createdAt || p.createdAt, data: buf, thumb });
      }
      const { photos: _x, ...pt } = p;
      pt.photoIds = photos.map((x) => x.id);
      await tx(['points', 'photos'], 'readwrite', (t) => { photos.forEach((x) => t.objectStore('photos').put(x)); t.objectStore('points').put(pt); });
      nPh += photos.length;
    }
    $('#bk-import-msg').textContent = `Obnoveno ${data.points.length} bodů a ${nPh} fotek.`;
    askPersist();
    renderMap(); renderBackup();
  } catch (err) { alert('Import se nepovedl: ' + err.message); }
  busy(false);
};
async function renderBackup() {
  $('#ver').textContent = VERSION;
  const last = await getMeta('lastExport');
  $('#bk-last').textContent = last ? `Poslední záloha: ${fmtDate(last)}` : 'Zatím žádná záloha.';
  const pts = await getAll('points');
  let bytes = 0, n = 0;
  const pt = await withTx('photos', 'readonly');
  await new Promise((res) => {
    const c = pt.objectStore('photos').openCursor();
    c.onsuccess = () => { const cur = c.result; if (!cur) return res(); bytes += cur.value.data.byteLength + cur.value.thumb.byteLength; n++; cur.continue(); };
    c.onerror = () => res();
  });
  const mb = (b) => (b / 1048576).toFixed(1).replace('.', ',') + ' MB';
  let txt = `Body: ${pts.length} · Fotky: ${n} · Data: ${mb(bytes)}`;
  try { if (navigator.storage && navigator.storage.estimate) { const e = await navigator.storage.estimate(); txt += `<br><span class="muted small">Celkem obsazeno aplikací (vč. mapy v cache): ${mb(e.usage || 0)}</span>`; } } catch (e) {}
  $('#bk-storage').innerHTML = txt;
  let ps = 'Trvalé úložiště: nelze zjistit';
  try { if (navigator.storage && navigator.storage.persisted) ps = (await navigator.storage.persisted()) ? 'Trvalé úložiště: povoleno ✓' : 'Trvalé úložiště: zatím nepovoleno (požádám při uložení bodu)'; } catch (e) {}
  $('#bk-persist').textContent = ps;
}
async function checkReminder() {
  const pts = await getAll('points');
  const last = await getMeta('lastExport');
  const ref = last || (pts.length ? Math.min(...pts.map((p) => p.createdAt)) : null);
  const days = ref ? (Date.now() - ref) / 86400000 : 0;
  const show = pts.length && days > BACKUP_DAYS && ['map', 'list'].includes(route().name);
  const b = $('#banner');
  b.classList.toggle('hidden', !show);
  if (show) { b.textContent = last ? `Poslední záloha před ${Math.floor(days)} dny. Klepni a zálohuj.` : 'Ještě nemáš zálohu. Klepni a zálohuj.'; b.onclick = () => go('backup'); }
}

/* ---------- ROUTER ---------- */
let lastTab = 'map';
function route() {
  const h = location.hash.replace(/^#\/?/, '');
  const m = h.match(/^p\/([^/]+)(\/new)?$/);
  if (m) return { name: 'detail', id: m[1], fresh: !!m[2] };
  return { name: ['list', 'backup'].includes(h) ? h : 'map' };
}
function go(r) { location.hash = '#/' + r; }
async function onRoute() {
  const r = route();
  if (r.name !== 'detail') { leaveDetail(); lastTab = r.name; }
  ['map', 'list', 'backup'].forEach((n) => $('#view-' + n).classList.toggle('hidden', n !== (r.name === 'detail' ? lastTab : r.name)));
  $('#view-detail').classList.toggle('hidden', r.name !== 'detail');
  document.querySelectorAll('.tab[data-go]').forEach((b) => b.classList.toggle('on', b.dataset.go === lastTab));
  if (r.name === 'map') setTimeout(() => map.invalidateSize(), 30);
  if (r.name === 'list') renderList(true);
  if (r.name === 'backup') renderBackup();
  if (r.name === 'detail') await renderDetail(r.id, r.fresh);
  checkReminder();
}
document.querySelectorAll('.tab[data-go]').forEach((b) => (b.onclick = () => {
  if (b.dataset.go === 'list' && Date.now() - myPosAt > 30000) listPosReq = getPosOnce();
  if (route().name === b.dataset.go) onRoute(); else go(b.dataset.go);
}));
document.querySelectorAll('#filter button').forEach((b) => (b.onclick = () => {
  filter = b.dataset.f;
  document.querySelectorAll('#filter button').forEach((x) => x.classList.toggle('on', x === b));
  renderList(false);
}));
$('#search').addEventListener('input', () => renderList(false));
window.addEventListener('hashchange', onRoute);

/* ---------- START ---------- */
initMap();
renderMap();
if (route().name === 'detail' && route().fresh) history.replaceState(null, '', '#/map');
onRoute();
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(() => {});
