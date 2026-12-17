(function () {
  'use strict';
  function init() {
    var data = window.CARDS_DATA;
    var grid = document.getElementById('cardGrid');
    if (!data || !grid) return;
    var cardEls = Array.prototype.slice.call(grid.querySelectorAll('.lib-card'));
    var lightbox = document.getElementById('cardLightbox');
    if (!lightbox) return;
    var artEl = document.getElementById('lightboxArt');
    var titleEl = document.getElementById('lightboxTitle');
    var metaEl = document.getElementById('lightboxMeta');
    var closeBtn = lightbox.querySelector('.lightbox-close');
    var prevBtn = document.getElementById('lightboxPrev');
    var nextBtn = document.getElementById('lightboxNext');
    var viewBtns = Array.prototype.slice.call(document.querySelectorAll('.segmented [data-view]'));
    var visible = cardEls.slice();
    var current = null;
    var lastFocus = null;
    var metaByNum = {};
    data.cards.forEach(function (c) { metaByNum[String(c.n)] = c; });
    function esc(s) {
      return String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/\x22/g, '&quot;');
    }
    function pad(n) { return String(n).padStart(2, '0'); }
    function applyView(view) {
      view = (view === 'ability' || view === 'egg') ? view : 'all';
      visible = [];
      cardEls.forEach(function (el) {
        var isEgg = el.getAttribute('data-egg') === '1';
        var show = view === 'all'
          || (view === 'ability' && !!el.getAttribute('data-ability'))
          || (view === 'egg' && isEgg);
        el.hidden = !show;
        if (show) visible.push(el);
      });
      viewBtns.forEach(function (b) {
        var on = b.getAttribute('data-view') === view;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
    }
    function openCard(el) {
      if (!el) return;
      var num = el.getAttribute('data-num');
      var m = metaByNum[num];
      if (!m) return;
      current = el;
      lastFocus = document.activeElement;
      artEl.innerHTML = `<img src='cards/${pad(num)}.svg?v=7' alt='${esc(m.title)} 卡面'>`;
      titleEl.textContent = m.title;
      var rows = [
        ['工段', m.stage_cn],
        ['张数', '×' + m.copies],
        ['处置能力', m.abilityLabel || '无']
      ];
      metaEl.innerHTML = rows.map(function (r) { return `<div><dt>${esc(r[0])}</dt><dd>${esc(r[1])}</dd></div>`; }).join('');
      prevBtn.disabled = visible.length < 2;
      nextBtn.disabled = visible.length < 2;
      lightbox.hidden = false;
      document.documentElement.style.overflow = 'hidden';
      closeBtn.focus();
    }
    function closeCard() {
      if (lightbox.hidden) return;
      lightbox.hidden = true;
      document.documentElement.style.overflow = '';
      if (lastFocus && lastFocus.focus) lastFocus.focus({ preventScroll: true });
      current = null;
    }
    function step(dir) {
      if (visible.length < 2) return;
      var idx = visible.indexOf(current);
      if (idx === -1) idx = 0;
      openCard(visible[(idx + dir + visible.length) % visible.length]);
    }
    cardEls.forEach(function (el) { el.addEventListener('click', function () { openCard(el); }); });
    viewBtns.forEach(function (b) { b.addEventListener('click', function () { applyView(b.getAttribute('data-view')); }); });
    lightbox.addEventListener('click', function (e) {
      if (e.target.closest('[data-close]')) closeCard();
    });
    prevBtn.addEventListener('click', function () { step(-1); });
    nextBtn.addEventListener('click', function () { step(1); });
    document.addEventListener('keydown', function (e) {
      if (lightbox.hidden) return;
      if (e.key === 'Escape') { e.preventDefault(); closeCard(); }
      else if (e.key === 'ArrowLeft') { e.preventDefault(); step(-1); }
      else if (e.key === 'ArrowRight') { e.preventDefault(); step(1); }
    });
    applyView('all');
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
