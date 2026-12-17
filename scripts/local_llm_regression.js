/* LiteRT-LM + Qualcomm QNN/GenieX + streaming + compact prompt + Settings UI
   + Avatar pause/slot-cache regression suite.
   Run: node scripts/local_llm_regression.js */
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const WEB = path.join(__dirname, '..', 'web');
let failures = 0;
const bad = (msg) => { failures++; console.log('  FAIL ' + msg); };
const ok = (cond, name) => { if (cond) console.log('  PASS ' + name); else bad(name); };
const eq = (got, want, name) => {
  if (got === want) console.log('  PASS ' + name);
  else bad(name + ' (got ' + JSON.stringify(got) + ', want ' + JSON.stringify(want) + ')');
};

function makeEl(tag, id) {
  return {
    tagName: String(tag || 'div').toUpperCase(),
    id: id || '',
    className: '',
    innerHTML: '',
    textContent: '',
    value: '',
    type: '',
    open: false,
    disabled: false,
    scrollTop: 0,
    style: {},
    children: [],
    _attrs: {},
    _ls: {},
    classList: {
      _s: new Set(),
      add(...c) { c.forEach((x) => this._s.add(x)); },
      remove(...c) { c.forEach((x) => this._s.delete(x)); },
      toggle(c, on) { if (on === undefined) on = !this._s.has(c); on ? this._s.add(c) : this._s.delete(c); },
      contains(c) { return this._s.has(c); }
    },
    setAttribute(k, v) { this._attrs[k] = String(v); },
    getAttribute(k) { return k in this._attrs ? this._attrs[k] : null; },
    appendChild(ch) { this.children.push(ch); return ch; },
    addEventListener(t, f) { (this._ls[t] = this._ls[t] || []).push(f); },
    querySelectorAll(sel) {
      if (sel === 'button') return this.children.filter((c) => c.tagName === 'BUTTON');
      return [];
    },
    querySelector() { return null; }
  };
}

function makeEnv(opts) {
  opts = opts || {};
  const store = {};
  const inflight = [];
  class FakeXHR {
    constructor() { this.headers = {}; this.upload = {}; inflight.push(this); }
    open(m, u) { this.method = m; this.url = u; }
    setRequestHeader(k, v) { this.headers[k] = v; }
    send(body) { this.sent = true; this.body = body; }
    abort() { if (this.onabort) this.onabort(); }
  }
  const elements = {
    'settings-form': makeEl('div', 'settings-form'),
    'chara-form': makeEl('div', 'chara-form')
  };
  const document = {
    hidden: false,
    getElementById: (id) => elements[id] || null,
    createElement: (t) => makeEl(t, ''),
    createDocumentFragment: () => makeEl('fragment', ''),
    addEventListener() {}
  };
  const rafQueue = new Map();
  let nextRaf = 1;
  const sandbox = {
    console, Math, JSON, Date, Object, Array, String, Number, isFinite, parseInt, parseFloat,
    RegExp, Promise, Set, Map, Infinity, NaN, Error, TextDecoder,
    setTimeout, clearTimeout,
    URL: { createObjectURL: () => 'blob:stub', revokeObjectURL: () => {} },
    XMLHttpRequest: FakeXHR,
    location: { origin: 'http://127.0.0.1:8765', reload() {} },
    navigator: {},
    fetch: () => Promise.resolve({ ok: true, json: () => Promise.resolve({ hardware: { soc: 'SM8750', qnnHtpDetected: true }, servers: { geniex: true } }) }),
    document,
    requestAnimationFrame: (fn) => { const id = nextRaf++; rafQueue.set(id, fn); return id; },
    cancelAnimationFrame: (id) => { rafQueue.delete(id); },
    addEventListener() {},
    removeEventListener() {}
  };
  sandbox.window = sandbox;
  sandbox.globalThis = sandbox;
  sandbox.localStorage = {
    getItem: (k) => (k in store ? store[k] : null),
    setItem: (k, v) => { store[k] = String(v); },
    removeItem: (k) => { delete store[k]; },
    key: (i) => Object.keys(store)[i] ?? null,
    get length() { return Object.keys(store).length; }
  };
  if (opts.nativeBridge) {
    sandbox.RyzaLocalLlm = opts.nativeBridge;
  }
  vm.createContext(sandbox);
  const load = (f) => vm.runInContext(fs.readFileSync(path.join(WEB, 'js', f), 'utf8'),
                                      sandbox, { filename: f });
  for (const f of ['util.js', 'i18n.js', 'config.js', 'providers.js', 'api.js', 'settings.js', 'avatar.js']) {
    load(f);
  }
  /* Minimal App stub for Settings.buildSettings() */
  sandbox.App = {
    _llmModels: [],
    _qwenModels: [],
    _fishVoices: [],
    toast() {},
    updateHud() {},
    refreshHud() {},
    applyI18n() {},
    _relocalize() {},
    _tickTime() {},
    _syncSpeedBtn() {},
    _syncVoicePill() {},
    _syncMic() {},
    _syncBargeIn() {},
    _fetchModels() {},
    _fetchQwenModels() {},
    _fetchFishVoices() {},
    _qwenModelSuggestions: () => [],
    _fishVoiceSuggestions: () => [],
    _applyPickedModel() {},
    buildSettings: () => sandbox.Settings.buildSettings(),
    buildCharaForm: () => sandbox.Settings.buildCharaForm(),
    _field(wrap, label, val, onIn, o) {
      const el = makeEl('div'); el.className = 'field'; el._label = label; el._val = val; el._opts = o;
      wrap.appendChild(el); return el;
    },
    _select(wrap, label, val, optsList, onCh) {
      const el = makeEl('div'); el.className = 'field'; el._label = label; el._val = val; el._options = optsList;
      wrap.appendChild(el); return el;
    },
    _switch(wrap, label, val) {
      const el = makeEl('div'); el.className = 'switch-row'; el._label = label; el._val = val;
      wrap.appendChild(el); return el;
    },
    _range(wrap, label, val) {
      const el = makeEl('div'); el.className = 'field range-field'; el._label = label; el._val = val;
      wrap.appendChild(el); return el;
    },
    _title(wrap, text) {
      const el = makeEl('div'); el.className = 'section-title'; el.textContent = text;
      wrap.appendChild(el); return el;
    }
  };
  return { sandbox, inflight, store, elements, rafQueue };
}

