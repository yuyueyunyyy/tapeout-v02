(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory(root);
  else root.RoomNet = factory(root);
})(typeof globalThis !== 'undefined' ? globalThis : this, function (root) {
  'use strict';

  // ==========================================================================
  // 《流片前夜 · 风险敞口》联机网络层（v0.2）
  // 统一封装两种传输：
  //   online —— 公共 MQTT over WebSocket（默认 EMQX，跨网络，任意设备可当房主）
  //   lan    —— 本地 Python 服务的 HTTP 内存房间 API（免联网，同 Wi-Fi/热点）
  // 浏览器：<script src='assets/js/net.js'></script> 后使用 window.RoomNet；
  //         mqtt.min.js 可事先引入，也可由本库在线模式下自动按相对路径加载。
  // Node：const RoomNet = require('./v0.2/assets/js/net.js')。
  // 详细协议与示例见 _work/NET_API.md。
  // ==========================================================================

  const VERSION = '0.1.0';
  const HOST_TOKEN = 'host';
  const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const CODE_LEN = 6;
  const CODE_RE = /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{6}$/;
  const TOKEN_RE = /^[a-z0-9]{4,24}$/;
  const APP_TYPE_RE = /^[A-Za-z_][A-Za-z0-9_.:-]{0,63}$/;
  const CTRL_TYPE_RE = /^\$[a-z][a-z0-9-]{0,31}$/;
  const MAX_PAYLOAD_BYTES = 32768;
  const MAX_META_BYTES = 4096;
  const NAME_MAX_CHARS = 24;
  const DEFAULT_BROKER_URL = 'wss://broker.emqx.io:8084/mqtt';
  const DEFAULT_TOPIC_PREFIX = 'tapeout/v02';
  const DEFAULT_TIMEOUTS = {
    connect: 10000,      // MQTT 初始连接超时
    request: 8000,       // LAN 普通 HTTP 请求超时
    join: 8000,          // 发出 hello 后等待房主 welcome 的超时
    presence: 2500,      // 在线模式 join 时等待房主 presence 的超时（快速识别房间码错误/房主不在线）
    pollWait: 1500,      // LAN 长轮询服务端等待时长
    pollRequest: 6500,   // LAN 长轮询 HTTP 超时
    heartbeat: 4000,     // LAN 房主心跳 / 元数据续期间隔
    ping: 5000,          // 客户端 ping 间隔
    hostTimeout: 16000,  // 客户端多久收不到房主任何消息判定房主离线
    clientTtl: 60000,    // 房主多久收不到客户端消息将其移出（与 LAN 服务端默认一致；v0.2 改为 60s）
    announce: 3500,      // 在线房主刷新 presence / lobby 的间隔
    discovery: 1500,     // 在线房间列表发现窗口
    closeFlush: 300,     // 在线关闭前等待消息/清除 retained 落地的缓冲
    presenceTtl: 15000,  // 在线 presence/announce 新鲜度阈值
    lobbyTtl: 15000,     // 在线 lobby 新鲜度阈值
    reconnect: 1500,     // MQTT 自动重连间隔
    publishTimeout: 5000,
    leaveTimeout: 1500,
  };
  const SCRIPT_URL = (typeof document !== 'undefined' && document.currentScript && document.currentScript.src) ? document.currentScript.src : '';
  const CLOSE_REASON_TEXT = {
    host_closed: '房主已关闭房间',
    host_left: '房主已离开',
    host_timeout: '房主长时间未响应，房间已过期',
    max_age: '房间超过最长存活时间',
    capacity: '服务容量不足',
    removed: '你已被移出房间',
    room_gone: '房间已不存在或已过期',
    server_lost: '与局域网服务的连接中断',
    host_offline: '房主已离线',
    join_failed: '加入失败',
    left: '已离开房间',
    closed: '房间已关闭',
  };
  function closeReasonText(reason) {
    return CLOSE_REASON_TEXT[reason] || '房间已关闭';
  }

  // --------------------------------------------------------------------------
  // 错误类型
  // --------------------------------------------------------------------------
  class RoomNetError extends Error {
    constructor(code, message, details) {
      super(message || code || 'RoomNetError');
      this.name = 'RoomNetError';
      this.code = code || 'error';
      if (details && typeof details === 'object') {
        for (const key of Object.keys(details)) {
          if (!(key in this)) this[key] = details[key];
        }
        this.details = details;
      }
    }
  }

  // --------------------------------------------------------------------------
  // 基础工具
  // --------------------------------------------------------------------------
  function nowMs() { return Date.now(); }
  function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
  }
  function byteLength(text) {
    try { return new TextEncoder().encode(text).length; } catch (_) { return text.length; }
  }
  function cryptoSource() {
    try {
      if (root && root.crypto && typeof root.crypto.getRandomValues === 'function') return root.crypto;
    } catch (_) {}
    try {
      if (typeof crypto !== 'undefined' && crypto && typeof crypto.getRandomValues === 'function') return crypto;
    } catch (_) {}
    return null;
  }
  function randomInt(max) {
    const n = Math.max(1, Math.floor(max));
    const src = cryptoSource();
    if (src) {
      const limit = Math.floor(0x100000000 / n) * n;
      const buf = new Uint32Array(1);
      let value;
      do { src.getRandomValues(buf); value = buf[0]; } while (value >= limit);
      return value % n;
    }
    return Math.floor(Math.random() * n);
  }
  function randomFrom(alphabet) { return alphabet.charAt(randomInt(alphabet.length)); }
  function randomString(len, alphabet) {
    let out = '';
    for (let i = 0; i < len; i++) out += randomFrom(alphabet);
    return out;
  }
  function generateRoomCode() { return randomString(CODE_LEN, CODE_ALPHABET); }
  function generateToken() {
    return randomFrom('abcdefghijklmnopqrstuvwxyz') + randomString(9, 'abcdefghijklmnopqrstuvwxyz0123456789');
  }
  function makeId(prefix) {
    return (prefix || 'm') + '-' + nowMs().toString(36) + '-' + randomString(8, 'abcdefghijklmnopqrstuvwxyz0123456789');
  }
  function unref(timer) {
    try { if (timer && typeof timer.unref === 'function') timer.unref(); } catch (_) {}
    return timer;
  }
  function sleep(ms) {
    return new Promise(function (resolve) {
      const timer = setTimeout(resolve, Math.max(0, ms));
      unref(timer);
    });
  }
  function normalizeCode(raw) {
    const code = String(raw == null ? '' : raw).trim().toUpperCase().replace(/[\s-]+/g, '');
    if (!CODE_RE.test(code)) {
      throw new RoomNetError('invalid_code', '房间码应为 6 位字母/数字（不含 0、O、1、I），例如 K7M2QX', { code: code });
    }
    return code;
  }
  function isValidRoomCode(raw) {
    try { normalizeCode(raw); return true; } catch (_) { return false; }
  }
  function normalizeToken(raw, allowHost) {
    const token = String(raw == null ? '' : raw).trim();
    if (allowHost && token === HOST_TOKEN) return token;
    if (token === HOST_TOKEN) {
      throw new RoomNetError('token_reserved', "token 'host' 为房主保留，客户端请使用随机 token");
    }
    if (!TOKEN_RE.test(token)) {
      throw new RoomNetError('invalid_token', '客户端 token 需为 4–24 位小写字母或数字', { token: token });
    }
    return token;
  }
  function normalizeName(raw, fallback) {
    const fb = fallback == null ? '' : String(fallback);
    if (raw == null) return fb;
    const text = String(raw).replace(/[\u0000-\u001f\u007f]/g, '').trim().slice(0, NAME_MAX_CHARS);
    return text || fb;
  }
  function defaultClientName(token) {
    return '玩家' + String(token || '').slice(-3);
  }
  function validateMeta(raw) {
    if (raw == null) return {};
    if (!isPlainObject(raw)) throw new RoomNetError('invalid_meta', 'meta 必须是 JSON 对象');
    let text;
    try { text = JSON.stringify(raw); } catch (err) { throw new RoomNetError('invalid_meta', 'meta 无法序列化为 JSON', { cause: err }); }
    if (text === undefined) throw new RoomNetError('invalid_meta', 'meta 无法序列化为 JSON');
    if (byteLength(text) > MAX_META_BYTES) throw new RoomNetError('meta_too_large', 'meta 过大（上限 4096 字节）');
    return JSON.parse(text);
  }
  function validatePayload(raw) {
    if (!isPlainObject(raw)) throw new RoomNetError('invalid_payload', '消息必须是 JSON 对象，例如 { type: "state", ... }');
    if (typeof raw.type !== 'string' || !APP_TYPE_RE.test(raw.type)) {
      throw new RoomNetError('invalid_payload_type', '消息必须包含 type 字段（1–64 位字母/数字/_.:-）；应用消息 type 不能以 $ 开头（$ 为控制消息保留）');
    }
    let text;
    try { text = JSON.stringify(raw); } catch (err) { throw new RoomNetError('invalid_payload', '消息无法序列化为 JSON', { cause: err }); }
    if (text === undefined) throw new RoomNetError('invalid_payload', '消息无法序列化为 JSON');
    if (byteLength(text) > MAX_PAYLOAD_BYTES) throw new RoomNetError('payload_too_large', '消息过大（上限 32768 字节）');
    return JSON.parse(text);
  }
  function normalizeTransport(value) {
    const v = String(value == null ? '' : value).trim().toLowerCase();
    if (v === 'lan' || v === 'local' || v === 'http') return 'lan';
    if (v === 'online' || v === 'mqtt' || v === 'internet') return 'online';
    throw new RoomNetError('invalid_transport', "transport 必须是 'online'（公共 MQTT，跨网络）或 'lan'（本地服务，同 Wi-Fi）");
  }
  function makeTimeouts(overrides) {
    const T = Object.assign({}, DEFAULT_TIMEOUTS);
    if (isPlainObject(overrides)) {
      for (const key of Object.keys(overrides)) {
        const n = Number(overrides[key]);
        if (key in T && Number.isFinite(n) && n > 0) T[key] = n;
      }
    }
    T.pollWait = Math.max(50, Math.min(T.pollWait, 2400));
    T.pollRequest = Math.max(T.pollWait + 2000, T.pollRequest);
    T.discovery = Math.max(200, Math.min(T.discovery, 10000));
    return T;
  }
  function raceTimeout(promise, ms, makeError) {
    let timer = null;
    const timeout = new Promise(function (_, reject) {
      timer = setTimeout(function () {
        try { reject(makeError()); } catch (err) { reject(err); }
      }, Math.max(1, ms));
      unref(timer);
    });
    return Promise.race([promise, timeout]).then(
      function (value) { if (timer) clearTimeout(timer); return value; },
      function (err) { if (timer) clearTimeout(timer); throw err; }
    );
  }
  function siteBaseFromScript() {
    // net.js 位于 <站点根>/assets/js/net.js；由此反推站点根，版本升级/根目录部署都不用改代码
    try {
      if (SCRIPT_URL) {
        const m = String(SCRIPT_URL).match(/^(https?:\/\/[^/]+)(\/.*?)\/assets\/js\/net\.js(?:[?#].*)?$/i);
        if (m) return m[1] + (m[2] || '');
      }
    } catch (_) {}
    return '';
  }
  function defaultLanBase() {
    if (typeof location !== 'undefined' && location && /^https?:$/.test(location.protocol) && location.origin && location.origin !== 'null') {
      return siteBaseFromScript() || (location.origin + '/v0.2');
    }
    return '';
  }
  function resolveLanBase(raw) {
    let base = raw;
    if (base == null || base === '') {
      base = defaultLanBase();
      if (!base) throw new RoomNetError('lan_base_required', "局域网模式需要 baseUrl，例如 'http://127.0.0.1:8766/v0.2'（Node 或 file:// 页面必须显式传入）");
    }
    base = String(base).trim();
    if (base.charAt(0) === '/') {
      if (typeof location !== 'undefined' && location && /^https?:/.test(location.protocol) && location.origin && location.origin !== 'null') base = location.origin + base;
      else throw new RoomNetError('invalid_base_url', "baseUrl 需为完整 http(s) 地址，例如 'http://127.0.0.1:8766/v0.2'");
    }
    if (!/^https?:\/\//i.test(base)) throw new RoomNetError('invalid_base_url', "baseUrl 需以 http:// 或 https:// 开头，例如 'http://127.0.0.1:8766/v0.2'");
    base = base.replace(/\/+$/, '');
    try {
      const u = new URL(base);
      if (u.pathname === '/' || u.pathname === '') base = siteBaseFromScript() || (u.origin + '/v0.2');
    } catch (_) { throw new RoomNetError('invalid_base_url', 'baseUrl 不是合法 URL'); }
    return base;
  }
  function normalizeBrokerUrl(raw) {
    const url = String(raw == null || raw === '' ? DEFAULT_BROKER_URL : raw).trim();
    if (!/^wss?:\/\//i.test(url)) throw new RoomNetError('invalid_broker_url', 'brokerUrl 需为 ws:// 或 wss:// 地址');
    return url;
  }
  function normalizeTopicPrefix(raw) {
    const prefix = String(raw == null || raw === '' ? DEFAULT_TOPIC_PREFIX : raw).trim().replace(/^\/+/, '').replace(/\/+$/, '');
    if (!/^[A-Za-z0-9_][A-Za-z0-9_/-]{0,63}$/.test(prefix)) throw new RoomNetError('invalid_topic_prefix', 'topicPrefix 只能包含字母/数字/_/-，长度 1–64');
    return prefix;
  }

  // --------------------------------------------------------------------------
  // LAN HTTP 请求
  // --------------------------------------------------------------------------
  async function fetchJson(url, options) {
    const opts = options || {};
    const method = opts.method || 'GET';
    const timeoutMs = opts.timeoutMs || 8000;
    const transport = opts.transport || 'lan';
    const externalSignal = opts.signal || null;
    const fetchImpl = (root && typeof root.fetch === 'function') ? root.fetch.bind(root) : (typeof fetch === 'function' ? fetch : null);
    if (!fetchImpl) throw new RoomNetError('fetch_unavailable', '当前环境不支持 fetch，无法使用局域网联机');
    const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
    let timedOut = false;
    let externalAborted = false;
    let timer = null;
    const onExternalAbort = function () { externalAborted = true; if (controller) controller.abort(); };
    if (externalSignal) {
      if (externalSignal.aborted) throw new RoomNetError('aborted', '请求已取消', { transport: transport });
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
    if (controller) {
      timer = setTimeout(function () { timedOut = true; try { controller.abort(); } catch (_) {} }, Math.max(50, timeoutMs));
      unref(timer);
    }
    let response;
    try {
      const init = { method: method, headers: {}, signal: controller ? controller.signal : undefined };
      if (opts.body !== undefined) {
        init.headers['Content-Type'] = 'application/json';
        init.body = JSON.stringify(opts.body);
      }
      response = await fetchImpl(url, init);
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (externalAborted) throw new RoomNetError('aborted', '请求已取消', { transport: transport, cause: err });
      if (timedOut) throw new RoomNetError('request_timeout', '局域网服务响应超时，请确认电脑端站点仍在运行', { transport: transport, timeoutMs: timeoutMs, cause: err });
      throw new RoomNetError('network_error', '无法连接局域网房间服务，请确认电脑端站点已启动且设备在同一 Wi-Fi', { transport: transport, url: url, cause: err });
    }
    let text = '';
    try {
      text = await response.text();
    } catch (err) {
      if (timer) clearTimeout(timer);
      if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
      if (externalAborted) throw new RoomNetError('aborted', '请求已取消', { transport: transport, cause: err });
      if (timedOut) throw new RoomNetError('request_timeout', '局域网服务响应超时，请确认电脑端站点仍在运行', { transport: transport, timeoutMs: timeoutMs, cause: err });
      throw new RoomNetError('network_error', '读取局域网服务响应失败', { transport: transport, cause: err });
    }
    if (timer) clearTimeout(timer);
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort);
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (_) { data = null; }
    if (!response.ok) {
      const code = (data && typeof data.error === 'string') ? data.error : ('http_' + response.status);
      const message = (data && typeof data.message === 'string') ? data.message : ('局域网服务返回 HTTP ' + response.status);
      throw new RoomNetError(code, message, { transport: transport, status: response.status, raw: data, url: url });
    }
    if (data == null) throw new RoomNetError('invalid_response', '局域网服务返回了无法解析的数据', { transport: transport, status: response.status, url: url });
    return data;
  }

  // --------------------------------------------------------------------------
  // MQTT 封装（浏览器与 Node 共用 mqtt.min.js；Node 下自动加载 vendor 文件）
  // --------------------------------------------------------------------------
  let cachedMqtt = null;
  function normalizeMqttModule(lib) {
    if (!lib) return null;
    const candidate = (lib.default && typeof lib.default.connect === 'function') ? lib.default : lib;
    return (candidate && typeof candidate.connect === 'function') ? candidate : null;
  }
  function resolveMqttScriptUrl() {
    let base = SCRIPT_URL;
    if (!base && typeof document !== 'undefined' && document.querySelector) {
      const found = document.querySelector('script[src*="net.js"]');
      if (found) base = found.src;
    }
    if (base) {
      try { return new URL('../vendor/mqtt.min.js', base).href; } catch (_) {}
    }
    return 'assets/vendor/mqtt.min.js';
  }
  async function loadMqtt(opts) {
    if (opts && opts.mqtt) {
      const injected = normalizeMqttModule(opts.mqtt);
      if (injected) return injected;
      throw new RoomNetError('mqtt_unavailable', 'options.mqtt 不是有效的 mqtt.js 模块');
    }
    if (cachedMqtt) return cachedMqtt;
    if (root && root.mqtt) {
      const globalLib = normalizeMqttModule(root.mqtt);
      if (globalLib) { cachedMqtt = globalLib; return globalLib; }
    }
    if (typeof window === 'undefined' && typeof process !== 'undefined' && process.versions && process.versions.node) {
      try {
        const fs = require('fs');
        const path = require('path');
        const candidates = [
          path.join(__dirname, '..', 'vendor', 'mqtt.min.js'),
          path.join(process.cwd(), 'v0.2', 'assets', 'vendor', 'mqtt.min.js'),
          path.join(process.cwd(), 'v0.1', 'assets', 'vendor', 'mqtt.min.js'),
        ];
        for (const file of candidates) {
          if (!fs.existsSync(file)) continue;
          const src = fs.readFileSync(file, 'utf8');
          const sandbox = {};
          const lib = new Function('window', 'self', 'globalThis', src + '; return (typeof mqtt !== "undefined" ? mqtt : (window && window.mqtt));')(sandbox, sandbox, root);
          const loaded = normalizeMqttModule(lib);
          if (loaded) { cachedMqtt = loaded; return loaded; }
        }
      } catch (err) {
        throw new RoomNetError('mqtt_unavailable', 'Node 环境加载 mqtt.min.js 失败：' + (err && err.message ? err.message : err), { cause: err });
      }
      throw new RoomNetError('mqtt_unavailable', '未找到 assets/vendor/mqtt.min.js；请确认 vendor 文件存在，或通过 options.mqtt 传入 mqtt 模块');
    }
    if (typeof document !== 'undefined') {
      const src = (opts && opts.mqttUrl) || resolveMqttScriptUrl();
      await new Promise(function (resolve, reject) {
        let script = document.querySelector ? document.querySelector('script[data-roomnet-mqtt]') : null;
        let settled = false;
        const done = function (ok) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (ok) resolve(); else reject(new RoomNetError('mqtt_unavailable', 'mqtt.min.js 加载失败：' + src));
        };
        const timer = setTimeout(function () { done(false); }, 12000);
        unref(timer);
        if (script && root.mqtt) { done(true); return; }
        if (!script) {
          script = document.createElement('script');
          script.src = src;
          script.async = true;
          script.setAttribute('data-roomnet-mqtt', '1');
          document.head.appendChild(script);
        }
        script.addEventListener('load', function () { done(true); });
        script.addEventListener('error', function () { done(false); });
      });
      const browserLib = normalizeMqttModule(root.mqtt);
      if (browserLib) { cachedMqtt = browserLib; return browserLib; }
    }
    throw new RoomNetError('mqtt_unavailable', '未找到 mqtt.min.js：请先引入 assets/vendor/mqtt.min.js，或传 options.mqtt');
  }
  function connectMqtt(mqttLib, brokerUrl, options) {
    return new Promise(function (resolve, reject) {
      let settled = false;
      let lastError = null;
      let client = null;
      const reconnectPeriod = options.reconnectPeriod == null ? 0 : options.reconnectPeriod;
      const connectTimeout = options.connectTimeout || 10000;
      const timer = setTimeout(function () {
        if (settled) return;
        settled = true;
        try { if (client) client.end(true); } catch (_) {}
        reject(new RoomNetError('broker_unreachable', '无法连接公共 MQTT 服务器，请检查网络后重试（' + brokerUrl + '）', { transport: 'online', brokerUrl: brokerUrl, cause: lastError || undefined }));
      }, Math.max(500, connectTimeout));
      unref(timer);
      const fail = function (code, message) {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { if (client) client.end(true); } catch (_) {}
        reject(new RoomNetError(code, message, { transport: 'online', brokerUrl: brokerUrl, cause: lastError || undefined }));
      };
      try {
        client = mqttLib.connect(brokerUrl, {
          clientId: options.clientId,
          protocolVersion: options.protocolVersion || 4,
          clean: true,
          keepalive: 30,
          connectTimeout: Math.max(1000, Math.min(connectTimeout, 15000)),
          reconnectPeriod: reconnectPeriod,
          resubscribe: reconnectPeriod > 0,
          forceNativeWebSocket: true,
          queueQoSZero: false,
        });
      } catch (err) {
        lastError = err;
        fail('broker_unreachable', 'MQTT 连接初始化失败：' + (err && err.message ? err.message : err));
        return;
      }
      const onConnect = function () {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        client.removeListener('error', onError);
        client.removeListener('close', onClose);
        resolve(client);
      };
      const onError = function (err) { lastError = err; };
      const onClose = function () {
        if (settled) return;
        if (reconnectPeriod <= 0) fail('broker_unreachable', '无法连接公共 MQTT 服务器，请检查网络后重试（' + brokerUrl + '）');
      };
      client.on('connect', onConnect);
      client.on('error', onError);
      client.on('close', onClose);
    });
  }
  function endMqtt(client) {
    return new Promise(function (resolve) {
      if (!client) { resolve(); return; }
      let done = false;
      const finish = function () {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, 1200);
      unref(timer);
      try { client.end(true, finish); } catch (_) { finish(); }
    });
  }
  function mqttPublish(client, topic, payload, options) {
    const opts = options || {};
    const timeoutMs = opts.timeoutMs || 5000;
    return new Promise(function (resolve, reject) {
      if (!client || !client.connected) {
        reject(new RoomNetError('offline', '网络连接已断开，消息未发送，请稍后重试', { transport: 'online' }));
        return;
      }
      const data = payload === '' ? '' : JSON.stringify(payload);
      let done = false;
      const timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new RoomNetError('publish_timeout', '消息发送超时（网络可能不稳定），请重试', { transport: 'online', topic: topic }));
      }, Math.max(200, timeoutMs));
      unref(timer);
      try {
        client.publish(topic, data, { qos: opts.qos == null ? 1 : opts.qos, retain: !!opts.retain }, function (err) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (err) reject(new RoomNetError('publish_failed', '消息发送失败：' + (err.message || err), { transport: 'online', cause: err }));
          else resolve();
        });
      } catch (err) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(new RoomNetError('publish_failed', '消息发送失败：' + (err && err.message ? err.message : err), { transport: 'online', cause: err }));
        }
      }
    });
  }
  function mqttSubscribe(client, topics, qos, timeoutMs) {
    const list = Array.isArray(topics) ? topics : [topics];
    return new Promise(function (resolve, reject) {
      if (!client || !client.connected) {
        reject(new RoomNetError('offline', '网络连接已断开，无法订阅房间主题', { transport: 'online' }));
        return;
      }
      let done = false;
      const timer = setTimeout(function () {
        if (done) return;
        done = true;
        reject(new RoomNetError('subscribe_timeout', '订阅房间主题超时，请重试', { transport: 'online' }));
      }, Math.max(500, timeoutMs || 5000));
      unref(timer);
      try {
        client.subscribe(list, { qos: qos == null ? 1 : qos }, function (err, granted) {
          if (done) return;
          done = true;
          clearTimeout(timer);
          if (err) { reject(new RoomNetError('subscribe_failed', '订阅房间主题失败：' + (err.message || err), { transport: 'online', cause: err })); return; }
          const rejected = (granted || []).filter(function (g) { return g && g.qos === 128; });
          if (rejected.length) { reject(new RoomNetError('subscribe_failed', '订阅房间主题被服务器拒绝（主题可能不合法）', { transport: 'online', details: { granted: granted } })); return; }
          resolve(granted || []);
        });
      } catch (err) {
        if (!done) {
          done = true;
          clearTimeout(timer);
          reject(new RoomNetError('subscribe_failed', '订阅失败：' + (err && err.message ? err.message : err), { transport: 'online', cause: err }));
        }
      }
    });
  }
  function decodeMqttPayload(raw) {
    if (raw == null) return '';
    if (typeof raw === 'string') return raw;
    const isNodeBuffer = (typeof Buffer !== 'undefined') && Buffer.isBuffer && Buffer.isBuffer(raw);
    if (isNodeBuffer) return raw.toString('utf8');
    if (typeof raw === 'object' && typeof raw.toString === 'function') {
      try {
        const text = raw.toString('utf8');
        if (typeof text === 'string' && text !== '[object Object]' && !/^\d+(,\d+)+$/.test(text)) return text;
      } catch (_) {}
    }
    try {
      if (raw instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(raw));
      if (raw.buffer instanceof ArrayBuffer) return new TextDecoder('utf-8').decode(new Uint8Array(raw.buffer, raw.byteOffset || 0, raw.byteLength));
    } catch (_) {}
    return '';
  }

  // ==========================================================================
  // 房间基类：事件、消息分发、控制帧、心跳与清理
  // ==========================================================================
  class RoomBase {
    constructor(opts, cfg) {
      opts = opts || {};
      this._opts = opts;
      this._T = cfg.T;
      this.transport = cfg.transport;
      this._role = cfg.role;
      this.code = cfg.code;
      this.token = cfg.token;
      this.name = cfg.name || '';
      this._meta = validateMeta(cfg.meta);
      this._hostId = cfg.hostId || '';
      this._clientCount = typeof cfg.clientCount === 'number' ? cfg.clientCount : 0;
      this.joinedAt = cfg.joinedAt || nowMs();
      this.state = 'open';
      this._status = 'open';
      this._closed = false;
      this._closedReason = null;
      this._closing = false;
      this._closePromise = null;
      this._listeners = new Map();
      this._onEvent = typeof opts.onEvent === 'function' ? opts.onEvent : null;
      this._clients = [];
      this._seenIds = new Map();
      this._timers = new Set();
      this._lastHostSeen = 0;
      this._hostOnline = false;
      this._hostEverOnline = false;
      this._lastErrorCode = null;
      this._lastErrorAt = 0;
      this._joinResolve = null;
      this._joinReject = null;
      if (typeof opts.onMessage === 'function') this.on('message', opts.onMessage);
      if (typeof opts.onStatus === 'function') this.on('status', opts.onStatus);
    }

    get mode() { return this.transport; }
    get isHost() { return this._role === 'host'; }
    get role() { return this._role; }
    get closed() { return this._closed; }
    get meta() { return this._meta; }
    get hostName() { return (this._meta && typeof this._meta.hostName === 'string') ? this._meta.hostName : ''; }
    get clients() { return this._clients.map(function (c) { return Object.assign({}, c); }); }
    get clientCount() { return this.isHost ? this._clients.length : this._clientCount; }
    get hostOnline() { return !this._closed && (this.isHost || this._hostOnline); }
    get hostId() { return this._hostId; }
    get status() { return this._status; }

    // ---- 事件 ----
    on(event, handler) {
      if (typeof handler !== 'function') throw new RoomNetError('invalid_handler', '事件回调必须是函数');
      let set = this._listeners.get(event);
      if (!set) { set = new Set(); this._listeners.set(event, set); }
      set.add(handler);
      const self = this;
      return function () { self.off(event, handler); };
    }
    off(event, handler) {
      const set = this._listeners.get(event);
      if (set) { set.delete(handler); if (!set.size) this._listeners.delete(event); }
    }
    once(event, handler) {
      const self = this;
      const wrapper = function () { self.off(event, wrapper); handler.apply(null, arguments); };
      return this.on(event, wrapper);
    }
    onMessage(handler) { return this.on('message', handler); }
    onStatus(handler) { return this.on('status', handler); }
    _emit(event) {
      const args = Array.prototype.slice.call(arguments, 1);
      if (this._onEvent) {
        try { this._onEvent.apply(null, [event].concat(args)); } catch (err) { this._reportListenerError(err, event); }
      }
      const set = this._listeners.get(event);
      if (set) {
        const list = Array.from(set);
        for (const fn of list) {
          try { fn.apply(null, args); } catch (err) { this._reportListenerError(err, event); }
        }
      }
    }
    _reportListenerError(err, event) {
      if (event === 'error') {
        try { if (typeof console !== 'undefined' && console.error) console.error('[RoomNet] error listener failed:', err); } catch (_) {}
        return;
      }
      this._emit('error', err);
    }
    _setStatus(state, detail) {
      this._status = state;
      this._emit('status', state, detail || {});
    }
    _closeDetail(reason) {
      return { reason: reason || 'closed', code: this.code, mode: this.transport, transport: this.transport, message: closeReasonText(reason) };
    }

    // ---- 内部断言 / 定时器 ----
    _assertOpen() {
      if (this._closed || this._closing) {
        throw new RoomNetError('room_closed', '房间已关闭' + (this._closedReason ? '：' + closeReasonText(this._closedReason) : ''), { transport: this.transport, mode: this.transport, reason: this._closedReason });
      }
    }
    _assertHost() {
      if (!this.isHost) throw new RoomNetError('not_host', '只有房主可以执行该操作', { transport: this.transport, mode: this.transport });
    }
    _addInterval(fn, ms) {
      const self = this;
      const timer = setInterval(function () {
        try {
          const ret = fn.call(self);
          if (ret && typeof ret.catch === 'function') ret.catch(function (err) { self._emit('error', err); });
        } catch (err) { self._emit('error', err); }
      }, Math.max(50, ms));
      unref(timer);
      this._timers.add(timer);
      return timer;
    }
    _clearTimers() {
      for (const timer of this._timers) { clearInterval(timer); clearTimeout(timer); }
      this._timers.clear();
    }
    _stopLoops() {
      this._clearTimers();
      this._onStopLoops();
    }
    _onStopLoops() {}
    _emitError(err) {
      if (this._closed || this._closing) return;
      const code = (err && err.code) || 'error';
      const now = nowMs();
      if (this._lastErrorCode === code && (now - this._lastErrorAt) < 3000) return;
      this._lastErrorCode = code;
      this._lastErrorAt = now;
      this._emit('error', err);
    }

    // ---- join 延迟对象 ----
    _createJoinDeferred() {
      const self = this;
      return new Promise(function (resolve, reject) { self._joinResolve = resolve; self._joinReject = reject; });
    }
    _resolveJoin() {
      const resolve = this._joinResolve;
      this._joinResolve = null;
      this._joinReject = null;
      if (resolve) resolve(this);
    }
    _rejectJoin(err) {
      const reject = this._joinReject;
      this._joinResolve = null;
      this._joinReject = null;
      if (reject) reject(err);
    }

    // ---- 关闭 ----
    _markClosed(reason, emitClose) {
      if (this._closed) return false;
      this._closed = true;
      this._closedReason = reason || 'closed';
      this.state = 'closed';
      this._stopLoops();
      this._rejectJoin(new RoomNetError('room_closed', '房间已关闭：' + closeReasonText(this._closedReason), { transport: this.transport, mode: this.transport, reason: this._closedReason }));
      if (emitClose !== false) {
        const detail = this._closeDetail(this._closedReason);
        this._emit('close', detail);
        this._setStatus('closed', detail);
      }
      return true;
    }
    _handleRemoteClose(reason) {
      if (this._closed || this._closing) return;
      this._closing = true;
      this._markClosed(reason || 'closed');
    }

    // ---- 房主 / 客户端状态 ----
    _noteHostFrame(meta) {
      this._lastHostSeen = nowMs();
      if (this.isHost) return;
      if (!this._hostOnline) {
        const recovering = this._hostEverOnline;
        this._hostOnline = true;
        this._hostEverOnline = true;
        if (recovering) this._setStatus('host-online', {});
      }
    }
    _checkHostTimeout() {
      if (this.isHost || this._closed || this._closing) return;
      if (!this._hostEverOnline) return;
      if (this._hostOnline && this._lastHostSeen && (nowMs() - this._lastHostSeen > this._T.hostTimeout)) {
        this._hostOnline = false;
        this._setStatus('host-offline', { lastSeenAt: this._lastHostSeen });
      }
    }
    _pruneClients() {
      if (!this.isHost || this._closed || this._closing) return;
      const now = nowMs();
      const clientTtl = this._T.clientTtl;
      const expired = this._clients.filter(function (c) { return (now - c.lastSeenAt) > clientTtl; });
      if (!expired.length) return;
      for (const client of expired) {
        const idx = this._clients.indexOf(client);
        if (idx >= 0) this._clients.splice(idx, 1);
        this._emit('client-left', { token: client.token, name: client.name, reason: 'timeout', client: Object.assign({}, client) });
      }
      this._onClientsChanged();
    }
    _touchClient(token, name, ts) {
      const now = nowMs();
      let client = this._clients.find(function (c) { return c.token === token; });
      if (client) {
        if (name) client.name = normalizeName(name, client.name);
        client.lastSeenAt = now;
        return client;
      }
      client = { token: token, name: normalizeName(name, defaultClientName(token)), joinedAt: ts || now, lastSeenAt: now };
      this._clients.push(client);
      this._sendControlTo(token, { type: '$welcome', code: this.code, hostId: this._hostId, meta: this._meta, clientCount: this._clients.length });
      this._emit('client-join', { token: client.token, name: client.name, client: Object.assign({}, client), rejoin: false, implicit: true });
      this._onClientsChanged();
      return client;
    }
    async _onHello(token, payload, meta) {
      const now = nowMs();
      let client = this._clients.find(function (c) { return c.token === token; });
      let isNew = false;
      if (!client) {
        const rawName = (payload && typeof payload.name === 'string') ? payload.name : '';
        client = { token: token, name: normalizeName(rawName, defaultClientName(token)), joinedAt: now, lastSeenAt: now };
        this._clients.push(client);
        isNew = true;
      } else {
        if (payload && typeof payload.name === 'string' && payload.name) client.name = normalizeName(payload.name, client.name);
        client.lastSeenAt = now;
      }
      const rejoin = isNew ? (payload && payload.rejoin === true) : true;
      try {
        await this._rawSendTo(client.token, { type: '$welcome', code: this.code, hostId: this._hostId, meta: this._meta, clientCount: this._clients.length });
      } catch (err) {
        if (!this._closed && !this._closing) this._emitError(err);
      }
      if (this._closed || this._closing) return;
      if (!this._clients.some(function (c) { return c.token === token; })) return;
      this._emit('client-join', { token: client.token, name: client.name, client: Object.assign({}, client), rejoin: rejoin });
      this._onClientsChanged();
    }
    _onClientsChanged() {}
    _deliverMessage(payload, meta) {
      const msg = {
        id: meta.id || '',
        from: meta.from,
        to: meta.to,
        ts: meta.ts,
        transport: this.transport,
        mode: this.transport,
        room: this.code,
        payload: payload,
      };
      if (typeof meta.seq === 'number') msg.seq = meta.seq;
      this._emit('message', msg);
    }

    // ---- 入站帧统一处理 ----
    _handleInbound(payload, meta) {
      if (this._closed || this._closing) return;
      if (!isPlainObject(payload) || typeof payload.type !== 'string') return;
      const id = (meta && typeof meta.id === 'string') ? meta.id : '';
      if (id) {
        if (this._seenIds.has(id)) return;
        this._seenIds.set(id, 1);
        if (this._seenIds.size > 512) this._seenIds.delete(this._seenIds.keys().next().value);
      }
      const type = payload.type;
      const isControl = type.charAt(0) === '$';
      if (isControl) { if (!CTRL_TYPE_RE.test(type)) return; }
      else if (!APP_TYPE_RE.test(type)) return;
      const from = (meta && typeof meta.from === 'string') ? meta.from : '';
      const ts = (meta && typeof meta.ts === 'number') ? meta.ts : nowMs();
      const to = (meta && typeof meta.to === 'string') ? meta.to : '';
      const norm = { id: id, from: from, to: to, ts: ts };
      if (meta && typeof meta.seq === 'number') norm.seq = meta.seq;
      if (this.isHost) {
        if (from === HOST_TOKEN || !TOKEN_RE.test(from)) return;
        norm.to = HOST_TOKEN;
        if (isControl) { this._handleHostControl(payload, norm); return; }
        this._touchClient(from, '', ts);
        this._deliverMessage(payload, norm);
        return;
      }
      if (from !== HOST_TOKEN) return;
      if (norm.to !== this.token && norm.to !== '*') return;
      if (isControl) { this._handleClientControl(payload, norm); return; }
      this._noteHostFrame(norm);
      this._deliverMessage(payload, norm);
    }
    _handleHostControl(payload, meta) {
      switch (payload.type) {
        case '$hello': this._onHello(meta.from, payload, meta); return;
        case '$bye': {
          const idx = this._clients.findIndex(function (c) { return c.token === meta.from; });
          if (idx < 0) return;
          const client = this._clients.splice(idx, 1)[0];
          this._emit('client-left', { token: client.token, name: client.name, reason: typeof payload.reason === 'string' ? payload.reason : 'left', client: Object.assign({}, client) });
          this._onClientsChanged();
          return;
        }
        case '$ping': {
          this._touchClient(meta.from, '', meta.ts);
          this._sendControlTo(meta.from, { type: '$pong' });
          return;
        }
        default: return;
      }
    }
    _handleClientControl(payload, meta) {
      if (meta.from !== HOST_TOKEN) return;
      switch (payload.type) {
        case '$welcome': {
          const wasEver = this._hostEverOnline;
          const oldMeta = JSON.stringify(this._meta);
          this._noteHostFrame(meta);
          if (isPlainObject(payload.meta)) { try { this._meta = validateMeta(payload.meta); } catch (_) {} }
          if (typeof payload.hostId === 'string') this._hostId = payload.hostId;
          if (typeof payload.clientCount === 'number') this._clientCount = payload.clientCount;
          if (wasEver && oldMeta !== JSON.stringify(this._meta)) this._emit('meta', this._meta);
          this._onWelcome(payload, meta);
          return;
        }
        case '$pong': this._noteHostFrame(meta); return;
        case '$meta': {
          this._noteHostFrame(meta);
          let next;
          try { next = validateMeta(payload.meta); } catch (_) { return; }
          this._meta = next;
          this._emit('meta', this._meta);
          return;
        }
        case '$close': {
          this._noteHostFrame(meta);
          this._handleRemoteClose(typeof payload.reason === 'string' ? payload.reason : 'host_closed');
          return;
        }
        default: return;
      }
    }
    _onWelcome(payload, meta) {}

    // ---- 发送 ----
    async _pingOnce() {
      if (this.isHost || this._closed || this._closing) return;
      try { await this._rawSendTo(HOST_TOKEN, { type: '$ping' }); }
      catch (err) {
        if (this._closed || this._closing) return;
        if (err && (err.code === 'unknown_client' || err.code === 'room_closed' || err.code === 'room_not_found')) { this._handleRemoteClose(err.code === 'unknown_client' ? 'removed' : 'room_gone'); return; }
        this._emitError(err);
      }
    }
    _sendControlTo(token, payload) {
      let promise;
      try { promise = this._rawSendTo(token, payload); } catch (err) { this._emitError(err); return Promise.reject(err); }
      if (promise && typeof promise.catch === 'function') {
        promise.catch((err) => { if (!this._closed && !this._closing) this._emitError(err); });
      }
      return promise;
    }
    _resolveTarget(to) {
      if (this.isHost) {
        if (to == null || to === '' || to === '*' || to === 'all' || to === 'broadcast') return '*';
        const target = normalizeToken(to, true);
        if (target === HOST_TOKEN) throw new RoomNetError('invalid_recipient', "房主发送目标不能是 'host'；广播请用 broadcast() 或 to='*'");
        if (!this._clients.some(function (c) { return c.token === target; })) {
          throw new RoomNetError('unknown_recipient', '目标客户端不存在或尚未加入房间（请先等待 client-join 事件）', { to: target });
        }
        return target;
      }
      if (to == null || to === '' || to === HOST_TOKEN) return HOST_TOKEN;
      throw new RoomNetError('forbidden_recipient', '客户端只能向房主发送消息；请使用 sendToHost(payload)', { to: String(to) });
    }
    /**
     * 发送应用消息（payload 必须含 type，且可 JSON 序列化）。
     * 房主：send(toToken, payload) 定向；send(payload) / send(payload, {to}) 广播。
     * 客户端：send(payload) 或 sendToHost(payload) 发给房主。
     * 返回 Promise<{id, to, ts, seq?}>。
     */
    async send(arg1, arg2) {
      this._assertOpen();
      if (this.isHost) {
        if (typeof arg1 === 'string') {
          const target = this._resolveTarget(arg1);
          const payload = validatePayload(arg2);
          return this._rawSendTo(target, payload);
        }
        const payload = validatePayload(arg1);
        let target = '*';
        if (typeof arg2 === 'string') target = this._resolveTarget(arg2);
        else if (isPlainObject(arg2) && arg2.to != null) target = this._resolveTarget(arg2.to);
        return this._rawSendTo(target, payload);
      }
      let payloadArg = arg1;
      if (typeof arg1 === 'string') {
        if (arg1 !== HOST_TOKEN && arg1 !== '*' && arg1 !== 'broadcast') {
          throw new RoomNetError('forbidden_recipient', '客户端只能向房主发送消息；请使用 sendToHost(payload)', { to: arg1 });
        }
        payloadArg = arg2;
      }
      return this._rawSendTo(HOST_TOKEN, validatePayload(payloadArg));
    }
    async sendTo(token, payload) {
      this._assertOpen();
      if (this.isHost) return this.send(token, payload);
      if (token === HOST_TOKEN || token == null) return this.sendToHost(payload);
      throw new RoomNetError('not_host', '只有房主可以指定接收者；客户端请使用 sendToHost(payload)', { transport: this.transport, mode: this.transport });
    }
    async sendToClient(token, payload) {
      this._assertHost();
      return this.send(token, payload);
    }
    async sendToHost(payload) {
      this._assertOpen();
      if (this.isHost) throw new RoomNetError('not_client', '只有客户端可以 sendToHost；房主请用 send(toToken, payload) 或 broadcast(payload)', { transport: this.transport, mode: this.transport });
      return this._rawSendTo(HOST_TOKEN, validatePayload(payload));
    }
    async broadcast(payload) {
      this._assertOpen();
      this._assertHost();
      return this._rawSendTo('*', validatePayload(payload));
    }
    async setMeta(meta) {
      this._assertHost();
      this._assertOpen();
      validateMeta(meta);
      throw new RoomNetError('not_supported', '当前传输不支持 setMeta');
    }
    close() {
      throw new RoomNetError('not_supported', '当前传输不支持 close');
    }
  }

  // ==========================================================================
  // 局域网房间（本地 Python 服务 /v0.2/api，HTTP + 长轮询）
  // ==========================================================================
  class LanRoom extends RoomBase {
    constructor(opts, cfg) {
      super(opts, cfg);
      this.baseUrl = cfg.baseUrl;
      this._cursor = typeof cfg.cursor === 'number' ? cfg.cursor : 0;
      this._pollAbort = null;
      this._pollRunning = false;
      this._lastServerOk = nowMs();
      this._errorStreak = 0;
      this._joinAbort = null;
    }

    _url(path) { return this.baseUrl + '/api' + path; }

    _onStopLoops() {
      if (this._pollAbort) { try { this._pollAbort.abort(); } catch (_) {} this._pollAbort = null; }
    }

    _startHostLoops() {
      if (this._closed || this._closing) return;
      this._lastServerOk = nowMs();
      const self = this;
      this._addInterval(function () { self._hostTick(); }, this._T.heartbeat);
      this._pollLoop();
    }
    async _hostTick() {
      if (this._closed || this._closing) return;
      this._pruneClients();
      await this._heartbeatOnce();
      if (this.isHost && !this._closed && !this._closing && (nowMs() - this._lastServerOk > this._T.hostTimeout)) {
        this._handleRemoteClose('server_lost');
      }
    }
    _startClientLoops() {
      if (this._closed || this._closing) return;
      const self = this;
      this._addInterval(function () { self._checkHostTimeout(); }, 1000);
      this._addInterval(function () { self._pingOnce(); }, this._T.ping);
      this._pollLoop();
    }
    async _heartbeatOnce() {
      if (this._closed || this._closing) return;
      try {
        await fetchJson(this._url('/rooms/' + encodeURIComponent(this.code) + '/heartbeat'), {
          method: 'POST', body: { token: HOST_TOKEN, meta: this._meta }, timeoutMs: this._T.request, transport: 'lan',
        });
        this._lastServerOk = nowMs();
        this._errorStreak = 0;
        this._lastErrorCode = null;
      } catch (err) {
        if (this._closed || this._closing) return;
        if (err && (err.code === 'room_not_found' || err.code === 'room_closed' || err.status === 404 || err.status === 410)) {
          this._handleRemoteClose('room_gone');
          return;
        }
        this._emitError(err);
      }
    }
    _pollLoop() {
      if (this._pollRunning || this._closed || this._closing) return;
      this._pollRunning = true;
      const self = this;
      (async function () {
        let delay = 0;
        try {
          while (!self._closed && !self._closing) {
            if (delay > 0) await sleep(delay);
            if (self._closed || self._closing) break;
            try {
              const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
              self._pollAbort = controller;
              const res = await fetchJson(
                self._url('/rooms/' + encodeURIComponent(self.code) + '/messages?token=' + encodeURIComponent(self.token) + '&since=' + self._cursor + '&wait=' + self._T.pollWait),
                { method: 'GET', timeoutMs: self._T.pollRequest, signal: controller ? controller.signal : undefined, transport: 'lan' }
              );
              self._pollAbort = null;
              if (self._closed || self._closing) break;
              self._lastServerOk = nowMs();
              self._errorStreak = 0;
              self._lastErrorCode = null;
              delay = 0;
              const frames = Array.isArray(res.messages) ? res.messages : [];
              for (const frame of frames) {
                if (isPlainObject(frame) && typeof frame.seq === 'number' && frame.seq > self._cursor) self._cursor = frame.seq;
                self._onLanFrame(frame);
                if (self._closed || self._closing) break;
              }
              if (typeof res.cursor === 'number' && res.cursor > self._cursor) self._cursor = res.cursor;
              if (!self._closed && !self._closing && res.closed) self._handleRemoteClose(typeof res.reason === 'string' ? res.reason : 'closed');
            } catch (err) {
              self._pollAbort = null;
              if (self._closed || self._closing) break;
              if (err && err.code === 'aborted') break;
              if (err && (err.status === 403 || err.status === 404 || err.status === 410 || err.code === 'unknown_client' || err.code === 'room_not_found' || err.code === 'room_closed')) {
                self._handleRemoteClose(err.code === 'unknown_client' ? 'removed' : 'room_gone');
                break;
              }
              self._errorStreak += 1;
              self._emitError(err);
              delay = Math.min(200 * self._errorStreak, 2000);
            }
          }
        } finally {
          self._pollRunning = false;
          if (self._pollAbort) { try { self._pollAbort.abort(); } catch (_) {} self._pollAbort = null; }
        }
      })();
    }
    _onLanFrame(frame) {
      if (!isPlainObject(frame)) return;
      this._handleInbound(frame.payload, { id: frame.id, from: frame.from, to: frame.to, ts: frame.ts, seq: frame.seq });
    }
    _onWelcome(payload, meta) {
      this._resolveJoin();
    }
    _handleRemoteClose(reason) {
      if (this._closed || this._closing) return;
      this._closing = true;
      this._markClosed(reason || 'closed');
    }
    async _rawSendTo(target, payload) {
      if (this._closed || this._closing) {
        throw new RoomNetError('room_closed', '房间已关闭，无法发送消息', { transport: 'lan', mode: 'lan', reason: this._closedReason });
      }
      try {
        const res = await fetchJson(this._url('/rooms/' + encodeURIComponent(this.code) + '/messages'), {
          method: 'POST', body: { token: this.token, to: target, payload: payload }, timeoutMs: this._T.request, transport: 'lan',
        });
        this._lastServerOk = nowMs();
        this._lastErrorCode = null;
        return { id: res.id, seq: res.seq, ts: res.ts, to: res.to };
      } catch (err) {
        if (!this._closed && !this._closing && err && (err.code === 'room_closed' || err.code === 'room_not_found' || err.code === 'unknown_client')) {
          this._handleRemoteClose(err.code === 'unknown_client' ? 'removed' : 'room_gone');
        }
        throw err;
      }
    }
    async setMeta(meta) {
      this._assertHost();
      this._assertOpen();
      const clean = validateMeta(meta);
      await fetchJson(this._url('/rooms/' + encodeURIComponent(this.code) + '/meta'), {
        method: 'POST', body: { token: HOST_TOKEN, meta: clean }, timeoutMs: this._T.request, transport: 'lan',
      });
      this._meta = clean;
      this._lastServerOk = nowMs();
      this._lastErrorCode = null;
      this._emit('meta', this._meta);
      await this._rawSendTo('*', { type: '$meta', meta: this._meta });
      return this._meta;
    }
    close() {
      if (this._closePromise) return this._closePromise;
      if (this._closed) return Promise.resolve({ closed: true, reason: this._closedReason });
      this._closing = true;
      const self = this;
      this._closePromise = (async function () {
        const wasHost = self.isHost;
        self._clearTimers();
        if (self._pollAbort) { try { self._pollAbort.abort(); } catch (_) {} self._pollAbort = null; }
        try {
          if (wasHost) {
            await fetchJson(self._url('/rooms/' + encodeURIComponent(self.code) + '/close'), {
              method: 'POST', body: { token: HOST_TOKEN }, timeoutMs: Math.min(self._T.request, 3000), transport: 'lan',
            });
          } else {
            await fetchJson(self._url('/rooms/' + encodeURIComponent(self.code) + '/leave'), {
              method: 'POST', body: { token: self.token }, timeoutMs: Math.min(self._T.request, self._T.leaveTimeout), transport: 'lan',
            });
          }
        } catch (_) { /* 网络断开/房间已过期：仍完成本地关闭 */ }
        self._markClosed(wasHost ? 'host_closed' : 'left');
        return { closed: true, reason: self._closedReason };
      })();
      return this._closePromise;
    }
    async _abortFailedJoin(err) {
      this._joinResolve = null;
      this._joinReject = null;
      if (this._closed) return;
      this._closing = true;
      this._clearTimers();
      if (this._pollAbort) { try { this._pollAbort.abort(); } catch (_) {} this._pollAbort = null; }
      try {
        await fetchJson(this._url('/rooms/' + encodeURIComponent(this.code) + '/leave'), {
          method: 'POST', body: { token: this.token }, timeoutMs: Math.min(this._T.request, 1200), transport: 'lan',
        });
      } catch (_) {}
      this._closed = true;
      this._closedReason = (err && err.code) || 'join_failed';
      this.state = 'closed';
    }

    static async create(opts) {
      const T = makeTimeouts(opts.timeouts);
      const baseUrl = resolveLanBase(opts.baseUrl);
      const meta = buildHostMeta(opts);
      const isPublic = !(opts.public === false || opts.private === true);
      const preferred = (opts.code != null && opts.code !== '') ? normalizeCode(opts.code) : generateRoomCode();
      let lastErr = null;
      for (let attempt = 0; attempt < 4; attempt++) {
        const code = attempt === 0 ? preferred : generateRoomCode();
        let res;
        try {
          res = await fetchJson(baseUrl + '/api/rooms', {
            method: 'POST', body: { code: code, meta: meta, public: isPublic }, timeoutMs: T.request, transport: 'lan',
          });
        } catch (err) {
          lastErr = err;
          if (err && err.code === 'room_code_taken' && attempt < 3) continue;
          throw err;
        }
        const room = new LanRoom(opts, {
          transport: 'lan', role: 'host', baseUrl: baseUrl, code: res.code || code, token: HOST_TOKEN,
          name: normalizeName(opts.hostName != null ? opts.hostName : opts.name, ''),
          meta: (res.room && res.room.meta) || meta, hostId: '', T: T, joinedAt: nowMs(), clientCount: 0,
        });
        room._startHostLoops();
        room._setStatus('open', { code: room.code, mode: 'lan' });
        return room;
      }
      throw lastErr || new RoomNetError('room_code_taken', '房间码生成冲突，请重试');
    }

    static async join(opts) {
      const T = makeTimeouts(opts.timeouts);
      const baseUrl = resolveLanBase(opts.baseUrl);
      const code = normalizeCode(opts.code);
      const token = (opts.token != null && opts.token !== '') ? normalizeToken(opts.token) : generateToken();
      const rawName = opts.name != null ? opts.name : opts.playerName;
      const name = normalizeName(rawName, defaultClientName(token));
      const res = await fetchJson(baseUrl + '/api/rooms/' + encodeURIComponent(code) + '/join', {
        method: 'POST', body: { token: token, name: name }, timeoutMs: T.request, transport: 'lan',
      });
      const room = new LanRoom(opts, {
        transport: 'lan', role: 'client', baseUrl: baseUrl, code: res.code || code, token: res.token || token,
        name: res.name || name, meta: (res.room && res.room.meta) || {}, hostId: '', T: T,
        cursor: typeof res.cursor === 'number' ? res.cursor : 0, joinedAt: nowMs(),
        clientCount: (res.room && typeof res.room.clientCount === 'number') ? res.room.clientCount : 1,
      });
      const joinPromise = room._createJoinDeferred();
      room._startClientLoops();
      try {
        await raceTimeout(joinPromise, T.join, function () {
          return new RoomNetError('join_timeout', '房主未响应，请确认房主页面保持打开后重试', { transport: 'lan', mode: 'lan', code: code });
        });
        room._setStatus('open', { code: room.code, mode: 'lan' });
        return room;
      } catch (err) {
        await room._abortFailedJoin(err);
        throw err;
      }
    }
  }

  // ==========================================================================
  // 在线房间（公共 MQTT over WebSocket；默认 EMQX）
  // 主题（prefix 默认 tapeout/v01）：
  //   <prefix>/lobby/<code>             房主发布的 retained 房间公告（公开房间发现）
  //   <prefix>/room/<code>/presence     房主 retained 在线状态/心跳
  //   <prefix>/room/<code>/host         房主收件箱（客户端 → 房主）
  //   <prefix>/room/<code>/broadcast    房主广播（房主 → 所有客户端）
  //   <prefix>/room/<code>/c/<token>    指定客户端收件箱（房主 → 该客户端）
  // ==========================================================================
  class OnlineRoom extends RoomBase {
    constructor(opts, cfg) {
      super(opts, cfg);
      this.brokerUrl = cfg.brokerUrl;
      this.topicPrefix = cfg.topicPrefix;
      this.clientId = cfg.clientId;
      this._public = cfg.public !== false;
      this._mqtt = null;
      this._connected = false;
      this._reconnecting = false;
      this._endPromise = null;
      this._helloPosted = false;
      this._presenceSeen = 0;
      this._presenceWaiters = new Set();
      this._topicHost = cfg.topicPrefix + '/room/' + cfg.code + '/host';
      this._topicBroadcast = cfg.topicPrefix + '/room/' + cfg.code + '/broadcast';
      this._topicPresence = cfg.topicPrefix + '/room/' + cfg.code + '/presence';
      this._topicLobby = cfg.topicPrefix + '/lobby/' + cfg.code;
      this._topicQuery = cfg.topicPrefix + '/lobby/_query';
      this._topicInbox = (cfg.role === 'client') ? (cfg.topicPrefix + '/room/' + cfg.code + '/c/' + cfg.token) : '';
      this._queryReplies = new Map();
    }

    get topics() {
      return {
        lobby: this._topicLobby, lobbyQuery: this._topicQuery, presence: this._topicPresence, hostInbox: this._topicHost,
        broadcast: this._topicBroadcast, clientInbox: this._topicInbox || null,
      };
    }

    _frame(from, to, payload) {
      return { v: 1, id: makeId('m'), from: from, to: to, ts: nowMs(), payload: payload };
    }
    _onStopLoops() {
      this._flushPresenceWaiters(false);
    }
    _flushPresenceWaiters(ok) {
      for (const finish of Array.from(this._presenceWaiters)) { try { finish(ok); } catch (_) {} }
    }
    _waitForPresence(ms) {
      if (this._presenceSeen && (nowMs() - this._presenceSeen) <= this._T.presenceTtl) return Promise.resolve(true);
      const self = this;
      return new Promise(function (resolve) {
        let done = false;
        let timer = null;
        const finish = function (ok) {
          if (done) return;
          done = true;
          self._presenceWaiters.delete(finish);
          if (timer) clearTimeout(timer);
          resolve(ok);
        };
        self._presenceWaiters.add(finish);
        timer = setTimeout(function () { finish(false); }, Math.max(100, ms));
        unref(timer);
      });
    }
    _attachMqttListeners() {
      const client = this._mqtt;
      if (!client) return;
      const self = this;
      this._boundMessage = function (topic, payload) { self._onMqttMessage(topic, payload); };
      this._boundConnect = function () { self._onMqttReconnect(); };
      this._boundClose = function () { self._onMqttClose(); };
      this._boundError = function (err) {
        if (self._closed || self._closing) return;
        self._emitError(new RoomNetError('mqtt_error', 'MQTT 连接异常：' + (err && err.message ? err.message : err), { transport: 'online', mode: 'online', cause: err }));
      };
      client.on('message', this._boundMessage);
      client.on('connect', this._boundConnect);
      client.on('close', this._boundClose);
      client.on('error', this._boundError);
    }
    _detachAndEnd() {
      if (this._endPromise) return this._endPromise;
      const client = this._mqtt;
      this._mqtt = null;
      this._connected = false;
      if (!client) { this._endPromise = Promise.resolve(); return this._endPromise; }
      this._endPromise = endMqtt(client).then(function () { try { client.removeAllListeners(); } catch (_) {} });
      return this._endPromise;
    }
    _onMqttClose() {
      if (this._closed || this._closing) return;
      this._connected = false;
      if (!this._reconnecting) {
        this._reconnecting = true;
        this._setStatus('reconnecting', { reason: 'broker_disconnected', mode: 'online' });
      }
    }
    async _onMqttReconnect() {
      if (this._closed || this._closing) return;
      const wasReconnecting = this._reconnecting;
      this._reconnecting = false;
      this._connected = true;
      try {
        if (this.isHost) {
          await mqttSubscribe(this._mqtt, [this._topicHost, this._topicQuery], 1, Math.min(this._T.request, 5000));
          await this._publishRoomState();
        } else {
          await mqttSubscribe(this._mqtt, [this._topicInbox, this._topicBroadcast, this._topicPresence], 1, Math.min(this._T.request, 5000));
          await this._rawSendTo(HOST_TOKEN, { type: '$hello', name: this.name });
        }
      } catch (err) {
        if (!this._closed && !this._closing) this._emitError(err);
      }
      if (wasReconnecting && !this._closed && !this._closing) this._setStatus('reconnected', { mode: 'online' });
    }
    _announcePayload() {
      return {
        v: 1, t: 'announce', code: this.code, hostId: this._hostId, ts: nowMs(),
        meta: this._meta, clientCount: this._clients.length, hostName: this.hostName || '',
      };
    }
    // 公共 EMQX 是集群，retained 公告可能只在部分节点立即可见；
    // 额外订阅 lobby/_query：收到查询后立即用实时 announce 响应，保证房间列表可靠且快速。
    _replyToLobbyQuery(nonce) {
      if (!this.isHost || !this._public || this._closed || this._closing) return;
      const now = nowMs();
      // 按 nonce 分别节流：不同客户端同时发现互不吞查询；同一 nonce 的重复查询 80ms 内只回一次。
      // （此前用全局 100ms 节流，两个并发 discovery 同时发查询时可能总是同一方胜出、另一方永远收不到响应。）
      const key = (typeof nonce === 'string' && nonce) ? nonce : '__anonymous__';
      if ((now - (this._queryReplies.get(key) || 0)) < 80) return;
      this._queryReplies.set(key, now);
      if (this._queryReplies.size > 120) {
        const oldest = this._queryReplies.keys().next().value;
        this._queryReplies.delete(oldest);
      }
      const client = this._mqtt;
      if (!client || !client.connected) return;
      const payload = this._announcePayload();
      if (typeof nonce === 'string' && nonce) payload.nonce = nonce;
      mqttPublish(client, this._topicLobby, payload, { qos: 1, retain: false, timeoutMs: 2000 }).catch(function () {});
    }
    async _publishRoomState() {
      if (!this.isHost || this._closed || this._closing) return;
      const client = this._mqtt;
      if (!client || !client.connected) throw new RoomNetError('offline', '网络连接已断开，房间公告暂未更新', { transport: 'online', mode: 'online' });
      const presence = {
        v: 1, t: 'presence', code: this.code, hostId: this._hostId, ts: nowMs(),
        meta: this._meta, clientCount: this._clients.length, hostName: this.hostName || '',
      };
      await mqttPublish(client, this._topicPresence, presence, { qos: 1, retain: true, timeoutMs: this._T.publishTimeout });
      if (this._public) {
        await mqttPublish(client, this._topicLobby, this._announcePayload(), { qos: 1, retain: true, timeoutMs: this._T.publishTimeout });
      }
    }
    async _clearRetained() {
      const client = this._mqtt;
      if (!client || !client.connected) return;
      const tasks = [mqttPublish(client, this._topicPresence, '', { qos: 1, retain: true, timeoutMs: 2000 })];
      if (this._public) tasks.push(mqttPublish(client, this._topicLobby, '', { qos: 1, retain: true, timeoutMs: 2000 }));
      await Promise.allSettled(tasks);
    }
    _onClientsChanged() {
      if (!this.isHost || this._closed || this._closing || !this._mqtt || !this._mqtt.connected) return;
      const self = this;
      this._publishRoomState().catch(function (err) { if (!self._closed && !self._closing) self._emitError(err); });
    }
    _hostTick() {
      if (this._closed || this._closing) return;
      this._pruneClients();
      if (!this._mqtt || !this._mqtt.connected) return;
      const self = this;
      this._publishRoomState().catch(function (err) { if (!self._closed && !self._closing) self._emitError(err); });
    }
    _startHostLoops() {
      if (this._closed || this._closing) return;
      const self = this;
      this._addInterval(function () { self._hostTick(); }, this._T.announce);
    }
    _startClientLoops() {
      if (this._closed || this._closing) return;
      const self = this;
      this._addInterval(function () { self._checkHostTimeout(); }, 1000);
      this._addInterval(function () { self._pingOnce(); }, this._T.ping);
    }
    _onWelcome(payload, meta) {
      this._resolveJoin();
    }
    _handleRemoteClose(reason) {
      if (this._closed || this._closing) return;
      this._closing = true;
      this._markClosed(reason || 'closed');
      this._detachAndEnd();
    }
    _handlePresence(payload) {
      const ts = (typeof payload.ts === 'number') ? payload.ts : 0;
      const now = nowMs();
      if (!ts || (now - ts) > this._T.presenceTtl) return;
      if (typeof payload.code === 'string' && payload.code !== this.code) return;
      if (typeof payload.hostId === 'string' && payload.hostId) {
        if (this._hostId && payload.hostId !== this._hostId) return;
        if (!this._hostId) this._hostId = payload.hostId;
      }
      if (isPlainObject(payload.meta)) {
        try {
          const next = validateMeta(payload.meta);
          if (JSON.stringify(next) !== JSON.stringify(this._meta)) { this._meta = next; this._emit('meta', this._meta); }
        } catch (_) {}
      }
      if (typeof payload.clientCount === 'number') this._clientCount = payload.clientCount;
      this._presenceSeen = now;
      this._noteHostFrame({ from: HOST_TOKEN });
      this._flushPresenceWaiters(true);
    }
    _onMqttMessage(topic, rawPayload) {
      if (this._closed || this._closing) return;
      const text = decodeMqttPayload(rawPayload);
      if (!text) return;
      let frame;
      try { frame = JSON.parse(text); } catch (_) { return; }
      if (!isPlainObject(frame)) return;
      if (this.isHost) {
        if (topic === this._topicQuery) {
          if (isPlainObject(frame) && frame.t === 'query') this._replyToLobbyQuery(typeof frame.nonce === 'string' ? frame.nonce : '');
          return;
        }
        if (topic !== this._topicHost) return;
        if (!isPlainObject(frame.payload)) return;
        const from = (typeof frame.from === 'string') ? frame.from : '';
        if (from === HOST_TOKEN || !TOKEN_RE.test(from)) return;
        const meta = { id: (typeof frame.id === 'string') ? frame.id : '', from: from, to: HOST_TOKEN, ts: (typeof frame.ts === 'number') ? frame.ts : nowMs() };
        this._handleInbound(frame.payload, meta);
        return;
      }
      if (topic === this._topicPresence) {
        if (isPlainObject(frame) && frame.t === 'presence') this._handlePresence(frame);
        return;
      }
      if (topic !== this._topicInbox && topic !== this._topicBroadcast) return;
      if (!isPlainObject(frame.payload)) return;
      if (frame.from !== HOST_TOKEN) return; // 客户端只接受房主发出的帧
      const to = (typeof frame.to === 'string') ? frame.to : '';
      if (topic === this._topicInbox && to !== this.token) return;
      if (topic === this._topicBroadcast && to !== '*') return;
      const meta = { id: (typeof frame.id === 'string') ? frame.id : '', from: HOST_TOKEN, to: to, ts: (typeof frame.ts === 'number') ? frame.ts : nowMs() };
      this._handleInbound(frame.payload, meta);
    }
    async _rawSendTo(target, payload) {
      if (this._closed || this._closing) throw new RoomNetError('room_closed', '房间已关闭，无法发送消息', { transport: 'online', mode: 'online', reason: this._closedReason });
      const client = this._mqtt;
      if (!client || !client.connected || !this._connected) throw new RoomNetError('offline', '网络连接已断开，消息未发送，请稍后重试', { transport: 'online', mode: 'online' });
      let topic;
      if (this.isHost) {
        if (target === '*') topic = this._topicBroadcast;
        else {
          const recipient = normalizeToken(target, true);
          if (recipient === HOST_TOKEN) throw new RoomNetError('invalid_recipient', '房主发送目标不能是 host；广播请用 broadcast() 或 to="*"', { to: target });
          topic = this.topicPrefix + '/room/' + this.code + '/c/' + recipient;
        }
      } else {
        if (target !== HOST_TOKEN) throw new RoomNetError('forbidden_recipient', '客户端只能向房主发送消息', { to: String(target) });
        topic = this._topicHost;
      }
      const frame = this._frame(this.token, target, payload);
      await mqttPublish(client, topic, frame, { qos: 1, timeoutMs: this._T.publishTimeout });
      this._lastErrorCode = null;
      return { id: frame.id, ts: frame.ts, to: target };
    }
    async setMeta(meta) {
      this._assertHost();
      this._assertOpen();
      const clean = validateMeta(meta);
      this._meta = clean;
      this._emit('meta', this._meta);
      await this._rawSendTo('*', { type: '$meta', meta: this._meta });
      try { await this._publishRoomState(); } catch (err) { this._emitError(err); }
      return this._meta;
    }
    close() {
      if (this._closePromise) return this._closePromise;
      if (this._closed) return Promise.resolve({ closed: true, reason: this._closedReason });
      this._closing = true;
      const self = this;
      this._closePromise = (async function () {
        self._clearTimers();
        self._flushPresenceWaiters(false);
        if (self.isHost) {
          try {
            if (self._mqtt && self._mqtt.connected) {
              await mqttPublish(self._mqtt, self._topicBroadcast, self._frame(HOST_TOKEN, '*', { type: '$close', reason: 'host_closed' }), { qos: 1, timeoutMs: Math.min(2500, self._T.publishTimeout) });
              await self._clearRetained();
              await sleep(self._T.closeFlush);
            }
          } catch (_) {}
          await self._detachAndEnd();
          self._markClosed('host_closed');
        } else {
          try {
            if (self._mqtt && self._mqtt.connected) {
              await mqttPublish(self._mqtt, self._topicHost, self._frame(self.token, HOST_TOKEN, { type: '$bye', reason: 'left' }), { qos: 1, timeoutMs: Math.min(1500, self._T.publishTimeout) });
              await sleep(Math.min(120, self._T.closeFlush));
            }
          } catch (_) {}
          await self._detachAndEnd();
          self._markClosed('left');
        }
        return { closed: true, reason: self._closedReason };
      })();
      return this._closePromise;
    }
    async _abortFailedJoin(err) {
      this._joinResolve = null;
      this._joinReject = null;
      if (this._closed) { await this._detachAndEnd(); return; }
      this._closing = true;
      this._clearTimers();
      this._flushPresenceWaiters(false);
      try {
        if (this._mqtt && this._mqtt.connected && this._helloPosted) {
          await mqttPublish(this._mqtt, this._topicHost, this._frame(this.token, HOST_TOKEN, { type: '$bye', reason: 'join_failed' }), { qos: 1, timeoutMs: 1000 });
        }
      } catch (_) {}
      await this._detachAndEnd();
      this._closed = true;
      this._closedReason = (err && err.code) || 'join_failed';
      this.state = 'closed';
    }

    static async host(opts) {
      const T = makeTimeouts(opts.timeouts);
      const brokerUrl = normalizeBrokerUrl(opts.brokerUrl);
      const topicPrefix = normalizeTopicPrefix(opts.topicPrefix);
      const meta = buildHostMeta(opts);
      const isPublic = !(opts.public === false || opts.private === true);
      const code = (opts.code != null && opts.code !== '') ? normalizeCode(opts.code) : generateRoomCode();
      const mqttLib = await loadMqtt(opts);
      const hostId = 'h-' + randomString(10, 'abcdefghijklmnopqrstuvwxyz0123456789');
      const clientId = opts.clientId || ('to-h-' + randomString(10, 'abcdefghijklmnopqrstuvwxyz0123456789'));
      const client = await connectMqtt(mqttLib, brokerUrl, { clientId: clientId, connectTimeout: T.connect, reconnectPeriod: T.reconnect, protocolVersion: opts.protocolVersion });
      const room = new OnlineRoom(opts, {
        transport: 'online', role: 'host', code: code, token: HOST_TOKEN,
        name: normalizeName(opts.hostName != null ? opts.hostName : opts.name, ''),
        meta: meta, hostId: hostId, T: T, joinedAt: nowMs(), clientCount: 0,
        brokerUrl: brokerUrl, topicPrefix: topicPrefix, clientId: clientId, public: isPublic,
      });
      room._mqtt = client;
      room._connected = true;
      room._attachMqttListeners();
      try {
        await mqttSubscribe(client, [room._topicHost, room._topicQuery], 1, Math.min(T.request, 6000));
        await room._publishRoomState();
      } catch (err) {
        room._closing = true;
        room._closed = true;
        room.state = 'closed';
        await room._detachAndEnd();
        throw err;
      }
      room._startHostLoops();
      room._setStatus('open', { code: room.code, mode: 'online' });
      return room;
    }

    static async join(opts) {
      const T = makeTimeouts(opts.timeouts);
      const brokerUrl = normalizeBrokerUrl(opts.brokerUrl);
      const topicPrefix = normalizeTopicPrefix(opts.topicPrefix);
      const code = normalizeCode(opts.code);
      const token = (opts.token != null && opts.token !== '') ? normalizeToken(opts.token) : generateToken();
      const rawName = opts.name != null ? opts.name : opts.playerName;
      const name = normalizeName(rawName, defaultClientName(token));
      const mqttLib = await loadMqtt(opts);
      const clientId = opts.clientId || ('to-c-' + randomString(10, 'abcdefghijklmnopqrstuvwxyz0123456789'));
      const client = await connectMqtt(mqttLib, brokerUrl, { clientId: clientId, connectTimeout: T.connect, reconnectPeriod: T.reconnect, protocolVersion: opts.protocolVersion });
      const room = new OnlineRoom(opts, {
        transport: 'online', role: 'client', code: code, token: token, name: name,
        meta: {}, hostId: '', T: T, joinedAt: nowMs(), clientCount: 1,
        brokerUrl: brokerUrl, topicPrefix: topicPrefix, clientId: clientId, public: true,
      });
      room._mqtt = client;
      room._connected = true;
      room._attachMqttListeners();
      const joinPromise = room._createJoinDeferred();
      try {
        await mqttSubscribe(client, [room._topicInbox, room._topicBroadcast, room._topicPresence], 1, Math.min(T.request, 6000));
        // 立即发 hello：成功与否以房主 welcome 为准；presence 只用于快速判断“房主不在线/房间码错误”。
        // 这样即使公共 broker 集群的 retained presence 短暂不一致，只要房主在线仍能加入。
        room._helloPosted = true;
        await room._rawSendTo(HOST_TOKEN, { type: '$hello', name: name });
        const welcomeWait = joinPromise.then(function () { return 'welcome'; });
        const presenceWait = room._waitForPresence(T.presence).then(function (ok) { return ok ? 'presence' : 'timeout'; });
        const first = await Promise.race([welcomeWait, presenceWait]);
        if (first === 'timeout') {
          // 公共 EMQX 是集群：presence 偶尔会晚到或漏到；hello 已发出，welcome 可能马上到。
          // 先给 welcome 一个短暂宽限期，避免房主明明在线却误报“房主不在线/房间码错误”。
          const grace = await Promise.race([
            joinPromise.then(function () { return 'welcome'; }),
            sleep(2000).then(function () { return 'timeout'; }),
          ]);
          if (grace !== 'welcome') {
            throw new RoomNetError('host_offline', '房主不在线或房间码错误，请确认房间码与房主页面', { transport: 'online', mode: 'online', code: code });
          }
        }
        if (first === 'presence') {
          await raceTimeout(joinPromise, T.join, function () {
            return new RoomNetError('join_timeout', '房主未响应（可能页面已关闭或网络不稳），请稍后重试', { transport: 'online', mode: 'online', code: code });
          });
        }
        // 客户端加入成功后必须启动心跳 / 房主在线检测循环（与 LAN join 对齐）。
        // 否则：在线房主 25s 后会把“静默”客户端当离线移出；客户端也永远检测不到 host-offline。
        room._startClientLoops();
        room._setStatus('open', { code: room.code, mode: 'online' });
        return room;
      } catch (err) {
        await room._abortFailedJoin(err);
        throw err;
      }
    }
  }

  // ==========================================================================
  // 房间列表 / 公开 API
  // ==========================================================================
  function buildHostMeta(opts) {
    const source = (opts && opts.meta != null) ? opts.meta : {};
    if (!isPlainObject(source)) throw new RoomNetError('invalid_meta', 'meta 必须是 JSON 对象');
    const meta = Object.assign({}, source);
    const hostName = (opts && opts.hostName != null) ? opts.hostName : ((opts && opts.name != null) ? opts.name : null);
    if (hostName != null && String(hostName).trim() !== '' && meta.hostName == null) meta.hostName = normalizeName(hostName, '');
    if (opts && opts.title != null && meta.title == null) meta.title = String(opts.title);
    if (opts && opts.maxPlayers != null && meta.maxPlayers == null) meta.maxPlayers = Number(opts.maxPlayers);
    if (opts && opts.playerCount != null && meta.playerCount == null) meta.playerCount = Number(opts.playerCount);
    if (opts && opts.joinable != null && meta.joinable == null) meta.joinable = !!opts.joinable;
    // 常用默认值，便于房间列表直接展示
    if (meta.joinable == null) meta.joinable = true;
    return validateMeta(meta);
  }
  function roomListEntry(base, meta, clientCount, ts) {
    const maxPlayers = Number(meta.maxPlayers);
    let playerCount = Number(meta.playerCount);
    if (!Number.isFinite(playerCount)) playerCount = 1 + clientCount;
    return {
      code: base.code,
      mode: base.mode,
      transport: base.mode,
      meta: meta,
      title: (typeof meta.title === 'string') ? meta.title : '',
      hostName: (typeof meta.hostName === 'string') ? meta.hostName : (base.hostName || ''),
      joinable: meta.joinable !== false,
      playerCount: playerCount,
      maxPlayers: (Number.isFinite(maxPlayers) && maxPlayers > 0) ? maxPlayers : null,
      clientCount: clientCount,
      hostOnline: base.hostOnline !== false,
      hostId: base.hostId || '',
      ts: ts,
      ageMs: base.ageMs != null ? base.ageMs : 0,
    };
  }
  async function listLanRooms(opts) {
    const T = makeTimeouts(opts.timeouts);
    const baseUrl = resolveLanBase(opts.baseUrl);
    const res = await fetchJson(baseUrl + '/api/rooms', { method: 'GET', timeoutMs: T.request, transport: 'lan' });
    const now = nowMs();
    const raw = Array.isArray(res.rooms) ? res.rooms : [];
    const list = [];
    for (const item of raw) {
      if (!isPlainObject(item) || !isValidRoomCode(item.code)) continue;
      const meta = isPlainObject(item.meta) ? item.meta : {};
      const updatedAt = Number(item.updatedAt) || now;
      const clientCount = Number(item.clientCount) || 0;
      const entry = roomListEntry({
        code: item.code, mode: 'lan', hostOnline: item.hostOnline !== false, hostId: '', ageMs: Math.max(0, now - updatedAt),
      }, meta, clientCount, updatedAt);
      entry.createdAt = Number(item.createdAt) || updatedAt;
      entry.updatedAt = updatedAt;
      list.push(entry);
    }
    list.sort(function (a, b) { return b.ts - a.ts; });
    return list;
  }
  async function listOnlineRooms(opts) {
    const T = makeTimeouts(opts.timeouts);
    const brokerUrl = normalizeBrokerUrl(opts.brokerUrl);
    const topicPrefix = normalizeTopicPrefix(opts.topicPrefix);
    const discoveryMs = (Number(opts.discoveryMs) > 0) ? Number(opts.discoveryMs) : T.discovery;
    const mqttLib = await loadMqtt(opts);
    const clientId = opts.clientId || ('to-d-' + randomString(10, 'abcdefghijklmnopqrstuvwxyz0123456789'));
    const client = await connectMqtt(mqttLib, brokerUrl, { clientId: clientId, connectTimeout: T.connect, reconnectPeriod: 0, protocolVersion: opts.protocolVersion });
    const found = new Map();
    const lobbyPrefix = topicPrefix + '/lobby/';
    const nonce = randomString(10, 'abcdefghijklmnopqrstuvwxyz0123456789');
    let queryOk = false;
    const onMessage = function (topic, raw) {
      if (typeof topic !== 'string' || topic.indexOf(lobbyPrefix) !== 0) return;
      const codePart = topic.slice(lobbyPrefix.length);
      if (!CODE_RE.test(codePart)) return;
      const text = decodeMqttPayload(raw);
      if (!text) { found.delete(codePart); return; }
      let msg;
      try { msg = JSON.parse(text); } catch (_) { return; }
      if (!isPlainObject(msg) || msg.t !== 'announce' || msg.code !== codePart) return;
      if (typeof msg.ts !== 'number' || (nowMs() - msg.ts) > T.lobbyTtl) return;
      const isLiveReply = (typeof msg.nonce === 'string' && msg.nonce === nonce);
      const prev = found.get(codePart);
      if (prev && prev.live && !isLiveReply && msg.ts < prev.ts) return;
      let meta;
      try { meta = validateMeta(msg.meta); } catch (_) { return; }
      const clientCount = Number(msg.clientCount) || 0;
      const entry = roomListEntry({
        code: codePart, mode: 'online', hostOnline: true,
        hostId: (typeof msg.hostId === 'string') ? msg.hostId : '',
        hostName: (typeof msg.hostName === 'string') ? msg.hostName : '',
        ageMs: Math.max(0, nowMs() - msg.ts),
      }, meta, clientCount, msg.ts);
      entry.live = isLiveReply || (!!prev && prev.live === true);
      found.set(codePart, entry);
    };
    try {
      client.on('message', onMessage);
      await mqttSubscribe(client, [lobbyPrefix + '+'], 1, Math.min(T.request, 5000));
      // 主动查询：在线房主会立即回一条带 nonce 的实时 announce（不依赖集群 retained 一致性）。
      // 在发现窗口内发三次查询（约 0 / 1/3 / 2/3 位置）：
      //   - 容忍房主在发现进行中才完成建房/完成对 lobby/_query 的订阅；
      //   - 容忍单次查询/响应丢失；
      // 只采纳带本 nonce 的响应，避免集群陈旧 retained 误报。
      const queryBase = { v: 1, t: 'query', nonce: nonce };
      const slice = Math.max(150, Math.floor(discoveryMs / 3));
      const tail = Math.max(200, discoveryMs - slice * 2);
      for (let round = 0; round < 3; round++) {
        try {
          await mqttPublish(client, lobbyPrefix + '_query', Object.assign({ ts: nowMs() }, queryBase), { qos: 1, timeoutMs: Math.min(2000, T.publishTimeout) });
          queryOk = true;
        } catch (_) {}
        await sleep(round === 2 ? tail : slice);
      }
    } finally {
      try { client.removeListener('message', onMessage); } catch (_) {}
      await endMqtt(client);
      try { client.removeAllListeners(); } catch (_) {}
    }
    const now = nowMs();
    const list = [];
    for (const entry of found.values()) {
      if ((now - entry.ts) > T.lobbyTtl) continue;
      // 查询成功时只返回实时响应过的房主（关房/崩溃/陈旧 retained 不会误报）；
      // 仅当查询本身发布失败时，退化为展示新鲜的 retained/周期公告。
      if (queryOk && !entry.live) continue;
      delete entry.live;
      entry.ageMs = Math.max(0, now - entry.ts);
      list.push(entry);
    }
    list.sort(function (a, b) { return b.ts - a.ts; });
    return list;
  }
  function prepareOptions(input) {
    if (!isPlainObject(input)) throw new RoomNetError('invalid_options', '参数必须是对象');
    const opts = Object.assign({}, input);
    opts.transport = normalizeTransport(opts.mode != null ? opts.mode : opts.transport);
    return opts;
  }
  function prepareListOptions(input) {
    if (typeof input === 'string') return { transport: normalizeTransport(input), mode: normalizeTransport(input) };
    return prepareOptions(input || {});
  }

  /** 创建房间（房主）。opts.mode / opts.transport: 'online' | 'lan'。 */
  async function host(input) {
    const opts = prepareOptions(input);
    if (opts.transport === 'lan') return LanRoom.create(opts);
    return OnlineRoom.host(opts);
  }
  /** 加入房间。opts.mode / opts.transport: 'online' | 'lan'；opts.code 必填。 */
  async function join(input) {
    const opts = prepareOptions(input);
    if (opts.code == null || String(opts.code).trim() === '') throw new RoomNetError('invalid_code', '请输入房间码');
    if (opts.transport === 'lan') return LanRoom.join(opts);
    return OnlineRoom.join(opts);
  }
  /** 列出公开房间。参数可以是 'lan' | 'online'，也可以是选项对象 { mode, ... }。 */
  async function listOpenRooms(input) {
    const opts = prepareListOptions(input);
    if (opts.transport === 'lan') return listLanRooms(opts);
    return listOnlineRooms(opts);
  }
  function normalizeRoomCode(raw) { return normalizeCode(raw); }
  function normalizeClientToken(raw) { return normalizeToken(raw, false); }

  const RoomNet = {
    VERSION: VERSION,
    HOST_TOKEN: HOST_TOKEN,
    DEFAULT_BROKER_URL: DEFAULT_BROKER_URL,
    TOPIC_PREFIX: DEFAULT_TOPIC_PREFIX,
    ROOM_CODE_ALPHABET: CODE_ALPHABET,
    ROOM_CODE_LENGTH: CODE_LEN,
    MAX_PAYLOAD_BYTES: MAX_PAYLOAD_BYTES,
    MAX_META_BYTES: MAX_META_BYTES,
    DEFAULT_TIMEOUTS: Object.assign({}, DEFAULT_TIMEOUTS),
    RoomNetError: RoomNetError,
    host: host,
    createRoom: host,
    join: join,
    listOpenRooms: listOpenRooms,
    listRooms: listOpenRooms,
    generateRoomCode: generateRoomCode,
    generateToken: generateToken,
    normalizeCode: normalizeRoomCode,
    normalizeToken: normalizeClientToken,
    isValidRoomCode: isValidRoomCode,
    getDefaultLanBase: defaultLanBase,
    resolveLanBase: resolveLanBase,
    closeReasonText: closeReasonText,
    Room: RoomBase,
  };
  RoomNet.RoomNet = RoomNet;
  return RoomNet;
});
