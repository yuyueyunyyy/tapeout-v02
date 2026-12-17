/* 流片前夜 · 风险敞口 v0.2 — 本机热座规则引擎（精简单局版）
 * 规则：53 张牌（原 52 张 + 1 张彩蛋卡：数值 -1「竢实扬华」，仅 1 张、无能力），
 * 4 张暗牌看 2 张；开局弃牌堆为空（不预先翻牌）；回合三选一（抽牌堆 / 拿弃牌堆 / 申请签核）；
 * 7—12 从牌堆抽到并当回合弃掉时可发动能力；单局定胜负，最低分获胜；并列时签核者优先，无签核者则并列。
 * 不包含配对换牌、多局累计、100 分线与神风。状态可 JSON 序列化。
 */
(function (root) {
  'use strict';

  // 彩蛋卡：rank = -1，仅 1 张，无能力；参与手牌和与计分（数值按 -1 计算）。
  var CARD_COUNTS = { '-1': 1 };
  for (var r = 0; r <= 13; r++) CARD_COUNTS[r] = (r === 0 || r === 13) ? 2 : 4;
  var ABILITY_BY_RANK = { 7: 'self', 8: 'self', 9: 'audit', 10: 'audit', 11: 'swap', 12: 'swap' };
  var SAVE_VERSION = 2;

  function fail(msg) { throw new Error(msg); }
  function shuffle(arr) {
    for (var i = arr.length - 1; i > 0; i--) {
      var j = Math.floor(Math.random() * (i + 1));
      var t = arr[i]; arr[i] = arr[j]; arr[j] = t;
    }
    return arr;
  }
  function buildDeck() {
    var cards = [], idx = 0;
    for (var rank = -1; rank <= 13; rank++) {
      for (var k = 0; k < CARD_COUNTS[rank]; k++) {
        cards.push({ id: 'c' + (idx++), rank: rank, faceUp: false, seenBy: [] });
      }
    }
    return shuffle(cards);
  }
  function orderFrom(start, n) {
    var out = [];
    for (var i = 0; i < n; i++) out.push((start + i) % n);
    return out;
  }
  function cardsOf(player) { return player.slots.filter(Boolean); }
  function handSum(player) { return cardsOf(player).reduce(function (s, c) { return s + c.rank; }, 0); }
  function addSeen(card, playerId) { if (card.seenBy.indexOf(playerId) === -1) card.seenBy.push(playerId); }
  function currentPlayer(state) { return state.players[state.active]; }
  function peekPlayerIndex(state) { return state.peekOrder[state.peekPos]; }
  function assertTurn(state) { if (!state || state.phase !== 'turn') fail('当前不在出牌阶段'); }

  function normalizeSettings(input) {
    input = input || {};
    var src = Array.isArray(input.players) ? input.players : null;
    var count;
    if (src) count = src.length;
    else count = Number(input.playerCount) || (input.names && input.names.length) || 4;
    if (count < 2) count = 2; if (count > 4) count = 4;
    var players = [];
    for (var i = 0; i < count; i++) {
      var d = src && src[i] ? src[i] : {};
      var rawName = d.name != null ? d.name : (input.names && input.names[i]);
      var n = rawName ? String(rawName).trim().slice(0, 8) : '';
      var isAI = !!(d.isAI || (input.isAI && input.isAI[i]));
      var avatar = d.avatar ? String(d.avatar) : '';
      var aiIndex = typeof d.aiIndex === 'number' ? d.aiIndex : (isAI ? null : null);
      players.push({ name: n || ('玩家 ' + (i + 1)), isAI: isAI, avatar: avatar, aiIndex: aiIndex });
    }
    return { playerCount: count, names: players.map(function (p) { return p.name; }), players: players };
  }

  function startGame(settings) {
    var s = normalizeSettings(settings);
    var n = s.playerCount;
    var starter = Math.floor(Math.random() * n);
    var state = {
      version: SAVE_VERSION,
      settings: { playerCount: n },
      players: s.players.map(function (p, i) { return { id: 'p' + (i + 1), name: p.name, isAI: !!p.isAI, avatar: p.avatar || '', aiIndex: p.aiIndex, slots: [] }; }),
      deck: [], discard: [],
      phase: 'peek', active: starter, roundStarter: starter,
      signerId: null, finalRemaining: 0,
      peekOrder: orderFrom(starter, n), peekPos: 0,
      winnerIds: null, lastRoundResult: null
    };
    state.deck = buildDeck();
    state.players.forEach(function (p) {
      p.slots = [];
      for (var i = 0; i < 4; i++) {
        var c = state.deck.pop();
        c.faceUp = false; c.seenBy = [];
        p.slots.push(c);
      }
    });
    // v0.2：开局弃牌堆为空，不再翻开牌堆顶一张作弃牌堆；牌堆保留全部剩余牌（53 - 4 × 人数）。
    state.discard = [];
    state.active = state.peekOrder[0];
    return state;
  }

  function finishPeek(state, indices) {
    if (!state || state.phase !== 'peek') fail('现在不是看牌阶段');
    if (!Array.isArray(indices) || indices.length !== 2) fail('请选择正好 2 张自己的牌');
    var a = Number(indices[0]), b = Number(indices[1]);
    if (a === b) fail('需要选择两张不同的牌');
    var pi = peekPlayerIndex(state);
    var p = state.players[pi];
    [a, b].forEach(function (idx) {
      if (!(idx >= 0 && idx < p.slots.length) || !p.slots[idx]) fail('选择的牌不存在');
      addSeen(p.slots[idx], p.id);
    });
    state.peekPos += 1;
    if (state.peekPos >= state.peekOrder.length) {
      state.phase = 'turn';
      state.active = state.roundStarter;
      return { done: true, peekerIndex: pi, active: state.active };
    }
    state.active = state.peekOrder[state.peekPos];
    return { done: false, peekerIndex: pi, nextPeekerIndex: state.active };
  }

  function drawFromDeck(state) {
    assertTurn(state);
    if (!state.deck.length) fail('牌堆已经摸完');
    return state.deck.pop();
  }

  function discardDrawn(state, card) {
    assertTurn(state);
    if (!card) fail('没有可弃掉的牌');
    card.faceUp = true;
    state.discard.push(card);
    return card;
  }

  function swapInDrawn(state, slotIndex, card) {
    assertTurn(state);
    var p = currentPlayer(state);
    if (!card) fail('没有抽到的牌');
    if (!(slotIndex >= 0 && slotIndex < p.slots.length) || !p.slots[slotIndex]) fail('要换下的牌不存在');
    var old = p.slots[slotIndex];
    card.faceUp = false;
    addSeen(card, p.id);
    p.slots[slotIndex] = card;
    old.faceUp = true;
    state.discard.push(old);
    return old;
  }

  function takeFromDiscard(state, slotIndex) {
    assertTurn(state);
    if (!state.discard.length) fail('弃牌堆没有牌');
    var p = currentPlayer(state);
    if (!(slotIndex >= 0 && slotIndex < p.slots.length) || !p.slots[slotIndex]) fail('要换下的牌不存在');
    var top = state.discard.pop();
    top.faceUp = true;
    var old = p.slots[slotIndex];
    p.slots[slotIndex] = top;
    old.faceUp = true;
    state.discard.push(old);
    return top;
  }

  function useSelfCheck(state, slotIndex) {
    assertTurn(state);
    var p = currentPlayer(state);
    var c = p.slots[slotIndex];
    if (!c) fail('选择的牌不存在');
    if (c.faceUp) fail('自查只能看暗牌');
    addSeen(c, p.id);
    return c;
  }

  function useAudit(state, targetIndex, slotIndex) {
    assertTurn(state);
    if (targetIndex === state.active) fail('审计只能看对手的牌');
    var target = state.players[targetIndex];
    if (!target) fail('目标玩家不存在');
    var c = target.slots[slotIndex];
    if (!c) fail('选择的牌不存在');
    if (c.faceUp) fail('审计只能看暗牌');
    addSeen(c, currentPlayer(state).id);
    return c;
  }

  function useSwap(state, ownSlotIndex, targetIndex, targetSlotIndex) {
    assertTurn(state);
    if (targetIndex === state.active) fail('换手只能和对手交换');
    var p = currentPlayer(state), t = state.players[targetIndex];
    if (!t) fail('目标玩家不存在');
    var mine = p.slots[ownSlotIndex], theirs = t.slots[targetSlotIndex];
    if (!mine || !theirs) fail('要交换的牌不存在');
    p.slots[ownSlotIndex] = theirs;
    t.slots[targetSlotIndex] = mine;
    return { mine: theirs, theirs: mine };
  }

  function requestSignOff(state) {
    assertTurn(state);
    if (state.signerId != null) fail('本局已经有人申请签核');
    var p = currentPlayer(state);
    state.signerId = p.id;
    state.finalRemaining = state.players.length - 1;
    if (!state.deck.length) { finishGame(state, 'deck'); return state.phase; }
    state.active = (state.active + 1) % state.players.length;
    return state.phase;
  }

  function endTurn(state) {
    assertTurn(state);
    if (!state.deck.length) { finishGame(state, 'deck'); return state.phase; }
    if (state.signerId != null) {
      state.finalRemaining -= 1;
      if (state.finalRemaining <= 0) { finishGame(state, 'signoff'); return state.phase; }
    }
    state.active = (state.active + 1) % state.players.length;
    return state.phase;
  }

  function finishGame(state, reason) {
    var players = state.players;
    var sums = players.map(handSum);
    var minSum = Math.min.apply(null, sums);
    var signerIndex = state.signerId != null ? players.findIndex(function (p) { return p.id === state.signerId; }) : -1;
    var scores = players.map(function (p, i) {
      if (state.signerId != null && i === signerIndex) return sums[i] <= minSum ? 0 : sums[i] + 10;
      return sums[i];
    });
    var minScore = Math.min.apply(null, scores);
    var winnerIds = [];
    if (signerIndex >= 0 && scores[signerIndex] === minScore) {
      winnerIds.push(players[signerIndex].id);
    } else {
      players.forEach(function (p, i) { if (scores[i] === minScore) winnerIds.push(p.id); });
    }
    var rows = players.map(function (p, i) {
      return {
        playerId: p.id, name: p.name, cards: cardsOf(p).map(function (c) { return c.rank; }),
        sum: sums[i], isSigner: i === signerIndex, isSignerLowest: i === signerIndex ? sums[i] <= minSum : false,
        score: scores[i], isWinner: winnerIds.indexOf(p.id) !== -1
      };
    });
    state.winnerIds = winnerIds;
    state.phase = 'gameover';
    state.active = null;
    state.lastRoundResult = {
      reason: reason, signerId: state.signerId,
      signerName: signerIndex >= 0 ? players[signerIndex].name : null,
      signerSum: signerIndex >= 0 ? sums[signerIndex] : null,
      minSum: minSum, rows: rows, winnerIds: winnerIds,
      winnerNames: players.filter(function (p) { return winnerIds.indexOf(p.id) !== -1; }).map(function (p) { return p.name; })
    };
    return state.lastRoundResult;
  }

  var Engine = {
    SAVE_VERSION: SAVE_VERSION,
    CARD_COUNTS: CARD_COUNTS,
    ABILITY_BY_RANK: ABILITY_BY_RANK,
    normalizeSettings: normalizeSettings,
    startGame: startGame,
    finishPeek: finishPeek,
    drawFromDeck: drawFromDeck,
    discardDrawn: discardDrawn,
    swapInDrawn: swapInDrawn,
    takeFromDiscard: takeFromDiscard,
    useSelfCheck: useSelfCheck,
    useAudit: useAudit,
    useSwap: useSwap,
    requestSignOff: requestSignOff,
    endTurn: endTurn,
    handSum: handSum,
    cardsOf: cardsOf,
    currentPlayer: currentPlayer,
    peekPlayerIndex: peekPlayerIndex
  };

  root.Engine = Engine;
  if (typeof module !== 'undefined' && module.exports) module.exports = Engine;
})(typeof window !== 'undefined' ? window : globalThis);
