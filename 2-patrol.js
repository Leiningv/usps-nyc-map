/* Patrol Grid Coverage module.
   Self-contained: expose window.PatrolGrid.start({ map, serverUrl, design }).
   The host page creates the google.maps.Map and includes patrol.css + patrol.js.
   All DOM ids/classes are pg- prefixed so the module drops into any page. */
(function () {
  'use strict';

  var DEFAULT_SERVER = 'https://patrol-grid-server.onrender.com';
  var YELLOW_AFTER = 180, STALE_AFTER = 900;
  var DESIGN = 'a';

  var map = null, ws = null, myId = null, myName = null, SERVER = DEFAULT_SERVER, WS_URL;
  var cells = {};        // id -> {path, poly}
  var cov = {};          // id -> {la, du}
  var myZone = [];       // cell ids
  var zoneOutline = null, zoneCentroid = null;
  var meMarker = null, meAcc = null, trail = null, trailPath = [];
  var routeLine = null, dirRenderer = null, lastRouteAt = 0;
  var watchId = null, lastSent = 0;
  var retryMs = 1000;
  var ui = {};           // DOM refs

  function $(id) { return document.getElementById(id); }
  function fmtAge(sec) {
    if (sec < 60) return Math.floor(sec) + 's';
    if (sec < 3600) return Math.floor(sec / 60) + 'm';
    return Math.floor(sec / 3600) + 'h ' + Math.floor((sec % 3600) / 60) + 'm';
  }
  function el(tag, id, cls, parent) {
    var e = document.createElement(tag);
    if (id) e.id = id;
    if (cls) e.className = cls;
    (parent || document.body).appendChild(e);
    return e;
  }

  function buildUI() {
    var top = el('div', 'pg-topbar');
    top.innerHTML = '<b>Patrol Grid</b>' +
      '<span id="pg-me"></span><span class="pg-sep">|</span>' +
      '<span id="pg-who">0 on patrol</span><span class="pg-sep">|</span>' +
      '<span id="pg-conn">connecting</span>' +
      '<button id="pg-shareBtn">Share link</button>';
    var legend = el('div', 'pg-legend', 'pg-panel');
    legend.innerHTML =
      '<div class="pg-row"><span class="pg-sw" style="background:rgba(26,115,232,0.08); border:2px solid #1a73e8"></span> Your grid</div>' +
      '<div class="pg-row"><span class="pg-sw" style="background:rgba(52,168,83,0.45)"></span> Covered &lt; 3 min</div>' +
      '<div class="pg-row"><span class="pg-sw" style="background:rgba(251,188,4,0.5)"></span> Needs cover 3+ min</div>';
    el('div', 'pg-status', 'pg-panel').textContent = 'Starting…';
    el('div', 'pg-cellinfo', 'pg-panel');
    var wrap = el('div', 'pg-loginwrap');
    wrap.innerHTML = '<div id="pg-loginbox">' +
      '<h1>Patrol Grid Coverage</h1>' +
      '<p>Enter your name or unit call sign to join the patrol. One time only, this device will remember you.</p>' +
      '<input id="pg-nameInput" maxlength="24" placeholder="e.g. Unit 12" autocomplete="off">' +
      '<button id="pg-joinBtn">Join patrol</button></div>';
    ui = {
      top: top, me: $('pg-me'), who: $('pg-who'), conn: $('pg-conn'),
      status: $('pg-status'), cellinfo: $('pg-cellinfo'), loginwrap: wrap,
      nameInput: $('pg-nameInput'), joinBtn: $('pg-joinBtn'), shareBtn: $('pg-shareBtn')
    };
    ui.shareBtn.onclick = function () {
      var url = location.href;
      if (navigator.share) { navigator.share({ title: 'Patrol Grid', url: url }).catch(function () {}); }
      else if (navigator.clipboard) {
        navigator.clipboard.writeText(url).then(function () {
          ui.shareBtn.textContent = 'Copied';
          setTimeout(function () { ui.shareBtn.textContent = 'Share link'; }, 1500);
        });
      }
    };
  }

  function setConn(t) { ui.conn.textContent = t; }

  // ---------- login ----------
  function startLogin() {
    var saved = null;
    try { saved = localStorage.getItem('patrol_callsign'); } catch (e) {}
    if (saved) { myName = saved; ui.loginwrap.style.display = 'none'; boot(); return; }
    ui.joinBtn.onclick = function () {
      var v = ui.nameInput.value.trim();
      if (!v) { ui.nameInput.focus(); return; }
      myName = v;
      try { localStorage.setItem('patrol_callsign', v); } catch (e) {}
      ui.loginwrap.style.display = 'none';
      boot();
    };
    ui.nameInput.addEventListener('keydown', function (e) { if (e.key === 'Enter') ui.joinBtn.click(); });
  }

  // ---------- boot ----------
  function boot() {
    ui.me.textContent = myName;
    setConn('waking server…');
    var t0 = Date.now();
    fetch(SERVER + '/').then(function () {
      setConn('server up (' + Math.round((Date.now() - t0) / 1000) + 's), connecting…');
      connect();
    }).catch(function () { connect(); });
    initOverlays();
  }

  function initOverlays() {
    trail = new google.maps.Polyline({ map: map, strokeColor: '#1a73e8', strokeWeight: 3, strokeOpacity: 0.9, path: [] });
    zoneOutline = new google.maps.Polygon({ map: map, strokeColor: '#1a73e8', strokeWeight: 3, strokeOpacity: 1,
      fillColor: '#1a73e8', fillOpacity: 0.06, clickable: false, zIndex: 5, visible: false });
    startGeo();
    setInterval(repaint, 1000);
  }

  // ---------- websocket ----------
  function connect() {
    try { ws = new WebSocket(WS_URL); } catch (e) { scheduleReconnect(); return; }
    ws.onopen = function () {
      retryMs = 1000;
      setConn('connected');
      ws.send(JSON.stringify({ t: 'join', name: myName }));
    };
    ws.onmessage = function (ev) {
      var m; try { m = JSON.parse(ev.data); } catch (e) { return; }
      if (m.t === 'welcome') {
        myId = m.id;
        YELLOW_AFTER = m.yellowAfterSec || 180; STALE_AFTER = m.staleAfterSec || 900;
        buildCells(m.cells);
        cov = m.cov || {};
        repaint();
      } else if (m.t === 'zone') {
        myZone = m.cells || []; zoneCentroid = m.centroid || null;
        updateZoneOutline();
        updateStatus();
        planRoute(true);
      } else if (m.t === 'cov') {
        cov = m.cov || {};
      } else if (m.t === 'roster') {
        var n = (m.names || []);
        ui.who.textContent = n.length + ' on patrol' + (n.length ? (': ' + n.join(', ')) : '');
      }
    };
    ws.onclose = function () { setConn('reconnecting…'); scheduleReconnect(); };
    ws.onerror = function () { try { ws.close(); } catch (e) {} };
  }
  setInterval(function () { if (ws && ws.readyState === 1) ws.send(JSON.stringify({ t: 'ping' })); }, 15000);
  function scheduleReconnect() {
    setTimeout(connect, retryMs);
    retryMs = Math.min(retryMs * 2, 15000);
  }

  // ---------- grid cells ----------
  function buildCells(list) {
    for (var k in cells) { cells[k].poly.setMap(null); }
    cells = {};
    list.forEach(function (c) {
      var path = c.path.map(function (p) { return { lat: p[0], lng: p[1] }; });
      var poly = new google.maps.Polygon({
        map: map, path: path, strokeWeight: 0, fillOpacity: 0, clickable: true, zIndex: 1
      });
      (function (id) {
        poly.addListener('click', function () { showCellInfo(id); });
      })(c.id);
      cells[c.id] = { path: path, poly: poly };
    });
    repaint();
  }

  function updateZoneOutline() {
    if (!zoneOutline) return;
    if (!myZone.length) { zoneOutline.setVisible(false); return; }
    var la0 = 90, la1 = -90, ln0 = 180, ln1 = -180;
    myZone.forEach(function (id) {
      var c = cells[id]; if (!c) return;
      c.path.forEach(function (p) {
        if (p.lat < la0) la0 = p.lat; if (p.lat > la1) la1 = p.lat;
        if (p.lng < ln0) ln0 = p.lng; if (p.lng > ln1) ln1 = p.lng;
      });
    });
    zoneOutline.setPath([{ lat: la0, lng: ln0 }, { lat: la0, lng: ln1 }, { lat: la1, lng: ln1 }, { lat: la1, lng: ln0 }]);
    zoneOutline.setVisible(true);
  }

  function repaint() {
    var now = Date.now();
    var gridLines = (DESIGN === 'b');
    for (var id in cells) {
      var c = cov[id];
      var fill = '#ffffff', op = 0;
      if (c && c.la) {
        var age = (now - c.la) / 1000;
        if (age < YELLOW_AFTER) { fill = '#34a853'; op = 0.45; }
        else if (age < STALE_AFTER) { fill = '#fbbc04'; op = 0.5; }
      }
      var opts = { fillColor: fill, fillOpacity: op, zIndex: op > 0 ? 2 : 1 };
      if (gridLines) { opts.strokeColor = '#c7cdd6'; opts.strokeWeight = 1; opts.strokeOpacity = 0.8; }
      else { opts.strokeWeight = 0; opts.strokeOpacity = 0; }
      cells[id].poly.setOptions(opts);
    }
    updateStatus();
  }

  function updateStatus() {
    var covered = 0, yellow = 0;
    var now = Date.now();
    for (var id in cov) {
      var age = (now - cov[id].la) / 1000;
      if (age < YELLOW_AFTER) covered++; else if (age < STALE_AFTER) yellow++;
    }
    ui.status.textContent = 'Covered now: ' + covered + ' · Needs cover: ' + yellow +
      ' · Your grid: ' + (myZone.length ? myZone.length + ' blocks' : 'assigning…');
  }

  function showCellInfo(id) {
    var c = cov[id], box = ui.cellinfo;
    var txt = 'Grid ' + id + ': ';
    if (c && c.la) {
      var age = Math.floor((Date.now() - c.la) / 1000);
      txt += 'last covered ' + fmtAge(age) + ' ago';
      if (c.du) txt += ', covered for ' + fmtAge(Math.floor(c.du / 1000));
    } else txt += 'not covered yet this patrol';
    box.textContent = txt;
    box.style.display = 'block';
    clearTimeout(box._t);
    box._t = setTimeout(function () { box.style.display = 'none'; }, 6000);
  }

  // ---------- own location ----------
  function startGeo() {
    if (!navigator.geolocation) { setConn('no GPS on this device'); return; }
    watchId = navigator.geolocation.watchPosition(function (p) {
      var lat = p.coords.latitude, lng = p.coords.longitude;
      var acc = p.coords.accuracy || 0;
      var ll = { lat: lat, lng: lng };
      if (!meMarker) {
        meMarker = new google.maps.Marker({ map: map, position: ll, zIndex: 10,
          icon: { path: google.maps.SymbolPath.CIRCLE, scale: 7, fillColor: '#1a73e8', fillOpacity: 1, strokeColor: '#fff', strokeWeight: 2 } });
        meAcc = new google.maps.Circle({ map: map, center: ll, radius: acc, fillColor: '#1a73e8', fillOpacity: 0.12, strokeWeight: 0 });
        map.setCenter(ll);
      } else {
        meMarker.setPosition(ll); meAcc.setCenter(ll); meAcc.setRadius(acc);
      }
      trailPath.push(ll);
      if (trailPath.length > 2000) trailPath.shift();
      trail.setPath(trailPath);
      var now = Date.now();
      if (ws && ws.readyState === 1 && now - lastSent > 2000) {
        lastSent = now;
        ws.send(JSON.stringify({ t: 'pos', lat: lat, lng: lng, acc: acc }));
      }
      planRoute(false);
    }, function (err) {
      setConn('GPS off. Allow location to get your grid.');
    }, { enableHighAccuracy: true, maximumAge: 3000, timeout: 20000 });
  }

  // ---------- suggested route ----------
  function planRoute(force) {
    if (!zoneCentroid || !meMarker || !map) return;
    var now = Date.now();
    if (!force && now - lastRouteAt < 60000) return;
    lastRouteAt = now;
    var from = meMarker.getPosition();
    var to = new google.maps.LatLng(zoneCentroid.lat, zoneCentroid.lng);
    try {
      var ds = new google.maps.DirectionsService();
      ds.route({ origin: from, destination: to, travelMode: 'WALKING' }, function (res, status) {
        if (status === 'OK') {
          if (routeLine) { routeLine.setMap(null); routeLine = null; }
          if (!dirRenderer) {
            dirRenderer = new google.maps.DirectionsRenderer({ map: map, suppressMarkers: true,
              polylineOptions: { strokeColor: '#9c27b0', strokeWeight: 4, strokeOpacity: 0.85 } });
          }
          dirRenderer.setDirections(res);
        } else drawStraight(from, to);
      });
    } catch (e) { drawStraight(from, to); }
  }
  function drawStraight(from, to) {
    if (dirRenderer) { dirRenderer.setMap(null); dirRenderer = null; }
    if (!routeLine) {
      routeLine = new google.maps.Polyline({ map: map, strokeColor: '#9c27b0', strokeWeight: 3, strokeOpacity: 0, zIndex: 6,
        icons: [{ icon: { path: 'M 0,-1 0,1', strokeOpacity: 0.9, scale: 3 }, offset: '0', repeat: '14px' }] });
    }
    routeLine.setPath([from, to]);
  }

  // ---------- public entry ----------
  window.PatrolGrid = {
    start: function (opts) {
      opts = opts || {};
      map = opts.map;
      if (!map) throw new Error('PatrolGrid.start needs a google.maps.Map');
      SERVER = opts.serverUrl || DEFAULT_SERVER;
      WS_URL = SERVER.replace('http', 'ws');
      DESIGN = opts.design || (new URLSearchParams(location.search)).get('d') || 'a';
      buildUI();
      startLogin();
    }
  };
})();