(async () => {
  console.log('\n# 1. Provider credential isolation & Config.llmReady()');
  {
    const env = makeEnv();
    const { Config, Providers } = env.sandbox;

    Config.set('llm.provider', 'openai');
    Config.set('llm.apiKey', 'sk-secret-openai-key');
    Config.set('llm.baseUrl', 'https://api.openai.com/v1');
    Config.set('llm.model', 'gpt-4o-mini');
    eq(Config.llmReady(), true, 'openai with key is ready');

    Config.set('llm.provider', 'litertlm');
    Config.set('llm.litertModelPath', '/data/user/0/com.ryza.chat/files/models/gemma-4-E2B-it_qualcomm_sm8750.litertlm');
    Config.set('llm.litertModel', '');
    Config.set('llm.litertBackend', 'npu');
    const lcred = Providers.llmCredentials(Config.section('llm'));
    eq(lcred.id, 'litertlm', 'litertlm row resolves');
    eq(lcred.apiKey, '', 'switching to litertlm never leaks openai apiKey');
    eq(lcred.baseUrl, 'http://127.0.0.1:8080/v1', 'litertlm resolves its own default loopback URL');
    eq(lcred.model, 'gemma-4-E2B-it_qualcomm_sm8750.litertlm', 'litertlm falls back to basename of modelPath');
    eq(lcred.backend, 'npu', 'litertlm keeps npu backend');
    eq(Config.llmReady(), true, 'litertlm with modelPath/loopback is ready without API key');

    Config.set('llm.provider', 'qnn_geniex');
    Config.set('llm.qnnMode', 'genie_service');
    Config.set('llm.qnnModel', 'Qwen3-4B-Instruct-2507');
    Config.set('llm.qnnBackend', 'qnn-htp');
    const qcred = Providers.llmCredentials(Config.section('llm'));
    eq(qcred.id, 'qnn_geniex', 'qnn_geniex row resolves');
    eq(qcred.apiKey, '', 'switching to qnn_geniex never leaks openai apiKey');
    eq(qcred.baseUrl, 'http://127.0.0.1:8910/v1', 'genie_service mode switches default URL to :8910');
    eq(qcred.backend, 'qnn-htp', 'qnn_geniex keeps qnn-htp backend');
    eq(Config.llmReady(), true, 'qnn_geniex loopback is ready without API key');

    /* Ensure TTS BY_ID['openai'] was not overwritten by LLM registry */
    const ttsCred = Providers.credentials({ provider: 'openai', apiKey: 'tts-key', modelPreset: 'tts-1' });
    eq(ttsCred.id, 'openai', 'TTS openai provider intact');
    eq(ttsCred.apiKey, 'tts-key', 'TTS credentials intact');
  }

  console.log('\n# 2. Api routing, compact edge prompt, thinking suppression & key-less translate');
  {
    const env = makeEnv({
      nativeBridge: {
        isAvailable: (p) => p === 'litertlm',
        getHardwareInfo: () => JSON.stringify({ soc: 'SM8750', qnnHtpDetected: true, litertSdkPresent: true })
      }
    });
    const { Api, Config, I18n } = env.sandbox;

    /* Compact prompt size & protocol check */
    Config.set('llm.provider', 'openai');
    Config.set('llm.compactPrompt', 'auto');
    const fullPrompt = Api.buildSystemPrompt('chat', 'voice', 'stamina:100', 'ja', '', 'stage:ライザの家', '');

    Config.set('llm.provider', 'litertlm');
    Config.set('llm.litertMode', 'auto');
    Config.set('llm.litertModelPath', '/models/gemma-4-E2B-it_qualcomm_sm8750.litertlm');
    Config.set('llm.litertBackend', 'npu');
    eq(Api._useCompactPrompt(), true, 'compact prompt auto-enabled for litertlm');
    const compactPrompt = Api.buildSystemPrompt('chat', 'voice', 'stamina:100', 'ja', '', 'stage:ライザの家', '');
    ok(compactPrompt.length < fullPrompt.length, 'compact prompt is shorter than full prompt (' + compactPrompt.length + ' < ' + fullPrompt.length + ')');
    ok(/emotion:/.test(compactPrompt) && /<state>/.test(compactPrompt), 'compact prompt preserves tag line & <state> contract');

    /* Thinking suppression on local edge providers */
    const edgeBody = Api.attachThinking({ model: 'gemma-4' }, Config.section('llm'), null);
    ok(!('reasoning_effort' in edgeBody) && !('enable_thinking' in edgeBody) && !('thinking' in edgeBody),
       'thinking params suppressed on local edge provider under auto');

    /* Native Android bridge routing for LiteRT-LM */
    env.inflight.length = 0;
    const chatP = Api.chat([], 'こんにちは！', { standalone: true });
    const xhr1 = env.inflight[env.inflight.length - 1];
    eq(xhr1.url, '/_local_llm/chat/completions', 'litertlm native mode routes to /_local_llm/chat/completions');
    const sent1 = JSON.parse(xhr1.body);
    eq(sent1._local && sent1._local.provider, 'litertlm', 'native payload attaches _local.provider');
    eq(sent1._local && sent1._local.backend, 'npu', 'native payload attaches _local.backend');
    ok(!xhr1.headers.Authorization, 'no openai Authorization header sent to local bridge');
    xhr1.status = 200;
    xhr1.responseText = JSON.stringify({ choices: [{ message: { content: '[emotion:happy|attitude:agree|undress:off|stage:stage_01_001_04]\nやあ！' } }] });
    xhr1.onload();
    const reply1 = await chatP;
    eq(reply1.text, 'やあ！', 'native bridge response parsed');

    /* Key-less translate works on local providers */
    Config.set('llm.lang', 'ja');
    I18n.setLang('ja');
    env.inflight.length = 0;
    const trP = Api.translate('やあ！', 'en');
    const xhrTr = env.inflight[env.inflight.length - 1];
    ok(!!xhrTr, 'Api.translate executes even without an API key when local LLM is ready');
    xhrTr.status = 200;
    xhrTr.responseText = JSON.stringify({ choices: [{ message: { content: 'Hey there!' } }] });
    xhrTr.onload();
    eq(await trP, 'Hey there!', 'key-less local translate returns translated text');

    /* QNN / GenieX HTTP loopback routing through /_proxy */
    Config.set('llm.provider', 'qnn_geniex');
    Config.set('llm.qnnMode', 'geniex');
    Config.set('llm.qnnBaseUrl', 'http://127.0.0.1:18181/v1');
    Config.set('llm.qnnModel', 'ai-hub-models/Qwen3-4B-Instruct-2507');
    env.inflight.length = 0;
    const qP = Api.chat([], '調合しよう', { standalone: true });
    const xhrQ = env.inflight[env.inflight.length - 1];
    eq(xhrQ.url, '/_proxy?u=' + encodeURIComponent('http://127.0.0.1:18181/v1/chat/completions'),
       'qnn_geniex routes through /_proxy to loopback :18181');
    const sentQ = JSON.parse(xhrQ.body);
    ok(!('_local' in sentQ), 'HTTP loopback request does not send _local wrapper');
    xhrQ.status = 200;
    xhrQ.responseText = JSON.stringify({ choices: [{ message: { content: 'うん、やってみよう！' } }] });
    xhrQ.onload();
    const replyQ = await qP;
    eq(replyQ.text, 'うん、やってみよう！', 'qnn_geniex reply parsed');
  }

  console.log('\n# 3. SSE streaming preview (onprogress) & plain JSON fallback');
  {
    const env = makeEnv();
    const { Api, Config } = env.sandbox;
    Config.set('llm.provider', 'qnn_geniex');
    Config.set('llm.qnnMode', 'geniex');
    Config.set('llm.qnnBaseUrl', 'http://127.0.0.1:18181/v1');
    Config.set('llm.qnnModel', 'qwen3-4b');
    Config.set('llm.stream', true);

    const deltas = [];
    env.inflight.length = 0;
    const p = Api.chat([], 'おはよう', {
      standalone: true,
      onDelta: (txt) => deltas.push(txt)
    });
    const xhr = env.inflight[env.inflight.length - 1];
    const reqBody = JSON.parse(xhr.body);
    eq(reqBody.stream, true, 'stream:true sent when onDelta is supplied');

    const chunks = [
      'data: {"choices":[{"delta":{"content":"[emotion:happy|attitude:agree|undress:off|stage:stage_01_001_04]\\n"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"おはよう"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"、今日もいい天気だね！"}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"<state>{\\"exp_delta\\":5}</state>"}}]}\n\n',
      'data: [DONE]\n\n'
    ];
    xhr.status = 200;
    xhr.responseText = '';
    for (const c of chunks) {
      xhr.responseText += c;
      xhr.onprogress();
    }
    xhr.onload();
    const res = await p;
    eq(res.streamed, true, 'SSE reply marks streamed=true');
    eq(res.emotion, 'happy', 'SSE reply still parses machine emotion tag');
    eq(res.text, 'おはよう、今日もいい天気だね！', 'SSE reply strips tag line and <state>');
    eq(res.state && res.state.exp_delta, 5, 'SSE reply preserves <state> JSON');
    ok(deltas.length >= 2 && deltas.every((d) => d.indexOf('[emotion:') === -1 && d.indexOf('<state') === -1),
       'streamed preview deltas never leak tag line or <state>');

    /* Plain JSON fallback when server ignores stream:true */
    env.inflight.length = 0;
    const p2 = Api.chat([], 'テスト', { standalone: true, onDelta: () => {} });
    const xhr2 = env.inflight[env.inflight.length - 1];
    xhr2.status = 200;
    xhr2.responseText = JSON.stringify({ choices: [{ message: { content: 'フォールバック成功' } }] });
    xhr2.onload();
    const res2 = await p2;
    eq(res2.text, 'フォールバック成功', 'non-SSE JSON response falls back cleanly');
    ok(!res2.streamed, 'fallback response does not falsely claim streamed=true');
  }

  console.log('\n# 4. Settings UI renders all 3 engines + tabs + Avatar pause/slot cache');
  {
    const env = makeEnv();
    const { Config, Settings, Avatar } = env.sandbox;
    const form = env.elements['settings-form'];

    for (const prov of ['openai', 'litertlm', 'qnn_geniex']) {
      Config.set('llm.provider', prov);
      Settings.buildSettings();
      ok(form.children.length >= 2, 'Settings.buildSettings renders cleanly for ' + prov);
    }
    for (const tab of ['all', 'ai', 'voice', 'display', 'world']) {
      Settings._activeTab = tab;
      Settings.buildSettings();
      ok(form.children.length >= 2, 'Settings.buildSettings renders cleanly for tab=' + tab);
    }

    /* Avatar pause & slot cache */
    Avatar._paused = false;
    Avatar.setPaused(true);
    eq(Avatar.isPaused(), true, 'Avatar.setPaused(true) pauses loop');
    Avatar.setPaused(false);
    eq(Avatar.isPaused(), false, 'Avatar.setPaused(false) resumes loop');

    const fakeLayer = {
      skeleton: {
        slots: [
          { data: { name: 'nose_hi', blendMode: 2 }, color: { a: 1 }, getAttachment: () => null, setAttachment() {} },
          { data: { name: 'face_cheek', blendMode: 2 }, color: { a: 1 }, getAttachment: () => null, setAttachment() {} },
          { data: { name: 'hair_shadow', blendMode: 2 }, color: { a: 1 }, getAttachment: () => null, setAttachment() {} },
          { data: { name: 'body', blendMode: 0 }, color: { a: 1 }, getAttachment: () => null, setAttachment() {} }
        ]
      }
    };
    const c1 = Avatar._ensureLayerSlotCache(fakeLayer);
    const c2 = Avatar._ensureLayerSlotCache(fakeLayer);
    ok(c1 === c2, 'slot cache is reused across frames for the same skeleton');
    eq(c1.setupMul.length, 1, 'slot cache isolates setupMul');
    eq(c1.overlayMul.length, 1, 'slot cache isolates overlayMul');
    eq(c1.pmaMul.length, 1, 'slot cache isolates pmaMul');
    eq(c1.nonPma.length, 3, 'slot cache tracks nonPma slots');
  }

  console.log('\n# 5. Warmup protocol, uploadLocalModel & connectLocalEndpoint');
  {
    const env = makeEnv({
      nativeBridge: {
        isAvailable: (p) => p === 'litertlm',
        getHardwareInfo: () => JSON.stringify({ soc: 'SM8750', qnnHtpDetected: true, litertSdkPresent: true })
      }
    });
    const { Api, Config } = env.sandbox;

    /* 5a. Native warmup + deduplication + force + unload */
    Config.set('llm.provider', 'litertlm');
    Config.set('llm.litertMode', 'auto');
    Config.set('llm.litertModelPath', '/models/gemma-4-E2B-it_qualcomm_sm8750.litertlm');
    Config.set('llm.litertBackend', 'npu');
    Config.set('llm.warmupPrefill', true);
    Config.set('llm.keepAliveSec', 120);

    const seenStates = [];
    const unsub = Api.onWarmupState((s) => seenStates.push(s.status));

    env.inflight.length = 0;
    const wP = Api.warmupLlm();
    const xhrW = env.inflight[env.inflight.length - 1];
    eq(xhrW.url, '/_local_llm/warmup', 'native warmup hits /_local_llm/warmup');
    const wBody = JSON.parse(xhrW.body);
    eq(wBody.provider, 'litertlm', 'warmup payload names provider');
    eq(wBody.backend, 'npu', 'warmup payload names npu backend');
    eq(wBody.keepAliveSec, 120, 'warmup payload passes keepAliveSec');
    ok(typeof wBody.prefillPrompt === 'string' && wBody.prefillPrompt.length > 20, 'warmup prefillPrompt populated');
    xhrW.status = 200;
    xhrW.responseText = JSON.stringify({ ok: true, coldMs: 420, prefillMs: 110, totalMs: 530, prefilled: true, model: 'gemma-4-E2B-it_qualcomm_sm8750.litertlm' });
    xhrW.onload();
    const wRes = await wP;
    eq(wRes.status, 'warm', 'warmup state transitions to warm');
    eq(wRes.latencyMs, 530, 'warmup records totalMs latency');
    ok(seenStates.includes('warming') && seenStates.includes('warm'), 'onWarmupState emits warming -> warm');

    /* Deduplication: second warmup without force returns cached state without network */
    const beforeCount = env.inflight.length;
    const wCached = await Api.warmupLlm();
    eq(env.inflight.length, beforeCount, 'repeated warmup is deduplicated without network call');
    eq(wCached.status, 'warm', 'cached warmup stays warm');

    /* Unload resets warmup state to idle */
    const uP = Api.unloadLocalLlm();
    const xhrU = env.inflight[env.inflight.length - 1];
    eq(xhrU.url, '/_local_llm/unload', 'unloadLocalLlm hits /_local_llm/unload');
    xhrU.status = 200;
    xhrU.responseText = '{"ok":true}';
    xhrU.onload();
    await uP;
    eq(Api.warmupState().status, 'idle', 'unload resets warmup state to idle');
    unsub();

    /* 5b. HTTP loopback warmup prefill (GenieX :18181) */
    Config.set('llm.provider', 'qnn_geniex');
    Config.set('llm.qnnMode', 'geniex');
    Config.set('llm.qnnBaseUrl', 'http://127.0.0.1:18181/v1');
    Config.set('llm.qnnModel', 'Qwen3-4B');
    env.inflight.length = 0;
    const wHttpP = Api.warmupLlm({ force: true });
    await new Promise((r) => setTimeout(r, 0));
    const xhrH = env.inflight[env.inflight.length - 1];
    eq(xhrH.url, '/_proxy?u=' + encodeURIComponent('http://127.0.0.1:18181/v1/chat/completions'), 'HTTP warmup calls /_proxy chat/completions');
    const hBody = JSON.parse(xhrH.body);
    eq(hBody.max_tokens, 1, 'HTTP warmup uses max_tokens=1');
    eq(hBody.temperature, 0, 'HTTP warmup uses temperature=0');
    ok(hBody.messages[0].role === 'system', 'HTTP warmup prefills system prompt');
    xhrH.status = 200;
    xhrH.responseText = JSON.stringify({ choices: [{ message: { content: 'ok' } }] });
    xhrH.onload();
    const wHttpRes = await wHttpP;
    eq(wHttpRes.status, 'warm', 'HTTP warmup finishes warm');

    /* 5c. uploadLocalModel progress + response */
    const pcts = [];
    env.inflight.length = 0;
    const upP = Api.uploadLocalModel({ name: 'test-edge.litertlm', size: 1000 }, { provider: 'litertlm' }, (p) => pcts.push(p.pct));
    const xhrUp = env.inflight[env.inflight.length - 1];
    eq(xhrUp.url, '/_local_llm/upload?name=test-edge.litertlm&provider=litertlm', 'uploadLocalModel targets /_local_llm/upload');
    if (xhrUp.upload.onprogress) xhrUp.upload.onprogress({ lengthComputable: true, loaded: 500, total: 1000 });
    xhrUp.status = 200;
    xhrUp.responseText = JSON.stringify({ ok: true, id: 'test-edge.litertlm', name: 'test-edge.litertlm', path: '/tmp/test-edge.litertlm', size: 1000 });
    xhrUp.onload();
    const upRes = await upP;
    eq(pcts[0], 50, 'uploadLocalModel emits upload progress %');
    eq(upRes.path, '/tmp/test-edge.litertlm', 'uploadLocalModel returns saved path');

    /* 5d. connectLocalEndpoint discovers models, updates Config & library, triggers warmup */
    env.inflight.length = 0;
    const connP = Api.connectLocalEndpoint({ provider: 'qnn_geniex', baseUrl: 'http://127.0.0.1:18181/v1', backend: 'qnn-htp', warmup: true });
    const xhrM = env.inflight[env.inflight.length - 1];
    eq(xhrM.url, '/_proxy?u=' + encodeURIComponent('http://127.0.0.1:18181/v1/models'), 'connectLocalEndpoint probes /models');
    xhrM.status = 200;
    xhrM.responseText = JSON.stringify({ data: [{ id: 'Qwen3-4B-GenieX', context_length: 8192 }] });
    xhrM.onload();
    await new Promise((r) => setTimeout(r, 0));
    const xhrCW = env.inflight[env.inflight.length - 1];
    eq(xhrCW.url, '/_proxy?u=' + encodeURIComponent('http://127.0.0.1:18181/v1/chat/completions'), 'connectLocalEndpoint triggers warmup');
    xhrCW.status = 200;
    xhrCW.responseText = JSON.stringify({ choices: [{ message: { content: 'ready' } }] });
    xhrCW.onload();
    const connRes = await connP;
    eq(connRes.model, 'Qwen3-4B-GenieX', 'connectLocalEndpoint selects discovered model');
    eq(Config.section('llm').qnnModel, 'Qwen3-4B-GenieX', 'connectLocalEndpoint persists selected model');
    ok((Config.section('llm').localModels || []).some((m) => m.id === 'Qwen3-4B-GenieX'), 'connectLocalEndpoint saves entry to localModels');
  }

  /* ── 6. Native SSE streaming, metrics, stopGeneration, syncNativePrefs & validateQnnBundle ── */
  console.log('\n# 6. Native SSE streaming, telemetry, stopGeneration, native prefs & bundle validation');
  {
    let pushedPrefs = null;
    const env = makeEnv({
      nativeBridge: {
        isAvailable: (p) => p === 'litertlm',
        getHardwareInfo: () => JSON.stringify({ soc: 'SM8750', qnnHtpDetected: true, litertSdkPresent: true }),
        setPrefs: (s) => { pushedPrefs = JSON.parse(s); }
      }
    });
    const { Api, Config, Settings } = env.sandbox;
    const defLlm = Config.section('llm');
    eq(defLlm.localImportMode, 'auto', 'DEFAULTS.llm.localImportMode=auto');
    eq(defLlm.nativeStream, true, 'DEFAULTS.llm.nativeStream=true');
    eq(defLlm.allowStop, true, 'DEFAULTS.llm.allowStop=true');
    eq(defLlm.autoUnloadLowMem, true, 'DEFAULTS.llm.autoUnloadLowMem=true');
    eq(defLlm.autoBackendFallback, true, 'DEFAULTS.llm.autoBackendFallback=true');
    eq(defLlm.validateQnnBundle, true, 'DEFAULTS.llm.validateQnnBundle=true');

    Config.set('llm.provider', 'litertlm');
    Config.set('llm.litertMode', 'native');
    Config.set('llm.litertModelPath', '/storage/emulated/0/Download/gemma-4-E2B-it_qualcomm_sm8750.litertlm');
    Config.set('llm.litertBackend', 'npu');
    Config.set('llm.localImportMode', 'reference');
    Config.set('llm.autoBackendFallback', true);
    ok(Api.syncNativePrefs(), 'syncNativePrefs returns true when bridge present');
    eq(pushedPrefs && pushedPrefs.importMode, 'reference', 'syncNativePrefs forwards importMode');
    eq(pushedPrefs && pushedPrefs.autoBackendFallback, true, 'syncNativePrefs forwards autoBackendFallback');

    /* 6a. Native SSE stream + metrics + fallback notice */
    const deltas = [];
    const seenMetrics = [];
    const unsubM = Api.onMetrics((m) => seenMetrics.push(m));
    env.inflight.length = 0;
    const pSse = Api.chat([], 'Hi Ryza', { onDelta: (txt) => deltas.push(txt) });
    const xhrN = env.inflight[env.inflight.length - 1];
    eq(xhrN.url, '/_local_llm/chat/completions', 'native stream calls /_local_llm/chat/completions');
    const nBody = JSON.parse(xhrN.body);
    eq(nBody.stream, true, 'native stream sets stream=true');
    eq(nBody._local.stream, true, 'native stream sets _local.stream=true');
    eq(nBody._local.autoFallback, true, 'native stream passes autoFallback');
    xhrN.status = 200;
    xhrN.responseText =
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '[emotion:happy|attitude:agree|undress:off|stage:home]やあ！' } }] }) + '\n\n' +
      'data: ' + JSON.stringify({ choices: [{ delta: { content: '元気？' } }], _meta: { backend: 'gpu', fallbackFrom: 'npu' } }) + '\n\n' +
      'data: [DONE]\n\n';
    xhrN.onprogress();
    xhrN.onload();
    const resN = await pSse;
    ok(resN.streamed, 'native SSE sets reply.streamed');
    ok(deltas.length > 0 && deltas[deltas.length - 1].includes('元気？'), 'native SSE emitted preview deltas');
    ok(resN.metrics && resN.metrics.tokPerSec > 0, 'reply.metrics reports tok/s');
    eq(resN.metrics.backend, 'gpu', 'reply.metrics captures actual backend');
    eq(resN.metrics.fallbackFrom, 'npu', 'reply.metrics captures fallbackFrom');
    eq(Api.lastMetrics().fallbackFrom, 'npu', 'Api.lastMetrics exposes last telemetry');
    eq(seenMetrics.length, 1, 'onMetrics fires once per completed reply');
    unsubM();

    /* 6b. nativeStream=false disables SSE over native bridge */
    Config.set('llm.nativeStream', false);
    env.inflight.length = 0;
    const pBuf = Api.chat([], 'Hi again', { onDelta: () => {} });
    const xhrBuf = env.inflight[env.inflight.length - 1];
    const bufBody = JSON.parse(xhrBuf.body);
    ok(!bufBody.stream && bufBody._local.stream === false, 'nativeStream=false disables streaming over native bridge');
    xhrBuf.status = 200;
    xhrBuf.responseText = JSON.stringify({ choices: [{ message: { content: 'buffered' } }] });
    xhrBuf.onload();
    const resBuf = await pBuf;
    eq(resBuf.text, 'buffered', 'buffered native reply works cleanly');

    /* 6c. stopGeneration aborts inflight XHR + notifies /_local_llm/cancel */
    Config.set('llm.nativeStream', true);
    env.inflight.length = 0;
    const pStop = Api.chat([], 'Stop me', { onDelta: () => {} });
    const xhrStop = env.inflight[0];
    let abortedErr = null;
    pStop.catch((e) => { abortedErr = e; });
    Api.stopGeneration();
    await new Promise((r) => setTimeout(r, 0));
    ok(abortedErr && abortedErr.stale === true, 'stopGeneration aborts active chat with stale error');
    const xhrCancel = env.inflight.find((x) => x.url === '/_local_llm/cancel');
    ok(!!xhrCancel, 'stopGeneration sends POST /_local_llm/cancel to native bridge');
    if (xhrCancel) { xhrCancel.status = 200; xhrCancel.responseText = '{"ok":true}'; xhrCancel.onload(); }

    /* 6d. validateQnnBundle calls /_local_llm/validate */
    env.inflight.length = 0;
    const valP = Api.validateQnnBundle('/storage/emulated/0/Download/qnn-bundle');
    const xhrVal = env.inflight[env.inflight.length - 1];
    eq(xhrVal.url, '/_local_llm/validate', 'validateQnnBundle calls /_local_llm/validate');
    xhrVal.status = 200;
    xhrVal.responseText = JSON.stringify({ ok: true, valid: true, contextCount: 2, detail: 'Ready (2 context file(s))' });
    xhrVal.onload();
    const valRes = await valP;
    eq(valRes.valid, true, 'validateQnnBundle parses valid result');

    /* 6e. Settings preserves _openSubs + scrollTop across rebuilds */
    const formEl = env.elements['settings-form'];
    Settings._openSubs = { localMgr: true, llmAdv: true };
    formEl.scrollTop = 240;
    Settings.buildSettings();
    eq(formEl.scrollTop, 240, 'Settings.buildSettings preserves scrollTop');
    eq(Settings._openSubs.llmAdv, true, 'Settings preserves _openSubs state');

    /* 6f. connectLocalEndpoint routes LiteRT-LM modelPath directly to native warmup (skips :8080/models) */
    env.inflight.length = 0;
    const natConnP = Api.connectLocalEndpoint({
      provider: 'litertlm',
      modelPath: '/storage/emulated/0/Download/gemma-4-E2B-it_qualcomm_sm8750.litertlm',
      mode: 'auto',
      backend: 'npu',
      warmup: true
    });
    const xhrNatW = env.inflight[env.inflight.length - 1];
    eq(xhrNatW.url, '/_local_llm/warmup', 'native connectLocalEndpoint goes directly to /_local_llm/warmup');
    xhrNatW.status = 200;
    xhrNatW.responseText = JSON.stringify({ ok: true, backend: 'npu', totalMs: 42, model: 'gemma-4-E2B-it_qualcomm_sm8750.litertlm', prefilled: true });
    xhrNatW.onload();
    const natConnRes = await natConnP;
    eq(natConnRes.ok, true, 'native connectLocalEndpoint resolves ok');
    eq(natConnRes.model, 'gemma-4-E2B-it_qualcomm_sm8750.litertlm', 'native connectLocalEndpoint selects filename');

    /* 6g. Non-NPU APK diagnostic hint when native runtime is absent */
    const envNoSdk = makeEnv({
      nativeBridge: {
        isAvailable: () => false,
        getHardwareInfo: () => JSON.stringify({ soc: 'SM8750', litertSdkPresent: false })
      }
    });
    let noSdkMsg = '';
    try {
      await envNoSdk.sandbox.Api.connectLocalEndpoint({
        provider: 'litertlm',
        modelPath: '/storage/emulated/0/Download/gemma-4-E2B-it_qualcomm_sm8750.litertlm',
        mode: 'native'
      });
    } catch (e) {
      noSdkMsg = e.message;
    }
    ok(/LiteRT-LM NPU runtime/i.test(noSdkMsg), 'missing native SDK surfaces actionable NPU APK hint');
  }

  console.log('\n# 7. Non-Japanese reply prompts & serverless/local TTS providers');
  {
    const env = makeEnv();
    const { Api, Config, Providers, I18n } = env.sandbox;

    Config.set('llm.provider', 'litertlm');
    Config.set('llm.compactPrompt', 'auto');
    Config.set('llm.lang', 'en');
    I18n.setLang('en');

    const enSys = Api.buildSystemPrompt('chat', 'voice', '', 'en', '', 'stage:Kurken Island', '');
    ok(/Output Language \(STRICT\)/.test(enSys) && /ONLY in English/.test(enSys),
       'English prompt switches instructions to English');
    ok(!/あなたは『ライザ』/.test(enSys) && !/セリフ/.test(enSys),
       'English prompt does not inject Japanese persona or Japanese セリフ cue');

    const enCue = Api.withTurnCue('Hey Ryza!', 'en');
    ok(/reply ONLY in English/.test(enCue) && !/セリフ/.test(enCue),
       'withTurnCue uses English directive when outLang=en');
    const jaCueDefault = Api.withTurnCue('脱いで');
    ok(/セリフ/.test(jaCueDefault), 'withTurnCue preserves Japanese cue when outLang omitted');

    /* Serverless Sherpa-ONNX credentials & routing */
    Config.set('tts.provider', 'sherpa_onnx');
    Config.set('tts.sherpaModelDir', '/storage/emulated/0/Download/zipvoice-int8');
    Config.set('tts.sherpaArch', 'zipvoice');
    Config.set('tts.sherpaRefText', 'Hello there');
    const sc = Providers.credentials(Config.section('tts'));
    eq(sc.id, 'sherpa_onnx', 'sherpa_onnx provider resolves');
    eq(sc.arch, 'zipvoice', 'sherpa_onnx resolves arch');
    eq(sc.capabilities.local, true, 'sherpa_onnx is marked local');
    eq(sc.capabilities.clone, true, 'sherpa_onnx supports voice cloning');

    const ttsCalls = [];
    const stubTtsFetch = (url, opts) => {
      ttsCalls.push({ url: String(url), opts });
      return Promise.resolve({ ok: true, blob: () => Promise.resolve({ size: 44, type: 'audio/wav' }) });
    };
    const sherpaUrl = await Providers.speakLocal(sc, { text: 'Alchemy time!', lang: 'en', fetch: stubTtsFetch });
    ok(ttsCalls.length === 1 && ttsCalls[0].url === '/_local_tts/speak', 'sherpa_onnx posts to /_local_tts/speak');
    const sPayload = JSON.parse(ttsCalls[0].opts.body);
    eq(sPayload.provider, 'sherpa_onnx', 'sherpa_onnx payload sets provider');
    eq(sPayload.arch, 'zipvoice', 'sherpa_onnx payload includes arch');
    eq(sPayload.refText, 'Hello there', 'sherpa_onnx payload includes refText');
    ok(typeof sherpaUrl === 'string' && sherpaUrl.length > 0, 'sherpa_onnx returns audio blob URL');

    /* Built-in Android TTS routing */
    Config.set('tts.provider', 'android_tts');
    Config.set('tts.androidTtsPitch', 1.1);
    const ac = Providers.credentials(Config.section('tts'));
    eq(ac.id, 'android_tts', 'android_tts provider resolves');
    ttsCalls.length = 0;
    await Providers.speakLocal(ac, { text: 'Ready!', lang: 'en', fetch: stubTtsFetch });
    eq(ttsCalls[0].url, '/_local_tts/speak', 'android_tts posts to /_local_tts/speak');
    eq(JSON.parse(ttsCalls[0].opts.body).provider, 'android_tts', 'android_tts payload sets provider');

    /* Local Voice-Clone HTTP direct fallback */
    Config.set('tts.provider', 'local_clone');
    Config.set('tts.localCloneBaseUrl', 'http://127.0.0.1:8880/v1');
    Config.set('tts.localCloneModel', 'kokoro');
    Config.set('tts.localCloneVoice', 'af_bella');
    const lc = Providers.credentials(Config.section('tts'));
    ttsCalls.length = 0;
    await Providers.speakLocal(lc, { text: 'Testing clone server', lang: 'en', fetch: stubTtsFetch, onLoopbackOrigin: false });
    eq(ttsCalls[0].url, 'http://127.0.0.1:8880/v1/audio/speech', 'local_clone direct fallback posts to /audio/speech');
  }

  console.log(failures ? '\nLOCAL_LLM: ' + failures + ' FAILURES' : '\nLOCAL_LLM: ALL PASS');
  process.exit(failures ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
