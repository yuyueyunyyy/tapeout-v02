(function () {
  'use strict';
  var Engine = window.Engine;
  var DATA = window.CARDS_DATA;
  var rootEl = document.getElementById('playMain') || document.getElementById('main');
  var modalRoot = document.getElementById('gameModal');
  var modalTitle = document.getElementById('gameModalTitle');
  var modalBody = document.getElementById('gameModalBody');
  var modalActions = document.getElementById('gameModalActions');
  var modalClose = document.getElementById('gameModalClose');
  var toastEl = document.getElementById('toast');
  if (!Engine || !DATA || !rootEl || !modalRoot) {
    if (rootEl) rootEl.innerHTML = `<div class='page'><p>试玩脚本没有加载成功，请刷新页面后再试。</p></div>`;
    return;
  }
  var META = {};
  DATA.cards.forEach(function (c) { META[c.n] = c; });
  var AI_PERSONAS = [
    { key: 'ai-1', name: 'AI 小芯' },
    { key: 'ai-2', name: 'AI 小审' },
    { key: 'ai-3', name: 'AI 小换' }
  ];
  var SAVE_KEY = 'tapeout_v0.2_local_save';
  var LEGACY_SAVE_KEY = 'tapeout_v0.1_local_save';
  var G = null;
  var ctx = null;
  var toastTimer = null;
  var modalDismissible = false;
  var modalOnDismiss = null;
  var lastFocus = null;
  var libFilter = 'all';
  var VIEWER = null;
  var ROOM = null;
  var ACTION_LOG = [];
  var PENDING_LOG = [];
  var LOG_SEQ = 0;
  var aiTimer = null;
  var aiRunToken = 0;
  var SETUP_MODE = 'local';
  var SETUP_NET = 'online';
  var LOCAL_SETUP_COUNT = 4;
  var LOCAL_SETUP_TYPES = [false, false, false, false];
  var SETUP_JOIN = '';
  var SETUP_HOST_NAME = '';
  var SETUP_JOIN_NAME = '';
  var SETUP_JOIN_CODE = '';
  var ALLOW_UNLOAD = false;
  var SETUP_ROOMS = [];
  var SETUP_ROOMS_LOADING = false;
  var SETUP_ROOMS_ERROR = '';
  var SETUP_ROOM_STATUS = '';
  var SETUP_BUSY = false;
  var SETUP_ROOMS_SEQ = 0;

  function esc(v) {
    return String(v == null ? '' : v)
      .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
      .replace(/\x22/g, '&quot;').replace(/'/g, '&#39;');
  }
  function nn(n) { return String(n).padStart(2, '0'); }
  function meta(rank) { return META[rank]; }
  function toast(msg) {
    if (!toastEl) return;
    toastEl.textContent = msg;
    toastEl.classList.add('is-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { toastEl.classList.remove('is-show'); }, 2600);
  }
  function saveGame() {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(G)); } catch (e) {}
  }
  function clearSaved() {
    try { localStorage.removeItem(SAVE_KEY); localStorage.removeItem(LEGACY_SAVE_KEY); } catch (e) {}
  }
  function loadGame() {
    try {
      var raw = localStorage.getItem(SAVE_KEY) || localStorage.getItem(LEGACY_SAVE_KEY);
      if (!raw) return null;
      var s = JSON.parse(raw);
      if (!s || s.version !== Engine.SAVE_VERSION) return null;
      if (!Array.isArray(s.players) || s.players.length < 2) return null;
      if (['peek', 'turn', 'gameover'].indexOf(s.phase) === -1) return null;
      return s;
    } catch (e) { return null; }
  }
  function setInGame(on) {
    // 只切换页面状态，不在这里滚动：各渲染函数自行决定保持还是回到顶部
    document.body.classList.toggle('in-game', !!on);
  }

  /* ---------------- modal ---------------- */
  function openModal(opts) {
    closeModal(true);
    modalTitle.textContent = opts.title || '';
    modalBody.innerHTML = opts.bodyHtml || '';
    modalActions.innerHTML = '';
    (opts.actions || []).forEach(function (a) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = 'btn ' + (a.kind === 'primary' ? 'btn-primary' : a.kind === 'danger' ? 'btn-danger' : 'btn-ghost');
      b.textContent = a.label;
      b.disabled = !!a.disabled;
      b.addEventListener('click', function () { closeModal(true); if (a.onClick) a.onClick(); });
      modalActions.appendChild(b);
    });
    modalDismissible = !!opts.dismissible;
    modalOnDismiss = opts.onDismiss || null;
    modalClose.hidden = !modalDismissible;
    modalRoot.hidden = false;
    document.body.classList.add('modal-open');
    lastFocus = document.activeElement;
    var panel = modalRoot.querySelector('.modal-panel');
    if (panel) { panel.classList.toggle('is-wide', !!opts.wide); panel.scrollTop = 0; if (panel.focus) panel.focus({ preventScroll: true }); }
  }
  function closeModal(silent) {
    if (!modalRoot || modalRoot.hidden) { modalDismissible = false; modalOnDismiss = null; return; }
    modalRoot.hidden = true;
    document.body.classList.remove('modal-open');
    var cb = modalOnDismiss;
    modalOnDismiss = null;
    modalDismissible = false;
    if (!silent && cb) cb();
    if (lastFocus && lastFocus.focus) { try { lastFocus.focus({ preventScroll: true }); } catch (e) {} }
    lastFocus = null;
  }
  function bindModal() {
    modalClose.addEventListener('click', function () { closeModal(false); });
    modalBody.addEventListener('click', function (e) {
      var tab = e.target.closest ? e.target.closest('[data-lib-filter]') : null;
      if (tab) { applyLibFilter(tab.getAttribute('data-lib-filter')); return; }
      var cardBtn = e.target.closest ? e.target.closest('[data-lib-card]') : null;
      if (cardBtn) { openCardLibraryDetail(Number(cardBtn.getAttribute('data-lib-card'))); return; }
    });
    modalRoot.querySelector('.modal-backdrop').addEventListener('click', function () { if (modalDismissible) closeModal(false); });
    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape' && !modalRoot.hidden && modalDismissible) closeModal(false);
    });
  }

  /* ---------------- avatars ---------------- */
  function humanAvatarKey(order) { return 'player-' + ((order % 4) + 1); }
  function aiPersona(order) { return AI_PERSONAS[order % AI_PERSONAS.length]; }
  function avatarSrc(key) { return 'assets/img/avatars/' + (key || 'player-1') + '.svg'; }
  function playerAvatarKey(p, idx) {
    if (p && p.avatar) return p.avatar;
    if (!G || !p) return 'player-1';
    var aiSeq = 0, humanSeq = 0;
    for (var i = 0; i < Math.min(G.players.length, idx + 1); i++) {
      var q = G.players[i];
      if (i === idx) {
        if (q.isAI) return aiPersona(aiSeq).key;
        return humanAvatarKey(humanSeq);
      }
      if (q.isAI) aiSeq++; else humanSeq++;
    }
    return p.isAI ? 'ai-1' : 'player-1';
  }
  function playerAvatarHtml(p, idx, cls) {
    return `<img class='${cls || 'player-avatar'}' src='${avatarSrc(playerAvatarKey(p, idx))}' alt=''>`;
  }

  /* ---------------- card faces ---------------- */
  function frontHtml(rank, opts) {
    opts = opts || {};
    var m = meta(rank);
    var cls = 'gc-front' + (opts.mini ? ' is-mini' : '') + (opts.large ? ' is-large' : '');
    var flag = '';
    if (opts.flag === 'public') flag = `<span class='gc-flag is-public'>公开</span>`;
    else if (opts.flag === 'eye') flag = `<span class='gc-flag is-eye'>已知</span>`;
    return `<span class='${cls}'><img class='gc-face' src='cards/${nn(rank)}.svg?v=7' alt='${esc(m.title)} 卡面，序号 ${rank}' draggable='false'></span>${flag}`;
  }
  function backHtml() {
    return `<span class='gc-back'><img src='assets/img/card-back.svg?v=5' alt='暗置卡背' draggable='false'></span>`;
  }
  function emptyHtml() { return `<span class='gcard-empty' aria-hidden='true'></span>`; }
  function viewerIdx() {
    if (ROOM && ROOM.role === 'client') return ROOM.seat;
    if (ROOM && ROOM.role === 'host') return 0;
    if (VIEWER != null && G && G.players[VIEWER]) return VIEWER;
    return G && G.players[G.active] ? G.active : 0;
  }
  function viewerPlayer() {
    if (!G) return null;
    return G.players[viewerIdx()] || G.players[0] || null;
  }
  function turnIsMine() {
    if (!G || G.phase !== 'turn') return false;
    if (ROOM && ROOM.role === 'client' && !ROOM.full) return false;
    return viewerIdx() === G.active;
  }
  function cardWrapper(card, ownerIdx, slotIdx, opts) {
    opts = opts || {};
    var owner = G.players[ownerIdx];
    var meIdx = viewerIdx();
    if (!card) {
      return `<div class='gcard gcard-empty-wrap${opts.mini ? ' is-mini' : ''}'>${emptyHtml()}${opts.showSlot ? `<span class='gc-slot'>${slotIdx + 1}</span>` : ''}</div>`;
    }
    var viewer = G.players[meIdx];
    var publicFace = !!card.faceUp;
    var knownByViewer = card.seenBy.indexOf(viewer.id) !== -1;
    var visible = publicFace || knownByViewer;
    var selected = !!opts.selected;
    var interactive = !!opts.interactive;
    var content = visible ? frontHtml(card.rank, { mini: opts.mini, flag: publicFace ? 'public' : 'eye' }) : backHtml();
    var cls = 'gcard' + (opts.mini ? ' is-mini' : '') + (interactive ? ' is-interactive' : '') + (selected ? ' is-selected' : '') + (opts.extraClass ? ' ' + opts.extraClass : '');
    var slotTag = `<span class='gc-slot'>${slotIdx + 1}</span>`;
    var label;
    if (visible) label = (ownerIdx === meIdx ? '你的牌' : owner.name + ' 的牌') + '，位置 ' + (slotIdx + 1) + '，' + nn(card.rank) + ' ' + META[card.rank].title + (publicFace ? '，公开' : '，已知，只有你知道');
    else label = (ownerIdx === meIdx ? '你的暗置牌' : owner.name + ' 的暗置牌') + '，位置 ' + (slotIdx + 1);
    if (interactive) label += '，点击选择';
    if (!interactive) return `<div class='${cls}' aria-label='${esc(label)}'>${content}${slotTag}</div>`;
    return `<button type='button' class='${cls}' data-owner='${ownerIdx}' data-slot='${slotIdx}' aria-label='${esc(label)}' aria-pressed='${selected}'>${content}${slotTag}</button>`;
  }

  /* ---------------- shared state helpers ---------------- */
  function turnCtx() {
    return { mode: 'idle', drawn: null, pendingDiscard: null, ownPick: null, targetPick: null };
  }
  function peekCtx() { return { selected: [], revealed: false }; }
  function canSelectCard(ownerIdx, slotIdx, card) {
    if (!ctx || !card || G.phase !== 'turn' || !turnIsMine()) return false;
    var meIdx = viewerIdx();
    if (ctx.mode === 'replace-drawn' || ctx.mode === 'take-discard') return ownerIdx === meIdx;
    if (ctx.mode === 'ability-self') return ownerIdx === meIdx && !card.faceUp;
    if (ctx.mode === 'ability-audit') return ownerIdx !== meIdx && !card.faceUp;
    if (ctx.mode === 'ability-swap') return true;
    return false;
  }
  function isSelectedCard(ownerIdx, slotIdx) {
    if (!ctx) return false;
    var meIdx = viewerIdx();
    if (ctx.mode === 'replace-drawn' || ctx.mode === 'take-discard') return ownerIdx === meIdx && ctx.ownPick === slotIdx;
    if (ctx.mode === 'ability-swap') {
      if (ownerIdx === meIdx) return ctx.ownPick === slotIdx;
      return !!ctx.targetPick && ctx.targetPick.owner === ownerIdx && ctx.targetPick.slot === slotIdx;
    }
    return false;
  }
  function playerBadge(p) {
    if (G.signerId === p.id) return `<span class='tag tag-signer'>签核者</span>`;
    if (G.roundStarter === G.players.indexOf(p) && G.phase === 'turn') return `<span class='tag'>先手</span>`;
    return '';
  }
  function pageNav() { return ''; }

  /* ---------------- setup ---------------- */
  function savedCardHtml(saved) {
    if (!saved) return '';
    var active = saved.players[saved.active];
    var phaseText;
    if (saved.phase === 'peek' || saved.phase === 'turn') phaseText = active ? `单局进行中 · 轮到 ${esc(active.name)}` : '单局进行中';
    else phaseText = '上一局已结束';
    return `<div class='resume-card'>` +
      `<div class='resume-copy'><p class='eyebrow'>存档可继续</p><h2>${phaseText}</h2>` +
      `<p class='resume-meta'>${saved.players.length} 人 · 单局定胜负 · 最低分获胜</p></div>` +
      `<div class='resume-actions'><button type='button' class='btn btn-primary' data-resume>继续上局</button>` +
      `<button type='button' class='btn btn-ghost' data-abandon-save>放弃存档</button></div>` +
      `</div>`;
  }
  function setupFormHtml() {
    var rows = [0, 1, 2, 3].map(function (i) {
      return `<div class='seat-row' data-name-field='${i}'>` +
        `<div class='seat-avatar'><img data-seat-avatar='${i}' src='${avatarSrc(humanAvatarKey(i))}' alt=''></div>` +
        `<label class='seat-name'><input name='playerName' data-seat-name='${i}' maxlength='8' value='玩家 ${i + 1}' autocomplete='off' inputmode='text' aria-label='玩家 ${i + 1} 名字'><span class='seat-ai-name' data-seat-ai-name='${i}' hidden></span></label>` +
        `<div class='seg-control seat-type' role='group' aria-label='玩家 ${i + 1} 类型'>` +
          `<button type='button' class='seg-btn is-active' data-seat-kind='human' data-seat='${i}' aria-pressed='true'>真人</button>` +
          `<button type='button' class='seg-btn' data-seat-kind='ai' data-seat='${i}' aria-pressed='false'>AI</button>` +
        `</div>` +
      `</div>`;
    }).join('');
    return `<form id='setupForm' class='setup-card' novalidate>` +
      `<h2>开局设置</h2>` +
      `<fieldset class='field'><legend>人数</legend><div class='seg-control' role='group' aria-label='玩家人数'>` +
        [2, 3, 4].map(function (n) { return `<button type='button' class='seg-btn${n === LOCAL_SETUP_COUNT ? ' is-active' : ''}' data-count-choice='${n}' aria-pressed='${n === LOCAL_SETUP_COUNT}'>${n} 人</button>`; }).join('') +
      `</div></fieldset>` +
      `<fieldset class='field'><legend>玩家与对手</legend><div class='seat-list'>${rows}</div></fieldset>` +
      `<button type='submit' class='btn btn-primary btn-wide'>开始游戏</button>` +
      `<p class='form-note setup-tip'>AI 会自动看牌与行动；切换人数或页签会保留真人/AI 开关，至少保留 1 名真人。对局中可随时打开“规则速查”和“卡牌库”。</p>` +
      `</form>`;
  }
  function renderSetup() {
    closeModal(true);
    setInGame(false);
    ctx = null;
    VIEWER = null;
    cancelAiAutomation();
    var saved = loadGame();
    rootEl.className = 'play-main';
    document.title = '开始游戏 · 流片前夜';
    rootEl.innerHTML = `<section class='play-setup'>` +
      `<div class='page-head'><div class='page-head-copy'>` +
        `<h1>开始游戏</h1>` +
        `<p class='lede'>2—4 人，本机轮流或与 AI 对战；单局定胜负。</p>` +
      `</div><div class='page-actions'><a class='btn btn-outline-dark' href='rules.html'>查看规则书</a></div></div>` +
      `<div class='setup-single'>` + savedCardHtml(saved) + setupFormHtml() + `</div>` +
      `</section>`;
    bindSetup();
    window.scrollTo(0, 0);
  }
  function bindSetup() {
    var form = rootEl.querySelector('#setupForm');
    if (!form) return;
    // 2/3/4 人与本机/联机页签共用同一份真人/AI 开关；切人数不重置 AI
    var count = LOCAL_SETUP_COUNT;
    var types = LOCAL_SETUP_TYPES.slice();
    var countButtons = rootEl.querySelectorAll('[data-count-choice]');
    var typeButtons = form.querySelectorAll('[data-seat-kind]');
    function visibleHumanCount() {
      var n = 0;
      for (var i = 0; i < count; i++) if (!types[i]) n++;
      return n;
    }
    function applySeatUI() {
      var humanSeq = 0, aiSeq = 0;
      for (var i = 0; i < 4; i++) {
        var row = form.querySelector(`[data-name-field='${i}']`);
        if (!row) continue;
        if (i >= count) { row.hidden = true; continue; }
        row.hidden = false;
        var isAI = !!types[i];
        var key, name;
        if (isAI) { var persona = aiPersona(aiSeq); key = persona.key; name = persona.name; aiSeq++; }
        else { key = humanAvatarKey(humanSeq); name = '玩家 ' + (i + 1); humanSeq++; }
        var img = row.querySelector('[data-seat-avatar]');
        if (img) img.setAttribute('src', avatarSrc(key));
        var input = row.querySelector('[data-seat-name]');
        var aiName = row.querySelector('[data-seat-ai-name]');
        if (input && aiName) {
          if (isAI) { input.hidden = true; aiName.hidden = false; aiName.textContent = name; }
          else {
            input.hidden = false; aiName.hidden = true;
            if (!input.value || /^AI\s/.test(input.value) || input.getAttribute('data-auto') === '1') {
              input.value = name; input.setAttribute('data-auto', '1');
            }
          }
        }
        row.setAttribute('data-is-ai', isAI ? '1' : '');
        row.querySelectorAll('[data-seat-kind]').forEach(function (b) {
          var on = b.getAttribute('data-seat-kind') === (isAI ? 'ai' : 'human');
          b.classList.toggle('is-active', on);
          b.setAttribute('aria-pressed', on ? 'true' : 'false');
        });
      }
    }
    function applyCount(n, silent) {
      count = n;
      // 缩到更少人数时，若可见席位全是 AI（真人被藏在更多人数里），自动把玩家 1 设为真人
      var humans = 0;
      for (var k = 0; k < count; k++) if (!types[k]) humans++;
      if (humans === 0) {
        types[0] = false;
        if (!silent) toast('至少保留 1 名真人玩家，已自动把玩家 1 设为真人');
      }
      LOCAL_SETUP_COUNT = count;
      LOCAL_SETUP_TYPES = types.slice();
      countButtons.forEach(function (b) {
        var on = Number(b.getAttribute('data-count-choice')) === n;
        b.classList.toggle('is-active', on);
        b.setAttribute('aria-pressed', on ? 'true' : 'false');
      });
      applySeatUI();
    }
    countButtons.forEach(function (b) {
      b.addEventListener('click', function () { applyCount(Number(b.getAttribute('data-count-choice'))); });
    });
    typeButtons.forEach(function (b) {
      b.addEventListener('click', function () {
        var i = Number(b.getAttribute('data-seat'));
        var kind = b.getAttribute('data-seat-kind');
        var next = types.slice();
        next[i] = kind === 'ai';
        var humans = 0;
        for (var k = 0; k < count; k++) if (!next[k]) humans++;
        if (humans === 0) { toast('至少保留 1 名真人玩家'); return; }
        types = next;
        LOCAL_SETUP_TYPES = types.slice();
        applySeatUI();
      });
    });
    form.querySelectorAll('[data-seat-name]').forEach(function (input) {
      input.addEventListener('input', function () { input.setAttribute('data-auto', '0'); });
    });
    applyCount(LOCAL_SETUP_COUNT, true);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (visibleHumanCount() === 0) { toast('至少保留 1 名真人玩家'); return; }
      var players = [];
      var humanSeq = 0, aiSeq = 0;
      for (var i = 0; i < count; i++) {
        if (types[i]) {
          var persona = aiPersona(aiSeq);
          players.push({ name: persona.name, isAI: true, avatar: persona.key, aiIndex: aiSeq });
          aiSeq++;
        } else {
          var input = form.querySelector(`[data-name-field='${i}'] [data-seat-name]`);
          var v = input && input.value ? input.value.trim().slice(0, 8) : '';
          players.push({ name: v || ('玩家 ' + (i + 1)), isAI: false, avatar: humanAvatarKey(humanSeq), aiIndex: null });
          humanSeq++;
        }
      }
      var settings = { players: players };
      if (loadGame()) {
        openModal({
          title: '覆盖当前存档？',
          bodyHtml: `<p>现在有一局还没打完的存档。开始新局会覆盖它。</p>`,
          dismissible: true,
          actions: [
            { label: '先不了', kind: 'ghost' },
            { label: '开始新局', kind: 'primary', onClick: function () { startNewGame(settings); } }
          ]
        });
      } else {
        startNewGame(settings);
      }
    });
    var resumeBtn = rootEl.querySelector('[data-resume]');
    if (resumeBtn) resumeBtn.addEventListener('click', function () {
      var saved = loadGame();
      if (saved) { G = saved; ctx = null; resumeActionLog(); renderApp(); } else renderSetup();
    });
    var abandonBtn = rootEl.querySelector('[data-abandon-save]');
    if (abandonBtn) abandonBtn.addEventListener('click', function () {
      openModal({
        title: '放弃当前存档？',
        bodyHtml: `<p>放弃后这局进度将无法恢复。</p>`,
        dismissible: true,
        actions: [
          { label: '保留存档', kind: 'ghost' },
          { label: '放弃存档', kind: 'danger', onClick: function () { clearSaved(); G = null; renderSetup(); } }
        ]
      });
    });
  }
  function startNewGame(settings) {
    cancelAiAutomation();
    ROOM = null;
    VIEWER = null;
    G = Engine.startGame(settings);
    ctx = null;
    initActionLog();
    saveGame();
    renderApp();
  }

  /* ---------------- AI opponents + app flow ---------------- */
  function localHumanSeats() {
    return G ? G.players.map(function (p, i) { return p.isAI ? -1 : i; }).filter(function (i) { return i >= 0; }) : [];
  }
  function localNeedsHandoff() {
    return !ROOM && localHumanSeats().length > 1;
  }
  function ensureLocalViewer() {
    var hs = localHumanSeats();
    if (VIEWER == null || !G.players[VIEWER] || G.players[VIEWER].isAI) VIEWER = hs.length ? hs[0] : 0;
  }
  function cancelAiAutomation() {
    aiRunToken += 1;
    if (aiTimer) { clearTimeout(aiTimer); aiTimer = null; }
  }
  function scheduleAi(fn, delay) {
    cancelAiAutomation();
    var token = aiRunToken;
    aiTimer = setTimeout(function () {
      aiTimer = null;
      if (token !== aiRunToken) return;
      fn();
    }, delay);
  }
  function runAiPeek(pi) {
    var AI = window.GameAI;
    if (!AI) throw new Error('AI 模块没有加载');
    if (typeof AI.autoPeek === 'function') return AI.autoPeek(Engine, G, pi);
    if (typeof AI.choosePeekSlots === 'function') {
      var slots = AI.choosePeekSlots(G, pi);
      Engine.finishPeek(G, slots);
      return { slots: slots };
    }
    throw new Error('AI 模块缺少看牌接口');
  }
  function runAiTurn(seatIdx) {
    var AI = window.GameAI;
    if (!AI || typeof AI.playTurn !== 'function') throw new Error('AI 模块缺少回合接口');
    return AI.playTurn(Engine, G, seatIdx) || [];
  }
  function aiEventText(e) {
    if (e == null) return '';
    if (typeof e === 'string') return e;
    if (e.text) return e.text;
    if (e.message) return e.message;
    var kind = e.kind || e.type || '';
    var rank = (e.rank != null ? nn(e.rank) : '');
    var title = e.title ? ' ' + e.title : '';
    switch (kind) {
      case 'discard': case 'discard-drawn': case 'draw-discard': return '弃掉 ' + rank + title;
      case 'draw': return '抽牌';
      case 'swap': case 'swap-in': case 'replace': case 'replace-drawn': return '换入 ' + rank + title;
      case 'take': case 'take-discard': case 'take-from-discard': return '拿走弃牌堆 ' + rank + title;
      case 'signoff': case 'sign-off': case 'request-signoff': return '申请签核';
      case 'ability': return '发动' + (e.abilityName || e.ability || '处置能力');
      case 'peek': case 'self-check': case 'audit': return '查看了一张牌';
      default: return e.label || '';
    }
  }
  function summarizeAiEvents(name, events) {
    var list = Array.isArray(events) ? events : (events && Array.isArray(events.events) ? events.events : []);
    if (G && G.phase === 'gameover') return '本局结算'; 
    var meaningful = list.filter(function (e) { return e && e.kind !== 'turn-end' && e.kind !== 'gameover'; });
    var pick = meaningful.length ? meaningful[meaningful.length - 1] : null;
    if (!pick) return name + ' 完成了行动';
    var text = pick.text || aiEventText(pick);
    if (!text) return name + ' 完成了行动';
    return text;
  }
  /* ---------------- 本局操作记录 ---------------- */
  function logNewId() {
    LOG_SEQ += 1;
    return 'l' + Date.now().toString(36) + '-' + LOG_SEQ + '-' + Math.floor(Math.random() * 46656).toString(36);
  }
  function logCardLabel(rank) {
    if (rank == null || rank === '') return '一张牌';
    var m = meta(rank);
    return nn(rank) + (m && m.title ? ' ' + m.title : '');
  }
  function pushLogEntry(entry) {
    if (!entry || !entry.text) return null;
    ACTION_LOG.push(entry);
    if (ROOM && ROOM.role === 'client') PENDING_LOG.push(entry);
    return entry;
  }
  function pushLog(seat, text, kind) {
    if (!text) return null;
    var p = (G && G.players && seat != null && G.players[seat]) ? G.players[seat] : null;
    return pushLogEntry({ id: logNewId(), seat: p ? seat : -1, name: p ? p.name : '', isAI: !!(p && p.isAI), text: String(text), kind: kind || 'action' });
  }
  function pushSystemLog(text) {
    return pushLogEntry({ id: logNewId(), seat: -1, name: '', isAI: false, text: String(text || ''), kind: 'system' });
  }
  function resetActionLog() {
    ACTION_LOG = [];
    PENDING_LOG = [];
  }
  function initActionLog() {
    resetActionLog();
    if (G && G.players && G.players.length) {
      var s = G.players[G.roundStarter];
      if (s) pushSystemLog('本局开始，' + s.name + ' 先手');
    }
  }
  function resumeActionLog() {
    resetActionLog();
    if (G) pushSystemLog('继续上局（此前的操作记录未保存）');
  }
  function mergeLogEntries(entries) {
    if (!Array.isArray(entries)) return;
    var have = {};
    ACTION_LOG.forEach(function (e) { if (e && e.id) have[e.id] = 1; });
    entries.forEach(function (e) {
      if (!e || !e.text) return;
      var id = (typeof e.id === 'string' && e.id) ? e.id : logNewId();
      if (have[id]) return;
      have[id] = 1;
      ACTION_LOG.push({ id: id, seat: (typeof e.seat === 'number' ? e.seat : -1), name: String(e.name || ''), isAI: !!e.isAI, text: String(e.text), kind: e.kind || 'action' });
    });
  }
  function setLogFromHost(entries) {
    if (!Array.isArray(entries)) return;
    var clean = [];
    var have = {};
    entries.forEach(function (e) {
      if (!e || !e.text) return;
      var id = (typeof e.id === 'string' && e.id) ? e.id : logNewId();
      if (have[id]) return;
      have[id] = 1;
      clean.push({ id: id, seat: (typeof e.seat === 'number' ? e.seat : -1), name: String(e.name || ''), isAI: !!e.isAI, text: String(e.text), kind: e.kind || 'action' });
    });
    ACTION_LOG = clean;
    PENDING_LOG = PENDING_LOG.filter(function (e) { return !(e && e.id && have[e.id]); });
  }
  function logLineHtml(entry) {
    if (!entry) return '';
    if (entry.kind === 'system') return `<span class='log-sys'>${esc(entry.text)}</span>`;
    var who = entry.name ? `<b class='log-who'>${esc(entry.name)}</b> ` : '';
    return who + `<span class='log-act'>${esc(entry.text)}</span>`;
  }
  function latestLogHtml() {
    if (!ACTION_LOG.length) return `<span class='log-none'>本局还没有操作记录</span>`;
    return logLineHtml(ACTION_LOG[ACTION_LOG.length - 1]);
  }
  function appendAiTurnLog(seat, events) {
    var list = Array.isArray(events) ? events : (events && Array.isArray(events.events) ? events.events : []);
    function first(kind) { for (var i = 0; i < list.length; i++) if (list[i] && list[i].kind === kind) return list[i]; return null; }
    var take = first('take-discard');
    var draw = first('draw');
    var swapIn = first('swap-in');
    var discard = first('discard');
    var ability = first('ability');
    var skip = first('ability-skip');
    var signoff = first('signoff');
    var wrote = false;
    if (take) {
      var t = '从弃牌堆拿走 ' + logCardLabel(take.rank);
      if (discard && discard.rank != null) t += '，换下 ' + logCardLabel(discard.rank);
      pushLog(seat, t); wrote = true;
    } else if (draw) {
      if (swapIn) {
        var oldR = (discard && discard.rank != null) ? discard.rank : null;
        pushLog(seat, '抽牌后换入一张暗牌' + (oldR != null ? '，换下 ' + logCardLabel(oldR) : '')); wrote = true;
      } else {
        var r = (discard && discard.rank != null) ? discard.rank : null;
        var text = '抽牌后弃掉 ' + (r != null ? logCardLabel(r) : '一张牌');
        if (ability) text += '，发动' + (ability.abilityName || abilityName(ability.ability));
        else if (skip) text += '（未发动能力）';
        pushLog(seat, text); wrote = true;
      }
    }
    if (signoff) { pushLog(seat, '申请签核'); wrote = true; }
    if (!wrote) pushLog(seat, '完成了行动');
    if (signoff && G && G.phase === 'turn' && G.signerId) pushSystemLog('进入最后回合：其他玩家各再行动一次');
  }
  function commitLogForHuman(action) {
    // action 由调用方构造；统一在提交前追加到本页操作记录（在线客户端会随 state 发给房主）
    if (!action) return;
    pushLog(viewerIdx(), action);
  }
  function renderWaitingPeek(pi, auto) {
    var oldY = window.scrollY;
    var samePeekView = !!rootEl.querySelector('.peek-shell, .wait-shell');
    setInGame(true);
    var p = G.players[pi];
    if (!p) { renderSetup(); return; }
    var total = G.peekOrder.length;
    var isAI = !!p.isAI;
    var title = isAI ? (esc(p.name) + ' 正在看牌') : ('等待 ' + esc(p.name) + ' 看牌');
    var sub = isAI ? 'AI 会自动记住 2 张牌，马上进入下一步。' : '对方正在选择要记住的 2 张牌。';
    var leaveLabel = ROOM ? '离开房间' : '返回设置';
    rootEl.innerHTML = `<div class='game-shell wait-shell'>` +
      `<header class='game-bar'>` +
        `<span class='game-brand'><img src='assets/img/app-icon.svg' alt=''>流片前夜</span>` +
        `<span class='game-round'>${ROOM ? '房间 ' + esc(ROOM.code) + ' · ' : ''}开局看牌 · ${G.peekPos + 1}/${total}</span>` +
        `<span class='game-turn'>${esc(p.name)}</span>` +
        `<div class='game-bar-actions'>` +
          `<button type='button' class='gbtn gbtn-ghost' data-act='quick-help'>规则速查</button>` +
          `<button type='button' class='gbtn gbtn-ghost' data-act='card-library'>卡牌库</button>` +
          `<button type='button' class='gbtn gbtn-ghost' data-act='leave'>${leaveLabel}</button>` +
        `</div>` +
      `</header>` +
      `<main class='wait-main'><div class='wait-card'>` +
        `<div class='wait-avatar'>${playerAvatarHtml(p, pi)}</div>` +
        `<p class='wait-step'>${isAI ? 'AI 看牌' : '等待其他玩家'}</p>` +
        `<h1>${title}${auto ? `<span class='wait-dots' aria-hidden='true'><i></i><i></i><i></i></span>` : ''}</h1>` +
        `<p>${sub}</p>` +
        `<div class='wait-actions'><button type='button' class='wait-link' data-act='quick-help'>规则速查</button><button type='button' class='wait-link' data-act='card-library'>卡牌库</button></div>` +
      `</div></main>` +
    `</div>`;
    window.scrollTo(0, samePeekView ? oldY : 0);
    refreshGameLogModalIfOpen();
  }
  function scheduleLocalAiPeek() {
    scheduleAi(function () {
      if (!G || G.phase !== 'peek') return;
      var pi = Engine.peekPlayerIndex(G);
      if (!G.players[pi] || !G.players[pi].isAI) return;
      try { runAiPeek(pi); } catch (err) {
        console.error(err);
        toast('AI 看牌出错，已自动继续');
        try { Engine.finishPeek(G, [0, 1]); } catch (e2) {}
      }
      pushLog(pi, '看牌');
      saveGame();
      renderApp(true);
    }, 650);
  }
  function scheduleLocalAiTurn() {
    scheduleAi(function () {
      if (!G || G.phase !== 'turn') return;
      var seatIdx = G.active;
      var p = G.players[seatIdx];
      if (!p || !p.isAI) return;
      var events = [];
      try { events = runAiTurn(seatIdx); } catch (err) {
        console.error(err);
        toast('AI 行动出错：' + (err && err.message ? err.message : '未知错误'));
        try { if (G.phase === 'turn') { Engine.endTurn(G); } } catch (e2) {}
      }
      appendAiTurnLog(seatIdx, events);
      // v0.2：AI 的操作进入历史消息条/操作记录，不再用底部 toast 遮挡操作区
      saveGame();
      renderApp(true);
    }, 850);
  }
  function renderApp(keepModal) {
    if (!keepModal) closeModal(true);
    if (!G) { renderSetup(); return; }
    ctx = null;
    if (ROOM) { renderOnlineApp(); return; }
    if (G.phase === 'gameover') { renderResults(); return; }
    if (G.phase === 'peek') {
      var pi = Engine.peekPlayerIndex(G);
      var p = G.players[pi];
      if (!p) { renderSetup(); return; }
      if (p.isAI) { ensureLocalViewer(); renderWaitingPeek(pi, true); scheduleLocalAiPeek(); return; }
      if (localNeedsHandoff()) { VIEWER = null; renderHandoff(); return; }
      VIEWER = pi; renderPeek(); return;
    }
    if (G.phase === 'turn') {
      var seatIdx = G.active, active = G.players[seatIdx];
      if (active && active.isAI) { ensureLocalViewer(); renderTurn(); scheduleLocalAiTurn(); return; }
      if (localNeedsHandoff()) { VIEWER = null; renderHandoff(); return; }
      VIEWER = seatIdx; renderTurn(); return;
    }
    renderSetup();
  }
  function afterGameMutation() {
    if (!ROOM) { saveGame(); renderApp(); return; }
    if (ROOM.role === 'host') { renderApp(); publishOnlineState(); return; }
    if (ROOM.full) onlineClientSendState();
    renderApp();
  }
  /* ---------------- online / LAN game sync ---------------- */
  function roomIsHost() { return !!(ROOM && ROOM.role === 'host'); }
  function roomIsClient() { return !!(ROOM && ROOM.role === 'client'); }
  function currentActorIndex() {
    if (!G) return -1;
    if (G.phase === 'peek') return Engine.peekPlayerIndex(G);
    if (G.phase === 'turn') return G.active;
    return -1;
  }
  function onlineSanitizeFor(state, seat) {
    var viewer = state.players && state.players[seat];
    if (!viewer) return state;
    var viewerId = viewer.id;
    var s = JSON.parse(JSON.stringify(state));
    s.players.forEach(function (p) {
      p.slots = (p.slots || []).map(function (c) {
        if (!c) return c;
        var visible = c.faceUp === true || (Array.isArray(c.seenBy) && c.seenBy.indexOf(viewerId) !== -1);
        if (visible) { c.seenBy = [viewerId]; return c; }
        return { id: c.id, rank: null, faceUp: false, seenBy: [] };
      });
    });
    s.discard = (s.discard || []).map(function (c) { if (c) { c.faceUp = true; c.seenBy = []; } return c; });
    s.deck = (s.deck || []).map(function (c, i) { return { id: 'hidden-' + i, rank: null, faceUp: false, seenBy: [] }; });
    return s;
  }
  function onlineFilledPositions() {
    if (!ROOM || !ROOM.seats) return [];
    var out = [];
    ROOM.seats.forEach(function (s, pos) { if (s.kind !== 'empty') out.push(pos); });
    return out;
  }
  function onlineEngineIndexByPos(pos) {
    return onlineFilledPositions().indexOf(pos);
  }
  function onlineBroadcastNotice(message) {
    if (!roomIsHost() || !ROOM.net || !message) return;
    ROOM.seats.forEach(function (s) {
      if (s.kind === 'human' && s.token) ROOM.net.send(s.token, { type: 'notice', message: message }).catch(function () {});
    });
  }
  function publishOnlineState() {
    if (!roomIsHost() || !ROOM.started || !G || !ROOM.net) return;
    var positions = onlineFilledPositions();
    var actor = currentActorIndex();
    var actorPos = (actor >= 0 && actor < positions.length) ? positions[actor] : -1;
    ROOM.seats.forEach(function (s, pos) {
      if (s.kind !== 'human' || !s.token || pos === 0) return;
      var engineIdx = positions.indexOf(pos);
      if (engineIdx < 0) return;
      var full = G.phase === 'gameover' || pos === actorPos;
      var payload = { type: 'state', game: ROOM.gameId, seat: engineIdx, full: full, state: full ? G : onlineSanitizeFor(G, engineIdx), log: ACTION_LOG };
      ROOM.net.send(s.token, payload).catch(function (err) { console.warn('send state failed', err); });
    });
  }
  function onlineClientSendState() {
    if (!roomIsClient() || !ROOM.full || !ROOM.net) return;
    ROOM.net.sendToHost({ type: 'state', game: ROOM.gameId, state: G, logEntries: PENDING_LOG.slice() }).catch(function (err) { toast('同步失败：' + (err && err.message ? err.message : '网络错误')); });
  }
  function renderOnlineApp() {
    if (!G || !ROOM) { renderSetup(); return; }
    if (G.phase === 'gameover') { renderResults(); return; }
    if (G.phase === 'peek') {
      var pi = Engine.peekPlayerIndex(G);
      var p = G.players[pi];
      if (!p) { renderSetup(); return; }
      if (roomIsHost() && p.isAI) { renderWaitingPeek(pi, true); scheduleOnlineAiIfNeeded(); return; }
      if (pi === viewerIdx()) { renderPeek(); return; }
      renderWaitingPeek(pi, false);
      return;
    }
    if (G.phase === 'turn') {
      var active = G.players[G.active];
      renderTurn();
      if (roomIsHost() && active && active.isAI) scheduleOnlineAiIfNeeded();
      return;
    }
    renderSetup();
  }
  function scheduleOnlineAiIfNeeded() {
    if (!roomIsHost() || !G) return;
    if (G.phase === 'peek') {
      var pi = Engine.peekPlayerIndex(G);
      if (!G.players[pi] || !G.players[pi].isAI) return;
      scheduleAi(function () {
        if (!roomIsHost() || !G || G.phase !== 'peek') return;
        var pi2 = Engine.peekPlayerIndex(G);
        if (!G.players[pi2] || !G.players[pi2].isAI) return;
        try { runAiPeek(pi2); } catch (err) {
          console.error(err);
          try { Engine.finishPeek(G, [0, 1]); } catch (e2) {}
        }
        pushLog(pi2, '看牌');
        renderOnlineApp();
        publishOnlineState();
      }, 650);
    } else if (G.phase === 'turn') {
      var idx = G.active;
      if (!G.players[idx] || !G.players[idx].isAI) return;
      scheduleAi(function () {
        if (!roomIsHost() || !G || G.phase !== 'turn') return;
        var seatIdx = G.active;
        var p = G.players[seatIdx];
        if (!p || !p.isAI) return;
        var events = [];
        try { events = runAiTurn(seatIdx); } catch (err) {
          console.error(err);
          toast('AI 行动出错：' + (err && err.message ? err.message : '未知错误'));
          try { if (G.phase === 'turn') Engine.endTurn(G); } catch (e2) {}
        }
        appendAiTurnLog(seatIdx, events);
        // v0.2：AI 操作进入历史消息条/操作记录，不再用 toast 广播（客户端从 state 里的 log 看到）
        renderOnlineApp();
        publishOnlineState();
      }, 850);
    }
  }
  function onlineRejectClient(token, message) {
    if (!ROOM || !ROOM.net) return;
    ROOM.net.send(token, { type: 'reject', message: message || '房间暂时无法加入' }).catch(function () {});
  }
  function onlineClientSeatPosByToken(token) {
    if (!ROOM || !ROOM.seats) return -1;
    for (var i = 0; i < ROOM.seats.length; i++) if (ROOM.seats[i].kind === 'human' && ROOM.seats[i].token === token) return i;
    return -1;
  }
  function onHostAppMessage(msg) {
    if (!ROOM || ROOM.role !== 'host' || !msg || !msg.payload) return;
    var payload = msg.payload;
    if (payload.type === 'state') {
      if (!ROOM.started || !G || G.phase === 'gameover') return;
      if (payload.game == null || Number(payload.game) !== ROOM.gameId) return;
      var pos = onlineClientSeatPosByToken(msg.from);
      if (pos < 0) return;
      var actor = currentActorIndex();
      var positions = onlineFilledPositions();
      if (actor < 0 || positions[actor] !== pos) return;
      if (!payload.state || !Array.isArray(payload.state.players) || payload.state.players.length !== G.players.length) return;
      G = payload.state;
      ctx = null;
      mergeLogEntries(payload.logEntries);
      renderOnlineApp();
      publishOnlineState();
    }
  }
  function onClientAppMessage(msg) {
    if (!ROOM || ROOM.role !== 'client' || !msg || !msg.payload) return;
    var payload = msg.payload;
    if (payload.type === 'state') {
      if (!payload.state || !Array.isArray(payload.state.players)) return;
      var incomingGame = payload.game == null ? null : Number(payload.game);
      if (incomingGame != null && ROOM.gameId != null && incomingGame < ROOM.gameId) return;
      if (incomingGame != null) ROOM.gameId = incomingGame;
      ROOM.phase = 'game';
      ROOM.seat = Number(payload.seat);
      ROOM.full = !!payload.full;
      G = payload.state;
      ctx = null;
      if (Array.isArray(payload.log)) setLogFromHost(payload.log);
      renderOnlineApp();
      return;
    }
    if (payload.type === 'lobby') {
      if (ROOM.phase === 'game') return;
      ROOM.lobby = payload;
      ROOM.phase = 'lobby';
      renderOnlineLobby();
      return;
    }
    if (payload.type === 'notice') { if (payload.message) toast(payload.message); return; }
    if (payload.type === 'reject') {
      var msgText = payload.message || '无法加入房间';
      if (ROOM.leaving) return;
      var net = ROOM.net;
      ROOM = null; G = null; ctx = null; VIEWER = null;
      if (net) { try { net.close(); } catch (e) {} }
      SETUP_MODE = 'online';
      renderSetup();
      toast(msgText);
      return;
    }
    if (payload.type === 'closed') { handleRoomClosed(payload.message || '房间已关闭'); }
  }
  function handleRoomClosed(message) {
    if (!ROOM || ROOM.leaving) return;
    var wasHost = ROOM.role === 'host';
    var net = ROOM.net;
    ROOM = null; G = null; ctx = null; VIEWER = null;
    cancelAiAutomation();
    if (net) { try { net.close(); } catch (e) {} }
    SETUP_MODE = 'online';
    renderSetup();
    toast(message || (wasHost ? '房间已关闭' : '房主已关闭房间'));
  }
  function requestLeaveOnline() {
    if (!ROOM) return;
    var host = ROOM.role === 'host';
    openModal({
      title: host ? '关闭房间？' : '离开房间？',
      bodyHtml: host ? `<p>关闭房间后，房间内的其他玩家会被断开，当前对局也会结束。</p>` : `<p>离开后当前对局将不再继续；如果是房主关闭房间，所有人都将退出。</p>`,
      dismissible: true,
      actions: [
        { label: '继续游戏', kind: 'ghost' },
        { label: host ? '关闭房间' : '离开房间', kind: 'danger', onClick: function () { leaveOnlineRoom(); } }
      ]
    });
  }
  function roomIsActiveForNav() { return !!(ROOM && !ROOM.leaving); }
  function requestLeaveForNavigation(url) {
    if (!ROOM || !url) return;
    var host = ROOM.role === 'host';
    openModal({
      title: '离开当前页面？',
      bodyHtml: `<p>${host ? '你现在是房主。离开当前页面会关闭房间，其他玩家会被断开，当前对局也会结束。' : '离开当前页面会退出当前房间；如果正在对局，你的座位会由 AI 接管。'}</p><p class='modal-note'>房间码 ${esc(ROOM.code)}。想回来需要重新加入，刷新页面也不会保留座位。</p>`,
      dismissible: true,
      actions: [
        { label: '留在房间', kind: 'ghost' },
        { label: host ? '关闭房间并离开' : '离开房间并前往', kind: 'danger', onClick: function () { leaveOnlineRoom(false, url); } }
      ]
    });
  }
  function onRoomNavClick(e) {
    if (!roomIsActiveForNav()) return;
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a) return;
    var target = (a.getAttribute('target') || '').trim();
    if (target && target !== '_self') return;
    if (a.hasAttribute('download')) return;
    var href = a.getAttribute('href') || '';
    if (!href || href.charAt(0) === '#' || /^(javascript:|mailto:|tel:)/i.test(href)) return;
    e.preventDefault();
    e.stopPropagation();
    requestLeaveForNavigation(a.href);
  }
  function onBeforeUnloadGuard(e) {
    if (roomIsActiveForNav() && !ALLOW_UNLOAD) {
      e.preventDefault();
      e.returnValue = '';
      return '';
    }
  }
  /* ---------------- v0.2 客户端闲置保护（60 秒无操作） ---------------- */
  var IDLE_WARN_MS = 50000;
  var IDLE_LIMIT_MS = 60000;
  var lastUserActivityAt = Date.now();
  var idleWasInRoom = false;
  var idleTickTimer = null;
  function idleWarningIsOpen() {
    return !!(modalRoot && !modalRoot.hidden && modalBody && modalBody.querySelector('[data-idle-warn]'));
  }
  function hideIdleWarning() {
    if (idleWarningIsOpen()) {
      closeModal(true);
      if (modalBody && modalBody.querySelector('[data-idle-warn]')) modalBody.innerHTML = '';
    }
  }
  function onUserActivity() {
    lastUserActivityAt = Date.now();
    if (idleWarningIsOpen()) hideIdleWarning();
  }
  function showIdleWarning() {
    var left = Math.max(1, Math.ceil((IDLE_LIMIT_MS - (Date.now() - lastUserActivityAt)) / 1000));
    openModal({
      title: '你还在吗？',
      bodyHtml: `<div class='idle-warn' data-idle-warn><p>你已有一段时间没有操作了。如果 <b class='idle-warn-left' id='idleWarnLeft'>${left}</b> 秒内仍然没有操作，将离开房间。</p><p class='modal-note'>上下滑动页面、点按屏幕、查看卡牌库或规则都算操作；点“我还在”也可以继续留在房间。</p></div>`,
      dismissible: true,
      actions: [{ label: '我还在', kind: 'primary', onClick: function () { onUserActivity(); hideIdleWarning(); } }]
    });
  }
  function performIdleLeave() {
    if (!ROOM || ROOM.role !== 'client' || ROOM.leaving) return;
    hideIdleWarning();
    leaveOnlineRoom();
    toast('长时间未操作，已离开房间');
  }
  function idleTick() {
    var now = Date.now();
    var isClientRoom = !!(ROOM && ROOM.role === 'client' && !ROOM.leaving && ROOM.phase !== 'joining' && (ROOM.lobby || ROOM.started || G));
    if (!isClientRoom) {
      if (idleWarningIsOpen()) hideIdleWarning();
      idleWasInRoom = false;
      return;
    }
    if (!idleWasInRoom) {
      idleWasInRoom = true;
      lastUserActivityAt = now;
      if (idleWarningIsOpen()) hideIdleWarning();
      return;
    }
    // 切到后台/锁屏时不计闲置（此时弹窗也无法被看到）；回到页面重新计时
    if (document.hidden) { lastUserActivityAt = now; return; }
    // 结算页不踢人：等待房主再来一局/查看结算
    if (G && G.phase === 'gameover') { lastUserActivityAt = now; if (idleWarningIsOpen()) hideIdleWarning(); return; }
    // 卡牌库、规则速查、弃牌历史、抽牌/签核等弹窗打开期间不算闲置
    if (!idleWarningIsOpen() && modalRoot && !modalRoot.hidden) { lastUserActivityAt = now; return; }
    var idle = now - lastUserActivityAt;
    if (idleWarningIsOpen()) {
      var left = Math.max(0, Math.ceil((IDLE_LIMIT_MS - idle) / 1000));
      var el = document.getElementById('idleWarnLeft');
      if (el) el.textContent = String(left);
      if (idle >= IDLE_LIMIT_MS) performIdleLeave();
    } else if (idle >= IDLE_WARN_MS) {
      showIdleWarning();
    }
  }
  function startIdleWatch() {
    if (idleTickTimer) return;
    ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart', 'touchmove', 'click'].forEach(function (evt) {
      window.addEventListener(evt, onUserActivity, { capture: true, passive: true });
    });
    document.addEventListener('visibilitychange', function () { if (!document.hidden) onUserActivity(); });
    idleTickTimer = setInterval(idleTick, 1000);
  }
  function leaveOnlineRoom(goHome, navigateUrl) {
    var target = navigateUrl || (goHome ? 'index.html' : '');
    if (!ROOM) { if (target) location.href = target; return; }
    cancelAiAutomation();
    var net = ROOM.net;
    ROOM.leaving = true;
    ROOM = null;
    G = null; ctx = null; VIEWER = null;
    if (target) {
      // 跳转前主动退出/关房，尽量把 $bye/$close 发出去；最多等 1.6s 后照常跳转
      ALLOW_UNLOAD = true;
      var go = function () { location.href = target; };
      try {
        var closed = net ? net.close() : null;
        if (closed && typeof closed.then === 'function') {
          closed.catch(function () {}).then(function () { setTimeout(go, 20); });
          setTimeout(go, 1600);
          return;
        }
      } catch (e) {}
      go();
      return;
    }
    try { if (net) net.close(); } catch (e) {}
    SETUP_MODE = 'online';
    renderSetup();
  }
  function onlineStartGameFromSeats() {
    if (!roomIsHost()) return;
    var filled = [];
    ROOM.seats.forEach(function (s, pos) { if (s.kind !== 'empty') filled.push({ pos: pos, s: s }); });
    if (filled.length < 2 || filled.length > 4) { toast('房间需要 2—4 名玩家'); return false; }
    var players = filled.map(function (x) {
      return { name: x.s.name, isAI: x.s.kind === 'ai', avatar: x.s.avatar || '', aiIndex: x.s.kind === 'ai' ? x.s.aiIndex : null };
    });
    ROOM.seats.forEach(function (s, pos) { s.engineIndex = -1; });
    filled.forEach(function (x, i) { x.s.engineIndex = i; });
    ROOM.started = true;
    ROOM.phase = 'game';
    ROOM.gameId = (ROOM.gameId || 0) + 1;
    VIEWER = 0;
    ctx = null;
    G = Engine.startGame({ players: players });
    initActionLog();
    ROOM.enginePositions = filled.map(function (x) { return x.pos; });
    updateOnlineMeta();
    renderOnlineApp();
    publishOnlineState();
    return true;
  }
  function restartOnlineHostGame() {
    if (!roomIsHost()) return;
    var filled = [];
    ROOM.seats.forEach(function (s, pos) { if (s.kind !== 'empty') filled.push({ pos: pos, s: s }); });
    if (filled.length < 2) { requestLeaveOnline(); return; }
    var players = filled.map(function (x) {
      return { name: x.s.name, isAI: x.s.kind === 'ai', avatar: x.s.avatar || '', aiIndex: x.s.kind === 'ai' ? x.s.aiIndex : null };
    });
    ROOM.started = true;
    ROOM.phase = 'game';
    ROOM.gameId = (ROOM.gameId || 0) + 1;
    VIEWER = 0;
    ctx = null;
    G = Engine.startGame({ players: players });
    initActionLog();
    ROOM.enginePositions = filled.map(function (x) { return x.pos; });
    updateOnlineMeta();
    renderOnlineApp();
    publishOnlineState();
  }
  function updateOnlineMeta() {
    if (!roomIsHost() || !ROOM.net) return;
    var filled = 0;
    ROOM.seats.forEach(function (s) { if (s.kind !== 'empty') filled++; });
    var meta = {
      title: '流片前夜 · 风险敞口',
      hostName: ROOM.hostName || '房主',
      maxPlayers: 4,
      playerCount: filled,
      joinable: !ROOM.started && filled < 4,
      online: filled,
      mode: ROOM.mode
    };
    try { ROOM.net.setMeta(meta).catch(function () {}); } catch (e) {}
  }
  /* ---------------- online / LAN lobby & setup ---------------- */
  function saveNamePreferences() {
    try {
      localStorage.setItem('tapeout_host_name', SETUP_HOST_NAME || '');
      localStorage.setItem('tapeout_join_name', SETUP_JOIN_NAME || '');
    } catch (e) {}
  }
  function loadNamePreferences() {
    try {
      SETUP_HOST_NAME = localStorage.getItem('tapeout_host_name') || '';
      SETUP_JOIN_NAME = localStorage.getItem('tapeout_join_name') || '';
    } catch (e) {}
  }
  function normalizeRoomCodeInput(v) {
    return String(v || '').toUpperCase().replace(/[^A-HJ-NP-Z2-9]/g, '').slice(0, 6);
  }
  function isValidRoomCode(v) {
    return /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/.test(v);
  }
  function applyQuerySetup() {
    loadNamePreferences();
    try {
      var sp = new URLSearchParams(location.search);
      var mode = sp.get('mode');
      var join = sp.get('join');
      if (mode === 'lan' || mode === 'online' || mode === 'local') SETUP_MODE = mode === 'local' ? 'local' : 'online';
      if (join) {
        SETUP_MODE = 'online';
        SETUP_JOIN = normalizeRoomCodeInput(join);
        SETUP_JOIN_CODE = SETUP_JOIN;
        if (mode === 'lan') SETUP_NET = 'lan'; else if (mode === 'online') SETUP_NET = 'online';
      } else if (mode === 'lan') SETUP_NET = 'lan'; else if (mode === 'online') SETUP_NET = 'online';
    } catch (e) {}
  }
  function baseSiteUrl() {
    var cfg = window.SITE_CONFIG || {};
    var host = location.hostname;
    var local = host === 'localhost' || host === '127.0.0.1' || host === '[::1]';
    var base = '';
    if (local && cfg.lanUrl) base = cfg.lanUrl;
    else base = location.origin + location.pathname.replace(/[^/]*$/, '');
    if (!/\/$/.test(base)) base += '/';
    return base;
  }
  function buildInviteUrl(code, mode) {
    var m = mode || (ROOM ? ROOM.mode : SETUP_NET);
    return baseSiteUrl() + 'play.html?mode=' + encodeURIComponent(m) + '&join=' + encodeURIComponent(code);
  }
  function qrSvg(url) {
    if (typeof qrcode !== 'function') return '';
    try {
      var qr = qrcode(0, 'M');
      qr.addData(url);
      qr.make();
      return qr.createSvgTag({ cellSize: 4, margin: 0, scalable: true });
    } catch (e) { return ''; }
  }
  function copyText(text, okMsg) {
    if (!text) return;
    if (window.SiteUI && typeof window.SiteUI.copyText === 'function') {
      window.SiteUI.copyText(text, function (ok) { toast(ok ? (okMsg || '已复制') : '复制失败，请手动复制'); });
      return;
    }
    try {
      var ta = document.createElement('textarea'); ta.value = text; ta.setAttribute('readonly', ''); ta.style.position = 'fixed'; ta.style.left = '-9999px';
      document.body.appendChild(ta); ta.select(); var ok = document.execCommand('copy'); document.body.removeChild(ta);
      toast(ok ? (okMsg || '已复制') : '复制失败，请手动复制');
    } catch (e) { toast('复制失败，请手动复制'); }
  }
  function onlineModeLabel(mode) { return mode === 'lan' ? '局域网房间' : '在线房间'; }
  function cleanOnlineName(v, fallback) {
    var s = String(v == null ? '' : v).trim().replace(/\s+/g, ' ').slice(0, 8);
    return s || fallback || '玩家';
  }
  function filledSeatCount() {
    if (!ROOM || !ROOM.seats) return 0;
    var n = 0; ROOM.seats.forEach(function (s) { if (s.kind !== 'empty') n++; });
    return n;
  }
  function recomputeLobbySeats() {
    if (!ROOM || !ROOM.seats) return;
    var hSeq = 0, aiSeq = 0;
    ROOM.seats.forEach(function (s) {
      if (s.kind === 'human') { s.avatar = humanAvatarKey(hSeq); hSeq++; }
      else if (s.kind === 'ai') { var p = aiPersona(aiSeq); s.avatar = p.key; s.name = p.name; s.aiIndex = aiSeq; aiSeq++; }
    });
  }
  function lobbyPayload(selfPos) {
    return {
      type: 'lobby',
      code: ROOM.code,
      mode: ROOM.mode,
      hostName: ROOM.hostName || '',
      selfSeat: selfPos,
      joinable: !ROOM.started && filledSeatCount() < 4,
      started: false,
      seats: ROOM.seats.map(function (s) { return { kind: s.kind, name: s.name || '', avatar: s.avatar || '' }; })
    };
  }
  function broadcastLobby() {
    if (!roomIsHost() || !ROOM.net) return;
    ROOM.seats.forEach(function (s, pos) {
      if (s.kind === 'human' && s.token) ROOM.net.send(s.token, lobbyPayload(pos)).catch(function () {});
    });
  }
  function onHostClientJoin(ev) {
    if (!roomIsHost() || !ROOM.net || !ev || !ev.token) return;
    var token = ev.token;
    var nm = cleanOnlineName(ev.name, '玩家');
    var existing = onlineClientSeatPosByToken(token);
    if (existing >= 0) {
      if (nm) ROOM.seats[existing].name = nm;
      if (ROOM.started) { publishOnlineState(); return; }
      recomputeLobbySeats(); updateOnlineMeta(); broadcastLobby(); if (ROOM.phase === 'lobby') renderOnlineLobby();
      return;
    }
    if (ROOM.started || ROOM.phase !== 'lobby') { onlineRejectClient(token, '对局已经开始，请让房主重新创建房间'); return; }
    var emptyPos = -1;
    for (var i = 0; i < ROOM.seats.length; i++) { if (ROOM.seats[i].kind === 'empty') { emptyPos = i; break; } }
    if (emptyPos < 0) { onlineRejectClient(token, '房间已满'); return; }
    ROOM.seats[emptyPos] = { kind: 'human', name: nm, avatar: '', token: token, aiIndex: null };
    recomputeLobbySeats();
    updateOnlineMeta();
    broadcastLobby();
    toast(nm + ' 加入了房间');
    renderOnlineLobby();
  }
  function pickUnusedAiPersona() {
    var used = {};
    if (ROOM && ROOM.seats) ROOM.seats.forEach(function (s) { if (s.kind === 'ai') used[s.aiIndex] = true; });
    for (var i = 0; i < AI_PERSONAS.length; i++) if (!used[i]) return { key: AI_PERSONAS[i].key, name: AI_PERSONAS[i].name, aiIndex: i };
    return { key: AI_PERSONAS[0].key, name: AI_PERSONAS[0].name, aiIndex: 0 };
  }
  function onHostClientLeft(ev) {
    if (!roomIsHost() || !ev || !ev.token) return;
    var pos = onlineClientSeatPosByToken(ev.token);
    if (pos < 0) return;
    var seat = ROOM.seats[pos];
    var departedName = seat.name || '玩家';
    if (ROOM.started && G && G.phase !== 'gameover') {
      var positions = onlineFilledPositions();
      var engineIdx = positions.indexOf(pos);
      if (engineIdx >= 0 && G.players[engineIdx]) {
        var persona = pickUnusedAiPersona();
        var p = G.players[engineIdx];
        var oldName = p.name;
        p.isAI = true; p.name = persona.name; p.avatar = persona.key; p.aiIndex = persona.aiIndex;
        seat.kind = 'ai'; seat.token = null; seat.name = persona.name; seat.avatar = persona.key; seat.aiIndex = persona.aiIndex;
        var note = oldName + ' 已离开，由 ' + persona.name + ' 接管座位';
        toast(note); onlineBroadcastNotice(note);
        renderOnlineApp(); publishOnlineState();
      }
      return;
    }
    seat.kind = 'empty'; seat.token = null; seat.name = ''; seat.avatar = ''; seat.aiIndex = null;
    recomputeLobbySeats(); updateOnlineMeta(); broadcastLobby();
    toast(departedName + ' 离开了房间');
    if (ROOM.phase === 'lobby') renderOnlineLobby();
  }
  function addOnlineAi(pos) {
    if (!roomIsHost() || !ROOM || ROOM.phase !== 'lobby') return;
    var s = ROOM.seats[pos];
    if (!s || s.kind !== 'empty') return;
    var aiCount = 0; ROOM.seats.forEach(function (x) { if (x.kind === 'ai') aiCount++; });
    if (aiCount >= 3) { toast('最多添加 3 个 AI'); return; }
    s.kind = 'ai'; s.token = null;
    recomputeLobbySeats(); updateOnlineMeta(); broadcastLobby(); renderOnlineLobby();
  }
  function removeOnlineAi(pos) {
    if (!roomIsHost() || !ROOM || ROOM.phase !== 'lobby') return;
    var s = ROOM.seats[pos];
    if (!s || s.kind !== 'ai') return;
    ROOM.seats[pos] = { kind: 'empty', name: '', avatar: '', token: null, aiIndex: null };
    recomputeLobbySeats(); updateOnlineMeta(); broadcastLobby(); renderOnlineLobby();
  }
  function onlineHostStatus(state, detail) {
    if (!ROOM || ROOM.role !== 'host' || ROOM.leaving) return;
    if (state === 'closed') {
      handleRoomClosed((detail && (detail.message || RoomNet.closeReasonText(detail.reason))) || '房间已关闭');
    } else if (state === 'reconnecting') toast('网络连接中断，正在重连…');
    else if (state === 'reconnected') toast('网络已恢复');
  }
  function onlineClientStatus(state, detail) {
    if (!ROOM || ROOM.role !== 'client' || ROOM.leaving) return;
    if (state === 'closed') {
      handleRoomClosed((detail && (detail.message || RoomNet.closeReasonText(detail.reason))) || '房间已关闭');
    } else if (state === 'reconnecting') toast('网络重连中…');
    else if (state === 'reconnected') toast('网络已恢复');
    else if (state === 'host-offline') toast('房主连接中断，正在等待重连…');
    else if (state === 'host-online') toast('房主已重新连接');
  }
  function setupStatusText(msg) {
    SETUP_ROOM_STATUS = msg || '';
    var el = document.getElementById('onlineStatus');
    if (el) el.textContent = SETUP_ROOM_STATUS;
  }
  function setupRoomsHtml() {
    if (SETUP_ROOMS_LOADING && !SETUP_ROOMS.length) return `<p class='room-empty'>正在查找公开房间…</p>`;
    if (!SETUP_ROOMS.length) return `<p class='room-empty'>${SETUP_ROOMS_ERROR ? esc(SETUP_ROOMS_ERROR) : '暂时没有可加入的公开房间。可以创建房间或手动输入房间码。'}</p>`;
    return SETUP_ROOMS.map(function (r) {
      var count = (r.playerCount || 1) + '/' + (r.maxPlayers || 4);
      var who = r.hostName ? esc(r.hostName) : '房主';
      return `<div class='room-item'><div class='room-main'><div class='room-title'><b>${who} 的房间</b><span class='room-code'>${esc(r.code)}</span></div><p class='room-meta'>${esc(r.title || '流片前夜 · 风险敞口')} · ${esc(count)} 人 · ${r.mode === 'lan' ? '局域网' : '在线'}</p></div><button type='button' class='btn btn-primary btn-sm' data-lobby-act='join-room' data-code='${esc(r.code)}'>加入</button></div>`;
    }).join('');
  }
  function updateSetupRoomsDom() {
    var list = document.getElementById('roomList');
    if (list) list.innerHTML = setupRoomsHtml();
    // #onlineStatus 只承载创建/加入等操作状态；公开房间的空/搜索/错误提示只在房间列表卡片内显示一次
    var statusEl = document.getElementById('onlineStatus');
    if (statusEl) statusEl.textContent = SETUP_ROOM_STATUS || '';
  }
  function loadSetupRooms(showToast) {
    if (!window.RoomNet) { SETUP_ROOM_STATUS = '联机模块没有加载，请刷新页面重试。'; updateSetupRoomsDom(); return Promise.resolve([]); }
    var seq = ++SETUP_ROOMS_SEQ;
    SETUP_ROOMS_LOADING = true;
    SETUP_ROOMS_ERROR = '';
    updateSetupRoomsDom();
    return window.RoomNet.listOpenRooms(SETUP_NET).then(function (list) {
      if (seq !== SETUP_ROOMS_SEQ) return [];
      SETUP_ROOMS_LOADING = false;
      SETUP_ROOMS_ERROR = '';
      SETUP_ROOMS = (list || []).filter(function (r) { return r && r.joinable !== false && !(r.maxPlayers && r.playerCount >= r.maxPlayers); });
      updateSetupRoomsDom();
      return SETUP_ROOMS;
    }).catch(function (err) {
      if (seq !== SETUP_ROOMS_SEQ) return [];
      SETUP_ROOMS_LOADING = false;
      SETUP_ROOMS_ERROR = '查找房间失败：' + (err && err.message ? err.message : '网络错误');
      updateSetupRoomsDom();
      if (showToast) toast(SETUP_ROOMS_ERROR);
      return [];
    });
  }
  function onlineSetupHtml() {
    var online = SETUP_NET !== 'lan';
    var hostName = SETUP_HOST_NAME || '房主';
    var joinName = SETUP_JOIN_NAME || '玩家';
    var code = SETUP_JOIN_CODE || SETUP_JOIN || '';
    return `<div class='online-setup'>` +
      `<div class='online-net-row'>` +
        `<div class='seg-control online-net-switch' role='group' aria-label='联机方式'>` +
          `<button type='button' class='seg-btn${online ? ' is-active' : ''}' data-net-mode='online' aria-pressed='${online}'>在线房间</button>` +
          `<button type='button' class='seg-btn${!online ? ' is-active' : ''}' data-net-mode='lan' aria-pressed='${!online}'>局域网房间</button>` +
        `</div>` +
        `<p class='online-net-note'>${online ? '需要联网；任何设备都能当房主，线上使用请通过 GitHub Pages 打开。' : '免联网；由这台设备运行本地站点，同一 Wi-Fi / 热点内的设备可直接加入。'}</p>` +
      `</div>` +
      (SETUP_JOIN ? `<div class='invite-banner'><div><b>收到房间邀请</b><span>房间码 <strong>${esc(SETUP_JOIN)}</strong></span></div><button type='button' class='btn btn-primary btn-sm' data-lobby-act='join-invite'>用邀请码加入</button></div>` : '') +
      `<div class='online-grid'>` +
        `<section class='online-card'>` +
          `<h2>创建房间</h2>` +
          `<p class='online-card-note'>你是房主。创建后可扫码邀请、复制房间码，并自行添加 AI。</p>` +
          `<label class='online-field'><span>你的名字</span><input id='hostNameInput' maxlength='8' value='${esc(hostName)}' autocomplete='off' placeholder='房主'></label>` +
          `<button type='button' class='btn btn-primary btn-wide' data-lobby-act='create-room'${SETUP_BUSY ? ' disabled' : ''}>${SETUP_BUSY ? '连接中…' : '创建房间'}</button>` +
        `</section>` +
        `<section class='online-card'>` +
          `<h2>加入房间</h2>` +
          `<p class='online-card-note'>输入 6 位房间码，或从下方公开房间直接点加入。</p>` +
          `<div class='online-join-row'>` +
            `<label class='online-field'><span>你的名字</span><input id='joinNameInput' maxlength='8' value='${esc(joinName)}' autocomplete='off' placeholder='玩家'></label>` +
            `<label class='online-field online-field-code'><span>房间码</span><input id='joinCodeInput' maxlength='6' value='${esc(code)}' autocomplete='off' autocapitalize='characters' spellcheck='false' placeholder='ABC234'></label>` +
          `</div>` +
          `<div class='online-join-actions'><button type='button' class='btn btn-primary' data-lobby-act='join-code'${SETUP_BUSY ? ' disabled' : ''}>${SETUP_BUSY ? '连接中…' : '加入房间'}</button><button type='button' class='btn btn-ghost' data-lobby-act='quick-match'${SETUP_BUSY ? ' disabled' : ''}>快速匹配</button></div>` +
        `</section>` +
      `</div>` +
      `<section class='online-card room-list-card'>` +
        `<div class='room-list-head'><div><h2>公开房间</h2><p class='online-card-note'>${online ? '在线公开房间，约需 2 秒发现。' : '同一局域网内可直接点击加入。'}</p></div><button type='button' class='btn btn-ghost btn-sm' data-lobby-act='refresh-rooms'>刷新</button></div>` +
        `<div class='room-list' id='roomList'>${setupRoomsHtml()}</div>` +
      `</section>` +
      `<p class='online-status' id='onlineStatus'>${esc(SETUP_ROOM_STATUS || '')}</p>` +
    `</div>`;
  }
  function renderSetup() {
    closeModal(true);
    setInGame(false);
    ctx = null;
    VIEWER = null;
    cancelAiAutomation();
    if (ROOM) { if (ROOM.phase === 'game' && G) { renderOnlineApp(); return; } renderOnlineLobby(); return; }
    var saved = loadGame();
    rootEl.className = 'play-main';
    var online = SETUP_MODE === 'online';
    document.title = online ? '联机房间 · 流片前夜' : '开始游戏 · 流片前夜';
    rootEl.innerHTML = `<section class='play-setup'>` +
      `<div class='page-head'><div class='page-head-copy'>` +
        `<h1>${online ? '联机房间' : '开始游戏'}</h1>` +
        `<p class='lede'>${online ? '在线房间需要联网；局域网房间需一台设备运行本地站点。支持扫码、房间码或直接加入。' : '2—4 人，本机轮流或与 AI 对战；单局定胜负。'}</p>` +
      `</div><div class='page-actions'><a class='btn btn-outline-dark' href='rules.html'>查看规则书</a></div></div>` +
      `<div class='setup-mode-tabs' role='tablist' aria-label='游戏方式'>` +
        `<button type='button' class='setup-mode-tab${online ? '' : ' is-active'}' data-setup-mode='local' role='tab' aria-selected='${!online}'>本机 / AI</button>` +
        `<button type='button' class='setup-mode-tab${online ? ' is-active' : ''}' data-setup-mode='online' role='tab' aria-selected='${online}'>联机房间</button>` +
      `</div>` +
      (online ? onlineSetupHtml() : `<div class='setup-single'>` + savedCardHtml(saved) + setupFormHtml() + `</div>`) +
    `</section>`;
    bindSetupMode();
    if (online) bindOnlineSetup(); else bindSetup();
    window.scrollTo(0, 0);
  }
  function bindSetupMode() {
    rootEl.querySelectorAll('[data-setup-mode]').forEach(function (b) {
      b.addEventListener('click', function () {
        var m = b.getAttribute('data-setup-mode');
        if (m === SETUP_MODE) return;
        SETUP_MODE = m === 'online' ? 'online' : 'local';
        SETUP_ROOM_STATUS = ''; SETUP_ROOMS_ERROR = ''; SETUP_ROOMS = []; SETUP_ROOMS_LOADING = false; SETUP_ROOMS_SEQ++;
        renderSetup();
      });
    });
  }
  function readSetupJoinFields() {
    var nameEl = document.getElementById('joinNameInput');
    var codeEl = document.getElementById('joinCodeInput');
    var name = cleanOnlineName(nameEl ? nameEl.value : SETUP_JOIN_NAME, '玩家');
    var code = normalizeRoomCodeInput(codeEl ? codeEl.value : SETUP_JOIN_CODE);
    SETUP_JOIN_NAME = name; SETUP_JOIN_CODE = code; saveNamePreferences();
    return { name: name, code: code };
  }
  function bindOnlineSetup() {
    function syncNames() {
      var h = document.getElementById('hostNameInput'); var j = document.getElementById('joinNameInput'); var c = document.getElementById('joinCodeInput');
      if (h) SETUP_HOST_NAME = h.value.slice(0, 8);
      if (j) SETUP_JOIN_NAME = j.value.slice(0, 8);
      if (c) SETUP_JOIN_CODE = normalizeRoomCodeInput(c.value);
      saveNamePreferences();
    }
    rootEl.querySelectorAll('#hostNameInput, #joinNameInput, #joinCodeInput').forEach(function (inp) {
      inp.addEventListener('input', function () {
        if (inp.id === 'joinCodeInput') { var pos = inp.selectionStart; inp.value = normalizeRoomCodeInput(inp.value); if (pos != null) { try { inp.setSelectionRange(pos, pos); } catch (e) {} } }
        syncNames();
      });
      inp.addEventListener('keydown', function (e) {
        if (e.key !== 'Enter') return;
        e.preventDefault();
        if (inp.id === 'hostNameInput') createOnlineRoom(); else { var f = readSetupJoinFields(); if (isValidRoomCode(f.code)) joinOnlineRoom(f.code, f.name); else toast('请输入 6 位房间码'); }
      });
    });
    rootEl.querySelectorAll('[data-net-mode]').forEach(function (b) {
      b.addEventListener('click', function () {
        var m = b.getAttribute('data-net-mode');
        if (m === SETUP_NET) return;
        SETUP_NET = m === 'lan' ? 'lan' : 'online';
        SETUP_ROOM_STATUS = ''; SETUP_ROOMS_ERROR = ''; SETUP_ROOMS = []; SETUP_ROOMS_LOADING = false; SETUP_ROOMS_SEQ++;
        renderSetup();
      });
    });
    if (SETUP_JOIN && !SETUP_JOIN_CODE) { SETUP_JOIN_CODE = SETUP_JOIN; }
    setTimeout(function () {
      if (!rootEl.querySelector('.online-setup') || SETUP_BUSY) return;
      var seq = SETUP_ROOMS_SEQ + 1;
      loadSetupRooms(false).then(function (list) {
        if (list && list.length) return;
        if (seq !== SETUP_ROOMS_SEQ || !rootEl.querySelector('.online-setup') || SETUP_BUSY) return;
        setTimeout(function () { if (rootEl.querySelector('.online-setup') && !SETUP_BUSY) loadSetupRooms(false); }, 1200);
      });
    }, 80);
  }
  function createOnlineRoom() {
    if (SETUP_BUSY) return;
    if (!window.RoomNet) { toast('联机模块没有加载，请刷新页面重试。'); return; }
    var nameEl = document.getElementById('hostNameInput');
    var hostName = cleanOnlineName(nameEl ? nameEl.value : SETUP_HOST_NAME, '房主');
    SETUP_HOST_NAME = hostName; saveNamePreferences();
    SETUP_BUSY = true; SETUP_ROOM_STATUS = '正在连接联机服务，创建房间…'; SETUP_ROOMS_SEQ++; renderSetup();
    window.RoomNet.host({
      mode: SETUP_NET,
      hostName: hostName,
      meta: { title: '流片前夜 · 风险敞口', hostName: hostName, maxPlayers: 4, playerCount: 1, joinable: true },
      onMessage: onHostAppMessage,
      onStatus: onlineHostStatus
    }).then(function (room) {
      SETUP_BUSY = false; SETUP_ROOM_STATUS = '';
      ROOM = {
        role: 'host', mode: SETUP_NET, code: room.code, token: 'host', net: room, hostName: hostName,
        seats: [
          { kind: 'human', name: hostName, avatar: 'player-1', token: null, aiIndex: null },
          { kind: 'empty', name: '', avatar: '', token: null, aiIndex: null },
          { kind: 'empty', name: '', avatar: '', token: null, aiIndex: null },
          { kind: 'empty', name: '', avatar: '', token: null, aiIndex: null }
        ],
        phase: 'lobby', started: false, leaving: false, enginePositions: []
      };
      room.on('client-join', onHostClientJoin);
      room.on('client-left', onHostClientLeft);
      room.on('error', function (err) { if (ROOM && !ROOM.leaving) toast((err && err.message) || '网络异常'); });
      updateOnlineMeta();
      (room.clients || []).forEach(function (c) { onHostClientJoin({ token: c.token, name: c.name }); });
      renderOnlineLobby();
    }).catch(function (err) {
      SETUP_BUSY = false;
      var msg = (err && err.message) || '创建房间失败，请检查网络后重试';
      SETUP_ROOM_STATUS = msg;
      renderSetup();
      toast(msg);
    });
  }
  function joinOnlineRoom(code, name) {
    if (SETUP_BUSY) return;
    if (!window.RoomNet) { toast('联机模块没有加载，请刷新页面重试。'); return; }
    code = normalizeRoomCodeInput(code);
    if (!isValidRoomCode(code)) { toast('请输入 6 位房间码'); return; }
    name = cleanOnlineName(name, '玩家');
    SETUP_JOIN_NAME = name; SETUP_JOIN_CODE = code; saveNamePreferences();
    SETUP_BUSY = true; SETUP_ROOM_STATUS = '正在连接房间…'; SETUP_ROOMS_SEQ++; renderSetup();
    var temp = { role: 'client', mode: SETUP_NET, code: code, token: '', net: null, phase: 'joining', lobby: null, seat: null, full: false, name: name, leaving: false };
    ROOM = temp;
    window.RoomNet.join({
      mode: SETUP_NET,
      code: code,
      name: name,
      onMessage: onClientAppMessage,
      onStatus: onlineClientStatus
    }).then(function (room) {
      if (ROOM !== temp) { try { room.close(); } catch (e) {} return; }
      SETUP_BUSY = false; SETUP_ROOM_STATUS = '';
      temp.net = room; temp.token = room.token; temp.code = room.code;
      room.on('error', function (err) { if (ROOM && !ROOM.leaving) toast((err && err.message) || '网络异常'); });
      if (temp.lobby) { temp.phase = 'lobby'; renderOnlineLobby(); }
      else { renderJoiningRoom(); }
    }).catch(function (err) {
      SETUP_BUSY = false;
      if (ROOM === temp) ROOM = null;
      var msg = (err && err.message) || '加入房间失败，请检查房间码或网络';
      SETUP_ROOM_STATUS = msg;
      renderSetup();
      toast(msg);
    });
  }
  function renderJoiningRoom() {
    setInGame(false);
    rootEl.className = 'play-main';
    var code = ROOM ? ROOM.code : '';
    rootEl.innerHTML = `<section class='play-setup'><div class='page-head'><div class='page-head-copy'><h1>正在加入房间</h1><p class='lede'>房间码 ${esc(code)} · 正在等待房主响应…</p></div></div>` +
      `<div class='online-card join-wait'><h2>连接中</h2><p>如果你是从邀请链接进入，请输入名字并等待房主分配座位。若长时间没有响应，请确认房主页面保持打开。</p><div class='join-wait-actions'><button type='button' class='btn btn-ghost' data-lobby-act='online-leave'>取消加入</button></div></div>` +
    `</section>`;
  }
  function lobbySeatHtml(seat, idx, selfIdx, host) {
    if (!seat || seat.kind === 'empty') {
      return `<div class='lobby-seat is-empty'><div class='lobby-seat-empty'>空位</div><div class='lobby-seat-tags'><span class='tag'>等待加入</span></div>` +
        (host ? `<button type='button' class='btn btn-ghost btn-sm' data-lobby-act='online-add-ai' data-pos='${idx}'>添加 AI</button>` : '') + `</div>`;
    }
    var isAI = seat.kind === 'ai';
    var tags = '';
    if (idx === 0) tags += `<span class='tag'>房主</span>`;
    if (idx === selfIdx) tags += `<span class='tag tag-you'>你</span>`;
    if (isAI) tags += `<span class='tag'>AI</span>`;
    return `<div class='lobby-seat ${isAI ? 'is-ai' : ''}${idx === selfIdx ? ' is-self' : ''}'>` +
      `<div class='lobby-seat-avatar'><img src='${esc(avatarSrc(seat.avatar || (isAI ? 'ai-1' : 'player-1')))}' alt=''></div>` +
      `<p class='lobby-seat-name'>${esc(seat.name || (isAI ? 'AI' : '玩家'))}</p>` +
      `<div class='lobby-seat-tags'>${tags}</div>` +
      (host && isAI && idx !== 0 ? `<button type='button' class='lobby-seat-remove' data-lobby-act='online-remove-ai' data-pos='${idx}'>移除</button>` : '') +
    `</div>`;
  }
  function renderOnlineLobby() {
    if (!ROOM) { renderSetup(); return; }
    if (ROOM.role === 'client' && !ROOM.lobby) { renderJoiningRoom(); return; }
    var oldY = window.scrollY;
    var sameLobbyView = !!rootEl.querySelector('.online-lobby');
    setInGame(false);
    rootEl.className = 'play-main';
    // 房间更新（加入/离开/添加AI/开局前同步）不要关闭正在查看的卡牌库/规则弹窗
    cancelAiAutomation();
    document.title = '房间 ' + ROOM.code + ' · 流片前夜';
    var host = ROOM.role === 'host';
    var seats = host ? ROOM.seats : (ROOM.lobby.seats || []);
    var selfIdx = host ? 0 : Number(ROOM.lobby.selfSeat);
    var code = ROOM.code;
    var inviteUrl = buildInviteUrl(code, ROOM.mode);
    var qr = qrSvg(inviteUrl);
    var count = 0; seats.forEach(function (s) { if (s && s.kind !== 'empty') count++; });
    var seatHtml = seats.map(function (s, i) { return lobbySeatHtml(s, i, selfIdx, host); }).join('');
    var hostActions;
    if (host) {
      hostActions = `<button type='button' class='btn btn-primary btn-big' data-lobby-act='online-start'${count < 2 ? ' disabled' : ''}>开始游戏（${count} 人）</button>` +
        `<p class='lobby-action-note'>${count < 2 ? '至少需要 2 名玩家（真人或 AI）。' : '可以开始，也可以继续添加 AI 或等朋友加入。'}</p>`;
    } else {
      hostActions = `<span class='lobby-waiting'><span class='wait-dots' aria-hidden='true'><i></i><i></i><i></i></span>等待房主开始对局…</span>`;
    }
    rootEl.innerHTML = `<section class='online-lobby'>` +
      `<div class='page-head'><div class='page-head-copy'>` +
        `<p class='lobby-kicker'>${onlineModeLabel(ROOM.mode)} · ${host ? '你是房主' : '已加入房间'}</p>` +
        `<h1>房间 <span class='lobby-code-title'>${esc(code)}</span></h1>` +
        `<p class='lede'>${host ? '扫码或复制邀请链接叫朋友加入；也可以直接把房间码发给他们。' : '等待房主开始；你可以把房间码分享给其他朋友。'}</p>` +
      `</div><div class='page-actions'><button type='button' class='btn btn-ghost' data-lobby-act='online-leave'>离开房间</button></div></div>` +
      `<div class='lobby-grid'>` +
        `<section class='online-card lobby-share-card'>` +
          `<div class='lobby-share-top'>` +
            `<div class='lobby-share-copy'><p class='lobby-label'>房间码</p><p class='lobby-code'>${esc(code)}</p>` +
              `<div class='lobby-share-btns'><button type='button' class='btn btn-ghost btn-sm' data-lobby-act='online-copy-code'>复制房间码</button><button type='button' class='btn btn-ghost btn-sm' data-lobby-act='online-copy-link'>复制邀请链接</button></div>` +
              `<p class='lobby-link'>${esc(inviteUrl)}</p>` +
            `</div>` +
            `<div class='lobby-qr'>${qr || `<span class='qr-fallback'>扫码加入<br>（复制右侧链接）</span>`}</div>` +
          `</div>` +
          `<p class='lobby-hint'>同一 Wi-Fi / 热点内的设备可直接扫码；线上房间请通过公开网址打开邀请链接。</p>` +
        `</section>` +
        `<section class='online-card lobby-seat-card'>` +
          `<div class='lobby-seat-head'><h2>席位</h2><span>${count} / 4 人</span></div>` +
          `<div class='lobby-seats'>${seatHtml}</div>` +
          `<div class='lobby-actions'>${hostActions}</div>` +
        `</section>` +
      `</div>` +
    `</section>`;
    window.scrollTo(0, sameLobbyView ? oldY : 0);
  }
  function handleLobbyAct(act, el) {
    switch (act) {
      case 'create-room': createOnlineRoom(); return;
      case 'join-code': {
        var f = readSetupJoinFields();
        if (!isValidRoomCode(f.code)) { toast('请输入 6 位房间码'); return; }
        joinOnlineRoom(f.code, f.name); return;
      }
      case 'join-invite': {
        var inv = normalizeRoomCodeInput(document.getElementById('joinCodeInput') ? document.getElementById('joinCodeInput').value : SETUP_JOIN);
        var nameInv = cleanOnlineName(document.getElementById('joinNameInput') ? document.getElementById('joinNameInput').value : SETUP_JOIN_NAME, '玩家');
        if (!isValidRoomCode(inv)) { toast('邀请码无效，请重新扫描或让房主重发邀请链接'); return; }
        joinOnlineRoom(inv, nameInv); return;
      }
      case 'refresh-rooms': loadSetupRooms(true); return;
      case 'quick-match': {
        if (SETUP_BUSY) return;
        if (SETUP_ROOMS.length) { var r0 = SETUP_ROOMS[0]; var n0 = readSetupJoinFields().name; joinOnlineRoom(r0.code, n0); return; }
        toast('正在查找公开房间…');
        loadSetupRooms(false).then(function (list) {
          if (list && list.length) { var r = list[0]; var nm = (document.getElementById('joinNameInput') ? cleanOnlineName(document.getElementById('joinNameInput').value, '玩家') : SETUP_JOIN_NAME || '玩家'); joinOnlineRoom(r.code, nm); }
          else toast('暂时没有可加入的公开房间，可以创建房间或输入房间码。');
        }); return;
      }
      case 'join-room': {
        var code = el.getAttribute('data-code');
        var nameEl = document.getElementById('joinNameInput');
        joinOnlineRoom(code, cleanOnlineName(nameEl ? nameEl.value : SETUP_JOIN_NAME, '玩家')); return;
      }
      case 'online-add-ai': addOnlineAi(Number(el.getAttribute('data-pos'))); return;
      case 'online-remove-ai': removeOnlineAi(Number(el.getAttribute('data-pos'))); return;
      case 'online-start':
        if (!roomIsHost()) return;
        onlineStartGameFromSeats(); return;
      case 'online-copy-code': if (ROOM) copyText(ROOM.code, '房间码已复制'); return;
      case 'online-copy-link': if (ROOM) copyText(buildInviteUrl(ROOM.code, ROOM.mode), '邀请链接已复制'); return;
      case 'online-leave': requestLeaveOnline(); return;
      default: return;
    }
  }
  function onLobbyClick(e) {
    var el = e.target.closest ? e.target.closest('[data-lobby-act]') : null;
    if (!el || !rootEl.contains(el)) return;
    e.preventDefault();
    handleLobbyAct(el.getAttribute('data-lobby-act'), el);
  }
  /* ---------------- handoff ---------------- */
  function renderHandoff() {
    setInGame(true);
    var isPeek = G.phase === 'peek';
    var pi = isPeek ? Engine.peekPlayerIndex(G) : G.active;
    var p = G.players[pi];
    if (!p) { renderSetup(); return; }
    var roundInfo = '单局定胜负 · 最低分获胜';
    var step = isPeek ? `看牌 ${G.peekPos + 1} / ${G.peekOrder.length}` : (G.signerId ? '最后一回合' : '行动阶段');
    var signer = G.signerId ? G.players.find(function (x) { return x.id === G.signerId; }) : null;
    var hint = isPeek ? '请先点选 2 张牌，再翻开记住；翻开后不能更改。' : '请其他玩家暂时回避，点击后查看手牌与桌面。';
    var extra = '';
    if (!isPeek && signer && signer.id !== p.id) extra = `<p class='handoff-note'>${esc(signer.name)} 已申请签核，这是你的最后一次行动。</p>`;
    rootEl.innerHTML = `<section class='handoff-shell'>` +
      `<div class='handoff-top'><span class='handoff-brand'><img src='assets/img/app-icon.svg' alt=''>流片前夜</span><span>${roundInfo}</span></div>` +
      `<div class='handoff-card'>` +
        `<div class='handoff-avatar' aria-hidden='true'>${playerAvatarHtml(p, pi)}</div>` +
        `<p class='handoff-step'>${step}</p>` +
        `<h1>请把设备交给 <span>${esc(p.name)}</span></h1>` +
        `<p class='handoff-hint'>${hint}</p>${extra}` +
        `<button type='button' class='btn btn-primary btn-big' data-act='reveal'>我是 ${esc(p.name)}，${isPeek ? '开始看牌' : '开始回合'}</button>` +
        `<div class='handoff-links'><button type='button' class='handoff-exit' data-act='quick-help'>规则速查</button><button type='button' class='handoff-exit' data-act='card-library'>卡牌库</button><button type='button' class='handoff-exit' data-act='abandon-game'>结束本局</button></div>` +
      `</div>` +
      `<p class='handoff-foot'>流片前夜 · 风险敞口 · 本机热座</p>` +
      `</section>`;
    window.scrollTo(0, 0);
  }

  /* ---------------- peek ---------------- */
  function peekCardHtml(slotIdx, card) {
    var selected = ctx.selected.indexOf(slotIdx) !== -1;
    var revealed = !!ctx.revealed;
    var interactive = !revealed && (selected || ctx.selected.length < 2);
    var content = (revealed && selected) ? frontHtml(card.rank) : backHtml();
    var flag = (revealed && selected) ? `<span class='gc-flag is-eye'>已知</span>` : '';
    var label;
    if (revealed && selected) label = `位置 ${slotIdx + 1}，${nn(card.rank)} ${META[card.rank].title}，已翻开`;
    else if (selected) label = `位置 ${slotIdx + 1}，已选中，尚未翻开`;
    else label = `位置 ${slotIdx + 1}，暗置`;
    var cls = 'gcard peeker-card' + (selected ? ' is-selected' : '') + ((revealed && selected) ? ' is-open' : '') + (interactive ? ' is-interactive' : '');
    var inner = `${content}${flag}<span class='gc-slot'>${slotIdx + 1}</span>`;
    if (!interactive) return `<div class='${cls}' aria-label='${esc(label)}'>${inner}</div>`;
    return `<button type='button' class='${cls}' data-peek-slot='${slotIdx}' aria-pressed='${selected}' aria-label='${esc(label)}'>${inner}</button>`;
  }
  function renderPeek() {
    setInGame(true);
    if (G.phase !== 'peek') { renderApp(); return; }
    if (!ctx) ctx = peekCtx();
    var oldY = window.scrollY;
    var samePeekView = !!rootEl.querySelector('.peek-shell, .wait-shell');
    var pi = Engine.peekPlayerIndex(G);
    var p = G.players[pi];
    var total = G.peekOrder.length;
    var selectedCount = ctx.selected.length;
    var revealed = !!ctx.revealed;
    var cards = p.slots.map(function (card, i) { return card ? peekCardHtml(i, card) : emptyHtml(); }).join('');
    rootEl.innerHTML = `<div class='game-shell peek-shell'>` +
      `<header class='game-bar'>` +
        `<span class='game-brand'><img src='assets/img/app-icon.svg' alt=''>流片前夜</span>` +
        `<span class='game-round'>开局看牌 · ${G.peekPos + 1}/${total}</span>` +
        `<span class='game-turn'>${esc(p.name)}</span>` +
        `<div class='game-bar-actions'><button type='button' class='gbtn gbtn-ghost' data-act='quick-help'>规则速查</button><button type='button' class='gbtn gbtn-ghost' data-act='card-library'>卡牌库</button><button type='button' class='gbtn gbtn-ghost' data-act='leave'>返回设置</button></div>` +
      `</header>` +
      `<main class='peek-main'>` +
        `<h1>${esc(p.name)}，${revealed ? '记住这两张牌' : '选 2 张牌'}</h1>` +
        `<p class='peek-hint'>${revealed ? '这两张就是你看过的牌；记住后扣回，选择不能再更改。' : '先点选 2 张牌（此时看不到牌面），再点“翻开所选”。翻开后不能更改选择。'}</p>` +
        `<div class='hand-grid peek-hand'>${cards}</div>` +
      `</main>` +
      `<footer class='action-bar'>` +
        (revealed
          ? `<div class='action-head'><b>记住这两张牌</b><span>扣回后轮到下一位看牌；选择不能再更改。</span></div><div class='action-buttons'><button type='button' class='act-btn act-primary' data-act='peek-confirm'>记住了，扣回</button></div>`
          : `<div class='action-head'><b>${selectedCount === 2 ? '选好了' : '选择 2 张牌'}</b><span>${selectedCount === 2 ? '点“翻开所选”后才会看到牌面；翻开后不能改选。' : '其他玩家请暂时回避。'}</span></div><div class='action-buttons'><button type='button' class='act-btn' data-act='peek-clear'${selectedCount ? '' : ' disabled'}>重新选择</button><button type='button' class='act-btn act-primary' data-act='peek-reveal'${selectedCount === 2 ? '' : ' disabled'}>翻开所选（${selectedCount}/2）</button></div>`) +
      `</footer>` +
    `</div>`;
    window.scrollTo(0, samePeekView ? oldY : 0);
  }

  /* ---------------- turn ---------------- */
  function modeInfo() {
    switch (ctx.mode) {
      case 'replace-drawn': return { title: '换入手牌', sub: '点选要换下的牌，再确认；牌已抽到，不能放回牌堆' };
      case 'take-discard': return { title: '拿弃牌堆顶牌', sub: '点选要换下的牌，再确认；拿来的牌会公开' };
      case 'ability-self': return { title: '自查', sub: '点选一张自己的暗置牌查看' };
      case 'ability-audit': return { title: '审计', sub: '点选任意对手的一张暗置牌查看' };
      case 'ability-swap': return { title: '换手', sub: '点选自己一张牌和对手一张牌，确认后交换；取消则直接弃掉能力牌' };
      default: return { title: '轮到你行动', sub: G.signerId ? '签核已申请，这是你的最后一次行动' : '从下方选择一个行动' };
    }
  }
  function actBtn(act, label, small, cls, disabled) {
    return `<button type='button' class='act-btn${cls ? ' ' + cls : ''}' data-act='${act}'${disabled ? ' disabled' : ''}>` +
      `<span>${label}</span>${small ? `<small>${small}</small>` : ''}</button>`;
  }
  function turnFeedHtml() {
    var latest = ACTION_LOG.length ? ACTION_LOG[ACTION_LOG.length - 1] : null;
    var line = latest ? logLineHtml(latest) : `<span class='log-none'>本局还没有操作记录</span>`;
    return `<button type='button' class='turn-feed' data-act='game-log' aria-label='查看本局全部操作记录，共 ${ACTION_LOG.length} 条' title='点击查看本局全部操作记录'>` +
      `<span class='turn-feed-tag'>上一步</span><span class='turn-feed-text'>${line}</span><span class='turn-feed-more'>全部操作<span aria-hidden='true'> ›</span></span>` +
    `</button>`;
  }
  function gameLogModalHtml() {
    var rows = ACTION_LOG.map(function (e, i) {
      var full = e.kind === 'system' ? e.text : ((e.name ? e.name + ' ' : '') + e.text);
      return `<div class='game-log-row${e.kind === 'system' ? ' is-system' : ''}'><span class='game-log-i'>${i + 1}</span><span class='game-log-line' title='${esc(full)}'>${logLineHtml(e)}</span></div>`;
    }).join('');
    return `<div class='game-log-modal' data-game-log-modal>` +
      `<p class='game-log-note'>本局共 ${ACTION_LOG.length} 条操作记录 · 最新在最下方</p>` +
      `<div class='game-log-list' role='log' aria-label='本局操作记录'>${rows || `<p class='game-log-empty'>本局还没有操作记录。</p>`}</div>` +
    `</div>`;
  }
  function refreshGameLogModalIfOpen() {
    if (!modalRoot || modalRoot.hidden || !modalBody) return;
    if (!modalBody.querySelector('[data-game-log-modal]')) return;
    modalBody.innerHTML = gameLogModalHtml();
    var list = modalBody.querySelector('.game-log-list');
    if (list) list.scrollTop = list.scrollHeight;
  }
  function openGameLog() {
    openModal({
      title: '本局操作记录',
      bodyHtml: gameLogModalHtml(),
      dismissible: true,
      actions: [{ label: '关闭', kind: 'primary' }]
    });
    var list = modalBody.querySelector('.game-log-list');
    if (list) list.scrollTop = list.scrollHeight;
  }
  function actionBarHtml() {
    if (!turnIsMine()) {
      var activeP = G.players[G.active];
      var title = activeP && activeP.isAI ? 'AI 正在行动' : (activeP ? esc(activeP.name) + ' 正在行动' : '等待行动');
      var sub = ROOM && ROOM.role === 'client' ? '等待房主同步牌局' : '稍等片刻，牌局会自动继续';
      return `<footer class='action-bar is-waiting'>` + turnFeedHtml() + `<div class='action-head'><b>${title}<span class='wait-dots' aria-hidden='true'><i></i><i></i><i></i></span></b><span>${sub}</span></div></footer>`;
    }
    var info = modeInfo();
    var buttons = '';
    var top = G.discard.length ? G.discard[G.discard.length - 1] : null;
    if (ctx.mode === 'idle') {
      buttons += actBtn('draw', '抽牌堆', `剩 ${G.deck.length} 张`, 'act-primary', G.deck.length === 0);
      buttons += actBtn('take', '拿弃牌堆', top ? `顶牌 ${nn(top.rank)} ${esc(meta(top.rank).title)}` : '空', '', G.discard.length === 0);
      if (G.signerId == null) {
        buttons += actBtn('signoff', '申请签核', '其他人各再行动一次', 'act-accent', false);
      } else {
        var signer = G.players.find(function (x) { return x.id === G.signerId; });
        buttons += `<div class='act-locked'>${esc(signer.name)} 已申请签核<br><small>剩余最后行动：${G.finalRemaining} 人</small></div>`;
      }
    } else if (ctx.mode === 'replace-drawn') {
      var replaceDrawnReady = ctx.ownPick != null;
      buttons += actBtn('confirm-replace-drawn', replaceDrawnReady ? `确认换入第 ${ctx.ownPick + 1} 张` : '选择要换下的牌', '', 'act-primary', !replaceDrawnReady);
    } else if (ctx.mode === 'take-discard') {
      var replaceTakeReady = ctx.ownPick != null;
      buttons += actBtn('cancel', '取消', '', '', false);
      buttons += actBtn('confirm-take', replaceTakeReady ? `确认换入第 ${ctx.ownPick + 1} 张` : '先选择要换下的牌', '', 'act-primary', !replaceTakeReady);
    } else if (ctx.mode === 'ability-self' || ctx.mode === 'ability-audit') {
      buttons += actBtn('skip-ability', '不发动，直接弃掉', '', '', false);
    } else if (ctx.mode === 'ability-swap') {
      var ready = ctx.ownPick != null && !!ctx.targetPick;
      buttons += actBtn('skip-ability', '不发动，直接弃掉', '', '', false);
      buttons += actBtn('confirm-swap', '确认换手', ready ? '双方都不看牌面' : '先各选一张', 'act-primary', !ready);
    }
    return `<footer class='action-bar'>` +
      turnFeedHtml() +
      `<div class='action-head'><b>${info.title}</b><span>${info.sub}</span></div>` +
      `<div class='action-buttons'>${buttons}</div>` +
      `</footer>`;
  }
  function opponentPanelHtml(p, idx) {
    var cards = '';
    for (var s = 0; s < p.slots.length; s++) {
      var card = p.slots[s];
      if (!card) { cards += emptyHtml(); continue; }
      var interactive = canSelectCard(idx, s, card);
      cards += cardWrapper(card, idx, s, { mini: true, interactive: interactive, selected: isSelectedCard(idx, s) });
    }
    var tags = '';
    if (idx === G.active) tags += `<span class='tag tag-turn'>行动中</span>`;
    if (G.signerId === p.id) tags += `<span class='tag tag-signer'>签核者</span>`;
    if (G.roundStarter === idx) tags += `<span class='tag'>先手</span>`;
    if (p.isAI) tags += `<span class='tag'>AI</span>`;
    return `<section class='player-panel${G.signerId === p.id ? ' is-signer' : ''}${idx === G.active ? ' is-active' : ''}'>` +
      `<header class='player-head'>${playerAvatarHtml(p, idx)}<h2>${esc(p.name)}</h2>${tags}</header>` +
      `<div class='mini-hand'>${cards}</div>` +
      `</section>`;
  }
  function selfHandHtml() {
    var meIdx = viewerIdx(), me = G.players[meIdx];
    var html = '';
    for (var s = 0; s < me.slots.length; s++) {
      var card = me.slots[s];
      if (!card) { html += cardWrapper(null, meIdx, s, { showSlot: true }); continue; }
      var interactive = canSelectCard(meIdx, s, card);
      html += cardWrapper(card, meIdx, s, { interactive: interactive, selected: isSelectedCard(meIdx, s), showSlot: true });
    }
    return html;
  }
  function tableMiddleHtml() {
    var top = G.discard.length ? G.discard[G.discard.length - 1] : null;
    var info = modeInfo();
    var topHtml = top ? frontHtml(top.rank, { mini: true, flag: 'public' }) : emptyHtml();
    var activeP = G.players[G.active];
    var mine = turnIsMine();
    var status = '轮到你行动';
    var sub = ctx.mode === 'idle' ? '在下方选择行动' : '按下方提示操作';
    if (!mine) {
      status = activeP && activeP.isAI ? 'AI 正在行动' : (activeP ? esc(activeP.name) + ' 正在行动' : '等待行动');
      sub = '稍等片刻';
    } else if (ctx.mode !== 'idle') status = info.title;
    if (G.signerId != null) {
      var signer = G.players.find(function (x) { return x.id === G.signerId; });
      status = G.finalRemaining + ' 人最后行动中';
    }
    return `<section class='table-middle'>` +
      `<div class='pile pile-deck'><span class='pile-label'>牌堆</span><div class='pile-stack'>${backHtml()}<b>${G.deck.length}</b></div><span class='pile-note'>剩 ${G.deck.length} 张</span></div>` +
      `<div class='table-center'><p class='table-status'>${status}</p><p class='table-sub'>${sub}</p></div>` +
      (top
        ? `<button type='button' class='pile pile-discard' data-act='discard-history' aria-label='查看弃牌堆全部公开牌'><span class='pile-label is-public'>弃牌堆 · 全部公开</span><div class='pile-top'>${topHtml}</div><span class='pile-note'>${nn(top.rank) + ' · ' + esc(meta(top.rank).title) + ' · 点开看全部'}</span></button>`
        : `<div class='pile pile-discard is-empty' aria-label='弃牌堆为空'><span class='pile-label is-public'>弃牌堆 · 全部公开</span><div class='pile-top'>${emptyHtml()}</div><span class='pile-note'>空 · 暂无牌可拿</span></div>`) +
      `</section>`;
  }
  function renderTurn() {
    setInGame(true);
    if (G.phase !== 'turn') { renderApp(); return; }
    if (!ctx) ctx = turnCtx();
    var oldY = window.scrollY;
    var sameGameView = !!rootEl.querySelector('.game-shell:not(.peek-shell):not(.wait-shell)');
    var meIdx = viewerIdx(), me = G.players[meIdx];
    var activeP = G.players[G.active];
    var opponents = '';
    G.players.forEach(function (p, idx) { if (idx !== meIdx) opponents += opponentPanelHtml(p, idx); });
    var top = G.discard.length ? G.discard[G.discard.length - 1] : null;
    var signer = G.signerId ? G.players.find(function (x) { return x.id === G.signerId; }) : null;
    var signerBanner = '';
    if (signer) signerBanner = `<div class='signer-banner'><b>${esc(signer.name)} 已申请签核</b><span>其他玩家各再行动一次 · 剩余 ${G.finalRemaining} 人</span></div>`;
    var tags = '';
    if (G.signerId === me.id) tags += `<span class='tag tag-signer'>签核者</span>`;
    if (G.roundStarter === meIdx) tags += `<span class='tag'>先手</span>`;
    if (me.isAI) tags += `<span class='tag'>AI</span>`;
    rootEl.innerHTML = `<div class='game-shell'>` +
      `<header class='game-bar'>` +
        `<span class='game-brand'><img src='assets/img/app-icon.svg' alt=''>流片前夜</span>` +
        `<span class='game-round'>${ROOM ? '房间 ' + esc(ROOM.code) + ' · ' : ''}单局定胜负 · 最低分获胜</span>` +
        `<span class='game-turn'>${esc(activeP ? activeP.name : me.name)} 的回合</span>` +
        `<div class='game-bar-actions'>` +
          `<button type='button' class='gbtn gbtn-ghost' data-act='quick-help'>规则速查</button>` +
          `<button type='button' class='gbtn gbtn-ghost' data-act='card-library'>卡牌库</button>` +
          `<button type='button' class='gbtn gbtn-ghost' data-act='leave'>${ROOM ? '离开房间' : '返回设置'}</button>` +
        `</div>` +
      `</header>` +
      signerBanner +
      `<main class='game-board'>` +
        `<section class='opponents-grid'>${opponents}</section>` +
        tableMiddleHtml() +
        `<section class='my-area'>` +
          `<header class='my-head'><div class='my-id'>${playerAvatarHtml(me, meIdx, 'player-avatar is-me')}<div><h2>${esc(me.name)} 的牌</h2></div></div>` +
          `<div class='my-meta'>${tags}<span class='my-hint'>状态：暗置 = 卡背 · <b class='state-known'>已知</b> = 只有你看过 · <b class='state-public'>公开</b> = 所有人可见</span></div></header>` +
          `<div class='hand-grid'>${selfHandHtml()}</div>` +
        `</section>` +
      `</main>` +
      actionBarHtml() +
    `</div>`;
    window.scrollTo(0, sameGameView ? oldY : 0);
    refreshGameLogModalIfOpen();
  }

  /* ---------------- results ---------------- */
  function abilityName(ab) { return DATA.abilities[ab].cn; }
  function abilityDesc(ab) {
    if (ab === 'self') return '偷偷看自己一张暗置牌。';
    if (ab === 'audit') return '偷偷看任意对手一张暗置牌。';
    return '把自己一张牌和对手一张牌交换，双方都不能看牌面。';
  }
  function canUseAbility(ab) {
    var meIdx = viewerIdx();
    var me = G.players[meIdx];
    if (ab === 'self') return me.slots.some(function (c) { return c && !c.faceUp; });
    if (ab === 'audit') return G.players.some(function (pl, pi) { return pi !== meIdx && pl.slots.some(function (c) { return c && !c.faceUp; }); });
    if (ab === 'swap') return Engine.cardsOf(me).length > 0 && G.players.some(function (pl, pi) { return pi !== meIdx && Engine.cardsOf(pl).length > 0; });
    return false;
  }

  function avatarById(id, cls) {
    var idx = G.players.findIndex(function (p) { return p.id === id; });
    return idx >= 0 ? playerAvatarHtml(G.players[idx], idx, cls) : '';
  }
  function rankingHtml(R) {
    var order = R.rows.slice().sort(function (a, b) {
      if (a.score !== b.score) return a.score - b.score;
      return a.sum - b.sum;
    });
    var rows = order.map(function (r, i) {
      var win = r.isWinner || (R.winnerIds && R.winnerIds.indexOf(r.playerId) !== -1);
      return `<tr class='${win ? 'is-winner' : ''}'><td>${i + 1}</td><td><span class='rank-player'>${avatarById(r.playerId, 'player-avatar is-rank')}${esc(r.name)}</span>${win ? ' <span class=\'win-mark\'>获胜</span>' : ''}</td><td>${r.sum}</td><td><b>${r.score}</b></td></tr>`;
    }).join('');
    return `<div class='table-wrap'><table class='ranking-table'><thead><tr><th>排名</th><th>玩家</th><th>手牌和</th><th>最终得分</th></tr></thead><tbody>${rows}</tbody></table></div>`;
  }
  function resultPlayerHtml(r) {
    var cards = r.cards.length ? r.cards.map(function (rank) { return `<span class='result-card'>${frontHtml(rank, { mini: true })}</span>`; }).join('') : `<span class='result-empty'>没有手牌</span>`;
    var tags = '';
    if (r.isWinner) tags += `<span class='tag'>获胜</span>`;
    if (r.isSigner) tags += `<span class='tag tag-signer'>签核者</span>`;
    var pIdx = G.players.findIndex(function (p) { return p.id === r.playerId; });
    var pObj = pIdx >= 0 ? G.players[pIdx] : null;
    if (pObj && pObj.isAI) tags += `<span class='tag'>AI</span>`;
    var adjust = r.isSigner ? (r.isSignerLowest ? '成功' : '+10') : '—';
    return `<article class='result-player'>` +
      `<header class='result-player-head'>${pIdx >= 0 ? playerAvatarHtml(pObj, pIdx) : ''}<h2>${esc(r.name)}</h2><div class='result-tags'>${tags}</div></header>` +
      `<div class='result-hand'>${cards}</div>` +
      `<dl class='result-stats'>` +
        `<div><dt>手牌和</dt><dd>${r.sum}</dd></div>` +
        `<div><dt>签核调整</dt><dd>${adjust}</dd></div>` +
        `<div><dt>最终得分</dt><dd>${r.score}</dd></div>` +
      `</dl>` +
    `</article>`;
  }
  function reviewHtml() {
    return `<aside class='review-card'>` +
      `<h2>局后聊一聊</h2>` +
      `<p>每人挑一张印象最深的牌，用下面任意一种方式说一遍。这一步不记分，也不影响输赢。</p>` +
      `<div class='review-grid'>` +
        `<div><h3>三问</h3><ul><li>两个选项各把谁的利益排前面？</li><li>换成真实岗位还会这么选吗？</li><li>有没有漏掉的利益相关方？</li></ul></div>` +
        `<div><h3>三元模型</h3><p>事实判断：发生了什么？</p><p>→ 价值判断：什么更重要？</p><p>→ 责任归属：谁负责？</p></div>` +
      `</div>` +
    `</aside>`;
  }
  function renderResults() {
    setInGame(true);
    closeModal(true);
    if (toastEl) toastEl.classList.remove('is-show');
    if (!G) { renderSetup(); return; }
    var R = G.lastRoundResult;
    if (!R) { clearSaved(); G = null; renderSetup(); return; }
    rootEl.className = 'play-main';
    document.title = '结算 · 流片前夜';
    var reasons = '';
    if (R.reason === 'deck') reasons += `<p>牌堆摸完，当前回合结束后自动亮牌。</p>`;
    else reasons += `<p>有人申请签核，其他人各再行动一次，然后亮牌。</p>`;
    if (R.signerId) {
      var sr = R.rows.filter(function (x) { return x.playerId === R.signerId; })[0];
      if (sr) {
        if (sr.isSignerLowest) reasons += `<p>签核者 ${esc(sr.name)}：手牌和 ${sr.sum}，最低或并列最低，记 0 分。</p>`;
        else reasons += `<p>签核者 ${esc(sr.name)}：手牌和 ${sr.sum}，不是最低，记 ${sr.sum} + 10 = ${sr.score} 分。</p>`;
      }
    } else {
      reasons += `<p>本局无人签核，所有人按手牌和记分。</p>`;
    }
    var winnerBanner = '';
    var wn = R.winnerNames || [];
    winnerBanner = `<div class='winner-banner'><h2>${wn.length > 1 ? '并列获胜' : '获胜者'}</h2><p class='winner-names'>${wn.map(esc).join('、')}</p><p>得分最低。如果并列，签核者优先；没有签核者时并列获胜。</p></div>`;
    var actions;
    if (ROOM) {
      if (ROOM.role === 'host') {
        actions = `<button type='button' class='btn btn-primary' data-act='play-again'>再来一局</button>` +
          `<button type='button' class='btn btn-ghost' data-act='adjust-settings'>关闭房间</button>`;
      } else {
        actions = `<span class='results-wait'><span class='wait-dots' aria-hidden='true'><i></i><i></i><i></i></span>等待房主开始下一局…</span>` +
          `<button type='button' class='btn btn-ghost' data-act='leave'>离开房间</button>`;
      }
    } else {
      actions = `<button type='button' class='btn btn-primary' data-act='play-again'>同设置再来一局</button>` +
        `<button type='button' class='btn btn-ghost' data-act='adjust-settings'>调整设置</button>` +
        `<a class='btn btn-ghost' href='index.html'>返回首页</a>`;
    }
    rootEl.innerHTML = `<section class='results-shell'>` +
      `<div class='results-head'>` +
        `<h1>本局结算</h1>` +
        `<p class='results-meta'>${ROOM ? '房间 ' + esc(ROOM.code) + ' · ' : ''}${G.players.length} 人 · 单局定胜负 · 最低分获胜 · 并列时签核者优先</p>` +
      `</div>` +
      winnerBanner +
      `<div class='results-panel'><h2>本局记录</h2>${reasons}<p class='final-line'>得分最低者获胜；如果并列，签核者优先获胜；没有签核者时并列获胜。</p></div>` +
      `<div class='result-grid'>${R.rows.map(resultPlayerHtml).join('')}</div>` +
      `<div class='ranking-panel'><h2>最终排名</h2>${rankingHtml(R)}</div>` +
      reviewHtml() +
      `<div class='result-actions'>${actions}</div>` +
      `<p class='designer-credit'>设计 · 雨月云</p>` +
    `</section>`;
    window.scrollTo(0, 0);
  }

  /* ---------------- actions ---------------- */
  function openPeekResultModal(card, label, title) {
    openModal({
      title: title,
      bodyHtml: `<div class='peek-result'><p>${label}</p><div class='big-card'>${frontHtml(card.rank, { large: true, flag: 'eye' })}</div><p class='modal-note'>记住它。关闭后本回合结束，刚刚抽到的能力牌会进入弃牌堆。</p></div>`,
      actions: [{ label: '记住了', kind: 'primary', onClick: completeAbilityWithDiscard }]
    });
  }
  function abilityLogText(card, usedAbility) {
    var t = '抽牌后弃掉 ' + logCardLabel(card ? card.rank : null);
    if (usedAbility) t += '，发动' + abilityName(usedAbility);
    else t += '（未发动能力）';
    return t;
  }
  function completeAbilityWithDiscard() {
    if (ctx && ctx.pendingDiscard) {
      pushLog(viewerIdx(), abilityLogText(ctx.pendingDiscard, ctx.usedAbility || null));
      Engine.discardDrawn(G, ctx.pendingDiscard);
      ctx.pendingDiscard = null;
    }
    commitTurn();
  }
  function commitTurn() {
    if (!G || G.phase !== 'turn') { renderApp(); return; }
    Engine.endTurn(G);
    ctx = null;
    afterGameMutation();
  }
  function startDraw() {
    if (!G || G.phase !== 'turn' || !ctx || ctx.mode !== 'idle') return;
    if (!G.deck.length) { toast('牌堆已经摸完'); return; }
    ctx.drawn = Engine.drawFromDeck(G);
    var card = ctx.drawn;
    var ab = Engine.ABILITY_BY_RANK[card.rank];
    var abilityLine = ab ? `现在弃掉它，可以发动处置能力：<b>${esc(abilityName(ab))}</b>（${esc(abilityDesc(ab))}）。` : '把它换进手牌，或直接弃掉。';
    openModal({
      title: '你抽到了这张牌',
      bodyHtml: `<div class='draw-modal'><div class='big-card'>${frontHtml(card.rank, { large: true })}</div><p>${abilityLine}</p></div>`,
      actions: [
        { label: '弃掉', kind: 'ghost', onClick: decideDiscardDrawn },
        { label: '换入手牌', kind: 'primary', onClick: function () { if (ctx && ctx.drawn) { ctx.mode = 'replace-drawn'; ctx.ownPick = null; renderTurn(); } } }
      ]
    });
  }
  function decideDiscardDrawn() {
    if (!ctx || !ctx.drawn) return;
    var card = ctx.drawn;
    var ab = Engine.ABILITY_BY_RANK[card.rank];
    if (!ab || !canUseAbility(ab)) {
      pushLog(viewerIdx(), '抽牌后弃掉 ' + logCardLabel(card.rank) + (ab ? '（未发动能力）' : ''));
      Engine.discardDrawn(G, card); ctx.drawn = null; commitTurn(); return;
    }
    openModal({
      title: '发动处置能力？',
      bodyHtml: `<div class='draw-modal'><div class='big-card'>${frontHtml(card.rank, { large: true })}</div><p>弃掉 <b>${nn(card.rank)} ${esc(meta(card.rank).title)}</b> 时，可以发动一次 <b>${esc(abilityName(ab))}</b>。</p><p class='modal-note'>${esc(abilityDesc(ab))}</p></div>`,
      actions: [
        { label: '不发动，直接弃掉', kind: 'ghost', onClick: function () {
          var pending = ctx.drawn;
          pushLog(viewerIdx(), abilityLogText(pending, null));
          Engine.discardDrawn(G, pending); ctx.drawn = null; commitTurn();
        } },
        { label: '发动' + abilityName(ab), kind: 'primary', onClick: function () { ctx.pendingDiscard = ctx.drawn; ctx.drawn = null; ctx.mode = 'ability-' + ab; ctx.ownPick = null; ctx.targetPick = null; renderTurn(); } }
      ]
    });
  }
  function startTake() {
    if (!G || G.phase !== 'turn' || !ctx || ctx.mode !== 'idle') return;
    if (!G.discard.length) { toast('弃牌堆没有牌'); return; }
    ctx.mode = 'take-discard';
    ctx.ownPick = null;
    renderTurn();
  }

  function askSignOff() {
    if (!G || G.phase !== 'turn' || !ctx || ctx.mode !== 'idle') return;
    if (G.signerId != null) { toast('本局已经有人申请签核'); return; }
    openModal({
      title: '申请签核？',
      bodyHtml: `<p>申请签核就是你的回合行动：不再抽牌，其他人各再行动一次，然后亮牌结算。</p><p class='modal-note'>如果结算时你的手牌和最低或并列最低，本局记 0 分；否则本局记“手牌和 + 10 分”。并列最低时，签核者优先获胜。</p>`,
      dismissible: true,
      actions: [
        { label: '再想想', kind: 'ghost' },
        { label: '确认申请签核', kind: 'primary', onClick: function () {
          var signerSeat = viewerIdx();
          Engine.requestSignOff(G);
          pushLog(signerSeat, '申请签核');
          if (G.phase === 'turn' && G.signerId) pushSystemLog('进入最后回合：其他玩家各再行动一次');
          ctx = null; afterGameMutation();
        } }
      ]
    });
  }
  /* ---------------- in-game card library ---------------- */
  function libCardsHtml() {
    function order(a, b) {
      if (a.n === -1) return 1;
      if (b.n === -1) return -1;
      return a.n - b.n;
    }
    return DATA.cards.slice().sort(order).map(function (c) {
      var isEgg = c.n === -1;
      var hidden = (libFilter === 'ability' && !c.ability) || (libFilter === 'egg' && !isEgg);
      return "<button type='button' class='lib-modal-card' data-lib-card='" + c.n + "' data-lib-ability='" + (c.ability ? '1' : '') + "' data-lib-egg='" + (isEgg ? '1' : '') + "'" + (hidden ? ' hidden' : '') + ">" +
        "<img src='cards/" + nn(c.n) + ".svg?v=7' alt='" + esc(c.title) + " 卡面'>" +
        "<span>" + nn(c.n) + " · " + esc(c.title) + "</span></button>";
    }).join('');
  }
  function cardLibraryHtml() {
    return "<div class='lib-modal'>" +
      "<div class='lib-modal-head'>" +
        "<div class='seg-control lib-filter' role='group' aria-label='卡牌筛选'>" +
          "<button type='button' class='seg-btn" + (libFilter === 'all' ? ' is-active' : '') + "' data-lib-filter='all' aria-pressed='" + (libFilter === 'all') + "'>全部卡牌</button>" +
          "<button type='button' class='seg-btn" + (libFilter === 'ability' ? ' is-active' : '') + "' data-lib-filter='ability' aria-pressed='" + (libFilter === 'ability') + "'>能力卡</button>" +
          "<button type='button' class='seg-btn" + (libFilter === 'egg' ? ' is-active' : '') + "' data-lib-filter='egg' aria-pressed='" + (libFilter === 'egg') + "'>彩蛋卡</button>" +
        "</div>" +
        "<p class='lib-modal-note'>15 种牌面 · 53 张牌 · 点卡面看大图</p>" +
      "</div>" +
      "<div class='lib-modal-grid'>" + libCardsHtml() + "</div>" +
    "</div>";
  }
  function applyLibFilter(filter) {
    libFilter = (filter === 'ability' || filter === 'egg') ? filter : 'all';
    if (!modalBody) return;
    modalBody.querySelectorAll('[data-lib-filter]').forEach(function (b) {
      var on = b.getAttribute('data-lib-filter') === libFilter;
      b.classList.toggle('is-active', on);
      b.setAttribute('aria-pressed', on ? 'true' : 'false');
    });
    modalBody.querySelectorAll('[data-lib-card]').forEach(function (b) {
      var show = libFilter === 'all' || (libFilter === 'ability' && b.getAttribute('data-lib-ability') === '1') || (libFilter === 'egg' && b.getAttribute('data-lib-egg') === '1');
      b.hidden = !show;
    });
  }
  function openCardLibrary(filter) {
    libFilter = filter || libFilter || 'all';
    openModal({
      title: '卡牌库',
      wide: true,
      bodyHtml: cardLibraryHtml(),
      dismissible: true,
      actions: [{ label: '关闭', kind: 'primary' }]
    });
  }
  function openCardLibraryDetail(n) {
    var m = meta(n);
    if (!m) return;
    var rows = [
      ['工段', m.stage_cn],
      ['张数', '×' + m.copies],
      ['处置能力', m.abilityLabel || '无']
    ];
    openModal({
      title: '卡牌详情',
      wide: true,
      dismissible: true,
      bodyHtml: "<div class='lib-detail'>" +
        "<div class='lib-detail-art'><img src='cards/" + nn(n) + ".svg?v=7' alt='" + esc(m.title) + " 卡面'></div>" +
        "<div class='lib-detail-info'><h3>" + nn(n) + " · " + esc(m.title) + "</h3>" +
        "<dl class='lib-detail-meta'>" + rows.map(function (r) { return "<div><dt>" + esc(r[0]) + "</dt><dd>" + esc(r[1]) + "</dd></div>"; }).join('') + "</dl></div>" +
      "</div>",
      actions: [
        { label: '返回卡牌库', kind: 'ghost', onClick: function () { openCardLibrary(libFilter); } },
        { label: '关闭', kind: 'primary' }
      ]
    });
  }
  function quickRefHtml() {
    return `<div class='quickref'>` +
      `<p class='modal-note'>单局定胜负 · 2—4 人 · 最低分获胜；并列时签核者优先获胜，没有签核者则并列。只有从牌堆抽到并当回合弃掉的 7—12 才能发动能力。</p>` +
      `<h3>每回合三选一</h3>` +
      `<div class='table-wrap'><table class='quick-actions'><thead><tr><th>行动</th><th>怎么做</th></tr></thead><tbody>` +
      `<tr><td><b>抽牌堆</b></td><td>抽 1 张：弃掉（正面朝上放进弃牌堆），或换进手牌（换下的牌公开到弃牌堆）。抽到 7—12 并当回合弃掉时，可先发动能力。</td></tr>` +
      `<tr><td><b>拿弃牌堆</b></td><td>拿最上面一张，必须换进手牌；被换下的牌公开回弃牌堆。拿来的牌保持公开，不能发动能力。弃牌堆为空时不能拿。</td></tr>` +
      `<tr><td><b>申请签核</b></td><td>不抽牌，本回合结束；其他人各再行动一次，然后亮牌。签核者最低或并列最低记 0 分，否则手牌和 + 10 分；并列时签核者优先获胜。</td></tr>` +
      `</tbody></table></div>` +
      `<h3>处置能力（7—12）</h3>` +
      `<div class='table-wrap'><table class='quick-abilities'><thead><tr><th>牌面</th><th>能力</th><th>效果</th></tr></thead><tbody>` +
      `<tr><td>7、8</td><td>自查</td><td>看自己一张暗置牌。</td></tr>` +
      `<tr><td>9、10</td><td>审计</td><td>看任意对手一张暗置牌。</td></tr>` +
      `<tr><td>11、12</td><td>换手</td><td>自己一张牌与对手一张牌交换（双方不看）。</td></tr>` +
      `</tbody></table></div>` +
      `<h3>记住这几条</h3><ul>` +
      `<li>弃牌堆初始为空；只有弃牌堆有牌时才能拿，没牌时只能抽牌或申请签核。弃牌堆默认公开：所有被弃掉的牌都正面朝上，所有人都能看到；从弃牌堆拿的牌也保持公开。</li>` +
      `<li>能力只在从牌堆抽到并当回合弃掉时发动；先换进手牌，能力就没了。</li>` +
      `<li>本版没有配对换牌：手牌始终保持 4 张，位置本局内不能移动。</li>` +
      `<li>牌库共 53 张：0—13 为 52 张风险牌，另有 1 张彩蛋卡 -1「竢实扬华」（无能力，仅 1 张；卡牌库中排在最后）。</li>` +
      `<li>其他人按手牌和记分；最低分获胜，并列时签核者优先，没有签核者则并列。</li>` +
      `<li>牌堆摸完时，当前回合操作完成后亮牌；签核后最后一轮中牌堆先摸完，签核仍有效。</li>` +
      `<li>界面上标“已知”的牌是你已经看过的暗置牌；标“公开”的牌所有人可见。弃牌堆有牌时可以点开查看全部公开牌。</li>` +
      `</ul>` +
      `<p class='modal-note'>需要更多例子？<a href='rules.html' target='_blank' rel='noopener'>打开完整规则书</a></p>` +
      `</div>`;
  }
  function openQuickHelp() {
    openModal({
      title: '规则速查',
      bodyHtml: quickRefHtml(),
      dismissible: true,
      actions: [{ label: '知道了', kind: 'primary' }]
    });
  }
  function showDiscardHistory() {
    if (!G || !G.discard.length) { toast('弃牌堆现在是空的'); return; }
    var cards = G.discard.slice().reverse().map(function (c) { return `<span class='result-card'>${frontHtml(c.rank, { mini: true, flag: 'public' })}</span>`; }).join('');
    openModal({
      title: '弃牌堆 · 全部公开',
      bodyHtml: `<p>弃牌堆默认全部公开，所有被弃掉的牌都正面朝上。只有最上面一张能被拿走；拿走后它会保持公开。</p><div class='result-hand discard-history'>${cards}</div><p class='modal-note'>显示顺序：最左边是最上面一张。</p>`,
      dismissible: true,
      actions: [{ label: '知道了', kind: 'primary' }]
    });
  }
  function handleCardClick(ownerIdx, slotIdx) {
    if (!ctx || !G || G.phase !== 'turn' || !turnIsMine()) return;
    var meIdx = viewerIdx();
    var owner = G.players[ownerIdx];
    if (!owner) return;
    var card = owner.slots[slotIdx];
    if (!card) return;
    if (ctx.mode === 'replace-drawn') {
      if (ownerIdx !== meIdx) return;
      ctx.ownPick = slotIdx;
      renderTurn();
      return;
    }
    if (ctx.mode === 'take-discard') {
      if (ownerIdx !== meIdx) return;
      ctx.ownPick = slotIdx;
      renderTurn();
      return;
    }

    if (ctx.mode === 'ability-self') {
      if (ownerIdx !== meIdx || card.faceUp) return;
      Engine.useSelfCheck(G, slotIdx);
      ctx.usedAbility = 'self';
      openPeekResultModal(card, '你看到自己的牌：', '自查结果');
      return;
    }
    if (ctx.mode === 'ability-audit') {
      if (ownerIdx === meIdx || card.faceUp) return;
      Engine.useAudit(G, ownerIdx, slotIdx);
      ctx.usedAbility = 'audit';
      openPeekResultModal(card, `你看到 ${esc(owner.name)} 的牌：`, '审计结果');
      return;
    }
    if (ctx.mode === 'ability-swap') {
      if (ownerIdx === meIdx) ctx.ownPick = (ctx.ownPick === slotIdx) ? null : slotIdx;
      else if (ctx.targetPick && ctx.targetPick.owner === ownerIdx && ctx.targetPick.slot === slotIdx) ctx.targetPick = null;
      else ctx.targetPick = { owner: ownerIdx, slot: slotIdx };
      renderTurn();
    }
  }
  function peekClick(slotIdx) {
    if (!ctx || !ctx.selected || ctx.revealed) return;
    if (Engine.peekPlayerIndex(G) !== viewerIdx()) return;
    var p = G.players[Engine.peekPlayerIndex(G)];
    if (!p || !p.slots[slotIdx]) return;
    var pos = ctx.selected.indexOf(slotIdx);
    if (pos !== -1) ctx.selected.splice(pos, 1);
    else if (ctx.selected.length < 2) ctx.selected.push(slotIdx);
    else { toast('已经选满 2 张，先取消一张'); return; }
    renderPeek();
  }
  function leaveToSetup() {
    var mid = G && ctx && ((G.phase === 'turn' && (ctx.mode !== 'idle' || ctx.drawn || ctx.pendingDiscard)) || (G.phase === 'peek' && ctx.selected && ctx.selected.length > 0));
    if (mid) {
      openModal({
        title: '返回设置？',
        bodyHtml: `<p>当前这一步还没有结算完，返回设置会回到本回合/看牌开始时的存档。</p>`,
        dismissible: true,
        actions: [
          { label: '继续游戏', kind: 'ghost' },
          { label: '返回设置', kind: 'primary', onClick: function () { G = loadGame(); ctx = null; renderSetup(); } }
        ]
      });
    } else {
      G = loadGame();
      ctx = null;
      renderSetup();
    }
  }
  function handleAct(act) {
    switch (act) {
      case 'reveal':
        if (!G) return;
        if (G.phase === 'peek') { VIEWER = Engine.peekPlayerIndex(G); ctx = peekCtx(); renderPeek(); }
        else if (G.phase === 'turn') { VIEWER = G.active; ctx = turnCtx(); renderTurn(); }
        return;
      case 'peek-clear':
        if (ctx && !ctx.revealed) ctx.selected = [];
        renderPeek();
        return;
      case 'peek-reveal':
        if (!ctx || ctx.revealed || ctx.selected.length !== 2) return;
        ctx.revealed = true;
        renderPeek();
        return;
      case 'peek-confirm':
        if (!ctx || !ctx.revealed || ctx.selected.length !== 2) return;
        var peekSeat = Engine.peekPlayerIndex(G);
        Engine.finishPeek(G, ctx.selected.slice());
        pushLog(peekSeat, '看牌');
        ctx = null;
        afterGameMutation();
        return;
      case 'leave':
        if (ROOM) { requestLeaveOnline(); return; }
        leaveToSetup();
        return;
      case 'abandon-game':
        openModal({
          title: '结束本局？',
          bodyHtml: `<p>当前这局的进度会被清空。</p>`,
          dismissible: true,
          actions: [
            { label: '继续游戏', kind: 'ghost' },
            { label: '结束本局', kind: 'danger', onClick: function () { clearSaved(); G = null; ctx = null; renderSetup(); } }
          ]
        });
        return;
      case 'draw': startDraw(); return;
      case 'take': startTake(); return;
      case 'signoff': askSignOff(); return;
      case 'cancel':
        if (ctx && ctx.mode === 'take-discard') { ctx = turnCtx(); renderTurn(); }
        return;
      case 'skip-ability':
        if (ctx && ctx.pendingDiscard) {
          pushLog(viewerIdx(), abilityLogText(ctx.pendingDiscard, null));
          Engine.discardDrawn(G, ctx.pendingDiscard);
          ctx.pendingDiscard = null;
        }
        commitTurn();
        return;
      case 'confirm-replace-drawn':
        if (!ctx || ctx.mode !== 'replace-drawn' || ctx.ownPick == null || !ctx.drawn) return;
        var rMe = viewerIdx();
        var rOld = G.players[rMe] && G.players[rMe].slots[ctx.ownPick];
        pushLog(rMe, '抽牌后换入一张暗牌，换下 ' + logCardLabel(rOld ? rOld.rank : null));
        Engine.swapInDrawn(G, ctx.ownPick, ctx.drawn);
        ctx.drawn = null;
        commitTurn();
        return;
      case 'confirm-take':
        if (!ctx || ctx.mode !== 'take-discard' || ctx.ownPick == null) return;
        var tMe = viewerIdx();
        var tTop = G.discard[G.discard.length - 1];
        var tOld = G.players[tMe] && G.players[tMe].slots[ctx.ownPick];
        pushLog(tMe, '从弃牌堆拿走 ' + logCardLabel(tTop ? tTop.rank : null) + '，换下 ' + logCardLabel(tOld ? tOld.rank : null));
        Engine.takeFromDiscard(G, ctx.ownPick);
        commitTurn();
        return;
      case 'confirm-swap':
        if (!ctx || ctx.ownPick == null || !ctx.targetPick) return;
        var sMe = viewerIdx();
        var sTarget = G.players[ctx.targetPick.owner];
        var sText = '抽牌后弃掉 ' + logCardLabel(ctx.pendingDiscard ? ctx.pendingDiscard.rank : null) + '，发动换手' + (sTarget ? '（与 ' + sTarget.name + ' 交换一张牌）' : '');
        Engine.useSwap(G, ctx.ownPick, ctx.targetPick.owner, ctx.targetPick.slot);
        if (ctx.pendingDiscard) { Engine.discardDrawn(G, ctx.pendingDiscard); ctx.pendingDiscard = null; }
        pushLog(sMe, sText);
        commitTurn();
        return;

      case 'play-again':
        if (ROOM) { if (ROOM.role === 'host') restartOnlineHostGame(); return; }
        var settings = { players: G.players.map(function (p) { return { name: p.name, isAI: !!p.isAI, avatar: p.avatar || '', aiIndex: p.aiIndex }; }) };
        cancelAiAutomation();
        G = Engine.startGame(settings);
        ctx = null;
        initActionLog();
        saveGame();
        renderApp();
        return;
      case 'adjust-settings':
        if (ROOM) { requestLeaveOnline(); return; }
        clearSaved();
        G = null;
        ctx = null;
        renderSetup();
        return;
      case 'quick-help': openQuickHelp(); return;
      case 'card-library': openCardLibrary(); return;
      case 'game-log': openGameLog(); return;
      case 'discard-history': showDiscardHistory(); return;
      default: return;
    }
  }
  function onPlayMainClick(e) {
    var peekEl = e.target.closest('[data-peek-slot]');
    if (peekEl && rootEl.contains(peekEl)) { peekClick(Number(peekEl.getAttribute('data-peek-slot'))); return; }
    var cardEl = e.target.closest('[data-owner][data-slot]');
    if (cardEl && rootEl.contains(cardEl)) { handleCardClick(Number(cardEl.getAttribute('data-owner')), Number(cardEl.getAttribute('data-slot'))); return; }
    var actEl = e.target.closest('[data-act]');
    if (actEl && rootEl.contains(actEl)) handleAct(actEl.getAttribute('data-act'));
  }

  function init() {
    bindModal();
    rootEl.addEventListener('click', onPlayMainClick);
    rootEl.addEventListener('click', onLobbyClick);
    document.addEventListener('click', onRoomNavClick, true);
    window.addEventListener('beforeunload', onBeforeUnloadGuard);
    startIdleWatch();
    applyQuerySetup();
    if (SETUP_MODE === 'online') { G = null; renderSetup(); return; }
    G = loadGame();
    if (G) { resumeActionLog(); renderApp(); } else renderSetup();
  }
  window.TapeoutDebug = {
    state: function () { return G; },
    room: function () { return ROOM; },
    viewer: function () { return G ? viewerIdx() : -1; },
    isFull: function () { return !ROOM || ROOM.role === 'host' || !!ROOM.full; },
    allowUnload: function () { ALLOW_UNLOAD = true; return true; },
    idle: function () { return { leftMs: Math.max(0, IDLE_LIMIT_MS - (Date.now() - lastUserActivityAt)), warnOpen: idleWarningIsOpen(), inRoom: idleWasInRoom, hidden: document.hidden }; },
    log: function () { return ACTION_LOG.slice(); },
    setIdle: function (opts) { if (opts && opts.warnMs > 0) IDLE_WARN_MS = Number(opts.warnMs); if (opts && opts.limitMs > 0) IDLE_LIMIT_MS = Number(opts.limitMs); return { warnMs: IDLE_WARN_MS, limitMs: IDLE_LIMIT_MS }; },
    setup: function () { return { mode: SETUP_MODE, net: SETUP_NET, join: SETUP_JOIN, rooms: SETUP_ROOMS, busy: SETUP_BUSY, status: SETUP_ROOM_STATUS, error: SETUP_ROOMS_ERROR }; },
    ai: function () { return { phase: G && G.phase, active: G && G.active, peekPos: G && G.peekPos, peekOrder: G && G.peekOrder, timer: !!aiTimer, token: aiRunToken, viewer: G ? viewerIdx() : -1, roomPhase: ROOM && ROOM.phase, seats: ROOM && ROOM.seats && ROOM.seats.map(function (s) { return s.kind; }) }; }
  };
  init();
})();
