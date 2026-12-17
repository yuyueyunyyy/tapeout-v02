(function () {
  'use strict';
  var toastEl = null;
  var toastTimer = null;
  function ready(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn);
    else fn();
  }
  function ensureToast() {
    if (toastEl) return toastEl;
    toastEl = document.getElementById('toast');
    if (!toastEl) {
      toastEl = document.createElement('div');
      toastEl.className = 'toast';
      toastEl.setAttribute('role', 'status');
      toastEl.setAttribute('aria-live', 'polite');
      document.body.appendChild(toastEl);
    }
    return toastEl;
  }
  function toast(msg) {
    var el = ensureToast();
    el.textContent = msg;
    el.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.classList.remove('is-show'); }, 2800);
  }
  function copyText(text, onDone) {
    var done = function () { if (onDone) onDone(true); };
    if (navigator.clipboard && window.isSecureContext) {
      navigator.clipboard.writeText(text).then(done, function () { fallback(); });
    } else { fallback(); }
    function fallback() {
      try {
        var ta = document.createElement('textarea');
        ta.value = text; ta.setAttribute('readonly', '');
        ta.style.position = 'fixed'; ta.style.left = '-9999px'; ta.style.top = '0';
        document.body.appendChild(ta); ta.select();
        var ok = document.execCommand('copy');
        document.body.removeChild(ta);
        if (onDone) onDone(!!ok);
      } catch (e) { if (onDone) onDone(false); }
    }
  }
  function renderQr(el, url) {
    if (!el || typeof qrcode !== 'function') return false;
    try {
      var qr = qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      el.innerHTML = qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
      return true;
    } catch (e) { return false; }
  }
  function setupHomeShare() {
    var cfg = window.SITE_CONFIG || {};
    var lanUrl = cfg.lanUrl || '';
    var publicUrl = cfg.publicUrl || '';
    var publicAltUrl = cfg.publicAltUrl || '';
    var isLocal = location.hostname === 'localhost' || location.hostname === '127.0.0.1' || location.hostname === '[::1]';
    if (!lanUrl && /^https?:$/.test(location.protocol) && !isLocal) {
      lanUrl = location.origin + location.pathname.replace(/index\.html$/, '');
    }
    var lanEl = document.getElementById('lanUrl');
    var qrLan = document.getElementById('qrLan');
    var pubWrap = document.getElementById('publicShare');
    var pubEl = document.getElementById('publicUrl');
    var qrPub = document.getElementById('qrPublic');
    var altWrap = document.getElementById('publicAltShare');
    var altEl = document.getElementById('publicAltUrl');
    var qrPubAlt = document.getElementById('qrPublicAlt');
    if (lanEl) {
      if (lanUrl) {
        lanEl.textContent = lanUrl;
        renderQr(qrLan, lanUrl);
      } else {
        lanEl.textContent = '未配置局域网地址';
        if (qrLan) qrLan.innerHTML = `<span class='qr-placeholder'>启动本地站点后显示</span>`;
      }
    }
    if (pubWrap && publicUrl) {
      pubWrap.hidden = false;
      if (pubEl) pubEl.textContent = publicUrl;
      renderQr(qrPub, publicUrl);
    }
    if (altWrap && publicAltUrl) {
      altWrap.hidden = false;
      if (altEl) altEl.textContent = publicAltUrl;
      renderQr(qrPubAlt, publicAltUrl);
    }
    var copyBtn = document.getElementById('copyShareUrl');
    if (copyBtn) {
      copyBtn.textContent = '复制分享地址';
      copyBtn.addEventListener('click', function () {
        var target = publicUrl || lanUrl || '';
        if (!target) { toast('还没有可复制的分享地址，请先启动本地站点。'); return; }
        copyText(target, function (ok) { toast(ok ? '分享地址已复制' : '复制失败，请长按网址手动复制。'); });
      });
    }
  }
  function buildTabBar(page) {
    if (document.querySelector('.app-tabbar')) return;
    var tabs = [
      { key: 'home', href: 'index.html', label: '首页', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 10.5 12 3.8l8.5 6.7"/><path d="M5.8 9.5v10.7h12.4V9.5"/><path d="M9.7 20.2v-5.6h4.6v5.6"/></svg>' },
      { key: 'rules', href: 'rules.html', label: '规则', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 4.2h11.2A2.4 2.4 0 0 1 19.6 6.6v12.8H7.2A2.6 2.6 0 0 0 4.6 22"/><path d="M4.6 22V7A2.8 2.8 0 0 1 7.4 4.2"/><path d="M4.6 19.4A2.6 2.6 0 0 1 7.2 16.8h12.4"/></svg>' },
      { key: 'cards', href: 'cards.html', label: '卡牌', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.2" y="6.6" width="12.2" height="14.2" rx="2.6"/><path d="M8.2 3.6h8.8A2.8 2.8 0 0 1 19.8 6.4v10.4"/><path d="M7.4 11.2h5.8M7.4 14.6h4.2"/></svg>' },
      { key: 'play', href: 'play.html', label: '游玩', icon: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.8" y="3.8" width="16.4" height="16.4" rx="4.6"/><path d="M9.8 8.6 16 12l-6.2 3.4Z"/></svg>' },
    ];
    var bar = document.createElement('nav');
    bar.className = 'app-tabbar';
    bar.setAttribute('aria-label', '底部导航');
    tabs.forEach(function (t) {
      var a = document.createElement('a');
      a.className = 'app-tab' + (t.key === page ? ' is-active' : '');
      a.href = t.href;
      if (t.key === page) a.setAttribute('aria-current', 'page');
      a.innerHTML = t.icon + '<span>' + t.label + '</span>';
      bar.appendChild(a);
    });
    document.body.appendChild(bar);
  }
  function applyCredit() {
    document.querySelectorAll('.site-footer .fine').forEach(function (el) {
      if (el.textContent.indexOf('雨月云') === -1) el.textContent = el.textContent + ' · 设计：雨月云';
    });
  }
  ready(function () {
    var page = document.body.getAttribute('data-page');
    applyCredit();
    document.querySelectorAll('.site-nav a[data-nav]').forEach(function (a) {
      if (a.getAttribute('data-nav') === page) a.classList.add('is-active');
    });
    document.addEventListener('click', function (e) {
      var el = e.target.closest ? e.target.closest('[data-soon]') : null;
      if (!el) return;
      e.preventDefault();
      toast(el.getAttribute('data-soon') || '这个入口暂未开放。');
    });
    setupHomeShare();
    buildTabBar(page);
  });
  window.SiteUI = { toast: toast, copyText: copyText };
})();