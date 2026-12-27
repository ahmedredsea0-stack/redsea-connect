/*
 * Redsea Connect – what the app keeps on the device (IndexedDB) and the outbox of work saved without internet.
 * Used by the page (pwa.js) and by the service worker (sw.js), so both send the queue the same way.
 * Nothing here is secret: every check of who may do what stays on the server.
 */
(function (root) {
  'use strict';
  var DB_NAME = 'redsea-connect', DB_VERSION = 1, dbp = null;

  function db() {
    if (dbp) return dbp;
    dbp = new Promise(function (res, rej) {
      var r = indexedDB.open(DB_NAME, DB_VERSION);
      r.onupgradeneeded = function () {
        var d = r.result;
        if (!d.objectStoreNames.contains('kv')) d.createObjectStore('kv');
        if (!d.objectStoreNames.contains('outbox')) d.createObjectStore('outbox', { keyPath: 'seq', autoIncrement: true });
        if (!d.objectStoreNames.contains('kept')) d.createObjectStore('kept', { keyPath: 'seq' }); // set aside by the user, never lost
      };
      r.onsuccess = function () { res(r.result); };
      r.onerror = function () { dbp = null; rej(r.error); };
    });
    return dbp;
  }
  function tx(store, mode, fn) {
    return db().then(function (d) {
      return new Promise(function (res, rej) {
        var t = d.transaction(store, mode), s = t.objectStore(store), out;
        var r = fn(s);
        if (r) r.onsuccess = function () { out = r.result; };
        t.oncomplete = function () { res(out); };
        t.onerror = t.onabort = function () { rej(t.error); };
      });
    });
  }
  var kv = {
    get: function (k) { return tx('kv', 'readonly', function (s) { return s.get(k); }); },
    set: function (k, v) { return tx('kv', 'readwrite', function (s) { return s.put(v, k); }); },
    del: function (k) { return tx('kv', 'readwrite', function (s) { return s.delete(k); }); },
    /** Removes the copies of the school data kept on this device. keepUid: only the copies of other users.
     *  Work still waiting in the outbox stays, and is sent when the user who saved it signs in again. */
    forget: function (keepUid) {
      return tx('kv', 'readwrite', function (s) {
        var r = s.getAllKeys();
        r.addEventListener('success', function () {
          r.result.forEach(function (k) {
            k = String(k);
            var copy = k.indexOf('data:') === 0 && !(keepUid && k === 'data:' + keepUid);
            if (copy || (!keepUid && (k === 'token' || k === 'me' || k === 'syncedAt'))) s.delete(k);
          });
        });
      });
    }
  };
  var outbox = {
    add: function (item) { item.created = item.created || new Date().toISOString(); item.state = 'pending'; item.tries = 0; return tx('outbox', 'readwrite', function (s) { return s.add(item); }); },
    list: function () { return tx('outbox', 'readonly', function (s) { return s.getAll(); }).then(function (l) { return (l || []).sort(function (a, b) { return a.seq - b.seq; }); }); },
    put: function (item) { return tx('outbox', 'readwrite', function (s) { return s.put(item); }); },
    done: function (seq) { return tx('outbox', 'readwrite', function (s) { return s.delete(seq); }); },
    keep: function (item) { item.kept_at = new Date().toISOString(); return tx('kept', 'readwrite', function (s) { return s.put(item); }).then(function () { return outbox.done(item.seq); }); },
    kept: function () { return tx('kept', 'readonly', function (s) { return s.getAll(); }); }
  };

  function NetErr(msg) { var e = new Error(msg || 'مفيش اتصال بالإنترنت'); e.network = true; return e; }

  /** One call to the Apps Script JSON API. text/plain keeps it a "simple" request (no CORS preflight). */
  function post(apiUrl, token, action, payload) {
    var online = typeof navigator === 'undefined' || navigator.onLine !== false;
    if (!online) return Promise.reject(NetErr());
    return fetch(apiUrl, { method: 'POST', headers: { 'Content-Type': 'text/plain;charset=utf-8' }, redirect: 'follow', cache: 'no-store',
      body: JSON.stringify({ token: token || null, action: action, payload: payload || {} }) })
      .catch(function () { throw NetErr(); })
      .then(function (r) {
        if (!r.ok) throw NetErr('الخادم مش متاح دلوقتي (' + r.status + ')');
        return r.text();
      })
      .then(function (t) { try { return JSON.parse(t); } catch (e) { throw NetErr('رد غير متوقع من الخادم'); } });
  }

  /** A change refused as a conflict may simply have been sent twice: if the server already shows the result, it is done. */
  function alreadyApplied(item, cur) {
    if (!cur || item.action !== 'followupAction') return false;
    var p = item.payload;
    if (p.op === 'done') return cur.state === 'تمت';
    if (p.op === 'cancel') return cur.state === 'ملغاة';
    if (p.op === 'reopen') return cur.state === 'مفتوحة';
    if (p.op === 'postpone') return cur.state === 'مفتوحة' && cur.due === p.to;
    return false;
  }

  /**
   * Sends the queue in the order it was saved. Stops at the first network problem (the rest waits).
   * A visit's files wait for their visit. Items another user saved wait for that user.
   * Returns { sent, offline, expired, problems, left }.
   */
  var running = null;
  function flush(apiUrl, opts) {
    opts = opts || {};
    if (running) return running;
    var job = function () { return flushNow(apiUrl, opts); };
    running = (typeof navigator !== 'undefined' && navigator.locks ? navigator.locks.request('rs-outbox', job) : job())
      .then(function (r) { running = null; return r; }, function (e) { running = null; throw e; });
    return running;
  }
  function flushNow(apiUrl, opts) {
    var res = { sent: 0, offline: false, expired: false, problems: 0, left: 0 };
    return Promise.all([kv.get('token'), kv.get('me'), outbox.list()]).then(function (a) {
      var token = a[0], me = a[1], items = a[2], blocked = {};
      if (!token || !me) { res.left = items.length; res.expired = items.length > 0; return res; }
      return items.reduce(function (p, item) {
        return p.then(function () {
          if (res.offline || res.expired) { res.left++; return; }
          if (item.uid && item.uid !== me.id) { res.left++; return; }
          var parent = item.payload.visit_id;
          if ((item.state === 'conflict' || item.state === 'failed') && !(opts.retry === true || opts.retry === item.seq)) {
            res.problems++; res.left++; if (item.payload.client_id) blocked[item.payload.client_id] = 1; return;
          }
          if (parent && blocked[parent]) { res.left++; return; }
          item.tries = (item.tries || 0) + 1;
          return post(apiUrl, token, item.action, item.payload).then(function (r) {
            if (r.ok) { res.sent++; return outbox.done(item.seq); }
            if (r.expired) { res.expired = true; res.left++; return; }
            if (r.conflict && alreadyApplied(item, r.current)) { res.sent++; return outbox.done(item.seq); }
            item.state = r.conflict ? 'conflict' : 'failed'; item.error = r.error; item.current = r.current || null;
            res.problems++; res.left++; if (item.payload.client_id) blocked[item.payload.client_id] = 1;
            return outbox.put(item);
          }, function (e) {
            if (!e.network) throw e;
            res.offline = true; res.left++;
          });
        });
      }, Promise.resolve()).then(function () { return kv.set('lastFlush', new Date().toISOString()); }).then(function () { return res; });
    });
  }

  function uuid() {
    if (root.crypto && root.crypto.randomUUID) return root.crypto.randomUUID();
    var b = new Uint8Array(16); root.crypto.getRandomValues(b); b[6] = (b[6] & 15) | 64; b[8] = (b[8] & 63) | 128;
    var x = Array.prototype.map.call(b, function (v) { return (v + 256).toString(16).slice(1); }).join('');
    return x.slice(0, 8) + '-' + x.slice(8, 12) + '-' + x.slice(12, 16) + '-' + x.slice(16, 20) + '-' + x.slice(20);
  }

  root.RSync = { kv: kv, outbox: outbox, post: post, flush: flush, uuid: uuid };
})(typeof self !== 'undefined' ? self : this);
