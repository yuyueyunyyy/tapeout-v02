/* 首页：三张能力卡的扇形预览 —— 悬停 / 点按 / 方向键切换焦点，点击进入卡牌库 */
(function () {
  'use strict';

  var ARROW = '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m12 5 7 7-7 7"/></svg>';

  var ICONS = {
    self: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M19.4 12a7.4 7.4 0 1 1-2.2-5.3"/><path d="M19.6 3.9v3.6h-3.6"/><path d="M8.6 12.3l2.3 2.3 4.5-4.9"/></svg>',
    audit: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="10.6" cy="10.6" r="6.5"/><path d="M15.4 15.4 21 21"/><path d="M7.9 10.7l1.9 1.9 3.5-3.9"/></svg>',
    swap: '<svg viewBox="0 0 24 24" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8.6h15"/><path d="M15.4 4.9L19.1 8.6l-3.7 3.7"/><path d="M20 15.4H5"/><path d="M8.6 11.7L4.9 15.4l3.7 3.7"/></svg>'
  };

  var ORDER = ['07', '09', '12'];
  var CARDS = {
    '07': { no: '07', title: 'AI 写的 RTL', ability: '自查', key: 'self', desc: '偷偷看自己一张暗置牌。' },
    '09': { no: '09', title: '口头承诺', ability: '审计', key: 'audit', desc: '偷偷看任意对手一张暗置牌。' },
    '12': { no: '12', title: '先发后测', ability: '换手', key: 'swap', desc: '与对手交换一张牌，双方都不看牌面。' }
  };

  var fan = document.getElementById('hmFan');
  if (!fan) return;

  var cards = Array.prototype.slice.call(fan.querySelectorAll('.hm-card'));
  if (!cards.length) return;

  var infoEl = document.getElementById('hmInfo');
  var infoNo = document.getElementById('hmInfoNo');
  var infoAbility = document.getElementById('hmInfoAbility');
  var infoTitle = document.getElementById('hmInfoTitle');
  var infoDesc = document.getElementById('hmInfoDesc');
  var infoLink = document.getElementById('hmInfoLink');
  var statusEl = document.getElementById('hmStatus');

  var current = fan.getAttribute('data-active') || '09';
  if (!CARDS[current]) current = '09';
  var lastInput = 'pointer';
  var suppressClickUntil = 0;
  var swipe = null;

  function setActive(no) {
    var data = CARDS[no];
    if (!data) return;
    var changed = no !== current;
    current = no;
    fan.setAttribute('data-active', no);

    for (var i = 0; i < cards.length; i++) {
      var el = cards[i];
      if (el.getAttribute('data-card') === no) el.classList.add('is-active');
      else el.classList.remove('is-active');
    }

    if (infoNo) infoNo.textContent = data.no;
    if (infoTitle) infoTitle.textContent = data.title;
    if (infoAbility) {
      infoAbility.setAttribute('data-ability', data.key);
      infoAbility.innerHTML = ICONS[data.key] + '<span>' + data.ability + '</span>';
    }
    if (infoDesc) infoDesc.textContent = data.desc;
    if (infoLink) {
      infoLink.setAttribute('aria-label', '在卡牌库查看 ' + data.no + ' 号卡 ' + data.title);
      infoLink.innerHTML = '查看 ' + data.no + ' 号卡' + ARROW;
    }
    if (changed) {
      if (infoEl) {
        infoEl.classList.remove('is-swap');
        void infoEl.offsetWidth;
        infoEl.classList.add('is-swap');
      }
      if (statusEl) {
        statusEl.textContent = '当前预览：' + data.no + ' 号卡 ' + data.title + '，' + data.ability + '——' + data.desc;
      }
    }
  }

  function focusCard(no) {
    for (var i = 0; i < cards.length; i++) {
      if (cards[i].getAttribute('data-card') === no) {
        cards[i].focus();
        return;
      }
    }
  }

  /* 区分键盘焦点与指针焦点：只有键盘 Tab / 方向键移入卡面时才自动切换焦点 */
  document.addEventListener('pointerdown', function () { lastInput = 'pointer'; }, true);
  document.addEventListener('keydown', function () { lastInput = 'keyboard'; }, true);

  cards.forEach(function (el) {
    var no = el.getAttribute('data-card');

    /* 鼠标 / 触控笔悬停：立即预览该卡；触屏 pointerenter 不处理，交给点按逻辑 */
    el.addEventListener('pointerenter', function (e) {
      if (e.pointerType === 'touch') return;
      setActive(no);
    });

    /* 键盘 Tab 进入卡面：切换焦点（鼠标点击产生的 focus 不触发） */
    el.addEventListener('focus', function () {
      if (lastInput === 'keyboard') setActive(no);
    });
  });

  /* 点击：非当前卡 → 只切换焦点；当前卡 → 跟随链接进入 cards.html */
  fan.addEventListener('click', function (e) {
    var cardEl = e.target && e.target.closest ? e.target.closest('.hm-card') : null;
    if (!cardEl || !fan.contains(cardEl)) return;
    if (Date.now() < suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    var no = cardEl.getAttribute('data-card');
    if (no !== current) {
      setActive(no);
      /* 键盘 / 读屏激活（detail === 0）：同步焦点后直接进入卡牌库；
         鼠标 / 触屏第一次点按（detail >= 1）：只切换焦点 */
      if (e.detail !== 0) e.preventDefault();
    }
    /* no === current：放行 <a href="cards.html"> 的默认跳转 */
  });

  /* 触屏横向滑动：左滑看下一张，右滑看上一张 */
  fan.addEventListener('pointerdown', function (e) {
    if (e.pointerType !== 'touch') return;
    swipe = { x: e.clientX, y: e.clientY };
  });
  fan.addEventListener('pointerup', function (e) {
    if (!swipe || e.pointerType !== 'touch') return;
    var dx = e.clientX - swipe.x;
    var dy = e.clientY - swipe.y;
    swipe = null;
    if (Math.abs(dx) < 36 || Math.abs(dx) < Math.abs(dy) * 1.25) return;
    var idx = ORDER.indexOf(current);
    var next = (idx + (dx < 0 ? 1 : -1) + ORDER.length) % ORDER.length;
    suppressClickUntil = Date.now() + 480;
    setActive(ORDER[next]);
  });
  fan.addEventListener('pointercancel', function () { swipe = null; });

  /* 键盘：← → ↑ ↓ / Home / End 切换；Enter / 空格进入卡牌库 */
  fan.addEventListener('keydown', function (e) {
    var cardEl = e.target && e.target.closest ? e.target.closest('.hm-card') : null;
    if (!cardEl) return;
    var no = cardEl.getAttribute('data-card');
    var idx = ORDER.indexOf(no);
    if (idx < 0) return;
    var key = e.key;

    if (key === 'ArrowRight' || key === 'ArrowDown') {
      e.preventDefault();
      focusCard(ORDER[(idx + 1) % ORDER.length]);
    } else if (key === 'ArrowLeft' || key === 'ArrowUp') {
      e.preventDefault();
      focusCard(ORDER[(idx - 1 + ORDER.length) % ORDER.length]);
    } else if (key === 'Home') {
      e.preventDefault();
      focusCard(ORDER[0]);
    } else if (key === 'End') {
      e.preventDefault();
      focusCard(ORDER[ORDER.length - 1]);
    } else if (key === 'Enter') {
      /* 若焦点卡与当前预览不一致，先对齐焦点，再让原生链接跳转 */
      setActive(no);
    } else if (key === ' ' || key === 'Spacebar') {
      e.preventDefault();
      setActive(no);
      window.location.href = cardEl.getAttribute('href') || 'cards.html';
    }
  });

  setActive(current);
})();
