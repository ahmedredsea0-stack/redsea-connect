/*
 * Redsea Connect – the installable app (PWA) layer.
 * The screens (App.html) are the same as the Apps Script web page. They talk to the server through
 * google.script.run; here that is answered by the JSON API (doPost) instead, and, without internet,
 * from the copy kept on the device. Visits, follow-ups and attachments saved offline wait in the outbox.
 */
(function () {
  'use strict';
  var API = (window.RS_CONFIG || {}).API_URL;
  var R = window.RSync;
  var NET_ONLY = 'العملية دي محتاجة إنترنت. من غير نت تقدر تسجّل زيارات ومتابعات وعينات ومرفقات، وتنهي أو تأجل متابعة.';

  /* ---------- which calls can wait in the outbox ---------- */
  var QUEUE = {
    saveVisit: function (p) { return !p.id; },
    saveFollowup: function (p) { return !p.id; },
    saveSample: function () { return true; },
    uploadFile: function () { return true; },
    followupAction: function () { return true; }
  };
  function S() { return window.S || {}; }
  function findIn(list, id) { return (list || []).filter(function (x) { return x.id === id; })[0]; }
  function copy(o) { return JSON.parse(JSON.stringify(o || {})); }
  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function nowStr() { var d = new Date(); return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes()); }
  function todayStr() { return nowStr().slice(0, 10); }
  function addDays(iso, n) { var d = new Date(iso + 'T12:00:00'); d.setDate(d.getDate() + n); return d.toISOString().slice(0, 10); }

  /** Before sending: ids made on the device, and the values the screen saw (so an older copy never overwrites the server). */
  function prepare(action, p) {
    var d = S().d || {};
    if (QUEUE[action] && QUEUE[action](p) && !p.client_id) p.client_id = R.uuid();
    if (action === 'saveVisit' && p.next_date && !p.followup_client_id) p.followup_client_id = R.uuid();
    if (action === 'followupAction' && !p.expect) { var f = findIn(d.followups, p.id); if (f) p.expect = { state: f.state, due: f.due }; }
    if (action === 'setStatus' && !p.expect) { var s = findIn(d.schools, p.id); if (s) p.expect = { status: s.status }; }
    if (action === 'forgot') p.from_app = true;
    return p;
  }

  /** What the server would answer, built on the device for work that waits in the outbox. */
  function optimistic(action, p) {
    var d = S().d, me = S().me || {};
    if (!d) throw new Error(NET_ONLY);
    var school = findIn(d.schools, p.school_id);
    if (action === 'saveVisit') {
      if (!school) throw new Error('اختر المدرسة');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) throw new Error('تاريخ الزيارة غير صحيح');
      if (p.date > todayStr()) throw new Error('تاريخ الزيارة لا يمكن أن يكون في المستقبل');
      if (p.next_date && p.next_date < p.date) throw new Error('موعد التواصل القادم قبل تاريخ الزيارة');
      var books = (p.books || []).filter(function (b) { return b.book_id || b.title; });
      var v = { id: p.client_id, date: p.date, channel: p.channel || 'زيارة', school_id: school.id, school: school.name, people: p.people || '',
        purpose: p.purpose || '', outcome: p.outcome || '', notes: p.notes || '', status_before: school.status, status_after: p.status_after || '',
        next_date: p.next_date || '', files: '0', created_at: nowStr(), created_by: me.name, pending: 'نعم',
        books: books.map(function (b) { var bk = b.book_id ? findIn(d.books, b.book_id) : null; return (bk ? bk.title : b.title) + (b.outcome ? ' (' + b.outcome + ')' : ''); }).join('\n') };
      var s2 = copy(school);
      if (!s2.last_contact || s2.last_contact < v.date) s2.last_contact = v.date;
      if (v.status_after) s2.status = v.status_after;
      var fl = p.flags || {};
      if (v.channel === 'زيارة') s2.flag_visited = 'نعم';
      if (fl.flag_sample) s2.flag_sample = 'نعم';
      if (fl.flag_offer) s2.flag_offer = 'نعم';
      var fu = v.next_date ? { id: p.followup_client_id, school_id: school.id, school: school.name, contact: v.people, title: (p.followup_title || '').trim() || 'متابعة بعد ' + v.channel + ' ' + v.date,
        due: v.next_date, state: 'مفتوحة', visit_id: v.id, created_at: nowStr(), created_by: me.name, pending: 'نعم' } : null;
      var sb = books.map(function (b) {
        var bk = b.book_id ? findIn(d.books, b.book_id) : null;
        return { id: R.uuid(), school_id: school.id, school: school.name, book_id: bk ? bk.id : '', title: bk ? bk.title : b.title, series: bk ? bk.series : '',
          relation: b.outcome === 'اختارته المدرسة' ? 'مختار' : b.outcome === 'رفضته المدرسة' ? 'مرفوض' : 'معروض', visit_id: v.id, source: v.channel + ' ' + v.date,
          created_at: nowStr(), created_by: me.name, pending: 'نعم' };
      });
      return { visit: v, school: s2, followup: fu, schoolBooks: sb, label: 'تسجيل ' + v.channel + ' – ' + school.name };
    }
    if (action === 'uploadFile') {
      if (!school) throw new Error('اختر المدرسة');
      var kb = Math.round((p.data || '').length * 3 / 4 / 1024);
      return { id: p.client_id, school_id: school.id, school: school.name, visit_id: p.visit_id || '', name: p.name, mime: p.mime || '', size: String(kb),
        url: '', drive_id: '', created_at: nowStr(), created_by: me.name, pending: 'نعم', label: 'مرفق ' + p.name + ' – ' + school.name };
    }
    if (action === 'saveFollowup') {
      if (!school) throw new Error('اختر المدرسة');
      if (!String(p.title || '').trim()) throw new Error('اكتب المطلوب');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.due || '')) throw new Error('حدد الموعد');
      return { id: p.client_id, school_id: school.id, school: school.name, contact: p.contact || '', title: String(p.title).trim(), due: p.due, notes: p.notes || '',
        state: 'مفتوحة', created_at: nowStr(), created_by: me.name, pending: 'نعم', label: 'متابعة: ' + String(p.title).trim() + ' – ' + school.name };
    }
    if (action === 'saveSample') {
      if (!school) throw new Error('اختر المدرسة');
      if (!/^\d{4}-\d{2}-\d{2}$/.test(p.date || '')) throw new Error('حدد تاريخ العينة');
      var ct = p.contact_id ? findIn(d.contacts, p.contact_id) : null, bk2 = p.book_id ? findIn(d.books, p.book_id) : null, why = [];
      if (!ct) why.push('المشرف «' + (p.contact || '') + '» مش موجود في جهات الاتصال');
      if (!bk2) why.push('الكتاب «' + (p.book || '') + '» مش موجود في الكتالوج');
      return { id: p.client_id, date: p.date, date_note: '', school_id: school.id, school: school.name, contact_id: ct ? ct.id : '', contact: ct ? ct.name : String(p.contact || '').trim(),
        book_id: bk2 ? bk2.id : '', book: bk2 ? bk2.title : String(p.book || '').trim(), series: bk2 ? bk2.series || '' : '', year: '', notes: p.notes || '',
        needs_confirm: why.length ? 'نعم' : '', confirm_note: why.join('، '), source: 'تسجيل عينة', created_at: nowStr(), created_by: me.name, pending: 'نعم',
        label: 'عينة: ' + (bk2 ? bk2.title : p.book) + ' – ' + school.name };
    }
    if (action === 'followupAction') {
      var f = copy(findIn(d.followups, p.id)); if (!f.id) throw new Error('المتابعة غير موجودة');
      var sch = copy(findIn(d.schools, f.school_id));
      if (p.op === 'done') { f.state = 'تمت'; f.done_at = nowStr(); f.done_by = me.name; if (p.notes) f.notes = (f.notes ? f.notes + '\n' : '') + p.notes; if (!sch.last_contact || sch.last_contact < todayStr()) sch.last_contact = todayStr(); }
      else if (p.op === 'postpone') { f.state = 'مفتوحة'; f.due = p.to || addDays(todayStr(), Number(p.days || 7)); }
      else if (p.op === 'cancel') { f.state = 'ملغاة'; f.done_at = nowStr(); f.done_by = me.name; }
      else if (p.op === 'reopen') { f.state = 'مفتوحة'; f.done_at = ''; f.done_by = ''; }
      f.pending = 'نعم';
      var names = { done: 'إنهاء', postpone: 'تأجيل', cancel: 'إلغاء', reopen: 'إعادة فتح' };
      return { followup: f, school: sch, label: names[p.op] + ' متابعة: ' + f.title + ' – ' + f.school };
    }
    throw new Error(NET_ONLY);
  }

  function saveCopy() {
    var s = S();
    if (s.d && s.me) return R.kv.set('data:' + s.me.id, s.d).catch(function () {});
    return Promise.resolve();
  }

  /** Answers one google.script.run.api(token, action, payload) call. Resolves with the JSON text api() returns. */
  function transport(token, action, payload) {
    payload = prepare(action, payload || {});
    // signing out clears the device first, so it also works without internet
    var pre = action === 'logout' ? R.kv.forget() : token ? R.kv.set('token', token) : Promise.resolve();
    if (action === 'data' && token) pre = pre.then(function () { return syncNow({ quiet: true }).catch(function () {}); });
    return pre.then(function () { return R.post(API, token, action, payload); }).then(function (res) {
      setOnline(true);
      if (res.ok && res.data && (action === 'login' || action === 'setup' || action === 'resetWithLink')) return R.kv.forget(res.data.user.id).then(function () { return R.kv.set('me', res.data.user); }).then(function () { return R.kv.set('token', res.data.token); }).then(function () { return res; });
      if (res.ok && action === 'data' && S().token !== token) return res; // signed out while loading: keep nothing
      if (res.ok && action === 'data') return R.kv.set('me', res.data.me).then(function () { return R.kv.set('data:' + res.data.me.id, res.data); }).then(function () { return R.kv.set('syncedAt', nowStr()); }).then(function () { return res; });
      if (res.expired) R.kv.del('token');
      return res;
    }).then(function (res) { return JSON.stringify(res); }, function (e) {
      if (!e.network) throw e;
      setOnline(false);
      return offlineAnswer(token, action, payload);
    });
  }

  function offlineAnswer(token, action, payload) {
    if (action === 'status') return R.kv.get('me').then(function (me) { return JSON.stringify({ ok: true, data: { ready: true, offline: true, me: me || null } }); });
    if (action === 'data') {
      return R.kv.get('me').then(function (me) { return me && token ? R.kv.get('data:' + me.id) : null; }).then(function (d) {
        if (!d) throw new Error('مفيش إنترنت، ومفيش نسخة من البيانات على الجهاز لسه. افتح التطبيق مرة وانت متصل.');
        return JSON.stringify({ ok: true, data: d });
      });
    }
    if (action === 'login' || action === 'setup') throw new Error('تسجيل الدخول محتاج إنترنت.');
    if (action === 'logout') return Promise.resolve(JSON.stringify({ ok: true, data: true }));
    if (!QUEUE[action] || !QUEUE[action](payload)) throw new Error(NET_ONLY);
    var result = optimistic(action, payload), label = result.label; delete result.label;
    return R.outbox.add({ uid: (S().me || {}).id, action: action, payload: payload, label: label }).then(function () {
      bar.flash('اتحفظ على الجهاز، وهيتبعت أول ما النت يرجع');
      askBackgroundSync();
      refreshBar();
      return JSON.stringify({ ok: true, data: result, queued: true });
    });
  }

  /* ---------- google.script.run stand-in ---------- */
  function Runner(ok, fail) { this.ok = ok; this.fail = fail; }
  Runner.prototype.withSuccessHandler = function (f) { return new Runner(f, this.fail); };
  Runner.prototype.withFailureHandler = function (f) { return new Runner(this.ok, f); };
  Runner.prototype.api = function (token, action, payload) {
    var self = this;
    transport(token, action, payload).then(function (text) {
      if (self.ok) self.ok(text);
      if (action !== 'data') setTimeout(saveCopy, 0); // keep the device copy in step with what the screen shows
    }, function (e) { if (self.fail) self.fail(e); });
  };
  window.google = { script: { run: new Runner(), url: { getLocation: function (cb) {
    var q = {}; new URLSearchParams(location.search).forEach(function (v, k) { q[k] = v; });
    setTimeout(function () { cb({ parameter: q }); if (q.reset) history.replaceState(null, '', location.pathname); }, 0);
  } } } };

  /* ---------- sending the outbox ---------- */
  function syncNow(opts) {
    opts = opts || {};
    return R.flush(API, { retry: opts.retry }).then(function (r) {
      if (r.offline) setOnline(false);
      else setOnline(true);
      refreshBar(r);
      if (r.sent && !opts.quiet) reloadData();
      return r;
    });
  }
  /** After sending: fresh data from the server, shown again only when no form is open. */
  function reloadData() {
    var s = S();
    if (!s.token || typeof window.load !== 'function') return;
    window.load().then(function () {
      var calm = ['home', 'schools', 'school', 'contacts', 'visits', 'followups'].indexOf(s.view) >= 0 && !document.getElementById('modal') &&
        !(document.activeElement && /INPUT|TEXTAREA|SELECT/.test(document.activeElement.tagName));
      if (calm) window.render();
    }).catch(function () {});
  }
  function askBackgroundSync() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.ready.then(function (reg) { if (reg.sync) return reg.sync.register('rs-outbox'); }).catch(function () {});
  }

  /* ---------- status bar: offline, waiting items, problems, install, update ---------- */
  var online = navigator.onLine !== false;
  function setOnline(v) { if (online !== v) { online = v; refreshBar(); } }
  var bar = {
    el: null,
    ensure: function () {
      if (this.el && document.documentElement.contains(this.el)) return this.el;
      var el = document.createElement('div'); el.id = 'rs-bar'; el.setAttribute('role', 'status'); el.setAttribute('aria-live', 'polite');
      document.documentElement.appendChild(el); this.el = el; return el;
    },
    flash: function (msg) {
      var t = document.createElement('div'); t.className = 'toast'; t.textContent = msg;
      document.documentElement.appendChild(t); setTimeout(function () { t.remove(); }, 4000);
    }
  };
  var installEvt = null, waitingSW = null;
  function refreshBar() {
    return R.outbox.list().then(function (items) {
      var me = (S().me || {}).id, mine = items.filter(function (i) { return !i.uid || !me || i.uid === me; });
      var bad = mine.filter(function (i) { return i.state !== 'pending'; }).length, wait = mine.length - bad;
      return R.kv.get('syncedAt').then(function (at) {
        var parts = [];
        if (!online) parts.push('<span class="rs-off">📴 غير متصل' + (at ? ' · آخر تحديث ' + at.slice(8, 10) + '/' + at.slice(5, 7) + ' ' + at.slice(11, 16) : '') + '</span>');
        if (wait) parts.push('<button class="rs-chip" onclick="RSApp.panel()">⏳ ' + wait + ' في انتظار الإرسال</button>' + (online ? '<button class="rs-chip" onclick="RSApp.sync()">إرسال الآن</button>' : ''));
        if (bad) parts.push('<button class="rs-chip rs-bad" onclick="RSApp.panel()">⚠ ' + bad + ' محتاج مراجعتك</button>');
        if (waitingSW) parts.push('<button class="rs-chip" onclick="RSApp.update()">⟳ نسخة جديدة – تحديث</button>');
        if (installEvt) parts.push('<button class="rs-chip" onclick="RSApp.install()">⬇ تثبيت التطبيق</button>');
        else if (iosHint()) parts.push('<button class="rs-chip" onclick="RSApp.iosHelp()">⬇ تثبيت على iPhone</button>');
        var el = bar.ensure(); el.innerHTML = parts.join(''); el.hidden = !parts.length;
      });
    }).catch(function () {});
  }
  function isStandalone() { return window.matchMedia('(display-mode: standalone)').matches || navigator.standalone === true; }
  function iosHint() { return /iPhone|iPad|iPod/.test(navigator.userAgent) && !isStandalone() && localStorage.getItem('rs_ios_hint') !== 'no'; }

  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function overlay(html) {
    var old = document.getElementById('rs-panel'); if (old) old.remove();
    var w = document.createElement('div'); w.id = 'rs-panel'; w.innerHTML = '<div class="rs-box">' + html + '</div>';
    w.addEventListener('click', function (e) { if (e.target === w) w.remove(); });
    document.documentElement.appendChild(w);
  }
  var STATE_AR = { pending: 'في الانتظار', failed: 'اترفض من السيرفر', conflict: 'تعارض مع تعديل على السيرفر' };
  window.RSApp = {
    sync: function () { return syncNow({}); },
    panel: function () {
      R.outbox.list().then(function (items) {
        overlay('<h3>طابور الإرسال (Outbox)</h3><p class="small muted">اللي اتسجل من غير نت بيتبعت بالترتيب أول ما النت يرجع.' +
          (/iPhone|iPad|iPod/.test(navigator.userAgent) ? ' على iPhone الإرسال بيحصل وانت فاتح التطبيق بس.' : '') + '</p>' +
          (items.length ? items.map(function (i) {
            return '<div class="rs-item"><b>' + esc(i.label || i.action) + '</b><div class="xs muted">' + esc(i.created.slice(0, 16).replace('T', ' ')) + ' · ' + STATE_AR[i.state] + '</div>' +
              (i.error ? '<div class="note ' + (i.state === 'conflict' ? 'warn' : 'bad') + ' small">' + esc(i.error) + '</div>' : '') +
              (i.state !== 'pending' ? '<div class="row"><button class="btn s" onclick="RSApp.retry(' + i.seq + ')">إعادة المحاولة</button><button class="btn s g" onclick="RSApp.keep(' + i.seq + ')">ما تبعتهوش</button></div>' : '') + '</div>';
          }).join('') : '<p>مفيش حاجة مستنية.</p>') +
          '<div class="row" style="margin-top:12px"><button class="btn p" onclick="RSApp.sync().then(function(){RSApp.panel()})">إرسال الآن</button><button class="btn" onclick="document.getElementById(\'rs-panel\').remove()">إغلاق</button></div>');
      });
    },
    retry: function (seq) { return R.flush(API, { retry: seq }).then(function (r) { refreshBar(); if (r.sent) reloadData(); RSApp.panel(); }); },
    keep: function (seq) {
      if (!confirm('مش هيتبعت للسيرفر، وهيفضل محفوظ على الجهاز في «اللي اتشال من الطابور». متأكد؟')) return;
      R.outbox.list().then(function (l) { var it = l.filter(function (x) { return x.seq === seq; })[0]; return it && R.outbox.keep(it); }).then(function () { refreshBar(); RSApp.panel(); });
    },
    install: function () { if (!installEvt) return; installEvt.prompt(); installEvt.userChoice.then(function () { installEvt = null; refreshBar(); }); },
    iosHelp: function () {
      overlay('<h3>تثبيت Redsea Connect على iPhone</h3><ol class="small"><li>افتح الرابط من <b>Safari</b>.</li><li>اضغط زرار المشاركة <b>Share</b> (المربع اللي طالع منه سهم).</li>' +
        '<li>اختار <b>Add to Home Screen</b> (إضافة إلى الشاشة الرئيسية).</li><li>اضغط <b>Add</b>. الأيقونة هتظهر على الشاشة، وافتح البرنامج منها.</li></ol>' +
        '<p class="small muted">على iPhone مفيش إرسال في الخلفية: اللي اتسجل من غير نت بيتبعت لما تفتح التطبيق والنت شغال.</p>' +
        '<div class="row"><button class="btn p" onclick="document.getElementById(\'rs-panel\').remove()">تمام</button><button class="btn g" onclick="localStorage.setItem(\'rs_ios_hint\',\'no\');document.getElementById(\'rs-panel\').remove();RSApp.refresh()">ما تظهرش تاني</button></div>');
    },
    update: function () { if (waitingSW) waitingSW.postMessage('skipWaiting'); },
    refresh: refreshBar
  };

  /* ---------- events ---------- */
  window.addEventListener('online', function () { online = true; syncNow({}); });
  window.addEventListener('offline', function () { setOnline(false); });
  document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible' && S().token) syncNow({}); });
  setInterval(function () { if (S().token && online) R.outbox.list().then(function (l) { if (l.some(function (i) { return i.state === 'pending'; })) syncNow({}); }); }, 60000);
  window.addEventListener('beforeinstallprompt', function (e) { e.preventDefault(); installEvt = e; refreshBar(); });
  window.addEventListener('appinstalled', function () { installEvt = null; refreshBar(); });
  window.addEventListener('load', function () {
    refreshBar();
  });

  if ('serviceWorker' in navigator && !window.RS_NO_SW) {
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      var watch = function (w) { if (!w) return; w.addEventListener('statechange', function () { if (w.state === 'installed' && navigator.serviceWorker.controller) { waitingSW = w; refreshBar(); } }); };
      if (reg.waiting && navigator.serviceWorker.controller) { waitingSW = reg.waiting; refreshBar(); }
      reg.addEventListener('updatefound', function () { watch(reg.installing); });
    }).catch(function () {});
    var reloaded = false;
    navigator.serviceWorker.addEventListener('controllerchange', function () { if (waitingSW && !reloaded) { reloaded = true; location.reload(); } });
    navigator.serviceWorker.addEventListener('message', function (e) { if (e.data && e.data.type === 'synced') { refreshBar(); if (e.data.sent) reloadData(); } });
  }
  if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {}); // ask the browser not to clear the device copy
})();
