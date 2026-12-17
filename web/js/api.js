/* LLM + TTS transport. Both are OpenAI-compatible chat/completions.
   Nothing here touches the original backend — that channel is gone by design. */
(function (global) {
  'use strict';

  /* The emotion/attitude vocabulary lives in core (util.js) because this module
     (io) and avatar.js (render) must agree on it and neither may import the
     other. Resolved once at load — util.js is loaded first in every host and in
     the regressions that exercise tag parsing; an empty list would fail those
     assertions loudly rather than silently drop tags. */
  var VOCAB = global.Util || {};
  var EMOTIONS = VOCAB.EMOTIONS || [];
  var ATTITUDES = VOCAB.ATTITUDES || [];

  /* Shipped DEFAULTS placeholders — never send these upstream (the server
     answers with a bare "unsupported model tts-model"); speak() rejects
     with NO_MODEL so the app can show a translated hint instead. */
  var PLACEHOLDER_MODELS = {
    'tts-model': 1, 'voice-clone-model': 1,
    'your-clone-model': 1, 'your-preset-model': 1
  };

  /* Genuine in-game phrasing recovered from the AOT snapshot — this anchors
     the speaking style far better than any paraphrase. */
  var STYLE_SAMPLES = [
    'あたしとお喋りでもしてリフレッシュしよっ',
    '今日は眠くなるまであなたとお喋りしたいなー',
    'あたしにも何が起こるか分からない',
    'どんな困難も乗り越えられるはずだから'
  ];

  /* Text-generation mode prompts (system prompt section). */
  var MODES = {
    chat: '自由な雑談。相手の話を聞いて、自然に会話を続ける。',
    story: '短い物語を一緒に進める。情景描写を少し入れつつ、会話を前に進める。',
    immersive: 'いま二人が一緒にいる状況を、五感を交えてゆっくり描く没入型の語り。',
    asmr: '静かで近い距離感。ゆっくり、やさしく、耳元で囁くような短い言葉。',
    text: 'テキストでのやり取り。簡潔にはっきりと。'
  };
  var MODES_EN = {
    chat: 'Casual everyday conversation. Listen closely and respond naturally.',
    story: 'Co-op short story with light scene descriptions while moving the scene forward.',
    immersive: 'Immersive first-person scene rich in sensory detail, unhurried and present.',
    asmr: 'Close, gentle whisper near the ear. Soft, slow, short phrases.',
    text: 'Text chat style: clear, concise, expressive.'
  };
  var DEFAULT_CHARA_EN = {
    '明るく前向き、少しおっちょこちょいな錬金術士': 'Cheerful, optimistic, slightly clumsy young alchemist',
    '調合、冒険、甘いもの': 'Alchemy synthesis, adventure, sweets',
    'じっとしていること': 'Sitting still with nothing to do',
    'クーケン島の自分の家で、君と一緒に過ごしている': 'Relaxing at her home on Kurken Island together with you',
    '君': 'you'
  };

  /* Voice direction per mode — SEPARATE from MODES on purpose: the LLM
     writes the line, but the TTS engine never sees that prompt, so without
     its own per-mode instruction every mode (ASMR especially) comes back
     sounding identically bright and normal. The user-editable base hint
     (tts.styleHint) says WHO the voice is; these say HOW it delivers the
     current mode. Overridable per mode via tts.modeHints[mode] (settings
     import/export JSON). Applied to:
       - openai/MiMo path: the style message before the assistant line
       - qwen path: input.instructions, but ONLY on qwen3-tts-instruct-*
         (plain flash / cloned-vc models don't take instructions). */
  var MODE_TTS = {
    chat: '',  /* base hint alone: bright everyday conversation */
    story: '物語を聞かせる語り手のように、落ち着いて温かく、行間で少し間を取って。',
    immersive: '今すぐそばで語りかけるように、優しくゆっくり、余韻を残す読み方で。',
    asmr: 'ASMRとして耳元でささやくように。ごく低速で、小さく、息混じりの柔らかなささやき声。文の区切りで長めに間を取る。',
    text: ''
  };

  /* Per-mode playback shaping for shells whose endpoint ignores voice
     direction (or as an extra layer): ASMR slows and softens the audio. */
  var MODE_PLAY_FX = {
    asmr: { rate: 0.93, gain: 0.82 },
    immersive: { rate: 0.97, gain: 0.95 }
  };

  function ttsStyleFor(mode, tts) {
    var base = String(tts.styleHint || '').trim();
    var over = (tts.modeHints && tts.modeHints[mode] != null)
      ? String(tts.modeHints[mode]).trim()
      : (MODE_TTS[mode] || '');
    return [base, over].filter(Boolean).join(' ');
  }

  /* True for shipped placeholders — never send upstream, never a real model. */
  function isPlaceholderModel(m) {
    return !m || !!PLACEHOLDER_MODELS[m];
  }

  function resolveLlm(llm) {
    llm = llm || {};
    if (typeof window !== 'undefined' && window.Providers &&
        typeof Providers.llmCredentials === 'function') {
      return Providers.llmCredentials(llm);
    }
    var prov = llm.provider || 'openai';
    if (prov === 'litertlm') {
      var lp = String(llm.litertModelPath || '').trim();
      var lbase = lp ? lp.replace(/\\/g, '/').split('/').pop() : '';
      return {
        id: 'litertlm',
        capabilities: { local: true, streaming: true, thinking: false, onDevice: true },
        mode: llm.litertMode || 'auto',
        baseUrl: llm.litertBaseUrl || 'http://127.0.0.1:8080/v1',
        apiKey: '',
        model: String(llm.litertModel || lbase || '').trim(),
        modelPath: lp,
        bundlePath: '',
        backend: llm.litertBackend || 'npu',
        soc: '',
        defaultContext: 4096
      };
    }
    if (prov === 'qnn_geniex') {
      var qmode = llm.qnnMode || 'auto';
      var qurl = llm.qnnBaseUrl || 'http://127.0.0.1:18181/v1';
      if (qmode === 'genie_service' && (!llm.qnnBaseUrl || llm.qnnBaseUrl === 'http://127.0.0.1:18181/v1')) {
        qurl = 'http://127.0.0.1:8910/v1';
      }
      var qp = String(llm.qnnBundlePath || '').trim();
      var qbase = qp ? qp.replace(/\\/g, '/').split('/').pop() : '';
      return {
        id: 'qnn_geniex',
        capabilities: { local: true, streaming: true, thinking: false, onDevice: true },
        mode: qmode,
        baseUrl: qurl,
        apiKey: '',
        model: String(llm.qnnModel || qbase || '').trim(),
        modelPath: '',
        bundlePath: qp,
        backend: llm.qnnBackend || 'qnn-htp',
        soc: llm.qnnSoc || 'auto',
        defaultContext: 4096
      };
    }
    return {
      id: 'openai',
      capabilities: { local: false, streaming: true, thinking: true, onDevice: false },
      mode: '',
      baseUrl: llm.baseUrl || '',
      apiKey: llm.apiKey || '',
      model: llm.model || '',
      modelPath: '',
      bundlePath: '',
      backend: '',
      soc: '',
      defaultContext: 0
    };
  }

  function useNativeBridge(cred) {
    if (!cred || !cred.capabilities || !cred.capabilities.onDevice) return false;
    if (cred.mode === 'http' || cred.mode === 'geniex' || cred.mode === 'genie_service') return false;
    return typeof window !== 'undefined' && !!(window.RyzaLocalLlm &&
      typeof window.RyzaLocalLlm.isAvailable === 'function' &&
      window.RyzaLocalLlm.isAvailable(cred.id));
  }

  function nativeSdkMissingHint(cred) {
    try {
      if (typeof window === 'undefined' || !window.RyzaLocalLlm) return '';
      if (!cred || cred.id !== 'litertlm') return '';
      if (typeof window.RyzaLocalLlm.getHardwareInfo === 'function') {
        var hw = JSON.parse(window.RyzaLocalLlm.getHardwareInfo());
        if (hw && hw.litertSdkPresent === false) {
          return ' (This APK was built without the LiteRT-LM NPU runtime — install the NPU APK build or run a local HTTP server on 127.0.0.1:8080)';
        }
      }
    } catch (e) {}
    return '';
  }

  function llmEndpoint(cred, path) {
    if (useNativeBridge(cred)) return '/_local_llm' + path;
    return localProxy(upstreamUrl(cred.baseUrl, path));
  }

  function useCompactPrompt(llm) {
    llm = llm || (typeof Config !== 'undefined' && Config.section ? Config.section('llm') : {}) || {};
    var pref = llm.compactPrompt || 'auto';
    if (pref === 'on') return true;
    if (pref === 'off') return false;
    var cred = resolveLlm(llm);
    return !!(cred && cred.capabilities && cred.capabilities.onDevice);
  }

  function trCharaField(val) {
    var s = String(val || '').trim();
    return DEFAULT_CHARA_EN[s] || s;
  }

  function persona(compact, outLang) {
    var c = Config.section('chara'), p = Config.section('profile');
    var lines = [];
    var nonJa = !!(outLang && outLang !== 'ja');
    /* A non-empty override replaces the built-in Ryza character block only.
       Everything after this (chara/profile fields, extra notes) is still
       appended, and the protocol/language/scene rules live in staticPrompt +
       dynamicPrompt — so a custom persona can restyle who she is without
       reaching the tag line or <state> the avatar and RPG depend on. */
    var override = (c.systemPromptOverride || '').trim();
    if (nonJa) {
      var callMe = trCharaField(c.callMe || '君');
      if (override) {
        lines.push(override);
      } else if (compact) {
        lines.push('You are Ryza (Reisalin Stout), a cheerful, optimistic young alchemist. Refer to yourself as "I" and call the user "' + callMe + '".');
      } else {
        lines.push('You are Ryza (Reisalin Stout), a bright and energetic young alchemist.');
        lines.push('');
        lines.push('## Character');
        lines.push('- Speak naturally in first person ("I"), addressing the user as "' + callMe + '".');
        lines.push('- Cheerful, optimistic, warm-hearted, and a little impulsive/clumsy.');
        lines.push('- Loves alchemy synthesis and adventure, and never ignores someone in trouble.');
      }
      if (c.personality) lines.push('- Personality: ' + trCharaField(c.personality));
      if (c.likes) lines.push('- Likes: ' + trCharaField(c.likes));
      if (c.dislikes) lines.push('- Dislikes: ' + trCharaField(c.dislikes));
      if (c.situation) lines.push('- Current situation: ' + trCharaField(c.situation));

      var profEn = [];
      if (p.appearance) profEn.push('Appearance: ' + p.appearance);
      if (p.background) profEn.push('Background: ' + p.background);
      if (p.hobby) profEn.push('Hobby: ' + p.hobby);
      if (p.interest) profEn.push('Interests: ' + p.interest);
      if (p.futureGoals) profEn.push('Goals: ' + p.futureGoals);
      if (p.personality) profEn.push('Personality: ' + p.personality);
      if (profEn.length) {
        lines.push('');
        lines.push('## About the User');
        profEn.forEach(function (s) { lines.push('- ' + s); });
      }
      if (c.extra) {
        lines.push('');
        lines.push('## Extra Notes');
        lines.push(c.extra);
      }
      return lines.join('\n');
    }

    if (override) {
      lines.push(override);
    } else if (compact) {
      lines.push('あなたは『ライザ』（ライザリン・シュタウト）。一人称「あたし」、相手「' + (c.callMe || '君') + '」。明るく前向きな錬金術士。');
    } else {
      lines.push('あなたは『ライザ』（ライザリン・シュタウト）です。');
      lines.push('');
      lines.push('## キャラクター');
      lines.push('- 一人称は「あたし」。相手は「' + (c.callMe || '君') + '」と呼ぶ。');
      lines.push('- 明るく前向きで、少しおっちょこちょいな錬金術士。');
      lines.push('- 好奇心旺盛で調合と冒険が好き。困っている人を放っておけない。');
    }
    if (c.personality) lines.push('- 性格：' + c.personality);
    if (c.likes) lines.push('- 好きなもの：' + c.likes);
    if (c.dislikes) lines.push('- 苦手なもの：' + c.dislikes);
    if (c.situation) lines.push('- 今の状況：' + c.situation);
    if (!compact) {
      lines.push('- 参考になる実際の言い回し：');
      STYLE_SAMPLES.forEach(function (s) { lines.push('  - ' + s); });
    }

    var prof = [];
    if (p.appearance) prof.push('見た目：' + p.appearance);
    if (p.background) prof.push('経歴：' + p.background);
    if (p.hobby) prof.push('趣味：' + p.hobby);
    if (p.interest) prof.push('関心事：' + p.interest);
    if (p.futureGoals) prof.push('今後の目標：' + p.futureGoals);
    if (p.personality) prof.push('性格：' + p.personality);
    if (prof.length) {
      lines.push('');
      lines.push('## 相手（ユーザー）について');
      prof.forEach(function (s) { lines.push('- ' + s); });
    }
    if (c.extra) {
      lines.push('');
      lines.push('## 追加設定');
      lines.push(c.extra);
    }
    return lines.join('\n');
  }

  function langName(lg) {
    return (window.I18n && I18n.LANG_NAMES && I18n.LANG_NAMES[lg]) || lg;
  }

  /* Mirrors World.llmDrivesClock — api.js must not require World to be loaded
     (nsfw_intent_regression loads api.js alone). Default / missing = real. */
  function llmDrivesClock() {
    try {
      if (window.World && typeof World.llmDrivesClock === 'function') {
        return World.llmDrivesClock();
      }
      return !!(window.Config && Config.section('app').timeMode === 'flow');
    } catch (e) { return false; }
  }

  /* What is on screen now, injected by the host (app.js reads Avatar's public
     getters). This used to read `window.Avatar._emotion` directly: a private
     field of the render layer, reached through a qualified global with no
     trailing dot — invisible to the boundary guard, and an io->render edge the
     architecture forbids. Absent reader = the defaults below, so api.js still
     loads alone (nsfw_intent_regression does exactly that). */
  var _screenState = null;   /* fn() -> { emotion, attitude } */

  /* First-line machine prefix filled with what's already on screen, so a
     copy-paste with no edits is a valid no-op. Screen fields live here;
     bags / exp / money / quest / memory stay in trailing <state>. */
  function screenTagLine() {
    var emotion = 'happy';
    var attitude = 'agree';
    var undress = 'off';
    var stage = 'stage_01_001_04';
    var tod = 'aft';
    try {
      var scr = _screenState && _screenState();
      if (scr) {
        if (scr.emotion && EMOTIONS.indexOf(scr.emotion) !== -1) emotion = scr.emotion;
        if (scr.attitude && ATTITUDES.indexOf(scr.attitude) !== -1) attitude = scr.attitude;
      }
    } catch (e) {}
    try {
      if (window.Nsfw && Nsfw.active()) undress = 'on';
    } catch (e) {}
    try {
      var st = window.Config && Config.section('state');
      if (st) {
        if (st.stage) stage = String(st.stage);
        if (st.tod === 'mor' || st.tod === 'aft' || st.tod === 'eve' || st.tod === 'ngt') {
          tod = st.tod;
        }
      }
    } catch (e) {}
    var parts = [
      'emotion:' + emotion,
      'attitude:' + attitude,
      'undress:' + undress,
      'stage:' + stage
    ];
    if (llmDrivesClock()) parts.push('tod:' + tod);
    return '[' + parts.join('|') + ']';
  }

  /* Static prefix (persona + protocol). Must not include per-turn facts so
     OpenAI/Claude/vLLM prefix-cache can reuse it across turns. */
  function staticPrompt(mode, style, outLang, hasRpg) {
    var compact = useCompactPrompt();
    var nonJa = !!(outLang && outLang !== 'ja');
    var L = [persona(compact, outLang)];
    L.push('');
    if (nonJa) {
      var targetLabel = langName(outLang);
      L.push('## Output Language (STRICT)');
      L.push('CRITICAL RULE: Write ALL spoken dialogue ONLY in ' + targetLabel + '. Do NOT write Japanese sentences or romaji.');
      L.push('Keep Ryza\'s cheerful, energetic tone in natural ' + targetLabel + '. Keep the bracket status line and <state> JSON keys in English.');
      L.push('');
      L.push('## Conversation Mode');
      L.push(MODES_EN[mode] || MODES_EN.chat);
      if (style === 'text') {
        L.push(compact ? 'Text chat mode; keep a natural length.' : 'Text-only reply; feel free to be expressive.');
      } else {
        L.push('Spoken aloud by TTS: keep it concise and conversational.');
      }
      if (mode === 'asmr') L.push('Keep sentences short, soft, and whispered slowly.');
      L.push('');
      L.push('## Output Format (STRICT)');
      L.push('Start every reply with the status bracket tag on line 1 (only update fields that changed), then your spoken line below it.');
      L.push('emotion: ' + EMOTIONS.join(' '));
      L.push('attitude: ' + ATTITUDES.join(' '));
      L.push(compact
        ? 'undress: on/off. stage: destination id or sleep.'
        : 'undress: on/off (must match dialogue; never switch unless agreed). stage: location id from the scene list, or sleep to rest.');
      if (llmDrivesClock()) {
        L.push('tod: mor|aft|eve|ngt or +N hours to advance time.');
      }
      if (hasRpg) {
        if (compact) {
          L.push('Only when inventory/money/exp/quest changes, append: <state>{"stamina_delta":-2,"exp_delta":10,"money_delta":50,"inventory_added":[{"id":"emeralia","count":1}],"quest":{"step_add":1}}</state>');
        } else {
          L.push('Only when bags/money/exp/quest/memory change, append trailing <state>:');
          L.push('<state>{"stamina_delta":-2,"exp_delta":10,"money_delta":50,"inventory_added":[{"id":"emeralia","count":1}],"quest":{"step_add":1}}</state>');
          L.push('keys: stamina_delta exp_delta money_delta inventory_added|removed ryza_inventory_* memory_add quest{step_add,complete}. Use stage: sleep to rest.');
        }
      }
      return L.join('\n');
    }

    L.push('## 出力言語（厳守）');
    L.push('日本語で話すこと。');
    L.push('');
    L.push('## 今回の会話モード');
    L.push(MODES[mode] || MODES.chat);
    if (style === 'text') {
      L.push(compact ? '文字のみ、適度な長さで。' : '音声では読み上げないので、少し長めに書いてもよい。');
    } else {
      L.push('音声で読み上げる。短く、話し言葉だけで書く。');
    }
    if (mode === 'asmr') L.push('一文は短く。息づかいを意識して、ゆっくり。');
    L.push('');
    L.push('## 出力形式（厳守）');
    L.push('毎ターン1行目から書く。変わる欄だけ直す。');
    L.push('emotion: ' + EMOTIONS.join(' '));
    L.push('attitude: ' + ATTITUDES.join(' '));
    L.push(compact
      ? 'undress: on/off。stage: 移動先id/sleep。'
      : 'undress: on=脱いだ / off=着た。断るなら値を変えない。セリフで脱いだ/着たなら必ず合わせる。\nstage: 移動なら一覧のidか地名。寝るなら sleep。');
    if (llmDrivesClock()) {
      L.push('tod: 時を進めるなら mor|aft|eve|ngt か +N時間。');
    }
    if (hasRpg) {
      if (compact) {
        L.push('変化時のみ末尾に <state>{"stamina_delta":-2,"exp_delta":10,"money_delta":50,"inventory_added":[{"id":"emeralia","count":1}],"quest":{"step_add":1}}</state>');
      } else {
        L.push('荷物・金・経験・クエスト・記憶が動いたときだけ末尾に <state>：');
        L.push('<state>{"stamina_delta":-2,"exp_delta":10,"money_delta":50,"inventory_added":[{"id":"emeralia","count":1}],"quest":{"step_add":1}}</state>');
        L.push('key: stamina_delta exp_delta money_delta inventory_added|removed ryza_inventory_* memory_add quest{step_add,complete}');
        L.push('素材を手に入れたら inventory_added に入れる（採取クエストは個数で自動に進む）。寝るときは <state> ではなく stage: sleep。');
      }
    }
    return L.join('\n');
  }

  function dynamicPrompt(rpgContext, nsfwSection, sceneSection, outLang) {
    var L = [];
    if (sceneSection) L.push(sceneSection);
    if (rpgContext) L.push(rpgContext);
    if (nsfwSection) L.push(nsfwSection);
    if (outLang && outLang !== 'ja') {
      var targetLabel = langName(outLang);
      L.push('Copy the status line below (only edit fields that changed this turn), then write your spoken reply ONLY in ' + targetLabel + ':');
      L.push(screenTagLine());
      L.push('<reply in ' + targetLabel + '>');
    } else {
      L.push('次の行をコピーし、このターン変わった欄だけ直す：');
      L.push(screenTagLine());
      L.push('セリフ');
    }
    return L.filter(Boolean).join('\n\n');
  }

  /* Live user turn only — not stored in App.history. Long chats bury the
     same line at the end of system; putting it next to the latest user
     text keeps emotion / undress / stage from decaying together. */
  function withTurnCue(userText, outLang) {
    if (outLang && outLang !== 'ja') {
      var targetLabel = langName(outLang);
      return String(userText || '') +
        '\n\nCopy the status line below (only edit changed fields), then reply ONLY in ' +
        targetLabel + ' (no Japanese):\n' +
        screenTagLine() + '\n<reply in ' + targetLabel + '>';
    }
    return String(userText || '') +
      '\n\n次の行をコピーし、このターン変わった欄だけ直す：\n' +
      screenTagLine() + '\nセリフ';
  }

  /* What the model should see as its own previous reply: the canonical
     screen line (after this turn's side effects) + spoken text.
     Display / TTS / Memory stay on the spoken line. Do not echo <state>
     deltas — those are one-shot and would replay if copied. */
  function formatHistoryReply(spoken) {
    return screenTagLine() + '\n' + String(spoken || '').replace(/^\s+/, '');
  }

  function buildSystemPrompt(mode, style, rpgContext, outLang, nsfwSection, sceneSection, memorySection) {
    return [staticPrompt(mode, style, outLang, !!rpgContext), memorySection || '',
            dynamicPrompt(rpgContext, nsfwSection, sceneSection, outLang)]
      .filter(Boolean).join('\n\n');
  }

  /* Replies may carry a trailing machine block; it must never be displayed
     or spoken. (Client-side counterpart of the official state_updated /
     parsed_message pipeline.) */
  function extractState(body) {
    var state = null;
    var m = /<state>\s*([\s\S]*?)\s*<\/state>/i.exec(body);
    if (!m) m = /<state>\s*([\s\S]*)$/i.exec(body);   // forgotten closing tag
    if (m) {
      body = (body.slice(0, m.index) + body.slice(m.index + m[0].length)).trim();
      var raw = m[1]
        .replace(/^```(?:json)?\s*|\s*```$/g, '')
        .replace(/[{,]\s*\/\/[^\n]*/g, '')
        .replace(/,\s*([}\]])/g, '$1');
      try { state = JSON.parse(raw); } catch (e) {
        /* Weaker models write JS-ish objects: bare keys, single quotes.
           Retry once with those normalised before giving the block up —
           and say so, instead of dropping it silently (issue #18). */
        try {
          state = JSON.parse(raw
            .replace(/([{,]\s*)([A-Za-z_]\w*)\s*:/g, '$1"$2":')
            .replace(/'([^'\\]*)'/g, '"$1"'));
        } catch (e2) {
          state = null;
          if (typeof console !== 'undefined') console.warn('[state] unparsable block dropped:', m[1].slice(0, 200));
        }
      }
      if (state && typeof state !== 'object') state = null;
    }
    return { text: body, state: state };
  }

  /* Split on pipes only — replacing '|' with spaces then splitting on
     whitespace used to drop `emotion: shy` / `undress: on` (the value became
     a separate token). Omit = null so the client keeps the last screen
     value; never default-apply neutral/agree. `nsfw` is still accepted as
     an alias for `undress`. */
  var KEEP = { keep: 1, same: 1, omit: 1, here: 1 };

  function parseTagFields(tag, dest) {
    String(tag || '').split(/[|｜,]/).forEach(function (part) {
      var m = /^\s*([A-Za-z_]+)\s*[:：]\s*(\S+)/.exec(part);
      if (!m) return;
      var k = m[1].toLowerCase();
      var v = m[2].replace(/[。．.]+$/, '').toLowerCase();
      if (k === 'emotion' && EMOTIONS.indexOf(v) !== -1) dest.emotion = v;
      else if (k === 'attitude' && ATTITUDES.indexOf(v) !== -1) dest.attitude = v;
      else if (k === 'undress' || k === 'nsfw') {
        if (KEEP[v]) dest.nsfw = null;
        else if (v === 'on' || v === '1' || v === 'true') dest.nsfw = true;
        else if (v === 'off' || v === '0' || v === 'false') dest.nsfw = false;
      } else if (k === 'stage' || k === 'place') {
        if (KEEP[v]) dest.stage = null;
        else dest.stage = v;
      } else if (k === 'tod') {
        if (KEEP[v]) dest.tod = null;
        else if (v === 'mor' || v === 'aft' || v === 'eve' || v === 'ngt') dest.tod = v;
        else if (/^\+?\d+/.test(v)) dest.advance = parseInt(v, 10);
      } else if (k === 'sleep') {
        if (v === 'on' || v === 'true' || v === '1' || v === 'yes') dest.stage = 'sleep';
      } else if (k === 'time_advance') {
        var n = parseInt(v, 10);
        if (!isNaN(n)) dest.advance = n;
      }
    });
  }

  function isMachineTag(tag) {
    return /(?:^|[|｜,\s])(?:emotion|attitude|undress|nsfw|stage|place|tod|sleep|time_advance)\s*[:：]/i.test('|' + tag);
  }

  function attachSceneTags(state, dest) {
    var s = (state && typeof state === 'object') ? state : {};
    var hit = !!state;
    if (dest.stage === 'sleep') { s.sleep = true; hit = true; }
    else if (dest.stage) { s.current_stage = dest.stage; hit = true; }
    if (dest.tod) { s.tod = dest.tod; hit = true; }
    if (dest.advance) { s.time_advance = dest.advance; hit = true; }
    return hit ? s : null;
  }

  function parseTaggedReply(text) {
    var dest = { emotion: null, attitude: null, nsfw: null, stage: null, tod: null, advance: null };
    var body = String(text || '').replace(/^\uFEFF/, '').trim();
    body = body.replace(/^```[\w-]*\s*\n?/, '').replace(/\n```\s*$/, '').trim();
    body = body.replace(/^<think\b[^>]*>[\s\S]*?<\/think>\s*/i, '');
    body = body.replace(/^<reasoning\b[^>]*>[\s\S]*?<\/reasoning>\s*/i, '');
    var n = 0;
    while (n++ < 3 && body.charAt(0) === '[') {
      var end = body.indexOf(']');
      if (end === -1) break;
      var tag = body.slice(1, end);
      if (!isMachineTag(tag)) break;
      parseTagFields(tag, dest);
      body = body.slice(end + 1).replace(/^\s+/, '');
    }
    var ex = extractState(body);
    return {
      emotion: dest.emotion, attitude: dest.attitude, nsfw: dest.nsfw,
      text: ex.text, state: attachSceneTags(ex.state, dest)
    };
  }

  function upstreamUrl(baseUrl, path) {
    return String(baseUrl || '').replace(/\/+$/, '') + path;
  }

  /* ------------------------------------------------------------ speech input
     Speech-to-text through the provider registry's `stt` row. This is transport,
     which is why it lives here and not in voice.js / stt.js — the voice layer
     must not know what HTTP is, so stt.js receives this as an injected port.

     The multipart body is assembled by hand instead of with fetch+FormData, so
     the call keeps the abort/timeout/error vocabulary every other request in
     this file uses. The three /_proxy hosts forward the incoming Content-Type
     (including the boundary) and the raw body verbatim, so multipart passes
     through unmodified — checked in all three: scripts/serve.py,
     desktop/main.js, android/.../AssetServer.java. That is also why
     Content-Type is deliberately NOT set by hand below: doing so would drop the
     boundary parameter and the endpoint would reject the body. */
  function transcribe(blob, opts) {
    opts = opts || {};
    var cred = Providers.sttCredentials(Config.section('stt'));
    if (!cred.baseUrl) return Promise.reject(new Error('NO_STT_URL'));
    if (!blob || !blob.size) return Promise.reject(new Error('NO_AUDIO'));
    var boundary = '----ryza' + Date.now().toString(36) + Math.random().toString(36).slice(2);
    var head = [];
    function field(name, value) {
      head.push('--' + boundary + '\r\n' +
                'Content-Disposition: form-data; name="' + name + '"\r\n\r\n' +
                value + '\r\n');
    }
    if (cred.model) field('model', cred.model);
    var iso = opts.lang ? Langs.sttLang(opts.lang) : '';
    if (iso) field('language', iso);
    field('response_format', 'json');
    var headText = head.join('') +
      '--' + boundary + '\r\n' +
      'Content-Disposition: form-data; name="file"; filename="speech.wav"\r\n' +
      'Content-Type: audio/wav\r\n\r\n';
    var body = new Blob([headText, blob, '\r\n--' + boundary + '--\r\n'],
                        { type: 'multipart/form-data; boundary=' + boundary });
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', localProxy(upstreamUrl(cred.baseUrl, '/audio/transcriptions')), true);
      xhr.timeout = opts.timeout || 60000;
      if (cred.apiKey) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + cred.apiKey);
        xhr.setRequestHeader('api-key', cred.apiKey);
      }
      xhr.onload = function () {
        var j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhrJsonOk(xhr, j)) { resolve(String((j && j.text) || '').trim()); return; }
        reject(new Error(apiErrorMessage(j, xhr.status, xhr.responseText)));
      };
      xhr.onerror = function () { reject(transportError('net')); };
      xhr.ontimeout = function () { reject(transportError('timeout')); };
      xhr.onabort = function () { reject(new Error('ABORTED')); };
      xhr.send(body);
    });
  }

  /* Three hosts ship a same-origin /_proxy: scripts/serve.py (loopback http),
     the desktop shell (ryza://app — desktop/main.js protocol handler) and the
     Android AssetServer (loopback http). The desktop scheme is a standard
     custom scheme, so location.origin is "ryza://app" — matching only the
     loopback regex silently disabled the proxy there and every LLM/TTS call
     died with the CORS toast. Match both; a foreign origin in a real browser
     still calls the endpoint directly. */
  function localProxy(target) {
    var or = String(location.origin || '');
    if (!/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(or) &&
        !/^ryza:\/\/app$/i.test(or)) return target;
    return '/_proxy?u=' + encodeURIComponent(target);
  }

  /* DashScope uses {code, message}; OpenAI-compat uses {error:{message}}. */
  function apiErrorMessage(j, status, raw) {
    if (j) {
      var err = j.error;
      if (typeof err === 'string' && err) return err;
      if (err && typeof err === 'object') {
        var em = err.message || err.msg || '';
        var ec = err.code || err.type || '';
        if (em) return (ec ? ec + ': ' : '') + em;
        if (ec) return String(ec);
      }
      var msg = j.message || j.msg;
      var code = j.code;
      if (code === 'ERR_INSUFFICIENT_CREDITS' || status === 402) {
        var need = j.required_quota || j.requiredQuota;
        return (msg || '积分不足') + (need ? '（需要 ' + need + '）' : '');
      }
      if (msg && code && String(code) && String(code) !== '200') {
        return String(code) + ': ' + msg;
      }
      if (msg) return String(msg);
    }
    var snippet = raw ? String(raw).replace(/\s+/g, ' ').slice(0, 180) : '';
    return 'HTTP ' + status + (snippet ? ': ' + snippet : '');
  }

  function xhrJsonOk(xhr, j) {
    if (!(xhr.status >= 200 && xhr.status < 300 && j)) return false;
    if (j.code && String(j.code) && String(j.code) !== '200' &&
        !(j.output || j.data)) return false;
    return true;
  }

  /* --------------------------------------------------------------- turn epoch
     Every chat call supersedes the previous one: a reply that resolves after
     the epoch moved on is STALE and must not be applied. That closes AUDIT
     11.4-3 (the retry bar could fire twice and the two replies could land out
     of order), and it is the cancellation channel interruption uses — bumping
     the epoch aborts the XHR still in flight, so an interrupted turn stops
     costing bandwidth instead of merely being ignored. See web/js/turn.js. */
  var _epoch = 0;
  var _inflight = null;      /* { xhr, epoch } */

  function staleError() {
    var e = new Error('STALE');
    e.stale = true;
    return e;
  }

  function abortInflight(reason) {
    if (!_inflight) return false;
    var x = _inflight;
    _inflight = null;
    try { x.xhr.abort(); } catch (e) {}
    return reason != null;
  }

  /* Local engines (VOICEVOX / AivisSpeech) live on another origin
     (127.0.0.1:<port>), so they talk to the engine directly instead of going
     through /_proxy. (They could now — the proxy accepts http:// on loopback
     since 1.2.20 — but a direct call is one hop shorter and the engines are
     already configured for it.) When an engine does not permit the cross-origin
     call, the error it raises says so rather than reporting a bare network
     failure. */
  function localFetch(url, opts) {
    if (typeof fetch !== 'function') return Promise.reject(new Error('NO_FETCH'));
    return fetch(url, opts);
  }

  /* A transport failure used to be a Chinese literal welded into the Error, so
     an Indonesian player read 「请求超时」 — and the caller could only guess at
     the cause from prose (issue #11: the endpoint was simply the wrong address).
     The wording now resolves in the UI language, and the *kind* travels on
     err.code so App can point at the setting without parsing text. */
  function transportError(code) {
    var msg = code;
    try {
      if (typeof I18n !== 'undefined' && I18n.t) msg = I18n.t('api.' + code);
    } catch (e) { /* a locale-less host keeps the bare code */ }
    var err = new Error(msg);
    err.code = code;
    return err;
  }

  function request(url, body, apiKey, timeoutMs, epoch) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var tracked = (epoch != null);
      function untrack() { if (tracked && _inflight && _inflight.xhr === xhr) _inflight = null; }
      xhr.open('POST', url, true);
      xhr.timeout = timeoutMs || 120000;
      xhr.setRequestHeader('Content-Type', 'application/json');
      if (apiKey) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + apiKey);
        xhr.setRequestHeader('api-key', apiKey);
      }
      xhr.onload = function () {
        untrack();
        var j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhrJsonOk(xhr, j)) resolve(j);
        else reject(new Error(apiErrorMessage(j, xhr.status, xhr.responseText)));
      };
      xhr.onerror = function () { untrack(); reject(transportError('net')); };
      xhr.ontimeout = function () { untrack(); reject(transportError('timeout')); };
      xhr.onabort = function () { untrack(); reject(staleError()); };
      if (tracked) _inflight = { xhr: xhr, epoch: epoch };
      xhr.send(JSON.stringify(body));
    });
  }

  function streamPreviewText(raw) {
    var s = String(raw || '').replace(/^\uFEFF/, '').replace(/^\s+/, '');
    s = s.replace(/^<think\b[^>]*>[\s\S]*?(?:<\/think>\s*|$)/i, '');
    s = s.replace(/^<reasoning\b[^>]*>[\s\S]*?(?:<\/reasoning>\s*|$)/i, '');
    if (s.charAt(0) === '[') {
      var close = s.indexOf(']');
      if (close === -1) return '';
      var tag = s.slice(1, close);
      if (isMachineTag(tag)) {
        s = s.slice(close + 1).replace(/^\s+/, '');
      }
    }
    var st = s.search(/<state\b/i);
    if (st >= 0) s = s.slice(0, st);
    return s.replace(/\s+$/, '');
  }

  function requestChatStream(url, body, apiKey, timeoutMs, epoch, onDelta) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      var tracked = (epoch != null);
      function untrack() { if (tracked && _inflight && _inflight.xhr === xhr) _inflight = null; }
      var seenLen = 0, lineBuf = '', fullText = '', sawSse = false, lastPreview = '';
      var t0 = Date.now(), firstDeltaAt = 0, streamMeta = null;

      function consumeChunk(chunk) {
        if (!chunk) return;
        lineBuf += chunk;
        var lines = lineBuf.split(/\r?\n/);
        lineBuf = lines.pop();
        for (var i = 0; i < lines.length; i++) {
          var line = lines[i].trim();
          if (!line || line.indexOf('data:') !== 0) continue;
          var data = line.slice(5).trim();
          if (!data || data === '[DONE]') continue;
          sawSse = true;
          try {
            var ev = JSON.parse(data);
            if (ev && ev._meta && typeof ev._meta === 'object') {
              streamMeta = Object.assign(streamMeta || {}, ev._meta);
            }
            var c0 = ev && ev.choices && ev.choices[0];
            var piece = '';
            if (c0 && c0.delta && typeof c0.delta.content === 'string') piece = c0.delta.content;
            else if (c0 && c0.message && typeof c0.message.content === 'string') piece = c0.message.content;
            else if (typeof ev.content === 'string') piece = ev.content;
            if (piece) {
              if (!firstDeltaAt) firstDeltaAt = Date.now();
              fullText += piece;
              var prev = streamPreviewText(fullText);
              if (prev && prev !== lastPreview) {
                lastPreview = prev;
                try { onDelta(prev); } catch (e) {}
              }
            }
          } catch (e) {}
        }
      }

      xhr.open('POST', url, true);
      xhr.timeout = timeoutMs || 120000;
      xhr.setRequestHeader('Content-Type', 'application/json');
      if (apiKey) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + apiKey);
        xhr.setRequestHeader('api-key', apiKey);
      }
      xhr.onprogress = function () {
        var txt = xhr.responseText || '';
        if (txt.length > seenLen) {
          consumeChunk(txt.slice(seenLen));
          seenLen = txt.length;
        }
      };
      xhr.onload = function () {
        untrack();
        var txt = xhr.responseText || '';
        if (txt.length > seenLen) {
          consumeChunk(txt.slice(seenLen));
          seenLen = txt.length;
        }
        if (lineBuf) consumeChunk('\n');
        var totalMs = Math.max(1, Date.now() - t0);
        if (xhr.status >= 200 && xhr.status < 300 && (sawSse || fullText)) {
          resolve({
            choices: [{ message: { content: fullText } }],
            _streamed: true,
            _meta: Object.assign({}, streamMeta || {}, {
              ttftMs: firstDeltaAt ? Math.max(1, firstDeltaAt - t0) : totalMs,
              totalMs: totalMs
            })
          });
          return;
        }
        var j = null;
        try { j = JSON.parse(txt); } catch (e) {}
        if (xhrJsonOk(xhr, j)) {
          if (streamMeta || !j._meta) j._meta = Object.assign({}, streamMeta || {}, j._meta || {}, { totalMs: totalMs });
          resolve(j);
        } else {
          reject(new Error(apiErrorMessage(j, xhr.status, txt)));
        }
      };
      xhr.onerror = function () { untrack(); reject(transportError('net')); };
      xhr.ontimeout = function () { untrack(); reject(transportError('timeout')); };
      xhr.onabort = function () { untrack(); reject(staleError()); };
      if (tracked) _inflight = { xhr: xhr, epoch: epoch };
      xhr.send(JSON.stringify(body));
    });
  }

  function requestGet(url, apiKey, timeoutMs, errorMap) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('GET', url, true);
      xhr.timeout = timeoutMs || 30000;
      if (apiKey) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + apiKey);
        xhr.setRequestHeader('api-key', apiKey);
      }
      xhr.onload = function () {
        var j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhrJsonOk(xhr, j)) resolve(j);
        else if (errorMap) reject(new Error(errorMap(xhr.status, xhr.responseText, apiKey)));
        else reject(new Error(apiErrorMessage(j, xhr.status, xhr.responseText)));
      };
      xhr.onerror = function () { reject(transportError('net')); };
      xhr.ontimeout = function () { reject(transportError('timeout')); };
      xhr.send();
    });
  }

  function bufToText(buf) {
    try { return new TextDecoder('utf-8').decode(buf); } catch (e) {
      var u = new Uint8Array(buf || []), s = '', i;
      for (i = 0; i < u.length; i++) s += String.fromCharCode(u[i]);
      return s;
    }
  }

  function audioMimeFrom(buf, contentType) {
    var ct = String(contentType || '').split(';')[0].trim().toLowerCase();
    if (ct.indexOf('audio/') === 0) return ct;
    if (ct.indexOf('mpeg') !== -1) return 'audio/mpeg';
    var u = new Uint8Array(buf || []);
    if (u.length >= 4 && u[0] === 0x52 && u[1] === 0x49 && u[2] === 0x46 && u[3] === 0x46) {
      return 'audio/wav';
    }
    if (u.length >= 3 && u[0] === 0x49 && u[1] === 0x44 && u[2] === 0x33) return 'audio/mpeg';
    if (u.length >= 2 && u[0] === 0xff && (u[1] & 0xe0) === 0xe0) return 'audio/mpeg';
    return '';
  }

  /* Fish Open API TTS returns audio bytes (or JSON metadata when cache=true). */
  /* Fish names the engine in a header and rejects a request that cannot work
     (401/403/429) with a body that may echo the key, so the message is both
     classified and redacted. `phase` is 'tts' or 'clone'. */
  function redactSecret(value, secret) {
    var out = String(value || '');
    var key = String(secret || '');
    return key ? out.split(key).join('[redacted]') : out;
  }

  /* Two sites of the same name are in the wild and users land on the wrong
     one. fish.audio is the company (docs.fish.audio, api.fish.audio, the free
     s2.1-pro-free engine); fishaudio.org is a different service that happens
     to use the same product name — a key minted on fish.audio does not work
     there. The base URL is never rewritten (a key must not be carried to a
     host it was not issued for), so the 401/403 message says which one the
     request went to instead of leaving the user to guess. */
  function fishHostHint(root) {
    if (!/fishaudio\.org/i.test(String(root || ''))) return '';
    return '（注意：fishaudio.org 不是官方站点，官方接口是 https://api.fish.audio——留空即用官方）';
  }

  function fishErrorMessage(status, raw, apiKey, phase, root) {
    var label = phase === 'clone' ? '音色创建'
      : (phase === 'voices' ? '音色列表' : '语音合成');
    if (status === 401) return 'Fish Audio：API key 无效或缺失（HTTP 401，' + label + '）' + fishHostHint(root);
    if (status === 403) return 'Fish Audio：权限不足、模型不可用或音色无权访问（HTTP 403，' + label + '）' + fishHostHint(root);
    if (status === 429) return 'Fish Audio：超出速率或额度限制（HTTP 429，' + label + '）';
    /* Measured: the API answers 402 not only for a real balance problem but
       also for an engine that is not free (or a misspelled one) — s2-pro and
       s1 are paid, an unknown id is "insufficient credit" too. Saying which
       engine is free is the only actionable half of that message. */
    if (status === 402) {
      return 'Fish Audio：这个引擎需要 API 额度（HTTP 402）——免费只有 s2.1-pro-free；'
           + '付费引擎/写错的引擎名都会报这个。充值入口在 fish.audio 的开发者页。';
    }
    var j = null;
    try { j = JSON.parse(String(raw || '')); } catch (e) {}
    var detail = redactSecret(apiErrorMessage(j, status, raw), apiKey);
    /* 400 "Reference not found"：the voice id is not one this account can use
       (a public voice id copied from somewhere else, or a stale one). */
    if (status === 400 && /reference not found/i.test(String(raw || ''))) {
      return 'Fish Audio：音色 ID 无效或不属于这个账号（HTTP 400）——'
           + '请在 fish.audio 里复制自己音色的 id，或留空用默认音色。';
    }
    return 'Fish Audio ' + label + '失败' + (detail ? '：' + detail : '（HTTP ' + status + '）');
  }

  function requestAudio(url, body, apiKey, timeoutMs, extraHeaders, errorMap) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.timeout = timeoutMs || 180000;
      xhr.responseType = 'arraybuffer';
      xhr.setRequestHeader('Content-Type', 'application/json');
      if (apiKey) {
        xhr.setRequestHeader('Authorization', 'Bearer ' + apiKey);
        xhr.setRequestHeader('api-key', apiKey);
      }
      Object.keys(extraHeaders || {}).forEach(function (name) {
        xhr.setRequestHeader(name, extraHeaders[name]);
      });
      xhr.onload = function () {
        var buf = xhr.response;
        var ct = xhr.getResponseHeader('Content-Type') || '';
        var mime = audioMimeFrom(buf, ct);
        if (xhr.status >= 200 && xhr.status < 300 && mime) {
          resolve(URL.createObjectURL(new Blob([buf], { type: mime })));
          return;
        }
        var raw = bufToText(buf);
        var j = null;
        try { j = JSON.parse(raw); } catch (e) {}
        if (xhr.status >= 200 && xhr.status < 300 && j && (j.audio_url || j.audioUrl)) {
          Api._downloadUrl(j.audio_url || j.audioUrl, apiKey).then(resolve, reject);
          return;
        }
        reject(new Error(errorMap
          ? errorMap(xhr.status, raw, apiKey)
          : apiErrorMessage(j, xhr.status, raw)));
      };
      xhr.onerror = function () { reject(transportError('net')); };
      xhr.ontimeout = function () { reject(transportError('timeout')); };
      xhr.send(JSON.stringify(body));
    });
  }

  function requestForm(url, form, apiKey, timeoutMs, errorMap) {
    return new Promise(function (resolve, reject) {
      var xhr = new XMLHttpRequest();
      xhr.open('POST', url, true);
      xhr.timeout = timeoutMs || 180000;
      if (apiKey) xhr.setRequestHeader('Authorization', 'Bearer ' + apiKey);
      xhr.onload = function () {
        var j = null;
        try { j = JSON.parse(xhr.responseText); } catch (e) {}
        if (xhrJsonOk(xhr, j)) resolve(j);
        else reject(new Error(errorMap
          ? errorMap(xhr.status, xhr.responseText, apiKey)
          : apiErrorMessage(j, xhr.status, xhr.responseText)));
      };
      xhr.onerror = function () { reject(transportError('net')); };
      xhr.ontimeout = function () { reject(transportError('timeout')); };
      xhr.send(form);
    });
  }

  /* Same DashScope HTTP protocol, different hosts: official Beijing,
     Singapore, workspace MaaS, or a reverse-proxy that mirrors the
     /api/v1/services/... paths. Users paste whatever the console copied
     (host root, /api/v1, compatible-mode/v1, even a full TTS URL). */
  var QWEN_DEFAULT_BASE = 'https://dashscope.aliyuncs.com';
  var QWEN_TTS_MODELS = [
    'qwen3-tts-flash',
    'qwen3-tts-instruct-flash',
    'qwen3-tts-vc-2026-01-22',
    'qwen-audio-3.0-tts-flash',
    'qwen-audio-3.0-tts-plus',
    'cosyvoice-v3-flash',
    'cosyvoice-v3.5-flash',
    'cosyvoice-v3.5-plus'
  ];
  var QWEN_TTS_VOICES = [
    'Cherry', 'Serena', 'Chelsie', 'Ethan', 'longanhuan_v3.6'
  ];

  function qwenApiRoot(baseUrl) {
    var s = String(baseUrl || '').trim();
    if (!s) s = QWEN_DEFAULT_BASE;
    s = s.replace(/\/+$/, '');
    s = s.replace(/\/api\/v1\/services\/[^?#]*/i, '');
    s = s.replace(/\/compatible-mode\/v1$/i, '');
    s = s.replace(/\/compatible-mode$/i, '');
    s = s.replace(/\/api\/v1$/i, '');
    /* OpenAI-compat copy-paste: https://gateway.example/v1 */
    if (!/\/api\/v1$/i.test(s)) s = s.replace(/\/v1$/i, '');
    return s.replace(/\/+$/, '');
  }

  function qwenTtsKind(model) {
    var m = String(model || '').toLowerCase();
    if (/voice-enrollment|qwen-voice-enrollment|qwen-voice-design/.test(m)) {
      return 'enroll';
    }
    if (/cosyvoice|qwen-audio/.test(m)) return 'speech';
    return 'multimodal';
  }

  function qwenTtsPath(model) {
    var k = qwenTtsKind(model);
    if (k === 'speech') return '/api/v1/services/audio/tts/SpeechSynthesizer';
    if (k === 'enroll') return '/api/v1/services/audio/tts/customization';
    return '/api/v1/services/aigc/multimodal-generation/generation';
  }

  function qwenTtsUrl(baseUrl, model) {
    return qwenApiRoot(baseUrl) + qwenTtsPath(model);
  }

  function qwenHttpsUrl(url) {
    return String(url || '').replace(/^http:\/\//i, 'https://');
  }

  /* Fish Audio (https://docs.fish.audio). Credentials are separate from
     openai/qwen so switching providers never mixes keys.

     Two surfaces are in the wild and users land on different ones:
       * current        — https://api.fish.audio + POST /v1/tts, engine named
                          in a `model` header, body {text, reference_id, format}
       * older Open API — /api/open/v1 + POST /speech/tts, engine named in the
                          body (voiceId / reference_id / modelId)
     The base URL now picks the surface. Pasting https://api.fish.audio used to
     be silently rewritten to the other host, which sent the key somewhere it
     does not work and surfaced as a confusing failure (issues #6 / #7).
     fishVoice is a speaker id；fishModel is the engine (per surface).

     The EMPTY field must not fall back to the older host: that host is
     fishaudio.org, a same-name service that is not the one with the free
     s2.1-pro-free engine, so "leave it blank and just fill the key" — the
     most natural thing a user does — landed on a site their key does not
     belong to (reported again on the 1.2.20 APK). Blank = the official
     current API now; a legacy deployment still works by typing its URL. */
  var FISH_MODERN_BASE = 'https://api.fish.audio';
  var FISH_LEGACY_BASE = 'https://fishaudio.org/api/open/v1';
  var FISH_DEFAULT_BASE = FISH_MODERN_BASE;
  var FISH_MODERN_DEFAULT_MODEL = 's2.1-pro-free';
  var FISH_LEGACY_DEFAULT_MODEL = 'fishaudio-s21pro-flash';
  var FISH_DEFAULT_VOICE = '';
  var FISH_TTS_MODELS = [
    /* the current API's engines (api.fish.audio, named in the `model` header) */
    's2.1-pro-free',
    's2-pro',
    's1',
    /* the older Open API's engines (named in the body) */
    'fishaudio-s21pro-flash',
    'fishaudio-s21pro',
    'fishaudio-s2pro',
    'fishaudio-s1',
    'minimax-2.8-turbo',
    'minimax-2.8-hd',
    'minimax-2.6-turbo',
    'minimax-2.6-hd',
    'qwen3-tts-flash',
    'qwen-audio-3.0-tts-plus',
    'qwen-audio-3.0-tts-flash',
    'cosyvoice-v3-flash',
    'doubao-tts-2.0'
  ];

  /* Tolerate whatever the settings field was handed: the host root, the
     documented /v1/tts endpoint, a pasted .../v1, or a legacy /api/open/v1.
     The surface then follows from the resolved root — it is decided here and
     nowhere else. */
  function fishApiRoot(baseUrl) {
    var s = String(baseUrl || '').trim();
    if (!s) return FISH_DEFAULT_BASE;
    s = s.replace(/\/+$/, '');
    s = s.replace(/\/speech\/tts\/jobs$/i, '');
    s = s.replace(/\/speech\/tts$/i, '');
    s = s.replace(/\/v1\/tts$/i, '');
    /* An explicit legacy base wins before the bare /v1 strip below eats it. */
    if (/\/api\/open\/v\d+$/i.test(s)) return s;
    s = s.replace(/\/v1$/i, '');
    if (/^https?:\/\/(api\.)?fish\.audio$/i.test(s)) return FISH_MODERN_BASE;
    if (/^https?:\/\/fishaudio\.org$/i.test(s)) return FISH_LEGACY_BASE;
    if (/fishaudio\.org$/i.test(s)) return s + '/api/open/v1';
    return s;
  }

  /* Which surface a resolved root speaks. Only the decision lives here; the
     request shape follows from it in _fishSpeak. */
  function fishApiStyle(root) {
    return /api\.fish\.audio/i.test(String(root || '')) ? 'modern' : 'legacy';
  }

  function fishTtsUrl(baseUrl) {
    var root = fishApiRoot(baseUrl);
    return fishApiStyle(root) === 'modern' ? root + '/v1/tts' : root + '/speech/tts';
  }

  /* Which voice id a mode speaks with. ASMR has its own id when the user set
     one (the source ties the whisper register to the outfit; a second hosted
     voice is the closest a TTS API gets), otherwise the normal one. Empty
     here means "clone from the local samples" exactly as before. */
  function fishVoiceFor(tts, mode) {
    tts = tts || {};
    var asmr = String(tts.fishVoiceAsmr || '').trim();
    if (String(mode || '') === 'asmr' && asmr) return asmr;
    return String(tts.fishVoice || '').trim();
  }

  function fishLanguage(lg) {
    var map = {
      ja: 'ja', zh: 'zh', 'zh-tw': 'zh-TW', en: 'en',
      hi: 'hi', id: 'id', 'pt-br': 'pt-BR'
    };
    return map[lg] || '';
  }

  function fishWantsInstruction(model) {
    return /qwen-audio/i.test(String(model || ''));
  }

  function fishWantsEmotion(model) {
    return /minimax/i.test(String(model || ''));
  }

  /* Fish takes an emotion tag alongside the text. The caller knows the current
     face (it just set it), so it is passed in — the transport layer must not
     read renderer state. */
  function fishEmotion(emotion) {
    var e = String(emotion || '');
    var map = {
      happy: 'happy', laughing: 'happy', tease: 'surprised',
      shy: 'calm', cuddle: 'calm', sad: 'sad', crying: 'sad',
      angry: 'angry', neutral: 'calm'
    };
    return map[e] || '';
  }

  /* Local Ryza samples for Open API clone. Prefer converted wav if present,
     otherwise the shipped Japanese prologue m4a (Fish accepts m4a). */
  function fishSampleUrls() {
    var tts = {};
    try { tts = (window.Config && Config.section('tts')) || {}; } catch (e) { tts = {}; }
    var urls = [], seen = {};
    function add(u) {
      u = String(u || '').trim();
      if (!u || seen[u]) return;
      seen[u] = 1;
      urls.push(u);
    }
    add(tts.reference);
    var i, n;
    for (i = 1; i <= 9; i++) {
      n = (i < 10 ? '0' : '') + i;
      add('assets/voice/ryza_wav/prologue_' + n + '.wav');
      add('assets/audio/prologue/jp/prologue_' + n + '.m4a');
    }
    return urls;
  }

  var _fishCloneWait = null;

  function qwenDefaultVoice(model, current) {
    var m = String(model || '').toLowerCase();
    var v = String(current || '').trim();
    var audioFamily = /qwen-audio|cosyvoice/.test(m);
    if (!v) return audioFamily ? 'longanhuan_v3.6' : 'Cherry';
    if (audioFamily && /^cherry$/i.test(v)) return 'longanhuan_v3.6';
    if (!audioFamily && /longanhuan/i.test(v) && /qwen3-tts|qwen-tts/.test(m)) {
      return 'Cherry';
    }
    return v;
  }

  function qwenWantsInstructions(model) {
    var m = String(model || '').toLowerCase();
    if (/qwen3-tts-vc|qwen-tts-vc/.test(m)) return false;
    if (/instruct/.test(m)) return true;
    if (/qwen-audio/.test(m)) return true;
    if (/cosyvoice-v3\.5|cosyvoice-v3-flash/.test(m)) return true;
    return false;
  }

  function isQwenHttpTtsModelId(id) {
    id = String(id || '').toLowerCase();
    if (/realtime/.test(id)) return false;
    return /tts|cosyvoice|qwen-audio|speech|voice-enrollment|qwen-voice/.test(id);
  }

  function parseQwenModelList(j) {
    var raw = (j && (j.data || j.models)) || [];
    if (!Array.isArray(raw) && j && j.output && Array.isArray(j.output.models)) {
      raw = j.output.models;
    }
    if (!Array.isArray(raw)) raw = [];
    var out = [], seen = {};
    raw.forEach(function (m) {
      var e = parseModelEntry(m);
      if (!e || !e.id || seen[e.id] || !isQwenHttpTtsModelId(e.id)) return;
      seen[e.id] = 1;
      out.push(e);
    });
    out.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
    return out;
  }

  function choiceText(j) {
    var m = j && j.choices && j.choices[0] && j.choices[0].message;
    if (!m) return '';
    var c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) {
      return c.map(function (p) {
        return (p && (p.text || p.content || '')) || '';
      }).join('');
    }
    return '';
  }

  /* CJK-heavy estimator. Used only as a budget fence, not a billing meter. */
  function estTokens(s) {
    s = String(s || '');
    var n = 0, i, c;
    for (i = 0; i < s.length; i++) {
      c = s.charCodeAt(i);
      n += c > 127 ? 1.15 : 0.35;
    }
    return Math.ceil(n);
  }

  function estMessages(msgs) {
    var t = 0, i;
    for (i = 0; i < msgs.length; i++) t += 8 + estTokens(msgs[i] && msgs[i].content);
    return t;
  }

  function guessContext(id) {
    id = String(id || '').toLowerCase();
    if (/gpt-5|gpt-4\.1|o3|o4|o1/.test(id)) return 200000;
    if (/gpt-4o|gpt-4-turbo|chatgpt-4o/.test(id)) return 128000;
    if (/gpt-3\.5/.test(id)) return 16385;
    if (/claude/.test(id)) return 200000;
    if (/gemini/.test(id)) return 128000;
    if (/gemma-?4|gemma-?3|gemma-?2/.test(id)) return 8192;
    if (/gemma|litert|genie|qnn|phi-?3|phi-?4|llama-?3\.2/.test(id)) return 4096;
    if (/deepseek/.test(id)) return 65536;
    if (/qwen3|qwen2\.5|qwen2/.test(id)) return 32768;
    if (/qwen/.test(id)) return 32768;
    if (/llama-?3\.1|llama3\.1/.test(id)) return 131072;
    if (/mistral|mixtral/.test(id)) return 32768;
    return 0;
  }

  function parseContextField(m) {
    if (!m || typeof m !== 'object') return 0;
    var n = Number(m.context_length || m.max_model_len || m.context_window ||
                   m.max_context ||
                   (m.limit && (m.limit.context || m.limit.context_length)) ||
                   (m.top_provider && m.top_provider.context_length) ||
                   (m.meta && (m.meta.n_ctx || m.meta.max_model_len)) ||
                   (m.architecture && m.architecture.context_length) || 0);
    return n > 1024 ? Math.floor(n) : 0;
  }

  /* One UI ladder. Wire tokens differ per URL; map at send time.
     `default` = do not send an intensity field (endpoint native / unmodifiable). */
  var EFFORT_RANK = {
    default: -1,
    off: 0, none: 0, disabled: 0,
    low: 1, minimal: 1, min: 1,
    medium: 2, mid: 2,
    high: 3,
    xhigh: 4,
    max: 5
  };
  var EFFORT_UI = ['default', 'off', 'low', 'medium', 'high', 'max'];
  var QWEN_BUDGET = { low: 512, medium: 2048, high: 8192, max: 32768 };

  function normalizeEffort(v) {
    var s = String(v == null ? '' : v).toLowerCase().trim();
    if (!s) return 'default';
    if (s === 'none' || s === 'disabled' || s === 'false') return 'off';
    if (s === 'minimal' || s === 'min') return 'low';
    if (s === 'mid') return 'medium';
    if (s === 'extra-high' || s === 'extra_high' || s === 'extra high') return 'xhigh';
    return Object.prototype.hasOwnProperty.call(EFFORT_RANK, s) ? s : 'default';
  }

  function effortRank(v) {
    var n = normalizeEffort(v);
    return EFFORT_RANK[n] != null ? EFFORT_RANK[n] : -1;
  }

  /* Pick the closest token from `available` (provider vocabulary).
     Returns null for `default` or when there is nothing to send. */
  function mapEffort(wanted, available) {
    var w = normalizeEffort(wanted);
    if (w === 'default') return null;
    var list = [];
    if (Array.isArray(available)) {
      available.forEach(function (tok) {
        if (tok == null || tok === '') return;
        var s = String(tok);
        if (list.indexOf(s) === -1) list.push(s);
      });
    }
    if (!list.length) return null;
    var i, tok, d, r, best = null, bestD = 1e9, bestR = -1;
    var wr = effortRank(w);
    for (i = 0; i < list.length; i++) {
      tok = list[i];
      if (normalizeEffort(tok) === w) return tok;
    }
    if (wr < 0) return null;
    for (i = 0; i < list.length; i++) {
      tok = list[i];
      r = effortRank(tok);
      if (r < 0) continue;
      d = Math.abs(r - wr);
      if (d < bestD || (d === bestD && r > bestR)) {
        bestD = d;
        bestR = r;
        best = tok;
      }
    }
    return best;
  }

  function parseEffortList(m) {
    if (!m || typeof m !== 'object') return [];
    var out = [];
    function add(v) {
      if (v == null || v === '') return;
      var s = String(v);
      if (out.indexOf(s) === -1) out.push(s);
    }
    var raw = m.reasoning_options || m.reasoning_effort_options ||
              m.supported_reasoning_efforts || m.efforts;
    if (typeof raw === 'string') raw = [raw];
    if (Array.isArray(raw)) {
      raw.forEach(function (o) {
        if (o == null) return;
        if (typeof o === 'string') add(o);
        else if (Array.isArray(o.values) && (o.type === 'effort' || !o.type)) {
          o.values.forEach(add);
        }
      });
    }
    var params = m.supported_parameters || m.supported_params;
    if (typeof params === 'string') params = [params];
    return out;
  }

  function guessEffortList(id, style) {
    id = String(id || '').toLowerCase();
    if (style === 'glm' || /glm-?5/.test(id)) return ['low', 'high', 'max'];
    if (style === 'qwen') return ['off', 'low', 'medium', 'high', 'max'];
    if (style === 'openai' || style === 'openrouter' ||
        /^(o1|o3|o4|gpt-5)/.test(id) || /gpt-5/.test(id)) {
      return ['none', 'low', 'medium', 'high', 'xhigh'];
    }
    return [];
  }

  function protocolEffortList(style, meta, id) {
    if (meta && meta.efforts && meta.efforts.length) return meta.efforts;
    return guessEffortList(id, style);
  }

  function parseModelEntry(m) {
    if (!m) return null;
    if (typeof m === 'string') m = { id: m };
    var id = m.id || m.name || '';
    if (!id) return null;
    var params = m.supported_parameters || m.supported_params || [];
    if (typeof params === 'string') params = [params];
    var thinking = false;
    if (Array.isArray(params)) {
      thinking = params.indexOf('reasoning') !== -1 ||
                 params.indexOf('include_reasoning') !== -1 ||
                 params.indexOf('reasoning_effort') !== -1 ||
                 params.indexOf('enable_thinking') !== -1;
    }
    if (m.architecture && m.architecture.instruct_type === 'deepseek-r1') thinking = true;
    if (m.reasoning === true || m.thinking === true) thinking = true;
    var efforts = parseEffortList(m);
    if (efforts.length) thinking = true;
    var ro = m.reasoning_options;
    if (Array.isArray(ro)) {
      ro.forEach(function (o) {
        if (o && o.type === 'toggle') thinking = true;
      });
    }
    return {
      id: id,
      context: parseContextField(m) || guessContext(id),
      thinking: thinking,
      efforts: efforts
    };
  }

  function detectThinkingStyle(llm, meta, modelId) {
    var style = (llm && llm.thinkingStyle) || 'auto';
    if (style && style !== 'auto') return style;
    var url = String((llm && llm.baseUrl) || '');
    var id = String(modelId || (llm && llm.model) || (meta && meta.id) || '');
    if (meta && meta.style && meta.style !== 'auto') return meta.style;
    if (/openrouter\.ai/i.test(url)) return 'openrouter';
    if (/dashscope|aliyuncs/i.test(url)) return 'qwen';
    if (/bigmodel\.cn|zhipuai/i.test(url) || /glm-?5/i.test(id)) return 'glm';
    if (/qwq|qwen.*think/i.test(id)) return 'qwen';
    if (meta && meta.thinking) return /openrouter/i.test(url) ? 'openrouter' : 'openai';
    if (/^(o1|o3|o4|gpt-5)/i.test(id) || /reasoner|r1|qwq/i.test(id)) {
      return /qwen|dashscope/i.test(url + id) ? 'qwen' : 'openai';
    }
    return 'none';
  }

  function qwenBudget(mapped) {
    var n = normalizeEffort(mapped);
    if (n === 'off' || n === 'default') return 0;
    if (n === 'xhigh') n = 'max';
    return QWEN_BUDGET[n] || QWEN_BUDGET.medium;
  }

  function attachThinking(body, llm, meta) {
    var cred = resolveLlm(llm);
    var stylePref = (llm && llm.thinkingStyle) || 'auto';
    var mode = (llm && llm.thinking) || 'auto';
    if (cred.capabilities && cred.capabilities.onDevice && stylePref === 'auto' && mode !== 'on') {
      return body;
    }
    var id = String((cred && cred.model) || (llm && llm.model) || (body && body.model) || (meta && meta.id) || '');
    var style = detectThinkingStyle(llm, meta, id);
    var wanted = normalizeEffort(llm && llm.thinkingEffort);
    if (mode === 'off') wanted = 'off';
    if (style === 'none') return body;
    var available = protocolEffortList(style, meta, id);
    var mapped = mapEffort(wanted, available);

    if (wanted === 'default') {
      if (mode !== 'on') return body;
      if (style === 'qwen') {
        body.enable_thinking = true;
        return body;
      }
      if (style === 'glm') {
        body.thinking = { type: 'enabled' };
        return body;
      }
      return body;
    }

    if (style === 'openai') {
      if (mapped) body.reasoning_effort = mapped;
      return body;
    }
    if (style === 'openrouter') {
      if (mapped) body.reasoning = { effort: mapped };
      return body;
    }
    if (style === 'qwen') {
      if (wanted === 'off' || normalizeEffort(mapped) === 'off') {
        body.enable_thinking = false;
        return body;
      }
      body.enable_thinking = true;
      var budget = qwenBudget(mapped || wanted);
      if (budget > 0) body.thinking_budget = budget;
      return body;
    }
    if (style === 'glm') {
      body.thinking = { type: 'enabled' };
      if (mapped) body.reasoning_effort = mapped;
      return body;
    }
    return body;
  }

  var _modelMeta = null;

  var _warmupState = {
    status: 'idle',
    key: '',
    provider: '',
    model: '',
    backend: '',
    fallbackFrom: '',
    latencyMs: 0,
    coldMs: 0,
    prefillMs: 0,
    prefilled: false,
    at: 0,
    expiresAt: 0,
    detail: ''
  };
  var _warmupInflight = null;
  var _warmupListeners = [];
  var _lastMetrics = null;
  var _metricsListeners = [];

  function _recordMetrics(m) {
    _lastMetrics = m ? Object.assign({}, m) : null;
    var snap = _lastMetrics ? Object.assign({}, _lastMetrics) : null;
    _metricsListeners.slice().forEach(function (fn) {
      try { fn(snap); } catch (e) {}
    });
    return snap;
  }

  function _setWarmupState(patch) {
    var k;
    for (k in patch) {
      if (Object.prototype.hasOwnProperty.call(patch, k)) _warmupState[k] = patch[k];
    }
    var snap = Object.assign({}, _warmupState);
    _warmupListeners.slice().forEach(function (fn) {
      try { fn(snap); } catch (e) {}
    });
    return snap;
  }

  function _loopbackOrigin() {
    return typeof location !== 'undefined' &&
      /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(location.origin || ''));
  }

  function resolvedContext(llm) {
    var cred = resolveLlm(llm);
    var n = Number(llm && llm.contextWindow);
    if (n > 1024) return Math.floor(n);
    var mid = cred.model || (llm && llm.model);
    if (_modelMeta && _modelMeta.id === mid && _modelMeta.context > 1024) {
      return _modelMeta.context;
    }
    return guessContext(mid) || cred.defaultContext || 32768;
  }

  var Api = {
    EMOTIONS: EMOTIONS,
    ATTITUDES: ATTITUDES,
    MODE_TTS: MODE_TTS,
    MODE_PLAY_FX: MODE_PLAY_FX,
    parseTaggedReply: parseTaggedReply,
    buildSystemPrompt: buildSystemPrompt,
    screenTagLine: screenTagLine,
    withTurnCue: withTurnCue,
    formatHistoryReply: formatHistoryReply,
    extractState: extractState,
    isPlaceholderModel: isPlaceholderModel,
    estTokens: estTokens,
    guessContext: guessContext,
    parseModelEntry: parseModelEntry,
    detectThinkingStyle: detectThinkingStyle,
    attachThinking: attachThinking,
    normalizeEffort: normalizeEffort,
    mapEffort: mapEffort,
    EFFORT_UI: EFFORT_UI,
    setModelMeta: function (m) { _modelMeta = m || null; },
    /* fn() -> { emotion, attitude } — the host supplies what is on screen, so
       the protocol layer never reads the render layer. */
    setScreenState: function (fn) { _screenState = (typeof fn === 'function') ? fn : null; },
    resolvedContext: function () { return resolvedContext(Config.section('llm')); },
    _resolveLlm: resolveLlm,
    _useCompactPrompt: useCompactPrompt,
    /* test seam: which calls get rewritten onto the same-origin /_proxy
       (nsfw_intent_regression asserts serve.py + ryza://app both route) */
    _localProxy: localProxy,
    QWEN_DEFAULT_BASE: QWEN_DEFAULT_BASE,
    QWEN_TTS_MODELS: QWEN_TTS_MODELS,
    QWEN_TTS_VOICES: QWEN_TTS_VOICES,
    _qwenApiRoot: qwenApiRoot,
    _qwenTtsUrl: qwenTtsUrl,
    _qwenHttpsUrl: qwenHttpsUrl,
    _qwenTtsKind: qwenTtsKind,
    _qwenDefaultVoice: qwenDefaultVoice,
    FISH_DEFAULT_BASE: FISH_DEFAULT_BASE,
    FISH_MODERN_BASE: FISH_MODERN_BASE,
    FISH_DEFAULT_VOICE: FISH_DEFAULT_VOICE,
    FISH_TTS_MODELS: FISH_TTS_MODELS,
    _fishApiRoot: fishApiRoot,
    _fishApiStyle: fishApiStyle,
    _fishTtsUrl: fishTtsUrl,
    _fishVoiceFor: fishVoiceFor,
    FISH_DEFAULT_BASE: FISH_DEFAULT_BASE,
    FISH_MODERN_BASE: FISH_MODERN_BASE,
    FISH_LEGACY_BASE: FISH_LEGACY_BASE,
    _fishErrorMessage: fishErrorMessage,
    _fishLanguage: fishLanguage,
    _fishSampleUrls: fishSampleUrls,
    /* resolved per-mode TTS voice direction (base hint + mode layer) */
    ttsStyleFor: function (mode) { return ttsStyleFor(mode, Config.section('tts')); },
    /* speech input: stt.js gets this as an injected port */
    transcribe: transcribe,

    /* resolved reply language (auto = UI) */
    replyLang: function () {
      return (window.Langs && Langs.llm()) || 'ja';
    },

    /* ------------------------------------------------- translate channel
       Used when the TTS language differs from the reply language: the
       displayed text stays, the spoken text is re-voiced in another
       language by the same LLM. */
    translate: function (text, toLang) {
      if (!text || !toLang || toLang === Api.replyLang()) {
        return Promise.resolve(text);
      }
      var llm = Config.section('llm');
      if (!Config.llmReady()) return Promise.resolve(text);
      var cred = resolveLlm(llm);
      var body = {
        model: cred.model || 'local-model',
        messages: [
          { role: 'system', content: 'You are a translator for a Japanese anime game character (Ryza, cheerful young alchemist). Translate her line into ' + langName(toLang) + ', keeping the playful spoken tone, first-person feel and emotion. Output ONLY the translated line — no quotes, notes or tags.' },
          { role: 'user', content: text }
        ],
        temperature: 0.3,
        max_tokens: Math.max(80, (llm.maxTokens || 400))
      };
      if (useNativeBridge(cred)) {
        body._local = {
          provider: cred.id, modelPath: cred.modelPath,
          bundlePath: cred.bundlePath, backend: cred.backend, soc: cred.soc
        };
      }
      return request(llmEndpoint(cred, '/chat/completions'), body, cred.apiKey, 60000).then(function (j) {
        var c = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
        return (c && String(c).trim()) || text;
      }).catch(function () { return text; });
    },

    /* ------------------------------------------------------------- LLM */
    /* ---------------------------------------------------------- turn epoch
       Turn.newTurn / App own the decision to start a turn; this is the counter
       and the abort. Kept on Api because aborting the request is a transport
       concern — turn.js never learns what HTTP is. */
    turnEpoch: function () { return _epoch; },
    newTurn: function (reason) { _epoch++; abortInflight(reason); return _epoch; },
    isStale: function (e) { return e !== _epoch; },
    abortInflight: abortInflight,

    stopGeneration: function () {
      _epoch++;
      abortInflight('user_stop');
      try {
        var llm = Config.section('llm') || {};
        var cred = resolveLlm(llm);
        if (_loopbackOrigin() && useNativeBridge(cred)) {
          request('/_local_llm/cancel', {}, '', 2000).catch(function () {});
        }
      } catch (e) {}
      return true;
    },

    lastMetrics: function () {
      return _lastMetrics ? Object.assign({}, _lastMetrics) : null;
    },

    onMetrics: function (fn) {
      if (typeof fn !== 'function') return function () {};
      _metricsListeners.push(fn);
      return function () {
        var i = _metricsListeners.indexOf(fn);
        if (i >= 0) _metricsListeners.splice(i, 1);
      };
    },

    syncNativePrefs: function () {
      try {
        var llm = (window.Config && Config.section('llm')) || {};
        if (typeof window !== 'undefined' && window.RyzaLocalLlm &&
            typeof window.RyzaLocalLlm.setPrefs === 'function') {
          window.RyzaLocalLlm.setPrefs(JSON.stringify({
            importMode: llm.localImportMode || 'auto',
            autoUnloadLowMem: llm.autoUnloadLowMem !== false,
            autoBackendFallback: llm.autoBackendFallback !== false,
            validateQnnBundle: llm.validateQnnBundle !== false
          }));
          return true;
        }
      } catch (e) {}
      return false;
    },

    validateQnnBundle: function (path) {
      var p = String(path || '').trim();
      if (!p) return Promise.resolve({ ok: true, valid: false, detail: 'empty path' });
      if (!_loopbackOrigin()) return Promise.resolve({ ok: false, valid: false, detail: 'no local server' });
      return request('/_local_llm/validate', { path: p }, '', 5000)
        .catch(function (e) { return { ok: false, valid: false, detail: (e && e.message) || 'validation failed' }; });
    },

    chat: function (history, userText, opts) {
      var llm = Config.section('llm');
      if (!Config.llmReady()) return Promise.reject(new Error('NO_KEY'));
      var cred = resolveLlm(llm);
      opts = opts || {};
      /* A side call (dynamically generated quest text, the settings "test LLM"
         button) must not allocate an epoch. Allocating one aborted whatever the
         player had in flight, and App.say's own handler treats the resulting
         STALE as "superseded on purpose" and returns silently — so the player's
         message disappeared with no answer, no toast and no retry. `standalone`
         calls are neither tracked nor superseded.
         No epoch and not standalone (a boot greeting, an alarm line)? Then this
         call is its own turn and still gets stale protection. */
      var standalone = opts.standalone === true;
      var epoch = standalone ? null
                : ((opts.epoch != null) ? opts.epoch : Api.newTurn());
      var st = Config.section('state');
      var outLang = opts.lang || Api.replyLang();
      var mem = '';
      try { if (window.Memory) mem = Memory.promptBlock() || ''; } catch (e) { mem = ''; }
      /* 长期记忆（条目 + 摘要）独立于近窗卡片：digest 永远注入，条目按本轮
         用户说的话做相关度挑选。没有这一层，三个月前的约定就再也想不起来。 */
      try {
        if (window.LongTerm) {
          var lt = LongTerm.promptBlock(opts.cue || '');
          if (lt) mem = mem ? (mem + String.fromCharCode(10, 10) + lt) : lt;

        }
      } catch (e) { /* 记忆层不许拖垮对话 */ }
      var system = buildSystemPrompt(opts.mode || st.mode, opts.style || st.style,
                                     opts.rpgContext || '', outLang, opts.nsfwSection || '',
                                     opts.sceneSection || '', mem);
      var keep = Math.max(0, (llm.historyTurns || 12) * 2);
      var hist = (history || []).slice(-keep);
      var ctx = resolvedContext(llm);
      var reserve = Math.max(256, Number(llm.maxTokens) || 400) + 96;
      var budget = Math.max(1024, ctx - reserve);
      function pack(h) {
        return [{ role: 'system', content: system }]
          .concat(h)
          .concat([{ role: 'user', content: withTurnCue(userText, outLang) }]);
      }
      var used = estMessages(pack(hist));
      while (hist.length > 2 && used > budget) {
        hist = hist.slice(2);
        used = estMessages(pack(hist));
      }
      if (used > budget * 0.85) {
        try { if (window.Memory) Memory.notifyPressure(); } catch (e) {}
      }
      var modelId = cred.model || 'local-model';
      var body = {
        model: modelId, messages: pack(hist),
        temperature: Number(llm.temperature) || 0.9,
        max_tokens: Number(llm.maxTokens) || 400
      };
      attachThinking(body, llm, _modelMeta && _modelMeta.id === modelId ? _modelMeta : null);
      var native = useNativeBridge(cred);
      var useStream = typeof opts.onDelta === 'function' && llm.stream !== false && (!native || llm.nativeStream !== false);
      if (native) {
        body._local = {
          provider: cred.id, modelPath: cred.modelPath,
          bundlePath: cred.bundlePath, backend: cred.backend, soc: cred.soc,
          autoFallback: llm.autoBackendFallback !== false,
          stream: useStream
        };
      }
      var url = llmEndpoint(cred, '/chat/completions');
      var t0 = Date.now();
      if (useStream) body.stream = true;
      var req = useStream
        ? requestChatStream(url, body, cred.apiKey, undefined, epoch == null ? undefined : epoch, opts.onDelta)
        : request(url, body, cred.apiKey, undefined, epoch == null ? undefined : epoch);
      return req.then(function (j) {
        /* Interrupted / superseded while the request was in flight: the reply
           must not reach the caller at all (no history push, no face change,
           no speech). */
        if (epoch != null && Api.isStale(epoch)) throw staleError();
        var rawText = choiceText(j);
        var parsed = parseTaggedReply(rawText);
        if (j && j._streamed) parsed.streamed = true;
        var totalMs = Math.max(1, (j && j._meta && Number(j._meta.totalMs)) || (Date.now() - t0));
        var ttftMs = (j && j._meta && Number(j._meta.ttftMs)) || totalMs;
        var estTokens = Math.max(1, Math.round(String(rawText || '').length / 3));
        var tokPerSec = Number(((estTokens / totalMs) * 1000).toFixed(1));
        var usedBackend = (j && j._meta && j._meta.backend) || cred.backend || '';
        var fallbackFrom = (j && j._meta && j._meta.fallbackFrom) || '';
        parsed.metrics = _recordMetrics({
          provider: cred.id,
          model: modelId,
          backend: usedBackend,
          fallbackFrom: fallbackFrom,
          ttftMs: ttftMs,
          totalMs: totalMs,
          tokens: estTokens,
          tokPerSec: tokPerSec,
          streamed: !!(j && j._streamed),
          at: Date.now()
        });
        if (_warmupState.status === 'warm' && _warmupState.provider === cred.id) {
          var ka = Math.max(0, Number(llm.keepAliveSec != null ? llm.keepAliveSec : 300) || 0);
          _setWarmupState({
            backend: usedBackend || _warmupState.backend,
            fallbackFrom: fallbackFrom || _warmupState.fallbackFrom,
            expiresAt: ka > 0 ? (Date.now() + ka * 1000) : 0
          });
        }
        return parsed;
      });
    },

    /* Short completion without persona / tags / thinking — memory rollup. */
    complete: function (system, user, opts) {
      opts = opts || {};
      var llm = Config.section('llm');
      if (!Config.llmReady()) return Promise.reject(new Error('NO_KEY'));
      var cred = resolveLlm(llm);
      var body = {
        model: cred.model || 'local-model',
        messages: [
          { role: 'system', content: String(system || '') },
          { role: 'user', content: String(user || '') }
        ],
        temperature: opts.temperature != null ? opts.temperature : 0.2,
        max_tokens: opts.maxTokens || 280
      };
      if (useNativeBridge(cred)) {
        body._local = {
          provider: cred.id, modelPath: cred.modelPath,
          bundlePath: cred.bundlePath, backend: cred.backend, soc: cred.soc
        };
      }
      return request(llmEndpoint(cred, '/chat/completions'), body, cred.apiKey, opts.timeout || 60000).then(function (j) {
        return String(choiceText(j) || '').trim();
      });
    },

    listModels: function () {
      var llm = Config.section('llm');
      if (!Config.llmReady()) return Promise.reject(new Error('NO_KEY'));
      var cred = resolveLlm(llm);
      var native = useNativeBridge(cred);
      if (!native && !cred.baseUrl) return Promise.reject(new Error('NO_URL'));
      return requestGet(llmEndpoint(cred, '/models'), cred.apiKey, 20000)
        .then(function (j) {
          var raw = (j && (j.data || j.models || j.data && j.data.data)) || [];
          if (!Array.isArray(raw)) raw = [];
          var out = [];
          raw.forEach(function (m) {
            var e = parseModelEntry(m);
            if (e) out.push(e);
          });
          out.sort(function (a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
          var cur = out.filter(function (e) { return e.id === cred.model; })[0];
          _modelMeta = cur || (out[0] || null);
          return out;
        });
    },

    /* Probe on-device runtime (Android native bridge / dev server) + configured
       endpoint so Settings can report SoC, QNN HTP, and live local ports. */
    probeLocalLlm: function (providerId) {
      var llm = Config.section('llm') || {};
      var probeCfg = Object.assign({}, llm);
      if (providerId) probeCfg.provider = providerId;
      var cred = resolveLlm(probeCfg);
      var t0 = Date.now();
      var hw = null;
      try {
        if (typeof window !== 'undefined' && window.RyzaLocalLlm &&
            typeof window.RyzaLocalLlm.getHardwareInfo === 'function') {
          hw = JSON.parse(window.RyzaLocalLlm.getHardwareInfo());
        }
      } catch (e) {}

      var statusUrl = '/_local_llm/status';
      var statusP = (typeof fetch === 'function' && /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(location && location.origin || '')))
        ? fetch(statusUrl).then(function (r) { return r.ok ? r.json() : null; }).catch(function () { return null; })
        : Promise.resolve(null);

      var modelsP = cred.baseUrl
        ? requestGet(localProxy(upstreamUrl(cred.baseUrl, '/models')), cred.apiKey, 4000)
            .then(function (j) {
              var raw = (j && (j.data || j.models)) || [];
              return Array.isArray(raw) ? raw.map(parseModelEntry).filter(Boolean) : [];
            })
            .catch(function () { return null; })
        : Promise.resolve(null);

      return Promise.all([statusP, modelsP]).then(function (res) {
        var st = res[0];
        var models = res[1];
        var info = (st && st.hardware) || hw || null;
        return {
          ok: !!(models || (info && (info.litertSdkPresent || info.geniexSdkPresent || info.qnnHtpDetected))),
          reachable: !!models,
          provider: cred.id,
          baseUrl: cred.baseUrl,
          backend: cred.backend,
          hardware: info,
          servers: (st && st.servers) || null,
          models: models || [],
          latencyMs: Date.now() - t0
        };
      });
    },

    warmupState: function () {
      return Object.assign({}, _warmupState);
    },

    onWarmupState: function (fn) {
      if (typeof fn !== 'function') return function () {};
      _warmupListeners.push(fn);
      return function () {
        var i = _warmupListeners.indexOf(fn);
        if (i >= 0) _warmupListeners.splice(i, 1);
      };
    },

    warmupLlm: function (opts) {
      opts = opts || {};
      var llm = Config.section('llm') || {};
      if (!Config.llmReady()) {
        _setWarmupState({ status: 'idle', detail: '' });
        return Promise.reject(new Error('NO_KEY'));
      }
      var cred = resolveLlm(llm);
      var key = [cred.id, cred.mode, cred.baseUrl, cred.model,
                 cred.modelPath, cred.bundlePath, cred.backend].join('|');
      if (!opts.force && _warmupState.status === 'warm' && _warmupState.key === key) {
        return Promise.resolve(Api.warmupState());
      }
      if (!opts.force && _warmupInflight && _warmupInflight.key === key) {
        return _warmupInflight.promise;
      }

      var st = (typeof Config.section === 'function' && Config.section('state')) || {};
      var outLang = opts.lang || Api.replyLang();
      var doPrefill = llm.warmupPrefill !== false;
      var prefillSys = doPrefill ? staticPrompt(st.mode || 'chat', st.style || 'voice', outLang, false) : '';
      var t0 = Date.now();
      var native = useNativeBridge(cred);
      var keepSec = Math.max(0, Number(llm.keepAliveSec != null ? llm.keepAliveSec : 300) || 0);

      _setWarmupState({
        status: 'warming',
        key: key,
        provider: cred.id,
        model: cred.model || '',
        backend: cred.backend || '',
        fallbackFrom: '',
        expiresAt: 0,
        detail: ''
      });

      var p;
      if (native) {
        p = request('/_local_llm/warmup', {
          provider: cred.id,
          model: cred.model || '',
          modelPath: cred.modelPath || '',
          bundlePath: cred.bundlePath || '',
          backend: cred.backend || '',
          soc: cred.soc || 'auto',
          autoFallback: llm.autoBackendFallback !== false,
          keepAliveSec: keepSec,
          prefillPrompt: prefillSys
        }, '', 60000).then(function (j) {
          var now = Date.now();
          return _setWarmupState({
            status: 'warm',
            key: key,
            provider: cred.id,
            model: (j && j.model) || cred.model || '',
            backend: (j && j.backend) || cred.backend || '',
            fallbackFrom: (j && j.fallbackFrom) || '',
            latencyMs: (j && Number(j.totalMs)) || (now - t0),
            coldMs: (j && Number(j.coldMs)) || 0,
            prefillMs: (j && Number(j.prefillMs)) || 0,
            prefilled: !!(j && j.prefilled) || !!prefillSys,
            at: now,
            expiresAt: keepSec > 0 ? (now + keepSec * 1000) : 0,
            detail: (j && j.detail) || ''
          });
        });
      } else {
        if (!cred.baseUrl) {
          var noUrlErr = new Error('NO_URL');
          _setWarmupState({ status: 'error', detail: noUrlErr.message });
          return Promise.reject(noUrlErr);
        }
        var resolveModelP = cred.model
          ? Promise.resolve(cred.model)
          : requestGet(localProxy(upstreamUrl(cred.baseUrl, '/models')), cred.apiKey, 5000)
              .then(function (j) {
                var raw = (j && (j.data || j.models)) || [];
                var first = Array.isArray(raw) && raw[0] ? parseModelEntry(raw[0]) : null;
                return (first && first.id) || 'local-model';
              })
              .catch(function () { return 'local-model'; });

        p = resolveModelP.then(function (modelId) {
          var msgs = prefillSys
            ? [{ role: 'system', content: prefillSys }, { role: 'user', content: 'ok' }]
            : [{ role: 'user', content: 'ping' }];
          return request(localProxy(upstreamUrl(cred.baseUrl, '/chat/completions')), {
            model: modelId,
            messages: msgs,
            max_tokens: 1,
            temperature: 0
          }, cred.apiKey, 45000).then(function () {
            var now = Date.now();
            return _setWarmupState({
              status: 'warm',
              key: key,
              provider: cred.id,
              model: modelId,
              backend: cred.backend || '',
              fallbackFrom: '',
              latencyMs: now - t0,
              coldMs: 0,
              prefillMs: now - t0,
              prefilled: !!prefillSys,
              at: now,
              expiresAt: keepSec > 0 ? (now + keepSec * 1000) : 0,
              detail: ''
            });
          }).catch(function (err) {
            var hint = nativeSdkMissingHint(cred);
            if (hint && err && err.message) throw new Error(err.message + hint);
            throw err;
          });
        });
      }

      var wrapped = p.then(function (res) {
        if (_warmupInflight && _warmupInflight.promise === wrapped) _warmupInflight = null;
        return res;
      }, function (err) {
        if (_warmupInflight && _warmupInflight.promise === wrapped) _warmupInflight = null;
        _setWarmupState({
          status: 'error',
          key: key,
          provider: cred.id,
          model: cred.model || '',
          backend: cred.backend || '',
          latencyMs: Date.now() - t0,
          at: Date.now(),
          detail: (err && err.message) || String(err || 'warmup failed')
        });
        throw err;
      });
      _warmupInflight = { key: key, promise: wrapped };
      return wrapped;
    },

    unloadLocalLlm: function () {
      _warmupInflight = null;
      var p = _loopbackOrigin()
        ? request('/_local_llm/unload', {}, '', 5000).catch(function () { return { ok: true }; })
        : Promise.resolve({ ok: true });
      return p.then(function () {
        _setWarmupState({
          status: 'idle',
          key: '',
          fallbackFrom: '',
          latencyMs: 0,
          coldMs: 0,
          prefillMs: 0,
          prefilled: false,
          expiresAt: 0,
          detail: ''
        });
        return { ok: true };
      });
    },

    listLocalModels: function () {
      var saved = ((Config.section('llm') || {}).localModels || []).slice();
      var serverP = _loopbackOrigin()
        ? requestGet('/_local_llm/models', '', 4000)
            .then(function (j) { return (j && Array.isArray(j.data)) ? j.data : []; })
            .catch(function () { return []; })
        : Promise.resolve([]);
      return serverP.then(function (srv) {
        var out = [], seen = {};
        function add(item) {
          if (!item) return;
          var key = item.path || ((item.baseUrl || '') + '#' + (item.id || item.name || ''));
          if (!key || seen[key]) return;
          seen[key] = 1;
          out.push(item);
        }
        srv.forEach(add);
        saved.forEach(add);
        return out;
      });
    },

    uploadLocalModel: function (file, meta, onProgress) {
      meta = meta || {};
      if (!file || !file.name) return Promise.reject(new Error('NO_FILE'));
      if (!_loopbackOrigin()) return Promise.reject(new Error('NO_LOCAL_SERVER'));
      var url = '/_local_llm/upload?name=' + encodeURIComponent(file.name) +
                '&provider=' + encodeURIComponent(meta.provider || 'litertlm');
      return new Promise(function (resolve, reject) {
        var xhr = new XMLHttpRequest();
        xhr.open('POST', url, true);
        xhr.timeout = 600000;
        xhr.setRequestHeader('Content-Type', 'application/octet-stream');
        if (xhr.upload && typeof onProgress === 'function') {
          xhr.upload.onprogress = function (ev) {
            var total = (ev && ev.lengthComputable && ev.total) ? ev.total : (file.size || 0);
            var loaded = (ev && ev.loaded) || 0;
            var pct = total > 0 ? Math.min(100, Math.round((loaded / total) * 100)) : 0;
            try { onProgress({ loaded: loaded, total: total, pct: pct }); } catch (e) {}
          };
        }
        xhr.onload = function () {
          var j = null;
          try { j = JSON.parse(xhr.responseText); } catch (e) {}
          if (xhrJsonOk(xhr, j)) resolve(j);
          else reject(new Error(apiErrorMessage(j, xhr.status, xhr.responseText)));
        };
        xhr.onerror = function () { reject(transportError('net')); };
        xhr.ontimeout = function () { reject(transportError('timeout')); };
        xhr.send(file);
      });
    },

    deleteLocalModel: function (name) {
      if (!_loopbackOrigin() || !name) return Promise.resolve({ ok: true });
      return request('/_local_llm/delete', { name: name }, '', 5000).catch(function () { return { ok: false }; });
    },

    connectLocalEndpoint: function (opts) {
      opts = opts || {};
      var llmNow = Config.section('llm') || {};
      var prov = opts.provider || llmNow.provider || 'qnn_geniex';
      var modelPath = String(opts.modelPath || (prov === 'litertlm' ? llmNow.litertModelPath : '') || '').trim();
      var baseUrl = String(opts.baseUrl || '').trim();
      if (!baseUrl) {
        baseUrl = prov === 'litertlm' ? 'http://127.0.0.1:8080/v1'
                : (prov === 'qnn_geniex'
                    ? (opts.mode === 'genie_service' ? 'http://127.0.0.1:8910/v1' : 'http://127.0.0.1:18181/v1')
                    : 'http://127.0.0.1:11434/v1');
      }
      var candCred = resolveLlm(Object.assign({}, llmNow, {
        provider: prov,
        litertMode: opts.mode || llmNow.litertMode || 'auto',
        litertModelPath: modelPath,
        litertBaseUrl: baseUrl,
        litertBackend: opts.backend || llmNow.litertBackend || 'npu'
      }));
      if (prov === 'litertlm' && modelPath && opts.mode !== 'http') {
        if (useNativeBridge(candCred)) {
          var nativeName = String(opts.model || candCred.model || modelPath.replace(/\\/g, '/').split('/').pop() || 'local-model').trim();
          Config.set('llm.provider', 'litertlm');
          Config.set('llm.litertMode', opts.mode || 'auto');
          Config.set('llm.litertModelPath', modelPath);
          if (opts.backend) Config.set('llm.litertBackend', opts.backend);
          if (nativeName) Config.set('llm.litertModel', nativeName);
          var nlib = (llmNow.localModels || []).filter(function (it) {
            return !(it && it.path === modelPath);
          });
          nlib.unshift({
            id: nativeName,
            name: nativeName,
            provider: 'litertlm',
            path: modelPath,
            backend: opts.backend || llmNow.litertBackend || 'npu',
            addedAt: Date.now()
          });
          Config.set('llm.localModels', nlib.slice(0, 20));
          if (opts.warmup === false) {
            return Promise.resolve({ ok: true, provider: 'litertlm', baseUrl: '', model: nativeName, models: [{ id: nativeName }], warmup: null });
          }
          return Api.warmupLlm({ force: true }).then(function (w) {
            return { ok: true, provider: 'litertlm', baseUrl: '', model: nativeName, models: [{ id: nativeName }], warmup: w };
          });
        }
        if (opts.mode === 'native') {
          return Promise.reject(new Error('LiteRT-LM native runtime unavailable' + nativeSdkMissingHint(candCred)));
        }
      }
      return requestGet(localProxy(upstreamUrl(baseUrl, '/models')), opts.apiKey || '', 6000)
        .then(function (j) {
          var raw = (j && (j.data || j.models)) || [];
          var models = Array.isArray(raw) ? raw.map(parseModelEntry).filter(Boolean) : [];
          var picked = String(opts.model || (models[0] && models[0].id) || '').trim();
          Config.set('llm.provider', prov);
          if (prov === 'litertlm') {
            Config.set('llm.litertMode', opts.mode || 'http');
            Config.set('llm.litertBaseUrl', baseUrl);
            if (opts.backend) Config.set('llm.litertBackend', opts.backend);
            if (picked) Config.set('llm.litertModel', picked);
          } else if (prov === 'qnn_geniex') {
            Config.set('llm.qnnMode', opts.mode || (/8910/.test(baseUrl) ? 'genie_service' : 'geniex'));
            Config.set('llm.qnnBaseUrl', baseUrl);
            if (opts.backend) Config.set('llm.qnnBackend', opts.backend);
            if (opts.soc) Config.set('llm.qnnSoc', opts.soc);
            if (picked) Config.set('llm.qnnModel', picked);
          } else {
            Config.set('llm.baseUrl', baseUrl);
            if (picked) Config.set('llm.model', picked);
          }
          var lib = ((Config.section('llm') || {}).localModels || []).filter(function (it) {
            return !(it && it.baseUrl === baseUrl && it.id === (picked || baseUrl));
          });
          lib.unshift({
            id: picked || baseUrl,
            name: picked || baseUrl,
            provider: prov,
            baseUrl: baseUrl,
            backend: opts.backend || (prov === 'qnn_geniex' ? 'qnn-htp' : (prov === 'litertlm' ? 'npu' : 'http')),
            addedAt: Date.now()
          });
          Config.set('llm.localModels', lib.slice(0, 20));
          if (opts.warmup === false) {
            return { ok: true, provider: prov, baseUrl: baseUrl, model: picked, models: models, warmup: null };
          }
          return Api.warmupLlm({ force: true }).then(function (w) {
            return { ok: true, provider: prov, baseUrl: baseUrl, model: picked, models: models, warmup: w };
          });
        }, function (err) {
          var hint = nativeSdkMissingHint(candCred);
          if (hint && err && err.message) throw new Error(err.message + hint);
          throw err;
        });
    },

    /* DashScope-compatible hosts rarely put TTS ids on /v1/models, so this
       also tries compatible-mode, then filters to HTTP (non-realtime) speech
       models. Empty result is not a failure — the user can type any id. */
    listQwenTtsModels: function () {
      var tts = Config.section('tts');
      if (!tts.qwenApiKey) return Promise.reject(new Error('NO_KEY'));
      var root = qwenApiRoot(tts.qwenBaseUrl);
      var urls = [
        root + '/compatible-mode/v1/models',
        root + '/api/v1/models'
      ];
      function pull(i) {
        if (i >= urls.length) return Promise.resolve([]);
        return requestGet(localProxy(urls[i]), tts.qwenApiKey, 20000)
          .then(function (j) {
            var list = parseQwenModelList(j);
            if (list.length) return list;
            return pull(i + 1);
          })
          .catch(function () { return pull(i + 1); });
      }
      return pull(0);
    },

    /* ------------------------------------------------------------- TTS */
    /* Resolves to a Blob URL. Returns null when voice is disabled.
       provider: 'openai' (chat/completions + audio, MiMo-style),
       'qwen' (DashScope-compatible TTS), or 'fish' (Fish Audio Open API
       POST /speech/tts, binary audio). `mode` is the talk mode; `emotion` is
       the face currently on screen (Fish tags its delivery with it). */
    speak: function (text, lang, mode, emotion) {
      var tts = Config.section('tts');
      if (tts.mode === 'off') return Promise.resolve(null);
      mode = mode || (Config.section('state') || {}).mode || 'chat';
      /* Which credentials belong to which provider is declared in
         web/js/providers.js and resolved once here. The hand-written
         per-provider branches were what let a provider switch keep reading the
         previous endpoint (AUDIT 6.9). */
      var cred = Providers.credentials(tts);
      if (cred.capabilities.local) {
        var ttsLang = lang || (window.Langs ? Langs.tts() : 'ja');
        return Providers.speakLocal(cred, {
          text: text,
          lang: ttsLang,
          mode: mode,
          emotion: emotion,
          fetch: localFetch,
          onLoopbackOrigin: _loopbackOrigin(),
          fetchRefDataUrl: Api._fetchAsDataUrl
        });
      }
      if (cred.id === 'qwen') return Api._qwenSpeak(text, lang, mode);
      if (cred.id === 'fish') return Api._fishSpeak(text, lang, mode, emotion);
      if (!cred.apiKey) return Promise.reject(new Error('NO_KEY'));
      if (!tts.apiKey) return Promise.reject(new Error('NO_KEY'));

      var audio = { format: tts.format || 'wav' };
      if (tts.mode === 'clone') {
        audio.voice = 'pending';   // filled in below, once the wav is base64'd
      } else {
        audio.voice = cred.voice || 'Chloe';
      }

      var model = cred.model;
      /* The shipped defaults are placeholders; sending them yields the
         server's confusing "unsupported model tts-model". Fail locally with
         a clear, translated toast instead. */
      if (isPlaceholderModel(model)) {
        return Promise.reject(new Error('NO_MODEL'));
      }
      var styleHint = ttsStyleFor(mode, tts);

      function send(voiceField) {
        audio.voice = voiceField;
        return request(localProxy(upstreamUrl(cred.baseUrl, '/chat/completions')), {
          model: model,
          messages: [
            { role: 'user', content: styleHint },
            { role: 'assistant', content: text }
          ],
          audio: audio
        }, cred.apiKey, 180000).then(function (j) {
          var msg = j.choices && j.choices[0] && j.choices[0].message;
          var data = msg && msg.audio && msg.audio.data;
          if (!data) throw new Error('接口未返回音频');
          return Api._b64ToUrl(data, tts.format === 'mp3' ? 'audio/mpeg' : 'audio/wav');
        });
      }

      if (tts.mode === 'clone') {
        return Api._fetchAsDataUrl(tts.reference).then(send);
      }
      return send(audio.voice);
    },

    /* ------------------------------------------- Qwen / Bailian (DashScope) */
    _qwenSpeak: function (text, lang, mode) {
      var tts = Config.section('tts');
      if (!tts.qwenApiKey) return Promise.reject(new Error('NO_KEY'));
      var lg = lang || (window.Langs ? Langs.tts() : 'ja');
      var langType = window.Langs ? Langs.ttsLangType(lg) : 'Auto';
      var model = String(tts.qwenModel || 'qwen3-tts-flash').trim() || 'qwen3-tts-flash';
      var kind = qwenTtsKind(model);
      var voice = qwenDefaultVoice(model, tts.qwenVoice);
      var input = { text: text, voice: voice };
      if (kind === 'speech') {
        input.format = 'wav';
        input.sample_rate = 24000;
        if (/qwen-audio/i.test(model)) input.language_type = langType;
      } else {
        input.language_type = langType;
      }
      if (qwenWantsInstructions(model)) {
        var style = ttsStyleFor(mode || 'chat', tts);
        if (style) {
          if (kind === 'speech') input.instruction = style;
          else input.instructions = style;
        }
      }
      return request(localProxy(qwenTtsUrl(tts.qwenBaseUrl, model)), {
        model: model,
        input: input
      }, tts.qwenApiKey, 180000).then(function (j) {
        var aud = j && j.output && j.output.audio;
        var data = aud && String(aud.data || '').trim();
        var url = aud && aud.url;
        if (data) return Api._b64ToUrl(data, 'audio/wav');
        if (url) return Api._downloadUrl(url);
        throw new Error('Qwen TTS 未返回音频');
      });
    },

    /* DashScope often returns an http:// OSS URL. The local /_proxy only
       forwards https, and Android cleartext is blocked — rewrite first.
       Fish cached TTS URLs need the same Bearer key. */
    _downloadUrl: function (url, apiKey) {
      var headers = {};
      if (apiKey) headers.Authorization = 'Bearer ' + apiKey;
      return fetch(localProxy(qwenHttpsUrl(url)), { headers: headers }).then(function (r) {
        if (!r.ok) throw new Error('音频下载失败 HTTP ' + r.status);
        return r.blob();
      }).then(function (blob) { return URL.createObjectURL(blob); });
    },

    /* ------------------------------------------- Fish Audio Open API TTS */
    _fishSpeak: function (text, lang, mode, emotion) {
      var tts = Config.section('tts');
      if (!tts.fishApiKey) return Promise.reject(new Error('NO_KEY'));
      var root = fishApiRoot(tts.fishBaseUrl);
      var style = fishApiStyle(root);

      function synthModern(voice) {
        /* Current contract: engine in a header, voice as reference_id, and no
           instruction/emotion fields — the model does the delivery. */
        var body = {
          text: text,
          format: (tts.format === 'mp3') ? 'mp3' : 'wav'
        };
        if (voice) body.reference_id = voice;
        var model = String(tts.fishModel || '').trim() || FISH_MODERN_DEFAULT_MODEL;
        return requestAudio(localProxy(fishTtsUrl(tts.fishBaseUrl)), body, tts.fishApiKey, 180000,
                            { model: model },
                            function (st, raw, key) { return fishErrorMessage(st, raw, key, 'tts', root); });
      }

      function synthLegacy(voice) {
        var model = String(tts.fishModel || '').trim() || FISH_LEGACY_DEFAULT_MODEL;
        var lg = lang || (window.Langs ? Langs.tts() : 'ja');
        var body = {
          text: text,
          voiceId: voice,
          reference_id: voice,
          modelId: model,
          format: (tts.format === 'mp3') ? 'mp3' : 'wav'
        };
        var fishLang = fishLanguage(lg);
        if (fishLang) body.language = fishLang;
        if (fishWantsInstruction(model)) {
          var styleHint = ttsStyleFor(mode || 'chat', tts);
          if (styleHint) body.instruction = styleHint;
        }
        if (fishWantsEmotion(model)) {
          var emo = fishEmotion(emotion);
          if (emo) body.emotion = emo;
        }
        return requestAudio(localProxy(fishTtsUrl(tts.fishBaseUrl)), body, tts.fishApiKey, 180000,
                            null,
                            function (st, raw, key) { return fishErrorMessage(st, raw, key, 'tts', root); });
      }

      var synth = style === 'modern' ? synthModern : synthLegacy;
      var voice = fishVoiceFor(tts, mode);
      if (voice) return synth(voice);

      /* Empty voice on the CURRENT API is a working configuration: POST
         /v1/tts with the free engine and no reference_id answers with audio
         (measured live, 2026-09-21), Fish picks a default voice. Refusing here
         — which is what this used to do — made "paste the key, leave the rest
         blank" impossible on the very surface we recommend. */
      if (style === 'modern') return synth('');

      /* Auto-clone uploads local samples through the older Open API. */
      /* The clone runs first, so the voice id has to be read again afterwards:
         the resolved id lives in Config now, not in the snapshot above. */
      function synthAfterClone() {
        var now = {};
        try { now = Config.section('tts'); } catch (e) { now = tts; }
        return synth(fishVoiceFor(now, mode));
      }
      if (_fishCloneWait) return _fishCloneWait.then(synthAfterClone);
      _fishCloneWait = Api.fishCloneVoice().then(function (vid) {
        try { Config.set('tts.fishVoice', vid); } catch (e) {}
        _fishCloneWait = null;
        return vid;
      }, function (err) {
        _fishCloneWait = null;
        throw err;
      });
      return _fishCloneWait.then(synthAfterClone);
    },

    listFishVoices: function () {
      var tts = Config.section('tts');
      if (!tts.fishApiKey) return Promise.reject(new Error('NO_KEY'));
      var root = fishApiRoot(tts.fishBaseUrl);
      /* Two shapes again: the older Open API lists /voices with voiceId, the
         current one lists /model with _id (verified: it answers publicly with
         {items:[{_id,title,languages,…}]}). Both end up as {id,title}. */
      var modern = fishApiStyle(root) === 'modern';
      var url = modern
        ? root + '/model?page_size=100&page_number=1'
        : root + '/voices?pageSize=100&includePersonal=true';
      return requestGet(localProxy(url), tts.fishApiKey, 20000,
                       function (st, raw, key) { return fishErrorMessage(st, raw, key, 'voices', root); })
        .then(function (j) {
          var items = (j && j.items) || [];
          var out = [], seen = {};
          items.forEach(function (it) {
            if (!it) return;
            var id = it.voiceId || it.voice_id || it.id || it._id;
            if (!id || seen[id]) return;
            seen[id] = 1;
            out.push({ id: id, title: it.title || it.name || id });
          });
          return out;
        });
    },

    fishCloneVoice: function () {
      var tts = Config.section('tts');
      if (!tts.fishApiKey) return Promise.reject(new Error('NO_KEY'));
      /* The current API builds a voice from /file + /model and needs the account
         to own it; uploading local samples is only the older Open API's move.
         Refusing with the next step beats a 404 from a path that does not exist
         there. */
      if (fishApiStyle(fishApiRoot(tts.fishBaseUrl)) === 'modern') {
        return Promise.reject(new Error(
          'Fish Audio（api.fish.audio）不支持本地样本自动克隆——请在 fish.audio 里创建音色，把它的 id 填到「Fish 音色」'));
      }
      return Promise.all(fishSampleUrls().map(function (url) {
        return fetch(url).then(function (r) {
          if (!r.ok) return null;
          return r.blob().then(function (blob) {
            if (!blob || !blob.size) return null;
            return { blob: blob, name: url.split('/').pop() || 'sample.wav' };
          });
        }).catch(function () { return null; });
      })).then(function (parts) {
        var files = parts.filter(Boolean);
        var wavs = files.filter(function (f) { return /\.wav$/i.test(f.name); });
        if (wavs.length) files = wavs;
        if (!files.length) {
          throw new Error('找不到本地莱莎原声（需要 assets/audio/prologue/jp/*.m4a 或 voice/ryza_wav/*.wav）');
        }
        var fd = new FormData();
        fd.append('name', 'ryza');
        fd.append('description', 'Local Ryza prologue clone');
        fd.append('visibility', 'private');
        fd.append('languages', JSON.stringify(['ja', 'zh', 'en']));
        files.forEach(function (f) { fd.append('audioFiles', f.blob, f.name); });
        return requestForm(localProxy(fishApiRoot(tts.fishBaseUrl) + '/voices'),
                           fd, tts.fishApiKey, 180000,
                           function (st, raw, key) {
                             return fishErrorMessage(st, raw, key, 'clone', fishApiRoot(tts.fishBaseUrl));
                           });
      }).then(function (j) {
        var vid = j && (j.voiceId || j.voice_id);
        if (!vid) throw new Error(apiErrorMessage(j, 200, '') || '未返回 voiceId');
        return vid;
      });
    },

    /* 声音复刻: register the shipped Ryza reference wav (data URI — the
       endpoint accepts base64 data URIs, no public hosting needed) and
       return the voice_id. target_model must match the synthesis model. */
    qwenCloneVoice: function () {
      var tts = Config.section('tts');
      if (!tts.qwenApiKey) return Promise.reject(new Error('NO_KEY'));
      var target = String(tts.qwenCloneTarget || 'qwen3-tts-vc-2026-01-22').trim();
      return Api._fetchAsDataUrl(tts.reference).then(function (dataUri) {
        return request(localProxy(qwenTtsUrl(tts.qwenBaseUrl, 'voice-enrollment')), {
          model: 'voice-enrollment',
          input: {
            action: 'create_voice',
            target_model: target,
            prefix: 'ryza',
            preferred_name: 'ryza',
            url: dataUri
          }
        }, tts.qwenApiKey, 120000);
      }).then(function (j) {
        var out = j && j.output;
        var vid = out && (out.voice_id || out.voice);
        if (!vid) throw new Error(apiErrorMessage(j, 200, '') || '未返回 voice_id');
        return vid;
      });
    },

    probeLocalTts: function () {
      if (!_loopbackOrigin()) return Promise.resolve({ sherpaSdkPresent: false, androidTtsReady: false, models: [] });
      return requestGet('/_local_tts/status', '', 4000).catch(function () {
        return { sherpaSdkPresent: false, androidTtsReady: false, models: [] };
      });
    },

    scanLocalTtsModels: function () {
      if (!_loopbackOrigin()) return Promise.resolve([]);
      return requestGet('/_local_tts/models', '', 4000).catch(function () { return []; });
    },

    unloadLocalTts: function () {
      if (!_loopbackOrigin()) return Promise.resolve({ ok: true });
      return request('/_local_tts/unload', {}, '', 3000).catch(function () { return { ok: false }; });
    },

    _b64ToUrl: function (b64, mime) {
      var bin = atob(b64), arr = new Uint8Array(bin.length), i;
      for (i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
      return URL.createObjectURL(new Blob([arr], { type: mime }));
    },

    /* Reference audio must reach the API as `data:audio/wav;base64,...`. */
    _fetchAsDataUrl: function (path) {
      return fetch(path).then(function (r) {
        if (!r.ok) throw new Error('无法读取参考音频：' + path);
        return r.arrayBuffer();
      }).then(function (buf) {
        var bytes = new Uint8Array(buf), s = '', i;
        for (i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]);
        return 'data:audio/wav;base64,' + btoa(s);
      });
    }
  };

  global.Api = Api;
})(window);
