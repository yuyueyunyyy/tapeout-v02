/* 流片前夜 · 风险敞口 v0.2 — AI 决策模块（纯规则型）
 * 设计目标：
 *  - 不接 UI/网络、不依赖 DOM；浏览器挂 window.GameAI，Node 可 require 测试。
 *  - 只用“该 AI 自己已知”的信息：seenBy 含其 id 的牌、faceUp/弃牌堆公开牌、自己抽到的牌、
 *    以及由公开规则（53 张牌构成：原 52 张 + 1 张 -1「竢实扬华」彩蛋卡）推出的剩余未见牌分布；
 *    绝不读取暗置牌的真实 rank/id 或牌堆内容。
 *  - 通过调用 Engine 现有 API 完成一个完整回合（恰好一次 requestSignOff 或 endTurn），
 *    返回可公开展示的中文事件列表（事件中不泄露 AI 的私有牌面）。
 *  - 不改动 game-engine.js / UI / 网络层。
 */
(function (root, factory) {
  var api = factory(root);
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  if (root) root.GameAI = api;
})(typeof window !== 'undefined' ? window : (typeof globalThis !== 'undefined' ? globalThis : this), function (root) {
  'use strict';

  /* ---------------- 规则常量（与 game-engine.js 对齐；若 Engine 提供则优先用 Engine 的） ---------------- */
  var CARD_TITLES = [
    '零风险', '节日礼', '署名顺序', '不可能的排期', '评审签字', '旧模块复用', '校准过期',
    'AI 写的 RTL', '覆盖率 98%', '口头承诺', '第二用途', '接口责任', '先发后测', '漏洞披露'
  ];
  // 彩蛋卡：rank = -1，仅 1 张、无能力；CARD_TITLES 仍保持 0—13 的原有索引，-1 单独提供兜底标题。
  var RANK_MIN = -1;
  var RANK_MAX = 13;
  var RANKS = [-1, 0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
  var EASTER_EGG_RANK = -1;
  var EASTER_EGG_TITLE = '竢实扬华';
  var ABILITY_BY_RANK_FALLBACK = { 7: 'self', 8: 'self', 9: 'audit', 10: 'audit', 11: 'swap', 12: 'swap' };
  var ABILITY_NAMES = { self: '自查', audit: '审计', swap: '换手' };
  var ABILITY_DESCS = { self: '看自己一张暗置牌', audit: '看任意对手一张暗置牌', swap: '自己一张牌与对手一张牌交换（双方不看）' };
  var PEEK_PAIRS = [[0, 1], [0, 2], [0, 3], [1, 2], [1, 3], [2, 3]];

  /* ---------------- 可调参数（策略常量；可通过 setConfig / opts.config 调整） ---------------- */
  var DEFAULT_CONFIG = {
    fallbackMean: 6.5,          // 信息不足时未知牌的兜底期望（正常对局总是用剩余未见牌的期望）
    knownSlotBonus: 0.2,        // 替换“已知牌”时的确定性加分
    unknownSlotBonus: 0.3,      // 替换“未知牌”时（变成已知、减少未知数）的加分
    minTakeGain: 1.8,           // 拿弃牌堆顶牌的最低收益门槛
    takeOverDrawMargin: 0.5,    // 拿弃牌相对抽牌的额外优势门槛
    endgameTakePenalty: 1.0,    // 牌堆只剩 1 张且无人签核时，拿弃牌（不结束对局）相对抽牌（立即结束）的惩罚
    minSwapInGain: 1.0,         // 抽到的牌换入手牌的最低收益门槛
    abilityVsSwapMin: 0.9,      // 能力估值至少达到该值才优先于换入
    selfInfoValue: 1.6,         // 自查的信息价值（还有 >=2 张未知牌）
    selfInfoLastUnknown: 2.2,   // 自查的信息价值（只剩 1 张未知牌，可补全信息）
    auditInfoValue: 1.3,        // 审计的信息价值
    auditInfoLastUnknown: 1.7,  // 自己只剩 <=1 张未知牌时，审计更有价值
    auditCloseRaceBonus: 0.3,   // 与领先对手接近时，审计更有价值
    auditCloseRaceGap: 5,       // “接近”的估计分差阈值
    swapMinDelta: 2.0,          // 换手：自己牌估值 - 对手牌估值 的最低收益
    swapTargetKnownBonus: 0.4,  // 换手目标已知（含公开）时的偏好
    swapOwnKnownBonus: 0.2,     // 换出自己已知牌时的偏好
    swapLeaderBonus: 0.6,       // 换手对象是当前估计最低的对手（最危险/领先者）时的偏好
    swapSignerBonus: 0.4,       // 换手对象是签核者时的偏好（最后一轮尤其有用）
    // 对手暗牌折减：实测对手会把已知高牌换走/用低牌替换，其剩余暗牌期望低于“剩余牌均值”；
    // 折减随已从牌堆抽走的张数增加（基于公开的牌堆剩余数），用于更保守的估计。
    oppHiddenBiasBase: 0.15,
    oppHiddenBiasPerDraw: 0.13,
    oppHiddenBiasMax: 2.0,
    myHiddenBiasMax: 1.5,
    signoff: {
      maxUnknownOwn: 1,         // 自己还有 >=2 张未知牌时绝不签核（方差过大，先看牌/换牌）
      minDraws: 5,              // 开局预热：牌堆至少已被抽走 minDraws 张后才考虑签核（避免前几回合凭少量信息过早签核）
      // 门槛（按人数微调：2 人局可签核机会多、单挑更需谨慎；4 人局全已知低牌更难形成，放宽一点以保留签核）
      minWinProb: 0.86,         // 签核后（假设对手最后一轮平均能改善 oppImprove 分）获胜概率门槛
      minWinProbByCount: { 2: 0.90, 3: 0.86, 4: 0.86 },
      allKnownMinProb: 0.74,    // 自己 4 张全已知且估计和很低时的放宽门槛
      allKnownMinProbByCount: { 2: 0.82, 3: 0.74, 4: 0.72 },
      allKnownLowSum: 12,       // “很低”的估计手牌和上限
      oppImprove: 2.0,          // 预估每个对手最后一轮平均能降低的分数
      minMargin: 3.0,           // 估计手牌和至少低于对手最低估计多少分
      minDeck: 2                // 牌堆少于该数时不主动签核（只抽最后一张会立即结束对局）
    }
  };

  function isPlainObject(v) { return !!v && typeof v === 'object' && !Array.isArray(v); }
  function mergeConfig(base, patch) {
    var out = {};
    var k;
    for (k in base) {
      if (!Object.prototype.hasOwnProperty.call(base, k)) continue;
      out[k] = isPlainObject(base[k]) ? mergeConfig(base[k], null) : base[k];
    }
    if (patch) {
      for (k in patch) {
        if (!Object.prototype.hasOwnProperty.call(patch, k)) continue;
        if (isPlainObject(patch[k])) out[k] = mergeConfig(isPlainObject(out[k]) ? out[k] : {}, patch[k]);
        else out[k] = patch[k];
      }
    }
    return out;
  }
  var config = mergeConfig(DEFAULT_CONFIG, null);
  function resolveConfig(opts) {
    if (opts && opts.config) return mergeConfig(DEFAULT_CONFIG, opts.config);
    return config;
  }
  function getConfig() { return mergeConfig(config, null); }
  function setConfig(patch) { config = mergeConfig(config, patch || {}); return getConfig(); }
  function resetConfig() { config = mergeConfig(DEFAULT_CONFIG, null); return getConfig(); }

  /* ---------------- 小工具 ---------------- */
  function pad2(n) { return n < 10 ? '0' + n : '' + n; }
  function round2(v) { return Math.round(v * 100) / 100; }
  function round3(v) { return Math.round(v * 1000) / 1000; }
  function titleOf(rank) {
    var data = root && root.CARDS_DATA && root.CARDS_DATA.cards;
    if (data) {
      for (var i = 0; i < data.length; i++) {
        if (data[i] && data[i].n === rank && data[i].title) return data[i].title;
      }
    }
    if (rank === EASTER_EGG_RANK) return EASTER_EGG_TITLE;
    return CARD_TITLES[rank] || ('牌 ' + rank);
  }
  function abilityForRank(Engine, rank) {
    // -1 彩蛋卡无能力：ABILITY_BY_RANK / FALLBACK 均不含 -1，自然返回 null。
    if (Engine && Engine.ABILITY_BY_RANK && Engine.ABILITY_BY_RANK[rank]) return Engine.ABILITY_BY_RANK[rank];
    return ABILITY_BY_RANK_FALLBACK[rank] || null;
  }
  function cardLabel(rank) { return pad2(rank) + ' ' + titleOf(rank); }

  /* ---------------- 概率工具：从未见牌多重集里不放回抽 k 张的和分布 ---------------- */
  function chooseWays(n, k) {
    if (k < 0 || k > n) return 0;
    if (k === 0 || k === n) return 1;
    k = Math.min(k, n - k);
    var r = 1;
    for (var i = 1; i <= k; i++) r = r * (n - k + i) / i;
    return Math.round(r);
  }
  function sumDistribution(counts, k, cfg) {
    cfg = cfg || config;
    if (k === 0) return [{ sum: 0, p: 1 }];
    var U = 0, r;
    for (r = RANK_MIN; r <= RANK_MAX; r++) U += (counts[r] || 0);
    if (k > U) {
      var s0 = 0;
      for (r = RANK_MIN; r <= RANK_MAX; r++) s0 += r * (counts[r] || 0);
      var mu = U > 0 ? s0 / U : cfg.fallbackMean;
      return [{ sum: k * mu, p: 1 }];
    }
    var dp = [], j, s, take;
    for (j = 0; j <= k; j++) dp.push({});
    dp[0][0] = 1;
    for (r = RANK_MIN; r <= RANK_MAX; r++) {
      var c = counts[r] || 0;
      if (!c) continue;
      for (j = k; j >= 1; j--) {
        var maxTake = Math.min(c, j);
        for (take = 1; take <= maxTake; take++) {
          var ways = chooseWays(c, take);
          var prev = dp[j - take];
          for (s in prev) {
            if (!Object.prototype.hasOwnProperty.call(prev, s)) continue;
            var ns = Number(s) + r * take;
            dp[j][ns] = (dp[j][ns] || 0) + prev[s] * ways;
          }
        }
      }
    }
    var total = chooseWays(U, k);
    var out = [];
    for (s in dp[k]) {
      if (!Object.prototype.hasOwnProperty.call(dp[k], s)) continue;
      out.push({ sum: Number(s), p: dp[k][s] / total });
    }
    out.sort(function (a, b) { return a.sum - b.sum; });
    return out;
  }
  // P(A <= B - margin)，A/B 为按 sum 升序的 {sum,p} 分布数组；支持带偏置的小数期望和
  function probLE(distA, distB, margin) {
    margin = Number(margin) || 0;
    var nB = distB.length;
    if (!distA.length || !nB) return 0;
    // suffix[i] = P(B >= distB[i].sum)
    var suffix = [];
    var i;
    for (i = 0; i <= nB; i++) suffix.push(0);
    for (i = nB - 1; i >= 0; i--) suffix[i] = suffix[i + 1] + distB[i].p;
    var total = 0;
    for (var j = 0; j < distA.length; j++) {
      var need = distA[j].sum + margin;
      var lo = 0, hi = nB;
      while (lo < hi) {
        var mid = (lo + hi) >> 1;
        if (distB[mid].sum < need) lo = mid + 1; else hi = mid;
      }
      if (lo < nB) total += distA[j].p * suffix[lo];
    }
    return total;
  }

  /* ---------------- 知识视图：只读取该 AI 已知/公开的牌面 ---------------- */
  function fullCounts(Engine) {
    // 以实际 rank 为键（-1—13）；-1 为彩蛋卡，默认 1 张。
    var out = {};
    var src = Engine && Engine.CARD_COUNTS ? Engine.CARD_COUNTS : null;
    for (var i = 0; i < RANKS.length; i++) {
      var r = RANKS[i];
      var fallback = r === -1 ? 1 : (r === 0 || r === 13 ? 2 : 4);
      var n = src ? Number(src[r]) : fallback;
      if (!isFinite(n) || n < 0) n = fallback;
      out[r] = n;
    }
    return out;
  }
  function isKnownTo(card, viewerId) {
    if (!card) return false;
    if (card.faceUp === true) return true;
    return !!(card.seenBy && card.seenBy.indexOf(viewerId) !== -1);
  }
  function isRank(r) {
    return typeof r === 'number' && isFinite(r) && Math.floor(r) === r && r >= RANK_MIN && r <= RANK_MAX;
  }
  function attachDistributions(view, cfg) {
    var U = view.unseenTotal;
    var cache = [];
    function distFor(k) {
      if (k > 4) k = 4;
      if (!cache[k]) cache[k] = sumDistribution(view.remaining, k, cfg);
      return cache[k];
    }
    for (var i = 0; i < view.players.length; i++) {
      var pv = view.players[i];
      var base = distFor(pv.unknownCount);
      var shift = pv.knownSum + pv.unknownCount * (pv.hiddenBias || 0);
      var shifted = [];
      for (var j = 0; j < base.length; j++) shifted.push({ sum: base[j].sum + shift, p: base[j].p });
      pv.sumDist = shifted;
    }
  }
  function buildView(Engine, G, seatIndex, options, cfg) {
    options = options || {};
    cfg = cfg || config;
    var players = G.players;
    var n = players.length;
    var me = players[seatIndex];
    var myId = me.id;
    var counts = fullCounts(Engine);
    var discard = G.discard || [];
    var i, r;
    for (i = 0; i < discard.length; i++) {
      var dc = discard[i];
      // 弃牌堆默认公开；只把 faceUp 的弃牌计入已知（正常引擎保证弃牌堆全部 faceUp）
      if (dc && dc.faceUp === true && isRank(dc.rank)) counts[dc.rank] -= 1;
    }
    var playerViews = [];
    for (i = 0; i < n; i++) {
      var p = players[i];
      var pv = { seatIndex: i, playerId: p.id, name: p.name, slots: [], knownSum: 0, unknownCount: 0, estSum: 0, sumDist: null };
      var rawSlots = p.slots || [];
      for (var si = 0; si < rawSlots.length; si++) {
        var c = rawSlots[si];
        if (!c) continue;
        var known = isKnownTo(c, myId);
        var faceUp = c.faceUp === true;
        var rank = null;
        if (known) {
          rank = c.rank;
          if (isRank(rank)) counts[rank] -= 1;
          pv.knownSum += rank;
        } else {
          pv.unknownCount += 1;
        }
        pv.slots.push({ index: si, card: c, known: known, faceUp: faceUp, rank: rank, value: 0 });
      }
      playerViews.push(pv);
    }
    var extra = options.extraKnownRanks || [];
    for (i = 0; i < extra.length; i++) {
      if (isRank(extra[i]) && counts[extra[i]] > 0) counts[extra[i]] -= 1;
    }
    for (r = RANK_MIN; r <= RANK_MAX; r++) { if (!(counts[r] >= 0)) counts[r] = 0; }
    var U = 0, rankSum = 0;
    for (r = RANK_MIN; r <= RANK_MAX; r++) { U += counts[r]; rankSum += r * counts[r]; }
    var mu = U > 0 ? rankSum / U : cfg.fallbackMean;
    // 对手暗牌折减（只依赖公开信息：人数、已抽牌数、已知牌数；不读取任何暗牌真实牌面）
    var initialDeck = 53 - 4 * n; // v0.2：53 张牌（含 -1 彩蛋卡）；开局弃牌堆为空，开局牌堆 = 53 - 4n 手牌
    var deckLen = Array.isArray(G.deck) ? G.deck.length : 0;
    var draws = Math.max(0, Math.min(60, initialDeck - deckLen));
    var myHiddenCount = playerViews[seatIndex].unknownCount;
    var oppHiddenCount = 0;
    for (i = 0; i < n; i++) { if (i !== seatIndex) oppHiddenCount += playerViews[i].unknownCount; }
    var deckHiddenCount = Math.max(0, U - myHiddenCount - oppHiddenCount);
    var oppBias = -Math.min(cfg.oppHiddenBiasMax, cfg.oppHiddenBiasBase + cfg.oppHiddenBiasPerDraw * (4 / n) * draws);
    var compBias = -oppBias * oppHiddenCount / Math.max(1, myHiddenCount + deckHiddenCount);
    var myBias = Math.min(cfg.myHiddenBiasMax, compBias);
    for (i = 0; i < n; i++) {
      var pvv = playerViews[i];
      var bias = i === seatIndex ? myBias : oppBias;
      pvv.hiddenBias = bias;
      for (var k = 0; k < pvv.slots.length; k++) {
        var slot = pvv.slots[k];
        slot.value = slot.known ? slot.rank : mu + bias;
      }
      pvv.estSum = pvv.knownSum + pvv.unknownCount * (mu + bias);
    }
    var topCard = discard.length ? discard[discard.length - 1] : null;
    var view = {
      seatIndex: seatIndex, myId: myId, n: n, me: me, players: playerViews,
      remaining: counts, unseenTotal: U, mu: mu,
      draws: draws, initialDeck: initialDeck, myBias: myBias, oppBias: oppBias,
      top: topCard,
      topRank: (topCard && topCard.faceUp === true && typeof topCard.rank === 'number') ? topCard.rank : null,
      signerId: G.signerId != null ? G.signerId : null,
      signer: null, my: playerViews[seatIndex], opponents: [], leaderOpponent: null
    };
    for (i = 0; i < n; i++) { if (i !== seatIndex) view.opponents.push(playerViews[i]); }
    view.opponents.sort(function (a, b) { return a.seatIndex - b.seatIndex; });
    if (G.signerId != null) {
      for (i = 0; i < n; i++) { if (playerViews[i].playerId === G.signerId) view.signer = playerViews[i]; }
    }
    view.leaderOpponent = view.opponents.slice().sort(function (a, b) {
      if (a.estSum !== b.estSum) return a.estSum - b.estSum;
      if (a.unknownCount !== b.unknownCount) return b.unknownCount - a.unknownCount;
      return a.seatIndex - b.seatIndex;
    })[0] || null;
    if (options.dists !== false) attachDistributions(view, cfg);
    return view;
  }
  function computeWinStats(view, cfg) {
    if (!view.my.sumDist) attachDistributions(view, cfg);
    var pNow = 1, pAfter = 1, i;
    for (i = 0; i < view.opponents.length; i++) {
      var o = view.opponents[i];
      pNow *= probLE(view.my.sumDist, o.sumDist, 0);
      pAfter *= probLE(view.my.sumDist, o.sumDist, cfg.signoff.oppImprove);
    }
    var minOppEst = Infinity;
    for (i = 0; i < view.opponents.length; i++) minOppEst = Math.min(minOppEst, view.opponents[i].estSum);
    if (!isFinite(minOppEst)) minOppEst = 0;
    return { pNow: pNow, pAfter: pAfter, myEst: view.my.estSum, minOppEst: minOppEst, margin: minOppEst - view.my.estSum };
  }

  /* ---------------- 决策辅助 ---------------- */
  // 把一张牌 r 换入/替换时，选收益最高的己方槽位；返回含确定性/未知加分的 gain
  function bestReplace(view, r, cfg) {
    var best = null;
    for (var i = 0; i < view.my.slots.length; i++) {
      var s = view.my.slots[i];
      var raw = s.value - r;
      var bonus = s.known ? cfg.knownSlotBonus : cfg.unknownSlotBonus;
      var gain = raw + bonus;
      if (!best || gain > best.gain + 1e-9) {
        best = { slot: s.index, gain: gain, rawGain: raw, oldKnown: s.known, oldValue: s.value };
      }
    }
    return best;
  }
  // 审计目标：优先估计和最低（最危险）的对手；选其第一张“未知且暗置”的牌
  function pickAuditTarget(view) {
    var opps = view.opponents.slice().sort(function (a, b) {
      if (a.estSum !== b.estSum) return a.estSum - b.estSum;
      if (a.unknownCount !== b.unknownCount) return b.unknownCount - a.unknownCount;
      return a.seatIndex - b.seatIndex;
    });
    for (var i = 0; i < opps.length; i++) {
      var o = opps[i];
      for (var j = 0; j < o.slots.length; j++) {
        if (!o.slots[j].known) return { seatIndex: o.seatIndex, slotIndex: o.slots[j].index };
      }
    }
    return null;
  }
  // 换手目标：最大化“自己牌估值 - 对手牌估值”，并偏好已知目标、领先对手、签核者
  function pickSwapTarget(view, cfg) {
    var best = null;
    var leader = view.leaderOpponent;
    var signerId = view.signerId;
    for (var i = 0; i < view.my.slots.length; i++) {
      var own = view.my.slots[i];
      for (var j = 0; j < view.opponents.length; j++) {
        var o = view.opponents[j];
        for (var k = 0; k < o.slots.length; k++) {
          var t = o.slots[k];
          var delta = own.value - t.value;
          if (delta <= 0) continue;
          var score = delta;
          if (own.known) score += cfg.swapOwnKnownBonus;
          if (t.known) score += cfg.swapTargetKnownBonus;
          if (leader && o.seatIndex === leader.seatIndex) score += cfg.swapLeaderBonus;
          if (signerId != null && o.playerId === signerId) score += cfg.swapSignerBonus;
          if (!best || score > best.score + 1e-9) {
            best = { ownSlot: own.index, targetSeat: o.seatIndex, targetSlot: t.index, delta: delta, score: score, value: score };
          }
        }
      }
    }
    return best;
  }
  // 抽到 r 后，若弃掉它可发动的能力估值；无可用目标/最后回合时 plan=null 并给出原因
  function abilityPlan(Engine, view, r, opts, cfg) {
    var ability = abilityForRank(Engine, r);
    if (!ability) return null;
    var out = { ability: ability, abilityName: ABILITY_NAMES[ability] || ability, plan: null, value: 0, reason: '' };
    if (ability === 'self') {
      var hiddenOwn = [];
      for (var i = 0; i < view.my.slots.length; i++) { if (!view.my.slots[i].known) hiddenOwn.push(view.my.slots[i]); }
      if (!hiddenOwn.length) { out.reason = 'no-target'; return out; }
      if (opts && opts.infoWorthless) { out.reason = 'final-turn'; return out; }
      out.plan = { ability: 'self', targetSlot: hiddenOwn[0].index };
      out.value = hiddenOwn.length === 1 ? cfg.selfInfoLastUnknown : cfg.selfInfoValue;
      return out;
    }
    if (ability === 'audit') {
      var target = pickAuditTarget(view);
      if (!target) { out.reason = 'no-target'; return out; }
      if (opts && opts.infoWorthless) { out.reason = 'final-turn'; return out; }
      out.plan = { ability: 'audit', targetSeat: target.seatIndex, targetSlot: target.slotIndex };
      var val = view.my.unknownCount <= 1 ? cfg.auditInfoLastUnknown : cfg.auditInfoValue;
      if (view.leaderOpponent && (view.leaderOpponent.estSum - view.my.estSum) <= cfg.auditCloseRaceGap) val += cfg.auditCloseRaceBonus;
      out.value = val;
      return out;
    }
    // swap
    var sp = pickSwapTarget(view, cfg);
    if (!sp) { out.reason = view.opponents.length ? 'not-worth' : 'no-target'; return out; }
    if (sp.delta < cfg.swapMinDelta) { out.reason = 'not-worth'; return out; }
    out.plan = { ability: 'swap', ownSlot: sp.ownSlot, targetSeat: sp.targetSeat, targetSlot: sp.targetSlot };
    out.value = sp.value;
    return out;
  }
  // 抽到 r 后的完整选择：ability / swap-in / discard
  function chooseDrawnAction(Engine, view, r, opts, cfg) {
    opts = opts || {};
    var swapInfo = bestReplace(view, r, cfg);
    var swapGain = swapInfo ? swapInfo.gain : 0;
    var ab = abilityPlan(Engine, view, r, opts, cfg);
    var abVal = (ab && ab.plan) ? ab.value : 0;
    if (ab && ab.plan && abVal >= Math.max(swapGain, cfg.abilityVsSwapMin)) {
      return { action: 'ability', value: abVal, swapInfo: swapInfo, abilityInfo: ab, plan: ab.plan, skipReason: null };
    }
    if (swapGain >= cfg.minSwapInGain) {
      return { action: 'swap-in', value: swapGain, swapInfo: swapInfo, abilityInfo: ab, plan: null, skipReason: null };
    }
    if (ab && ab.plan && abVal > 0) {
      return { action: 'ability', value: abVal, swapInfo: swapInfo, abilityInfo: ab, plan: ab.plan, skipReason: null };
    }
    var skipReason = null;
    if (ab) skipReason = ab.reason || 'not-worth';
    return { action: 'discard', value: 0, swapInfo: swapInfo, abilityInfo: ab, plan: null, skipReason: skipReason };
  }
  // 抽牌期望：按剩余未见牌各 rank 的概率加权，枚举抽到每一 rank 的最优收益（换入收益或能力估值）
  function evaluateDraw(Engine, view, opts, cfg) {
    var rem = view.remaining, U = view.unseenTotal;
    if (U <= 0) return { ev: 0, byRank: [] };
    var ev = 0, byRank = [];
    for (var r = RANK_MIN; r <= RANK_MAX; r++) {
      var c = rem[r] || 0;
      if (!c) continue;
      var info = chooseDrawnAction(Engine, view, r, opts, cfg);
      ev += (c / U) * info.value;
      byRank.push({ rank: r, count: c, value: info.value, action: info.action });
    }
    return { ev: ev, byRank: byRank };
  }
  function decideSignOff(view, G, cfg) {
    var stats = computeWinStats(view, cfg);
    var out = { sign: false, reason: '', pNow: stats.pNow, pAfter: stats.pAfter, myEst: stats.myEst, minOppEst: stats.minOppEst, margin: stats.margin, unknownOwn: view.my.unknownCount };
    if (G.signerId != null) { out.reason = 'already-signed'; return out; }
    if (!view.opponents.length) { out.reason = 'no-opponent'; return out; }
    if (!Array.isArray(G.deck) || G.deck.length < cfg.signoff.minDeck) { out.reason = 'endgame'; return out; }
    var c = cfg.signoff;
    if (out.unknownOwn > c.maxUnknownOwn) { out.reason = 'too-unknown'; return out; }
    if (view.draws < c.minDraws) { out.reason = 'too-early'; return out; }
    var minProb = (c.minWinProbByCount && c.minWinProbByCount[view.n] != null) ? c.minWinProbByCount[view.n] : c.minWinProb;
    var knownProb = (c.allKnownMinProbByCount && c.allKnownMinProbByCount[view.n] != null) ? c.allKnownMinProbByCount[view.n] : c.allKnownMinProb;
    if (stats.pAfter >= minProb && stats.margin >= c.minMargin) { out.sign = true; out.reason = 'confident'; return out; }
    if (out.unknownOwn === 0 && stats.myEst <= c.allKnownLowSum && stats.pAfter >= knownProb) { out.sign = true; out.reason = 'known-low'; return out; }
    out.reason = 'uncertain';
    return out;
  }

  /* ---------------- 事件构造（公开安全：不写入 AI 私有牌面） ---------------- */
  function baseEvent(G, seatIndex, kind) {
    var p = G.players[seatIndex];
    return { kind: kind, seatIndex: seatIndex, playerId: p.id, name: p.name };
  }
  function makeDrawEvent(G, seatIndex) {
    var ev = baseEvent(G, seatIndex, 'draw');
    ev.source = 'deck';
    ev.deckRemaining = G.deck.length;
    ev.text = ev.name + ' 从抽牌堆抽了 1 张牌（牌堆剩 ' + G.deck.length + ' 张）';
    return ev;
  }
  function makeSwapInEvent(G, seatIndex, slot) {
    var ev = baseEvent(G, seatIndex, 'swap-in');
    ev.slot = slot;
    ev.hidden = true;
    ev.text = ev.name + ' 把抽到的牌换入手牌位置 ' + (slot + 1) + '（新牌不公开）';
    return ev;
  }
  // card 必须已经公开（faceUp）或本来就是自己抽到的牌；调用方保证在引擎动作之后读取旧牌 rank
  function makeDiscardEvent(G, seatIndex, card, slot, source, abilityName) {
    var ev = baseEvent(G, seatIndex, 'discard');
    ev.source = source;
    ev.slot = slot == null ? null : slot;
    ev.rank = card.rank;
    ev.title = titleOf(card.rank);
    if (source === 'drawn') {
      ev.text = ev.name + ' 弃掉抽到的 ' + cardLabel(card.rank) + (abilityName ? '（' + abilityName + '）' : '');
    } else {
      ev.text = ev.name + ' 换下位置 ' + (slot + 1) + ' 的 ' + cardLabel(card.rank) + '，进入弃牌堆（公开）';
    }
    return ev;
  }
  function makeTakeEvent(G, seatIndex, topCard, slot) {
    var ev = baseEvent(G, seatIndex, 'take-discard');
    ev.slot = slot;
    ev.rank = topCard.rank;
    ev.title = titleOf(topCard.rank);
    ev.text = ev.name + ' 拿走弃牌堆顶的 ' + cardLabel(topCard.rank) + '，换入手牌位置 ' + (slot + 1);
    return ev;
  }
  // 必须在执行 useSwap 之前调用（这样公开牌的归属位置才是交换前的）
  function makeAbilityEvent(G, seatIndex, plan) {
    var ev = baseEvent(G, seatIndex, 'ability');
    ev.ability = plan.ability;
    ev.abilityName = ABILITY_NAMES[plan.ability] || plan.ability;
    if (plan.ability === 'self') {
      ev.targetSlot = plan.targetSlot;
      ev.text = ev.name + ' 发动自查：查看自己位置 ' + (plan.targetSlot + 1) + ' 的暗牌（不公开）';
    } else if (plan.ability === 'audit') {
      var t = G.players[plan.targetSeat];
      ev.targetSeat = plan.targetSeat;
      ev.targetPlayerId = t.id;
      ev.targetName = t.name;
      ev.targetSlot = plan.targetSlot;
      ev.text = ev.name + ' 发动审计：查看 ' + t.name + ' 位置 ' + (plan.targetSlot + 1) + ' 的暗牌（不公开）';
    } else if (plan.ability === 'swap') {
      var t2 = G.players[plan.targetSeat];
      ev.ownSlot = plan.ownSlot;
      ev.targetSeat = plan.targetSeat;
      ev.targetPlayerId = t2.id;
      ev.targetName = t2.name;
      ev.targetSlot = plan.targetSlot;
      var ownCard = G.players[seatIndex].slots[plan.ownSlot];
      var targetCard = t2.slots[plan.targetSlot];
      ev.ownPublic = ownCard && ownCard.faceUp === true ? { rank: ownCard.rank, title: titleOf(ownCard.rank) } : null;
      ev.targetPublic = targetCard && targetCard.faceUp === true ? { rank: targetCard.rank, title: titleOf(targetCard.rank) } : null;
      ev.text = ev.name + ' 发动换手：自己的位置 ' + (plan.ownSlot + 1) + ' 与 ' + t2.name + ' 的位置 ' + (plan.targetSlot + 1) + ' 交换（暗牌不公开）';
    }
    return ev;
  }
  function makeAbilitySkipEvent(G, seatIndex, ability, reason, drawnRank) {
    var ev = baseEvent(G, seatIndex, 'ability-skip');
    ev.ability = ability;
    ev.abilityName = ABILITY_NAMES[ability] || ability;
    ev.reason = reason;
    var why;
    if (reason === 'no-target') why = '没有可用的目标，跳过' + ev.abilityName;
    else if (reason === 'final-turn') why = '这是最后一次行动，查看信息已无意义，跳过' + ev.abilityName;
    else if (reason === 'not-worth') why = '没有划算的目标，跳过' + ev.abilityName;
    else why = '未能发动' + ev.abilityName + '，已跳过';
    ev.text = ev.name + ' 抽到的 ' + cardLabel(drawnRank) + ' 可发动' + ev.abilityName + '，但' + why;
    return ev;
  }
  function makeSignoffEvent(G, seatIndex, sign) {
    var ev = baseEvent(G, seatIndex, 'signoff');
    ev.signerId = G.players[seatIndex].id;
    ev.finalRemaining = G.players.length - 1;
    ev.estimate = { mySum: round2(sign.myEst), minOppSum: round2(sign.minOppEst), winProb: round3(sign.pAfter), margin: round2(sign.margin) };
    ev.decisionReason = sign.reason || 'confident';
    ev.text = ev.name + ' 申请签核：其他玩家各再行动一次后亮牌';
    return ev;
  }
  function makeTurnEndEvent(G, seatIndex) {
    var ev = baseEvent(G, seatIndex, 'turn-end');
    ev.phase = G.phase;
    ev.nextActive = G.active;
    ev.signerId = G.signerId;
    ev.finalRemaining = G.finalRemaining;
    ev.gameover = G.phase === 'gameover';
    if (G.phase === 'gameover') ev.text = ev.name + ' 的回合结束，本局结算';
    else {
      var np = G.active != null ? G.players[G.active] : null;
      ev.text = ev.name + ' 的回合结束，轮到 ' + (np ? np.name : '下一位');
    }
    return ev;
  }
  function makeGameoverEvent(G, seatIndex) {
    var res = G.lastRoundResult || {};
    var ev = baseEvent(G, seatIndex, 'gameover');
    ev.reason = res.reason || null;
    ev.signerId = res.signerId != null ? res.signerId : null;
    ev.signerName = res.signerName || null;
    ev.winnerIds = (res.winnerIds || []).slice();
    ev.winnerNames = (res.winnerNames || []).slice();
    ev.rows = res.rows || [];
    var why = res.reason === 'signoff' ? '签核结算' : (res.reason === 'deck' ? '牌堆摸完' : '结算');
    ev.text = '本局结束（' + why + '）：' + (ev.winnerNames.length ? ev.winnerNames.join('、') + ' 获胜' : '无人获胜');
    return ev;
  }
  function finalizeTurn(G, seatIndex, events) {
    events.push(makeTurnEndEvent(G, seatIndex));
    if (G.phase === 'gameover') events.push(makeGameoverEvent(G, seatIndex));
    return events;
  }
  function executeAbility(Engine, G, seatIndex, plan) {
    try {
      if (plan.ability === 'self') { Engine.useSelfCheck(G, plan.targetSlot); return true; }
      if (plan.ability === 'audit') { Engine.useAudit(G, plan.targetSeat, plan.targetSlot); return true; }
      if (plan.ability === 'swap') { Engine.useSwap(G, plan.ownSlot, plan.targetSeat, plan.targetSlot); return true; }
    } catch (e) {
      return false;
    }
    return false;
  }

  /* ---------------- 公开接口：看牌 ---------------- */
  // 选 2 个位置：只依据公开信息（弃牌堆顶牌面、座位号、人数）确定性选取，绝不使用暗牌真实牌面。
  // v0.2 开局弃牌堆为空：此时没有公开顶牌，按 topRank=0 计算（不影响确定性/不偷看）。
  // 顶牌为 -1 彩蛋卡时 topRank=-1，种子可能为负；下方取模已做非负归一，结果仍确定且只看公开牌。
  // 如传入 opts.rng（返回 [0,1) 的函数），则随机选一对位置。
  function choosePeekSlots(G, seatIndex, opts) {
    if (!G || !Array.isArray(G.players)) throw new Error('choosePeekSlots: 缺少对局状态');
    seatIndex = Number(seatIndex);
    var p = G.players[seatIndex];
    if (!p || !Array.isArray(p.slots)) throw new Error('choosePeekSlots: 座位不存在');
    var valid = [];
    for (var i = 0; i < p.slots.length; i++) { if (p.slots[i]) valid.push(i); }
    if (valid.length < 2) throw new Error('choosePeekSlots: 手牌不足 2 张，无法看牌');
    if (valid.length === 2) return valid.slice();
    var top = G.discard && G.discard.length ? G.discard[G.discard.length - 1] : null;
    var topRank = top && top.faceUp === true && typeof top.rank === 'number' ? top.rank : 0;
    var idx;
    if (opts && typeof opts.rng === 'function') {
      var rv = Number(opts.rng());
      if (!isFinite(rv)) rv = 0;
      idx = Math.floor(Math.abs(rv) * PEEK_PAIRS.length) % PEEK_PAIRS.length;
    } else {
      var seed = topRank * 7 + seatIndex * 5 + G.players.length * 3 + 1;
      idx = ((seed % PEEK_PAIRS.length) + PEEK_PAIRS.length) % PEEK_PAIRS.length;
    }
    var pair = PEEK_PAIRS[idx];
    if (valid.length === 4) return [pair[0], pair[1]];
    var a = valid[pair[0] % valid.length];
    var b = valid[pair[1] % valid.length];
    if (a === b) b = valid[(valid.indexOf(a) + 1) % valid.length];
    return [a, b];
  }
  // 自动完成该 AI 的看牌；返回信息（cards 为 AI 私有信息，UI 不应直接展示；event 为公开安全事件）
  function autoPeek(Engine, G, seatIndex, opts) {
    if (!Engine || typeof Engine.finishPeek !== 'function') throw new Error('autoPeek: 缺少 Engine');
    if (!G || !Array.isArray(G.players)) throw new Error('autoPeek: 缺少对局状态');
    if (G.phase !== 'peek') throw new Error('autoPeek: 当前不是看牌阶段（phase=' + G.phase + '）');
    seatIndex = Number(seatIndex);
    var pi = typeof Engine.peekPlayerIndex === 'function' ? Engine.peekPlayerIndex(G) : G.peekOrder[G.peekPos];
    if (pi !== seatIndex) throw new Error('autoPeek: 当前轮到座位 ' + pi + ' 看牌，不是座位 ' + seatIndex);
    var p = G.players[seatIndex];
    if (!p) throw new Error('autoPeek: 座位不存在');
    var slots = choosePeekSlots(G, seatIndex, opts);
    var result = Engine.finishPeek(G, slots.slice());
    var cards = [];
    for (var i = 0; i < slots.length; i++) {
      var c = p.slots[slots[i]];
      cards.push({ slot: slots[i], rank: c.rank, title: titleOf(c.rank), ability: abilityForRank(Engine, c.rank) });
    }
    var nextSeat = result.done ? (result.active != null ? result.active : null) : (result.nextPeekerIndex != null ? result.nextPeekerIndex : null);
    var info = {
      kind: 'peek', seatIndex: seatIndex, playerId: p.id, name: p.name,
      slots: slots.slice(), cards: cards, private: true,
      done: !!result.done,
      peekerIndex: result.peekerIndex,
      nextPeekerIndex: result.nextPeekerIndex != null ? result.nextPeekerIndex : null,
      nextSeatIndex: nextSeat,
      active: nextSeat,
      text: p.name + ' 已查看位置 ' + (slots[0] + 1) + '、' + (slots[1] + 1) + ' 的牌（内容不公开）'
    };
    info.event = {
      kind: 'peek', seatIndex: seatIndex, playerId: p.id, name: p.name,
      slots: slots.slice(), done: !!result.done,
      nextSeatIndex: result.nextPeekerIndex != null ? result.nextPeekerIndex : null,
      text: info.text
    };
    return info;
  }

  /* ---------------- 公开接口：完整执行一个 AI 回合 ---------------- */
  // 牌堆已空（回合开始时）的容错分支：拿弃牌（若划算）或申请签核/直接结束；由引擎自动结算。
  function playDeckEmpty(Engine, G, seatIndex, view, cfg, events) {
    var me = G.players[seatIndex];
    var takePlan = null;
    if (view.top && typeof view.topRank === 'number') {
      var rep = bestReplace(view, view.topRank, cfg);
      takePlan = { slot: rep.slot, gain: rep.gain, topRank: view.topRank };
    }
    if (takePlan && takePlan.gain >= 1.5 && me.slots[takePlan.slot]) {
      var topCard = G.discard[G.discard.length - 1];
      var slot = takePlan.slot;
      var oldCard = me.slots[slot];
      Engine.takeFromDiscard(G, slot);
      events.push(makeTakeEvent(G, seatIndex, topCard, slot));
      events.push(makeDiscardEvent(G, seatIndex, oldCard, slot, 'replaced', null));
      Engine.endTurn(G);
      return finalizeTurn(G, seatIndex, events);
    }
    if (G.signerId == null) {
      var stats = computeWinStats(view, cfg);
      var sign = { sign: true, reason: 'deck-empty', pNow: stats.pNow, pAfter: stats.pAfter, myEst: stats.myEst, minOppEst: stats.minOppEst, margin: stats.margin, unknownOwn: view.my.unknownCount };
      events.push(makeSignoffEvent(G, seatIndex, sign));
      Engine.requestSignOff(G); // 牌堆为空：引擎立即结算（签核仍有效）
      return finalizeTurn(G, seatIndex, events);
    }
    Engine.endTurn(G); // 已有人签核且牌堆为空：直接结算
    return finalizeTurn(G, seatIndex, events);
  }
  function playTurn(Engine, G, seatIndex, opts) {
    if (!Engine || typeof Engine.endTurn !== 'function' || typeof Engine.drawFromDeck !== 'function') throw new Error('playTurn: 缺少 Engine');
    if (!G || !Array.isArray(G.players)) throw new Error('playTurn: 缺少对局状态');
    seatIndex = Number(seatIndex);
    if (G.phase === 'gameover') return [];
    if (G.phase !== 'turn') throw new Error('playTurn: 当前不是出牌阶段（phase=' + G.phase + '）');
    if (G.active !== seatIndex) throw new Error('playTurn: 当前行动座位是 ' + G.active + '，不是座位 ' + seatIndex);
    var me = G.players[seatIndex];
    if (!me) throw new Error('playTurn: 座位不存在');
    var cfg = resolveConfig(opts);
    var events = [];
    var view = buildView(Engine, G, seatIndex, { dists: true }, cfg);

    // 1) 边界：回合开始时牌堆已空（正常流程不会出现；用于容错与测试）
    if (!Array.isArray(G.deck) || G.deck.length === 0) {
      return playDeckEmpty(Engine, G, seatIndex, view, cfg, events);
    }

    // 2) 先判断是否申请签核（签核是回合行动，不再抽牌）
    if (G.signerId == null) {
      var sign = decideSignOff(view, G, cfg);
      if (sign.sign) {
        events.push(makeSignoffEvent(G, seatIndex, sign));
        Engine.requestSignOff(G);
        return finalizeTurn(G, seatIndex, events);
      }
    }

    // 3) 拿弃牌堆顶牌 vs 抽牌（弃牌堆为空时 view.top/topRank 为 null，takePlan 保持 null，只会抽牌）
    var topRank = view.topRank;
    var takePlan = null;
    if (view.top && typeof topRank === 'number') {
      var rep = bestReplace(view, topRank, cfg);
      if (rep) takePlan = { slot: rep.slot, gain: rep.gain, rawGain: rep.rawGain, topRank: topRank };
    }
    var infoWorthless = (G.signerId != null) || (G.deck.length <= 1);
    var drawInfo = evaluateDraw(Engine, view, { infoWorthless: infoWorthless }, cfg);
    var takeWorth = false;
    if (takePlan) {
      var need = drawInfo.ev + cfg.takeOverDrawMargin;
      if (G.deck.length <= 1 && G.signerId == null) need += cfg.endgameTakePenalty;
      takeWorth = takePlan.gain >= cfg.minTakeGain && takePlan.gain >= need;
    }
    if (takeWorth) {
      var topCard = G.discard[G.discard.length - 1];
      var slot = takePlan.slot;
      var oldCard = me.slots[slot];
      Engine.takeFromDiscard(G, slot);
      events.push(makeTakeEvent(G, seatIndex, topCard, slot));
      events.push(makeDiscardEvent(G, seatIndex, oldCard, slot, 'replaced', null));
      Engine.endTurn(G);
      return finalizeTurn(G, seatIndex, events);
    }

    // 4) 抽牌并从抽到的牌出发做决策
    if (!G.deck.length) return playDeckEmpty(Engine, G, seatIndex, view, cfg, events); // 理论不可达，双保险
    var drawn = Engine.drawFromDeck(G);
    var drawnRank = drawn.rank;
    events.push(makeDrawEvent(G, seatIndex));
    var v2 = buildView(Engine, G, seatIndex, { extraKnownRanks: [drawnRank], dists: false }, cfg);
    var infoWorthlessAfterDraw = (G.signerId != null) || (G.deck.length === 0);
    var decision = chooseDrawnAction(Engine, v2, drawnRank, { infoWorthless: infoWorthlessAfterDraw }, cfg);
    if (decision.action === 'ability') {
      var plan = decision.plan;
      var abEvent = makeAbilityEvent(G, seatIndex, plan);
      var ok = executeAbility(Engine, G, seatIndex, plan);
      if (ok) {
        events.push(abEvent);
        Engine.discardDrawn(G, drawn);
        events.push(makeDiscardEvent(G, seatIndex, drawn, null, 'drawn', ABILITY_NAMES[plan.ability] || plan.ability));
      } else {
        events.push(makeAbilitySkipEvent(G, seatIndex, plan.ability, 'error', drawnRank));
        Engine.discardDrawn(G, drawn);
        events.push(makeDiscardEvent(G, seatIndex, drawn, null, 'drawn', null));
      }
    } else if (decision.action === 'swap-in') {
      var targetSlot = decision.swapInfo.slot;
      var old = me.slots[targetSlot];
      Engine.swapInDrawn(G, targetSlot, drawn);
      events.push(makeSwapInEvent(G, seatIndex, targetSlot));
      events.push(makeDiscardEvent(G, seatIndex, old, targetSlot, 'replaced', null));
    } else {
      var ab = decision.abilityInfo;
      if (ab && ab.ability) {
        events.push(makeAbilitySkipEvent(G, seatIndex, ab.ability, decision.skipReason || 'not-worth', drawnRank));
      }
      Engine.discardDrawn(G, drawn);
      events.push(makeDiscardEvent(G, seatIndex, drawn, null, 'drawn', null));
    }
    Engine.endTurn(G); // 每回合恰好一次：抽牌/拿弃牌路线在此 endTurn；签核路线由 requestSignOff 推进
    return finalizeTurn(G, seatIndex, events);
  }

  /* ---------------- 只读分析接口：便于测试/调试/UI 展示 AI 的估计（不泄露对手暗牌） ---------------- */
  function analyze(Engine, G, seatIndex, opts) {
    if (!Engine || !G || !Array.isArray(G.players)) throw new Error('analyze: 缺少 Engine 或对局状态');
    seatIndex = Number(seatIndex);
    if (!G.players[seatIndex]) throw new Error('analyze: 座位不存在');
    var cfg = resolveConfig(opts);
    var view = buildView(Engine, G, seatIndex, { dists: true }, cfg);
    var takePlan = null;
    if (view.top && typeof view.topRank === 'number') {
      var rep = bestReplace(view, view.topRank, cfg);
      takePlan = { slot: rep.slot, gain: round2(rep.gain), rawGain: round2(rep.rawGain), topRank: view.topRank, topTitle: titleOf(view.topRank) };
    }
    var infoWorthless = (G.signerId != null) || (G.deck.length <= 1);
    var drawInfo = evaluateDraw(Engine, view, { infoWorthless: infoWorthless }, cfg);
    var sign = decideSignOff(view, G, cfg);
    var out = {
      seatIndex: seatIndex, playerId: view.myId, playerName: G.players[seatIndex].name,
      phase: G.phase, active: G.active,
      unseenTotal: view.unseenTotal, mu: round2(view.mu), myBias: round2(view.myBias), oppBias: round2(view.oppBias), draws: view.draws,
      my: { estSum: round2(view.my.estSum), knownSum: view.my.knownSum, unknownCount: view.my.unknownCount, slots: [] },
      opponents: [], leaderSeat: view.leaderOpponent ? view.leaderOpponent.seatIndex : null,
      top: (view.top && typeof view.topRank === 'number') ? { rank: view.topRank, title: titleOf(view.topRank) } : null,
      takePlan: takePlan, drawEV: round2(drawInfo.ev),
      sign: { sign: sign.sign, reason: sign.reason, pNow: round3(sign.pNow), pAfter: round3(sign.pAfter), margin: round2(sign.margin), estimatedSum: round2(sign.myEst), estimatedMinOpp: round2(sign.minOppEst) }
    };
    for (var i = 0; i < view.my.slots.length; i++) {
      var s = view.my.slots[i];
      out.my.slots.push({ index: s.index, known: s.known, value: s.known ? s.rank : round2(s.value), faceUp: s.faceUp });
    }
    for (var j = 0; j < view.opponents.length; j++) {
      var o = view.opponents[j];
      out.opponents.push({ seatIndex: o.seatIndex, name: o.name, estSum: round2(o.estSum), knownSum: o.knownSum, unknownCount: o.unknownCount });
    }
    return out;
  }

  /* ---------------- 事件文本辅助 ---------------- */
  function formatEvent(ev) {
    if (!ev) return '';
    return typeof ev.text === 'string' ? ev.text : String(ev.kind || '');
  }
  function formatEvents(events) {
    if (!Array.isArray(events)) return '';
    var out = [];
    for (var i = 0; i < events.length; i++) { var t = formatEvent(events[i]); if (t) out.push(t); }
    return out.join(' → ');
  }

  return {
    version: '0.1.0',
    CARD_TITLES: CARD_TITLES.slice(),
    EASTER_EGG_RANK: EASTER_EGG_RANK,
    EASTER_EGG_TITLE: EASTER_EGG_TITLE,
    ABILITY_NAMES: ABILITY_NAMES,
    ABILITY_DESCS: ABILITY_DESCS,
    DEFAULT_CONFIG: mergeConfig(DEFAULT_CONFIG, null),
    choosePeekSlots: choosePeekSlots,
    autoPeek: autoPeek,
    playTurn: playTurn,
    analyze: analyze,
    formatEvent: formatEvent,
    formatEvents: formatEvents,
    getConfig: getConfig,
    setConfig: setConfig,
    resetConfig: resetConfig
  };
});
