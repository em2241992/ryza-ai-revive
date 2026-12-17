/* Settings & save slots: organized category tabs + collapsible cards for AI
   engines (OpenAI / LiteRT-LM / Qualcomm QNN & GenieX), Voice/Speech, Memory,
   Language Matrix, Display & Performance, World, and Data management.

   Layer: ui. Reads Config and module getters, writes Config via Config.set /
   App delegates. Keeps Settings.buildSettings / buildCharaForm / _renderSlots /
   _testLlm / _testTts public contracts intact for App and boot_smoke.js. */
(function (global) {
  'use strict';

  var SAVE_KEY = 'ryza.saves.v1';

  function makeCard(wrap, key, title, badgeText, defaultOpen) {
    var openMap = Settings._openSections;
    var isOpen = Object.prototype.hasOwnProperty.call(openMap, key)
      ? !!openMap[key] : !!defaultOpen;
    var det = document.createElement('details');
    det.className = 'cfg-card';
    det.setAttribute('data-cfg', key);
    if (isOpen) det.open = true;

    var sum = document.createElement('summary');
    sum.className = 'cfg-sum';
    var t = document.createElement('span');
    t.className = 'cfg-sum-title';
    t.textContent = title;
    sum.appendChild(t);
    if (badgeText) {
      var b = document.createElement('span');
      b.className = 'cfg-badge';
      b.textContent = badgeText;
      sum.appendChild(b);
    }
    det.appendChild(sum);

    var body = document.createElement('div');
    body.className = 'cfg-body';
    det.appendChild(body);
    det.addEventListener('toggle', function () {
      Settings._openSections[key] = det.open;
    });
    wrap.appendChild(det);
    return body;
  }

  function makeGrid(wrap, cols) {
    var g = document.createElement('div');
    g.className = cols === 3 ? 'field-grid field-grid-3' : 'field-grid field-grid-2';
    wrap.appendChild(g);
    return g;
  }

  function makeSubDetails(wrap, title, defaultOpen, key) {
    var subMap = Settings._openSubs || {};
    var isOpen = (key && Object.prototype.hasOwnProperty.call(subMap, key))
      ? !!subMap[key] : !!defaultOpen;
    var det = document.createElement('details');
    det.className = 'cfg-sub';
    if (key) det.setAttribute('data-sub', key);
    if (isOpen) det.open = true;
    var sum = document.createElement('summary');
    sum.textContent = title;
    det.appendChild(sum);
    var body = document.createElement('div');
    body.className = 'cfg-sub-body';
    det.appendChild(body);
    if (key) {
      det.addEventListener('toggle', function () {
        Settings._openSubs[key] = det.open;
      });
    }
    wrap.appendChild(det);
    return body;
  }

  var Settings = {
    _activeTab: 'all',
    _openSections: { ai: true },
    _openSubs: {},
    _lastProbe: null,

    _aiBadge: function (llm, T) {
      var p = (llm && llm.provider) || 'openai';
      if (p === 'litertlm') {
        return 'LiteRT-LM · ' + String(llm.litertBackend || 'npu').toUpperCase();
      }
      if (p === 'qnn_geniex') {
        return 'QNN / GenieX · ' + String(llm.qnnBackend || 'qnn-htp').toUpperCase();
      }
      return (llm && llm.model) ? llm.model : T('settings.llm.provider.openai');
    },

    _renderProbeBox: function (host, T) {
      if (!host) return;
      host.innerHTML = '';
      var r = Settings._lastProbe;
      if (!r) { host.classList.add('hidden'); return; }
      host.classList.remove('hidden');
      host.classList.toggle('ok', !!(r.ok || r.reachable));
      var lines = [];
      if (r.checking) {
        host.textContent = T('settings.probe.checking');
        return;
      }
      if (r.hardware) {
        var hw = r.hardware;
        var hwParts = [];
        if (hw.soc) hwParts.push('SoC: ' + hw.soc);
        if (hw.qnnHtpDetected) hwParts.push('QNN HTP: OK');
        if (hw.litertSdkPresent) hwParts.push('LiteRT-LM SDK: OK');
        if (hw.geniexSdkPresent) hwParts.push('GenieX SDK: OK');
        if (hwParts.length) lines.push(hwParts.join(' · '));
      }
      if (r.servers) {
        var sv = [];
        if (r.servers.geniex) sv.push('GenieX :18181');
        if (r.servers.genie_service) sv.push('GenieAPI :8910');
        if (r.servers.litertlm_http) sv.push('LiteRT :8080');
        lines.push(sv.length ? ('Live: ' + sv.join(', ')) : T('settings.probe.offline'));
      }
      if (r.reachable) {
        lines.push(T('settings.probe.ready') + ' (' + r.latencyMs + 'ms, ' + r.models.length + ' models)');
      } else if (!r.servers && !r.ok) {
        lines.push(T('settings.probe.offline'));
      }
      host.textContent = lines.join('\n') || T('settings.probe.offline');
    },

    _runProbe: function (host, T) {
      Settings._lastProbe = { checking: true };
      Settings._renderProbeBox(host, T);
      if (!window.Api || typeof Api.probeLocalLlm !== 'function') {
        Settings._lastProbe = { ok: false };
        Settings._renderProbeBox(host, T);
        return;
      }
      Api.probeLocalLlm().then(function (res) {
        Settings._lastProbe = res;
        Settings._renderProbeBox(host, T);
      }).catch(function () {
        Settings._lastProbe = { ok: false };
        Settings._renderProbeBox(host, T);
      });
    },

    _formatBytes: function (n) {
      var b = Number(n) || 0;
      if (!b) return '';
      if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
      if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
      return Math.max(1, Math.round(b / 1024)) + ' KB';
    },

    _saveToLibrary: function (entry) {
      if (!entry) return;
      var cur = ((Config.section('llm') || {}).localModels || []).filter(function (x) {
        if (!x) return false;
        if (entry.path && x.path === entry.path) return false;
        if (entry.baseUrl && x.baseUrl === entry.baseUrl && x.id === entry.id) return false;
        return true;
      });
      cur.unshift(entry);
      Config.set('llm.localModels', cur.slice(0, 20));
    },

    _pickTtsModelArchive: function (T) {
      if (typeof window !== 'undefined' && window.RyzaLocalTts &&
          typeof window.RyzaLocalTts.pickModelArchive === 'function') {
        window.__ryzaOnTtsModelPicked = function (dirPath, err) {
          if (err) { App.toast(err, true); return; }
          if (!dirPath) return;
          Config.set('tts.provider', 'sherpa_onnx');
          Config.set('tts.sherpaModelDir', dirPath);
          if (Config.section('tts').mode === 'off') Config.set('tts.mode', 'clone');
          App.toast(T('settings.local.uploadOk'));
          Settings.buildSettings();
        };
        window.RyzaLocalTts.pickModelArchive();
        return;
      }
      App.toast(T('settings.sherpa.statusMissing'), true);
    },

    _pickTtsRefAudio: function (fieldPath, T) {
      if (typeof window !== 'undefined' && window.RyzaLocalTts &&
          typeof window.RyzaLocalTts.pickReferenceAudio === 'function') {
        window.__ryzaOnTtsRefPicked = function (filePath, err) {
          if (err) { App.toast(err, true); return; }
          if (!filePath) return;
          Config.set(fieldPath, filePath);
          App.toast(I18n.t('toast.saved'));
          Settings.buildSettings();
        };
        window.RyzaLocalTts.pickReferenceAudio();
        return;
      }
      App.toast(T('settings.sherpa.statusMissing'), true);
    },

    _pickLocalModelFile: function (T, progEl) {
      if (window.Api && typeof Api.syncNativePrefs === 'function') Api.syncNativePrefs();
      var llm = Config.section('llm') || {};
      var targetProv = (llm.provider === 'qnn_geniex') ? 'qnn_geniex' : 'litertlm';
      if (typeof window !== 'undefined' && window.RyzaLocalLlm &&
          typeof window.RyzaLocalLlm.pickModelFile === 'function') {
        window.__ryzaOnModelImportProgress = function (pct, copied, total, name) {
          var box = progEl || document.getElementById('llm-upload-prog');
          if (!box) return;
          box.classList.remove('hidden');
          var sz = total ? (' · ' + Settings._formatBytes(copied) + ' / ' + Settings._formatBytes(total)) : '';
          box.textContent = T('settings.local.uploading') + (name || '') + ' (' + (pct || 0) + '%' + sz + ')';
        };
        window.__ryzaOnModelPicked = function (path, err) {
          var box = progEl || document.getElementById('llm-upload-prog');
          if (box) box.classList.add('hidden');
          if (err) { App.toast(err, true); return; }
          if (!path) return;
          var base = String(path).replace(/\\/g, '/').split('/').pop() || 'local-model';
          Config.set('llm.provider', targetProv);
          if (targetProv === 'qnn_geniex') {
            Config.set('llm.qnnBundlePath', path);
            if (!Config.section('llm').qnnModel) Config.set('llm.qnnModel', base);
          } else {
            Config.set('llm.litertModelPath', path);
            if (!Config.section('llm').litertModel) Config.set('llm.litertModel', base);
          }
          Settings._saveToLibrary({
            id: base, name: base, provider: targetProv,
            path: path, backend: targetProv === 'litertlm' ? (llm.litertBackend || 'npu') : (llm.qnnBackend || 'qnn-htp'),
            addedAt: Date.now()
          });
          App.toast(T('settings.local.uploadOk'));
          if (App.updateHud) App.updateHud();
          Settings.buildSettings();
          if (window.Api && Api.warmupLlm) {
            Api.warmupLlm({ force: true }).catch(function () {});
          }
        };
        window.RyzaLocalLlm.pickModelFile();
        return;
      }
      var inp = document.createElement('input');
      inp.type = 'file';
      inp.accept = '.litertlm,.task,.gguf,.bin,.json';
      inp.onchange = function () {
        var f = inp.files && inp.files[0];
        if (!f) return;
        if (window.Api && typeof Api.uploadLocalModel === 'function') {
          if (progEl) {
            progEl.classList.remove('hidden');
            progEl.textContent = T('settings.local.uploading') + f.name + ' (0%)';
          }
          Api.uploadLocalModel(f, { provider: targetProv }, function (p) {
            if (progEl) progEl.textContent = T('settings.local.uploading') + f.name + ' (' + p.pct + '%)';
          }).then(function (res) {
            if (progEl) progEl.classList.add('hidden');
            var modelPath = (res && res.path) || f.name;
            var modelName = (res && res.name) || f.name;
            Config.set('llm.provider', targetProv);
            if (targetProv === 'qnn_geniex') {
              Config.set('llm.qnnBundlePath', modelPath);
              if (!Config.section('llm').qnnModel) Config.set('llm.qnnModel', modelName);
            } else {
              Config.set('llm.litertModelPath', modelPath);
              if (!Config.section('llm').litertModel) Config.set('llm.litertModel', modelName);
            }
            Settings._saveToLibrary({
              id: modelName, name: modelName, provider: targetProv,
              path: modelPath, size: (res && res.size) || f.size || 0,
              backend: targetProv === 'litertlm' ? (llm.litertBackend || 'npu') : (llm.qnnBackend || 'qnn-htp'),
              addedAt: Date.now()
            });
            App.toast(T('settings.local.uploadOk'));
            if (App.updateHud) App.updateHud();
            Settings.buildSettings();
            if (Api.warmupLlm) Api.warmupLlm({ force: true }).catch(function () {});
          }).catch(function (e) {
            if (progEl) progEl.classList.add('hidden');
            /* Static origin without local upload endpoint still records the model name */
            if (e && e.message === 'NO_LOCAL_SERVER') {
              Config.set('llm.provider', targetProv);
              Config.set('llm.litertModelPath', f.name);
              if (!Config.section('llm').litertModel) Config.set('llm.litertModel', f.name);
              Settings._saveToLibrary({
                id: f.name, name: f.name, provider: targetProv,
                path: f.name, size: f.size || 0, addedAt: Date.now()
              });
              App.toast(T('toast.saved'));
              Settings.buildSettings();
              return;
            }
            App.toast(T('settings.local.uploadFail') + ((e && e.message) || ''), true);
          });
        }
      };
      inp.click();
    },

    _renderWarmupStatus: function (el, T) {
      if (!el) return;
      var ws = (window.Api && Api.warmupState) ? Api.warmupState() : { status: 'idle' };
      el.className = 'warmup-status ' + (ws.status || 'idle');
      if (ws.status === 'warming') {
        el.textContent = T('settings.warmup.warming');
      } else if (ws.status === 'warm') {
        var meta = [];
        if (ws.latencyMs) meta.push(ws.latencyMs + 'ms');
        if (ws.prefilled) meta.push('KV');
        if (ws.fallbackFrom) meta.push(String(ws.fallbackFrom).toUpperCase() + '→' + String(ws.backend || '').toUpperCase());
        else if (ws.backend) meta.push(String(ws.backend).toUpperCase());
        if (ws.expiresAt && ws.expiresAt > Date.now()) {
          var remS = Math.max(1, Math.round((ws.expiresAt - Date.now()) / 1000));
          meta.push(remS >= 60 ? Math.ceil(remS / 60) + 'm left' : remS + 's left');
        }
        el.textContent = T('settings.warmup.warm') + (meta.length ? ' · ' + meta.join(' · ') : '');
      } else if (ws.status === 'error') {
        el.textContent = T('settings.warmup.err') + (ws.detail || '');
      } else {
        el.textContent = T('settings.warmup.idle');
      }
    },

    _connectPreset: function (opts, T) {
      if (!window.Api || typeof Api.connectLocalEndpoint !== 'function') return;
      App.toast(T('settings.probe.checking'));
      Api.connectLocalEndpoint(opts).then(function (res) {
        App.toast(T('settings.local.connectOk') + (res.model || res.baseUrl));
        if (App.updateHud) App.updateHud();
        Settings.buildSettings();
      }).catch(function (e) {
        App.toast(T('settings.local.connectFail') + ((e && e.message) || ''), true);
        Settings.buildSettings();
      });
    },

    _renderLocalManager: function (aiBody, llm, T) {
      var autoOpen = llm.provider !== 'openai' || !!(llm.localModels && llm.localModels.length);
      var box = makeSubDetails(aiBody, T('settings.local.mgr'), autoOpen, 'localMgr');

      var progEl = document.createElement('div');
      progEl.id = 'llm-upload-prog';
      progEl.className = 'upload-prog hidden';

      var actRow = document.createElement('div');
      actRow.className = 'btn-row compact';
      var bUp = document.createElement('button');
      bUp.type = 'button'; bUp.className = 'btn';
      bUp.textContent = T('settings.local.upload');
      bUp.onclick = function () { Settings._pickLocalModelFile(T, progEl); };

      var bConn = document.createElement('button');
      bConn.type = 'button'; bConn.className = 'btn';
      bConn.textContent = T('settings.local.connectBtn');
      bConn.onclick = function () {
        var cred = (window.Api && Api._resolveLlm) ? Api._resolveLlm(Config.section('llm')) : llm;
        Settings._connectPreset({
          provider: cred.id || llm.provider || 'openai',
          baseUrl: cred.baseUrl || llm.baseUrl,
          model: cred.model,
          modelPath: cred.modelPath || llm.litertModelPath,
          bundlePath: cred.bundlePath || llm.qnnBundlePath,
          mode: cred.mode,
          backend: cred.backend,
          soc: cred.soc,
          warmup: true
        }, T);
      };
      actRow.appendChild(bUp);
      actRow.appendChild(bConn);
      box.appendChild(actRow);
      box.appendChild(progEl);

      /* One-tap local endpoint presets with live server status dots */
      var presets = document.createElement('div');
      presets.className = 'chips';
      var dotRefs = [];
      [
        { key: 'geniex', label: 'GenieX :18181', provider: 'qnn_geniex', mode: 'geniex', baseUrl: 'http://127.0.0.1:18181/v1', backend: 'qnn-htp' },
        { key: 'genie_service', label: 'GenieAPI :8910', provider: 'qnn_geniex', mode: 'genie_service', baseUrl: 'http://127.0.0.1:8910/v1', backend: 'qnn-htp' },
        { key: 'litertlm_http', label: 'LiteRT :8080', provider: 'litertlm', mode: 'http', baseUrl: 'http://127.0.0.1:8080/v1', backend: 'npu' },
        { key: 'ollama', label: 'Ollama :11434', provider: 'openai', baseUrl: 'http://127.0.0.1:11434/v1', backend: 'http' }
      ].forEach(function (pr) {
        var ch = document.createElement('button');
        ch.type = 'button';
        ch.className = 'chip';
        var dot = document.createElement('span');
        dot.className = 'srv-dot';
        dot.setAttribute('data-srv', pr.key);
        var txt = document.createElement('span');
        txt.textContent = pr.label;
        ch.appendChild(dot);
        ch.appendChild(txt);
        ch.onclick = function () { Settings._connectPreset(pr, T); };
        presets.appendChild(ch);
        dotRefs.push({ key: pr.key, dot: dot });
      });
      box.appendChild(presets);
      if (typeof fetch === 'function' && typeof location !== 'undefined' &&
          /^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(location.origin || ''))) {
        fetch('/_local_llm/status').then(function (r) { return r.ok ? r.json() : null; }).then(function (st) {
          var sv = st && st.servers;
          if (!sv) return;
          dotRefs.forEach(function (d) {
            if (!Object.prototype.hasOwnProperty.call(sv, d.key)) return;
            d.dot.classList.toggle('online', !!sv[d.key]);
            d.dot.classList.toggle('offline', !sv[d.key]);
          });
        }).catch(function () {});
      }

      /* Warmup bar */
      var warmWrap = document.createElement('div');
      warmWrap.className = 'warmup-bar';
      var warmStat = document.createElement('div');
      warmStat.id = 'llm-warmup-status';
      Settings._renderWarmupStatus(warmStat, T);
      var warmBtns = document.createElement('div');
      warmBtns.className = 'warmup-actions';
      var bWarm = document.createElement('button');
      bWarm.type = 'button'; bWarm.className = 'mini-btn primary';
      bWarm.textContent = T('settings.warmup.btn');
      bWarm.onclick = function () {
        if (!window.Api || !Api.warmupLlm) return;
        Settings._renderWarmupStatus(warmStat, T);
        var unsub = Api.onWarmupState ? Api.onWarmupState(function () {
          Settings._renderWarmupStatus(warmStat, T);
        }) : null;
        Api.warmupLlm({ force: true }).then(function (w) {
          if (unsub) unsub();
          Settings._renderWarmupStatus(warmStat, T);
          App.toast(T('settings.warmup.warm') + ' (' + (w.latencyMs || 0) + 'ms)');
        }).catch(function (e) {
          if (unsub) unsub();
          Settings._renderWarmupStatus(warmStat, T);
          App.toast(T('settings.warmup.err') + ((e && e.message) || ''), true);
        });
      };
      var bUnload = document.createElement('button');
      bUnload.type = 'button'; bUnload.className = 'mini-btn';
      bUnload.textContent = T('settings.warmup.unload');
      bUnload.onclick = function () {
        if (window.Api && Api.unloadLocalLlm) {
          Api.unloadLocalLlm().then(function () {
            Settings._renderWarmupStatus(warmStat, T);
          });
        }
      };
      warmBtns.appendChild(bWarm);
      warmBtns.appendChild(bUnload);
      warmWrap.appendChild(warmStat);
      warmWrap.appendChild(warmBtns);
      box.appendChild(warmWrap);

      /* Saved / uploaded / discovered model library */
      var listHost = document.createElement('div');
      listHost.className = 'model-lib';
      box.appendChild(listHost);

      function renderList(items) {
        listHost.innerHTML = '';
        if (!items || !items.length) {
          var empty = document.createElement('div');
          empty.className = 'hint';
          empty.textContent = T('settings.local.empty');
          listHost.appendChild(empty);
          return;
        }
        var liveLlm = Config.section('llm') || llm;
        var liveCred = (window.Api && Api._resolveLlm) ? Api._resolveLlm(liveLlm) : liveLlm;
        items.forEach(function (it) {
          var isActive = (liveCred.modelPath && it.path && liveCred.modelPath === it.path) ||
                         (!it.path && liveCred.baseUrl && it.baseUrl === liveCred.baseUrl &&
                          (liveCred.model === it.id || liveCred.model === it.name || (!liveCred.model && !it.id)));
          var row = document.createElement('div');
          row.className = 'model-lib-row' + (isActive ? ' active' : '');
          var info = document.createElement('div');
          info.className = 'model-lib-info';
          var nameEl = document.createElement('div');
          nameEl.className = 'model-lib-name';
          nameEl.textContent = it.name || it.id || it.path || it.baseUrl;
          var subEl = document.createElement('div');
          subEl.className = 'model-lib-sub';
          var bits = [];
          if (it.provider) bits.push(it.provider);
          if (it.backend) bits.push(String(it.backend).toUpperCase());
          if (it.size) bits.push(Settings._formatBytes(it.size));
          if (it.source) bits.push(it.source);
          if (it.baseUrl) bits.push(it.baseUrl);
          subEl.textContent = bits.join(' · ');
          info.appendChild(nameEl);
          info.appendChild(subEl);

          var actionEl;
          if (isActive) {
            actionEl = document.createElement('span');
            actionEl.className = 'active-pill';
            actionEl.textContent = T('settings.local.active');
          } else {
            actionEl = document.createElement('button');
            actionEl.type = 'button'; actionEl.className = 'mini-btn primary';
            actionEl.textContent = T('settings.local.use');
            actionEl.onclick = function () {
              var prov = it.provider || 'litertlm';
              Config.set('llm.provider', prov);
              if (prov === 'litertlm') {
                if (it.path) {
                  Config.set('llm.litertMode', 'auto');
                  Config.set('llm.litertModelPath', it.path);
                }
                if (it.baseUrl) Config.set('llm.litertBaseUrl', it.baseUrl);
                Config.set('llm.litertModel', it.id || it.name || '');
              } else if (prov === 'qnn_geniex') {
                if (it.path) Config.set('llm.qnnBundlePath', it.path);
                if (it.baseUrl) Config.set('llm.qnnBaseUrl', it.baseUrl);
                Config.set('llm.qnnModel', it.id || it.name || '');
              } else {
                if (it.baseUrl) Config.set('llm.baseUrl', it.baseUrl);
                if (it.id || it.name) Config.set('llm.model', it.id || it.name);
              }
              if (App.updateHud) App.updateHud();
              Settings.buildSettings();
              if (window.Api && Api.warmupLlm) Api.warmupLlm({ force: true }).catch(function () {});
            };
          }

          var doRemove = function () {
            var next = ((Config.section('llm') || {}).localModels || []).filter(function (x) {
              if (!x) return false;
              if (it.path && x.path === it.path) return false;
              if (it.baseUrl && x.baseUrl === it.baseUrl && x.id === it.id) return false;
              if (!it.path && !it.baseUrl && (x.id || x.name) === (it.id || it.name)) return false;
              return true;
            });
            Config.set('llm.localModels', next);
            if (window.Api && Api.deleteLocalModel && (it.source === 'uploaded' || it.source === 'imported')) {
              Api.deleteLocalModel(it.name || it.id);
            }
            Settings.buildSettings();
          };

          var rmBtn = document.createElement('button');
          rmBtn.type = 'button'; rmBtn.className = 'mini-btn';
          rmBtn.textContent = T('settings.local.remove');
          rmBtn.onclick = function () {
            var heavy = (it.size && it.size >= 50 * 1024 * 1024) || it.source === 'imported' || it.source === 'uploaded';
            if (heavy && App.openModal) {
              App.openModal({
                title: T('settings.local.confirmDelTitle'),
                okLabel: T('settings.local.remove'),
                build: function (mBody) {
                  var p = document.createElement('p');
                  p.className = 'onb-sub';
                  p.textContent = T('settings.local.confirmDelMsg') + (it.name || it.id || it.path || '');
                  mBody.appendChild(p);
                },
                onOk: doRemove
              });
            } else {
              doRemove();
            }
          };

          row.appendChild(info);
          row.appendChild(actionEl);
          row.appendChild(rmBtn);
          listHost.appendChild(row);
        });
      }

      renderList(llm.localModels || []);
      if (window.Api && typeof Api.listLocalModels === 'function') {
        Api.listLocalModels().then(function (merged) {
          if (listHost.isConnected !== false) renderList(merged);
        }).catch(function () {});
      }
    },

    _renderLlmModelControl: function (body, modelVal, onChange, T) {
      var models = App._llmModels || [];
      if (models.length) {
        var cur = modelVal || '';
        var opts = models.map(function (m) {
          return { v: m.id, t: m.context ? (m.id + ' · ' + m.context) : m.id };
        });
        if (cur && !opts.filter(function (o) { return o.v === cur; }).length) {
          opts.unshift({ v: cur, t: cur });
        }
        App._select(body, T('settings.model'), cur, opts, function (v) {
          App._applyPickedModel(v);
        });
      } else {
        App._field(body, T('settings.model'), modelVal, onChange,
          { hint: T('settings.model.hint') });
      }
    },

    buildSettings: function () {
      var w = document.getElementById('settings-form');
      if (!w) return;
      var prevScroll = w.scrollTop || 0;
      var parentView = w.parentElement;
      var prevViewScroll = parentView ? (parentView.scrollTop || 0) : 0;
      w.innerHTML = '';
      var T = function (k) { return I18n.t(k); };
      var llm = Config.section('llm') || {};
      var tts = Config.section('tts') || {};
      var app = Config.section('app') || {};
      var mem = Config.section('memory') || {};

      /* Sticky category filter bar */
      var tab = Settings._activeTab || 'all';
      var tabs = document.createElement('div');
      tabs.className = 'settings-tabs';
      [
        { id: 'all', label: T('settings.tab.all') },
        { id: 'ai', label: T('settings.tab.ai') },
        { id: 'voice', label: T('settings.tab.voice') },
        { id: 'display', label: T('settings.tab.display') },
        { id: 'world', label: T('settings.tab.world') }
      ].forEach(function (it) {
        var b = document.createElement('button');
        b.type = 'button';
        b.className = 'chip' + (tab === it.id ? ' on' : '');
        b.textContent = it.label;
        b.onclick = function () {
          Settings._activeTab = it.id;
          if (it.id !== 'all') Settings._openSections[it.id] = true;
          Settings.buildSettings();
        };
        tabs.appendChild(b);
      });
      w.appendChild(tabs);

      var showCat = function (cat) {
        if (tab === 'all') return true;
        if (tab === 'ai') return cat === 'ai';
        if (tab === 'voice') return cat === 'voice';
        if (tab === 'display') return cat === 'display' || cat === 'memory' || cat === 'lang';
        if (tab === 'world') return cat === 'world' || cat === 'data';
        return true;
      };

      /* ================================================================ 1. AI */
      if (showCat('ai')) {
        var aiBody = makeCard(w, 'ai', T('settings.cat.ai'), Settings._aiBadge(llm, T), true);
        var provRows = (window.Providers && Providers.llmRows) ? Providers.llmRows : [
          { id: 'openai', label: 'settings.llm.provider.openai' },
          { id: 'litertlm', label: 'settings.llm.provider.litertlm' },
          { id: 'qnn_geniex', label: 'settings.llm.provider.qnn_geniex' }
        ];
        var prov = llm.provider || 'openai';
        App._select(aiBody, T('settings.llm.provider'), prov,
          provRows.map(function (r) { return { v: r.id, t: T(r.label) }; }),
          function (v) {
            Config.set('llm.provider', v);
            App._llmModels = [];
            Settings._lastProbe = null;
            if (App.updateHud) App.updateHud();
            Settings.buildSettings();
          });

        var aiLangOpts = Langs.ALL.map(function (o) { return { v: o.v, t: T(o.k) }; });
        App._select(aiBody, T('settings.lang.llm'), llm.lang || 'auto', aiLangOpts,
          function (v) {
            Config.set('llm.lang', v);
            Settings.buildSettings();
          });

        if (prov === 'litertlm') {
          var lGrid = makeGrid(aiBody, 2);
          App._select(lGrid, T('settings.litert.mode'), llm.litertMode || 'auto', [
            { v: 'auto', t: T('settings.litert.mode.auto') },
            { v: 'native', t: T('settings.litert.mode.native') },
            { v: 'http', t: T('settings.litert.mode.http') }
          ], function (v) { Config.set('llm.litertMode', v); Settings.buildSettings(); });
          App._select(lGrid, T('settings.litert.backend'), llm.litertBackend || 'npu', [
            { v: 'npu', t: T('settings.litert.backend.npu') },
            { v: 'gpu', t: T('settings.litert.backend.gpu') },
            { v: 'cpu', t: T('settings.litert.backend.cpu') }
          ], function (v) { Config.set('llm.litertBackend', v); Settings.buildSettings(); });

          App._field(aiBody, T('settings.litert.modelPath'), llm.litertModelPath,
            function (v) { Config.set('llm.litertModelPath', v.trim()); },
            { hint: T('settings.litert.modelPath.hint') });

          var pickRow = document.createElement('div');
          pickRow.className = 'btn-row compact';
          var bPick = document.createElement('button');
          bPick.type = 'button'; bPick.className = 'btn';
          bPick.textContent = T('settings.litert.pickFile');
          bPick.onclick = function () { Settings._pickLocalModelFile(T); };
          pickRow.appendChild(bPick);
          aiBody.appendChild(pickRow);

          if ((llm.litertMode || 'auto') !== 'native') {
            App._field(aiBody, T('settings.litert.baseUrl'), llm.litertBaseUrl,
              function (v) { Config.set('llm.litertBaseUrl', v.trim()); },
              { hint: T('settings.litert.baseUrl.hint') });
          }
          Settings._renderLlmModelControl(aiBody, llm.litertModel,
            function (v) { Config.set('llm.litertModel', v.trim()); }, T);
        } else if (prov === 'qnn_geniex') {
          var qGrid = makeGrid(aiBody, 2);
          App._select(qGrid, T('settings.qnn.mode'), llm.qnnMode || 'auto', [
            { v: 'auto', t: T('settings.qnn.mode.auto') },
            { v: 'geniex', t: T('settings.qnn.mode.geniex') },
            { v: 'genie_service', t: T('settings.qnn.mode.genie_service') },
            { v: 'native', t: T('settings.qnn.mode.native') }
          ], function (v) {
            Config.set('llm.qnnMode', v);
            if (v === 'geniex') Config.set('llm.qnnBaseUrl', 'http://127.0.0.1:18181/v1');
            else if (v === 'genie_service') Config.set('llm.qnnBaseUrl', 'http://127.0.0.1:8910/v1');
            Settings.buildSettings();
          });
          App._select(qGrid, T('settings.qnn.backend'), llm.qnnBackend || 'qnn-htp', [
            { v: 'qnn-htp', t: T('settings.qnn.backend.htp') },
            { v: 'qnn-gpu', t: T('settings.qnn.backend.gpu') },
            { v: 'llamacpp-htp', t: T('settings.qnn.backend.llamacpp') },
            { v: 'cpu', t: T('settings.qnn.backend.cpu') }
          ], function (v) { Config.set('llm.qnnBackend', v); Settings.buildSettings(); });

          App._select(aiBody, T('settings.qnn.soc'), llm.qnnSoc || 'auto', [
            { v: 'auto', t: T('settings.qnn.soc.auto') },
            { v: 'SM8750', t: 'Snapdragon 8 Elite (SM8750)' },
            { v: 'SM8650', t: 'Snapdragon 8 Gen 3 (SM8650)' },
            { v: 'SM8550', t: 'Snapdragon 8 Gen 2 (SM8550)' }
          ], function (v) { Config.set('llm.qnnSoc', v); });

          App._field(aiBody, T('settings.baseUrl'), llm.qnnBaseUrl,
            function (v) { Config.set('llm.qnnBaseUrl', v.trim()); },
            { hint: T('settings.qnn.baseUrl.hint') });
          var qChips = document.createElement('div');
          qChips.className = 'chips';
          [
            { label: 'GenieX :18181', url: 'http://127.0.0.1:18181/v1', mode: 'geniex' },
            { label: 'GenieAPI :8910', url: 'http://127.0.0.1:8910/v1', mode: 'genie_service' }
          ].forEach(function (preset) {
            var ch = document.createElement('button');
            ch.type = 'button';
            ch.className = 'chip' + (llm.qnnBaseUrl === preset.url ? ' on' : '');
            ch.textContent = preset.label;
            ch.onclick = function () {
              Config.set('llm.qnnBaseUrl', preset.url);
              Config.set('llm.qnnMode', preset.mode);
              Settings.buildSettings();
            };
            qChips.appendChild(ch);
          });
          aiBody.appendChild(qChips);

          Settings._renderLlmModelControl(aiBody, llm.qnnModel,
            function (v) { Config.set('llm.qnnModel', v.trim()); }, T);
          App._field(aiBody, T('settings.qnn.bundlePath'), llm.qnnBundlePath,
            function (v) { Config.set('llm.qnnBundlePath', v.trim()); });
          var bValRow = document.createElement('div');
          bValRow.className = 'btn-row compact';
          var bVal = document.createElement('button');
          bVal.type = 'button'; bVal.className = 'btn';
          bVal.textContent = T('settings.local.validateBtn');
          var bStat = document.createElement('div');
          bStat.className = 'bundle-status hidden';
          var runBundleCheck = function (pathVal) {
            if (!window.Api || typeof Api.validateQnnBundle !== 'function') return;
            Api.validateQnnBundle(pathVal).then(function (r) {
              if (bStat.isConnected === false) return;
              bStat.classList.remove('hidden');
              bStat.classList.toggle('ok', !!(r && r.valid));
              bStat.classList.toggle('bad', !!(r && !r.valid));
              bStat.textContent = (r && r.detail) || '';
            }).catch(function () {});
          };
          bVal.onclick = function () { runBundleCheck((Config.section('llm') || {}).qnnBundlePath || ''); };
          bValRow.appendChild(bVal);
          aiBody.appendChild(bValRow);
          aiBody.appendChild(bStat);
          if (llm.validateQnnBundle !== false && llm.qnnBundlePath) {
            runBundleCheck(llm.qnnBundlePath);
          }
        } else {
          App._field(aiBody, T('settings.baseUrl'), llm.baseUrl,
            function (v) { Config.set('llm.baseUrl', v); },
            { hint: 'OpenAI 兼容地址，以 /v1 结尾；也可放 config/providers.json 自动水合' });
          Settings._renderLlmModelControl(aiBody, llm.model,
            function (v) { Config.set('llm.model', v); }, T);
          App._field(aiBody, T('settings.apiKey'), llm.apiKey,
            function (v) { Config.set('llm.apiKey', v); },
            { password: true, hint: T('settings.apiKey.hint') });
        }

        /* Action row right inside AI card */
        var aiActions = document.createElement('div');
        aiActions.className = 'btn-row compact';
        var bFetch = document.createElement('button');
        bFetch.type = 'button'; bFetch.className = 'btn';
        bFetch.textContent = T('settings.fetchModels');
        bFetch.onclick = function () { App._fetchModels(); };
        var bProbe = document.createElement('button');
        bProbe.type = 'button'; bProbe.className = 'btn';
        bProbe.textContent = T('settings.llm.probe');
        var probeBox = document.createElement('div');
        probeBox.id = 'llm-probe-status';
        probeBox.className = 'probe-box hidden';
        bProbe.onclick = function () { Settings._runProbe(probeBox, T); };
        var bTestAi = document.createElement('button');
        bTestAi.type = 'button'; bTestAi.className = 'btn primary';
        bTestAi.textContent = T('settings.testLlm');
        bTestAi.onclick = function () { Settings._testLlm(); };
        aiActions.appendChild(bFetch);
        aiActions.appendChild(bProbe);
        aiActions.appendChild(bTestAi);
        aiBody.appendChild(aiActions);
        aiBody.appendChild(probeBox);
        Settings._renderProbeBox(probeBox, T);
        Settings._renderLocalManager(aiBody, llm, T);

        /* Advanced parameters collapsed inside a clean sub-accordion */
        var adv = makeSubDetails(aiBody, T('settings.llm.advanced'), false, 'llmAdv');
        var pGrid = makeGrid(adv, 2);
        App._field(pGrid, T('settings.temp'), llm.temperature,
          function (v) { Config.set('llm.temperature', parseFloat(v) || 0.9); });
        App._field(pGrid, T('settings.maxTokens'), llm.maxTokens,
          function (v) { Config.set('llm.maxTokens', Math.max(64, parseInt(v, 10) || 400)); });
        App._field(pGrid, T('settings.historyTurns'), llm.historyTurns,
          function (v) { Config.set('llm.historyTurns', Math.max(2, parseInt(v, 10) || 12)); });
        App._field(pGrid, T('settings.context'), llm.contextWindow || '',
          function (v) {
            var n = parseInt(v, 10);
            Config.set('llm.contextWindow', n > 0 ? n : 0);
          },
          { hint: T('settings.context.hint') + ' · auto=' + Api.resolvedContext() });

        App._switch(adv, T('settings.llm.stream'), llm.stream !== false,
          function (v) { Config.set('llm.stream', !!v); });
        App._switch(adv, T('settings.local.nativeStream'), llm.nativeStream !== false,
          function (v) { Config.set('llm.nativeStream', !!v); });
        App._switch(adv, T('settings.local.allowStop'), llm.allowStop !== false,
          function (v) { Config.set('llm.allowStop', !!v); });
        App._switch(adv, T('settings.local.autoFallback'), llm.autoBackendFallback !== false,
          function (v) {
            Config.set('llm.autoBackendFallback', !!v);
            if (Api.syncNativePrefs) Api.syncNativePrefs();
          });
        App._switch(adv, T('settings.local.autoUnloadLowMem'), llm.autoUnloadLowMem !== false,
          function (v) {
            Config.set('llm.autoUnloadLowMem', !!v);
            if (Api.syncNativePrefs) Api.syncNativePrefs();
          });
        App._switch(adv, T('settings.local.validateQnn'), llm.validateQnnBundle !== false,
          function (v) {
            Config.set('llm.validateQnnBundle', !!v);
            if (Api.syncNativePrefs) Api.syncNativePrefs();
          });
        App._select(adv, T('settings.local.importMode'), llm.localImportMode || 'auto', [
          { v: 'auto', t: T('settings.local.importMode.auto') },
          { v: 'reference', t: T('settings.local.importMode.reference') },
          { v: 'copy', t: T('settings.local.importMode.copy') }
        ], function (v) {
          Config.set('llm.localImportMode', v);
          if (Api.syncNativePrefs) Api.syncNativePrefs();
        });
        App._switch(adv, T('settings.warmup.prefill'), llm.warmupPrefill !== false,
          function (v) { Config.set('llm.warmupPrefill', !!v); });
        App._select(adv, T('settings.warmup.onBoot'), llm.warmupOnBoot || 'auto', [
          { v: 'auto', t: T('settings.warmup.onBoot.auto') },
          { v: 'on', t: T('settings.warmup.onBoot.on') },
          { v: 'off', t: T('settings.warmup.onBoot.off') }
        ], function (v) { Config.set('llm.warmupOnBoot', v); });
        App._field(adv, T('settings.warmup.keepAlive'), llm.keepAliveSec != null ? llm.keepAliveSec : 300,
          function (v) { Config.set('llm.keepAliveSec', Math.max(0, parseInt(v, 10) || 0)); });
        App._select(adv, T('settings.llm.compactPrompt'), llm.compactPrompt || 'auto', [
          { v: 'auto', t: T('settings.llm.compactPrompt.auto') },
          { v: 'on', t: T('settings.llm.compactPrompt.on') },
          { v: 'off', t: T('settings.llm.compactPrompt.off') }
        ], function (v) { Config.set('llm.compactPrompt', v); });

        App._select(adv, T('settings.thinking'), llm.thinking || 'auto', [
          { v: 'auto', t: T('settings.thinking.auto') },
          { v: 'off', t: T('settings.thinking.off') },
          { v: 'on', t: T('settings.thinking.on') }
        ], function (v) { Config.set('llm.thinking', v); });
        var effort = (window.Api && Api.normalizeEffort)
          ? Api.normalizeEffort(llm.thinkingEffort)
          : (llm.thinkingEffort || 'default');
        var effortChoices = Api.EFFORT_UI;
        if (effort === 'xhigh') effort = 'max';
        if (effortChoices.indexOf(effort) === -1) effort = 'default';
        App._select(adv, T('settings.thinkingEffort'), effort,
          effortChoices.map(function (v) {
            return { v: v, t: T('settings.thinkingEffort.' + v) };
          }),
          function (v) { Config.set('llm.thinkingEffort', v); });
        App._select(adv, T('settings.thinkingStyle'), llm.thinkingStyle || 'auto', [
          { v: 'auto', t: T('settings.thinkingStyle.auto') },
          { v: 'none', t: T('settings.thinkingStyle.none') },
          { v: 'openai', t: T('settings.thinkingStyle.openai') },
          { v: 'openrouter', t: T('settings.thinkingStyle.openrouter') },
          { v: 'qwen', t: T('settings.thinkingStyle.qwen') },
          { v: 'glm', t: T('settings.thinkingStyle.glm') }
        ], function (v) { Config.set('llm.thinkingStyle', v); });
      }

      /* ============================================================== 2. Voice */
      if (showCat('voice')) {
        var ttsProv = tts.provider || 'openai';
        var sttOn = app.stt !== 'off';
        var voiceBadge = ttsProv.toUpperCase() + (sttOn ? ' · STT' : '');
        var vBody = makeCard(w, 'voice', T('settings.cat.voice'), voiceBadge, tab === 'voice');

        App._select(vBody, T('settings.tts.provider'), ttsProv,
          Providers.rows.filter(function (r) { return r.kind === 'tts'; })
            .map(function (r) { return { v: r.id, t: T(r.label) }; }),
          function (v) {
            Config.set('tts.provider', v);
            if (v === 'fish' && Config.section('tts').mode === 'clone') {
              Config.set('tts.mode', 'preset');
            }
            Settings.buildSettings();
          });

        if (ttsProv === 'qwen') {
          App._field(vBody, T('settings.baseUrl'), tts.qwenBaseUrl,
            function (v) { Config.set('tts.qwenBaseUrl', v); },
            { hint: T('settings.qwenBaseHint') });
          App._field(vBody, T('settings.apiKey'), tts.qwenApiKey,
            function (v) { Config.set('tts.qwenApiKey', v); }, { password: true });
          App._field(vBody, T('settings.qwenModel'), tts.qwenModel,
            function (v) { Config.set('tts.qwenModel', v); },
            { hint: T('settings.qwenModel.hint'), suggestions: App._qwenModelSuggestions(), list: 'qwen-model-list' });
          var qFetch = document.createElement('div');
          qFetch.className = 'btn-row compact';
          var bQFetch = document.createElement('button');
          bQFetch.type = 'button'; bQFetch.className = 'btn';
          bQFetch.textContent = T('settings.fetchModels');
          bQFetch.onclick = function () { App._fetchQwenModels(); };
          var clone = document.createElement('button');
          clone.type = 'button'; clone.className = 'btn';
          clone.textContent = T('settings.cloneQwen');
          clone.onclick = function () {
            App.toast(T('toast.cloning'));
            Api.qwenCloneVoice().then(function (vid) {
              Config.set('tts.qwenVoice', vid);
              Config.set('tts.qwenModel', Config.section('tts').qwenCloneTarget || 'qwen3-tts-vc-2026-01-22');
              App.toast(T('toast.cloneOk'));
              Settings.buildSettings();
            }).catch(function (e) {
              App.toast(T('toast.cloneFail') + e.message, true);
            });
          };
          qFetch.appendChild(bQFetch);
          qFetch.appendChild(clone);
          vBody.appendChild(qFetch);
          App._field(vBody, T('settings.qwenVoice'), tts.qwenVoice,
            function (v) { Config.set('tts.qwenVoice', v); },
            { hint: T('settings.qwenVoice.hint'), suggestions: Api.QWEN_TTS_VOICES || [], list: 'qwen-voice-list' });
          App._field(vBody, T('settings.qwenCloneTarget'), tts.qwenCloneTarget,
            function (v) { Config.set('tts.qwenCloneTarget', v); },
            { hint: T('settings.qwenCloneTarget.hint') });
          App._select(vBody, T('settings.ttsMode'), tts.mode === 'off' ? 'off' : 'clone', [
            { v: 'clone', t: T('settings.ttsMode.clone') },
            { v: 'off', t: T('settings.ttsMode.off') }
          ], function (v) { Config.set('tts.mode', v); Settings.buildSettings(); });
        } else if (ttsProv === 'fish') {
          App._field(vBody, T('settings.baseUrl'), tts.fishBaseUrl,
            function (v) { Config.set('tts.fishBaseUrl', v); },
            { hint: T('settings.fishBaseHint'),
              suggestions: ['https://api.fish.audio'], list: 'fish-base-list' });
          var fsurf = document.createElement('div');
          fsurf.className = 'hint';
          fsurf.textContent = T('settings.fishSurface') + ': ' +
            (Api._fishApiRoot ? Api._fishApiRoot(tts.fishBaseUrl) : 'https://api.fish.audio');
          vBody.appendChild(fsurf);
          App._field(vBody, T('settings.apiKey'), tts.fishApiKey,
            function (v) { Config.set('tts.fishApiKey', v); }, { password: true });
          App._field(vBody, T('settings.fishModel'), tts.fishModel,
            function (v) { Config.set('tts.fishModel', v); },
            { hint: T('settings.fishModel.hint'),
              suggestions: Api.FISH_TTS_MODELS || [], list: 'fish-model-list' });
          App._field(vBody, T('settings.fishVoice'), tts.fishVoice,
            function (v) { Config.set('tts.fishVoice', v); },
            { hint: T('settings.fishVoice.hint'),
              suggestions: App._fishVoiceSuggestions(), list: 'fish-voice-list' });
          App._field(vBody, T('settings.fishVoiceAsmr'), tts.fishVoiceAsmr,
            function (v) { Config.set('tts.fishVoiceAsmr', v); },
            { hint: T('settings.fishVoiceAsmr.hint'),
              suggestions: App._fishVoiceSuggestions(), list: 'fish-voice-asmr-list' });
          var fFetch = document.createElement('div');
          fFetch.className = 'btn-row compact';
          var bFFetch = document.createElement('button');
          bFFetch.type = 'button'; bFFetch.className = 'btn';
          bFFetch.textContent = T('settings.fetchVoices');
          bFFetch.onclick = function () { App._fetchFishVoices(); };
          var fclone = document.createElement('button');
          fclone.type = 'button'; fclone.className = 'btn';
          fclone.textContent = T('settings.cloneFish');
          fclone.onclick = function () {
            App.toast(T('toast.cloningFish'));
            Api.fishCloneVoice().then(function (vid) {
              Config.set('tts.fishVoice', vid);
              App.toast(T('toast.cloneOk'));
              Settings.buildSettings();
            }).catch(function (e) {
              App.toast(T('toast.cloneFail') + e.message, true);
            });
          };
          fFetch.appendChild(bFFetch);
          fFetch.appendChild(fclone);
          vBody.appendChild(fFetch);
          App._field(vBody, T('settings.styleHint'), tts.styleHint,
            function (v) { Config.set('tts.styleHint', v); },
            { hint: T('settings.styleHint.hint') });
          App._select(vBody, T('settings.ttsMode'), tts.mode === 'off' ? 'off' : 'preset', [
            { v: 'preset', t: T('settings.ttsMode.preset') },
            { v: 'off', t: T('settings.ttsMode.off') }
          ], function (v) { Config.set('tts.mode', v); Settings.buildSettings(); });
        } else if (ttsProv === 'sherpa_onnx') {
          var sStat = document.createElement('div');
          sStat.className = 'hint';
          sStat.textContent = (window.RyzaLocalTts && window.RyzaLocalTts.isAvailable && window.RyzaLocalTts.isAvailable('sherpa_onnx'))
            ? T('settings.sherpa.statusOk')
            : T('settings.sherpa.statusMissing');
          vBody.appendChild(sStat);

          App._field(vBody, T('settings.sherpa.modelDir'), tts.sherpaModelDir,
            function (v) { Config.set('tts.sherpaModelDir', v.trim()); },
            { hint: T('settings.sherpa.modelDir.hint') });

          var sAct = document.createElement('div');
          sAct.className = 'btn-row compact';
          var bScan = document.createElement('button');
          bScan.type = 'button'; bScan.className = 'btn';
          bScan.textContent = T('settings.sherpa.scan');
          var sChips = document.createElement('div');
          sChips.className = 'chips hidden';
          var renderSherpaFound = function (list) {
            sChips.innerHTML = '';
            if (!list || !list.length) {
              sChips.classList.add('hidden');
              App.toast(T('settings.sherpa.noneFound'), true);
              return;
            }
            sChips.classList.remove('hidden');
            list.forEach(function (item) {
              var ch = document.createElement('button');
              ch.type = 'button';
              ch.className = 'chip' + (tts.sherpaModelDir === item.path ? ' on' : '');
              ch.textContent = (item.name || item.path) + (item.arch ? (' [' + item.arch + ']') : '');
              ch.onclick = function () {
                Config.set('tts.sherpaModelDir', item.path);
                if (item.arch) Config.set('tts.sherpaArch', item.arch);
                if (Config.section('tts').mode === 'off') Config.set('tts.mode', 'clone');
                Settings.buildSettings();
              };
              sChips.appendChild(ch);
            });
          };
          bScan.onclick = function () {
            if (window.Api && Api.scanLocalTtsModels) {
              Api.scanLocalTtsModels().then(renderSherpaFound);
            } else if (window.RyzaLocalTts && RyzaLocalTts.scanModels) {
              try { renderSherpaFound(JSON.parse(RyzaLocalTts.scanModels() || '[]')); } catch (e) {}
            }
          };
          var bImp = document.createElement('button');
          bImp.type = 'button'; bImp.className = 'btn';
          bImp.textContent = T('settings.sherpa.import');
          bImp.onclick = function () { Settings._pickTtsModelArchive(T); };
          var bUnl = document.createElement('button');
          bUnl.type = 'button'; bUnl.className = 'btn';
          bUnl.textContent = T('settings.sherpa.unload');
          bUnl.onclick = function () {
            if (window.Api && Api.unloadLocalTts) Api.unloadLocalTts().then(function () { App.toast('OK'); });
          };
          sAct.appendChild(bScan);
          sAct.appendChild(bImp);
          sAct.appendChild(bUnl);
          vBody.appendChild(sAct);
          vBody.appendChild(sChips);

          var archVal = tts.sherpaArch || 'auto';
          App._select(vBody, T('settings.sherpa.arch'), archVal, [
            { v: 'auto', t: T('settings.sherpa.arch.auto') },
            { v: 'zipvoice', t: 'ZipVoice (Zero-shot Voice Clone)' },
            { v: 'pocket', t: 'Pocket-TTS (Zero-shot Voice Clone)' },
            { v: 'kokoro', t: 'Kokoro-82M' },
            { v: 'vits', t: 'VITS / Piper' },
            { v: 'matcha', t: 'Matcha-TTS' },
            { v: 'kitten', t: 'KittenTTS' },
            { v: 'supertonic', t: 'Supertonic' }
          ], function (v) { Config.set('tts.sherpaArch', v); Settings.buildSettings(); });

          if (archVal === 'auto' || archVal === 'zipvoice' || archVal === 'pocket') {
            App._field(vBody, T('settings.sherpa.refAudio'), tts.sherpaRefAudio,
              function (v) { Config.set('tts.sherpaRefAudio', v.trim()); });
            var refRow = document.createElement('div');
            refRow.className = 'btn-row compact';
            var bPickRef = document.createElement('button');
            bPickRef.type = 'button'; bPickRef.className = 'btn';
            bPickRef.textContent = T('settings.sherpa.pickRef');
            bPickRef.onclick = function () { Settings._pickTtsRefAudio('tts.sherpaRefAudio', T); };
            refRow.appendChild(bPickRef);
            vBody.appendChild(refRow);
            App._field(vBody, T('settings.sherpa.refText'), tts.sherpaRefText,
              function (v) { Config.set('tts.sherpaRefText', v); },
              { hint: T('settings.sherpa.refText.hint') });
          }

          var sGrid = makeGrid(vBody, 3);
          App._field(sGrid, T('settings.sherpa.sid'), tts.sherpaSid != null ? tts.sherpaSid : 0,
            function (v) { Config.set('tts.sherpaSid', Math.max(0, parseInt(v, 10) || 0)); });
          App._field(sGrid, T('settings.sherpa.speed'), tts.sherpaSpeed != null ? tts.sherpaSpeed : 1.0,
            function (v) { Config.set('tts.sherpaSpeed', Math.max(0.5, Math.min(2.0, parseFloat(v) || 1.0))); });
          App._field(sGrid, T('settings.sherpa.steps'), tts.sherpaSteps != null ? tts.sherpaSteps : 5,
            function (v) { Config.set('tts.sherpaSteps', Math.max(1, Math.min(32, parseInt(v, 10) || 5))); });

          App._select(vBody, T('settings.ttsMode'), tts.mode === 'off' ? 'off' : 'clone', [
            { v: 'clone', t: T('settings.ttsMode.clone') },
            { v: 'off', t: T('settings.ttsMode.off') }
          ], function (v) { Config.set('tts.mode', v); Settings.buildSettings(); });
        } else if (ttsProv === 'android_tts') {
          var aHint = document.createElement('div');
          aHint.className = 'hint';
          aHint.textContent = T('settings.androidTts.hint');
          vBody.appendChild(aHint);
          App._field(vBody, T('settings.androidTts.voice'), tts.androidTtsVoice,
            function (v) { Config.set('tts.androidTtsVoice', v.trim()); });
          var aTtsGrid = makeGrid(vBody, 2);
          App._field(aTtsGrid, T('settings.androidTts.speed'), tts.androidTtsSpeed != null ? tts.androidTtsSpeed : 1.0,
            function (v) { Config.set('tts.androidTtsSpeed', Math.max(0.4, Math.min(2.5, parseFloat(v) || 1.0))); });
          App._field(aTtsGrid, T('settings.androidTts.pitch'), tts.androidTtsPitch != null ? tts.androidTtsPitch : 1.05,
            function (v) { Config.set('tts.androidTtsPitch', Math.max(0.5, Math.min(2.0, parseFloat(v) || 1.05))); });
          App._select(vBody, T('settings.ttsMode'), tts.mode === 'off' ? 'off' : 'preset', [
            { v: 'preset', t: T('settings.ttsMode.preset') },
            { v: 'off', t: T('settings.ttsMode.off') }
          ], function (v) { Config.set('tts.mode', v); Settings.buildSettings(); });
        } else if (ttsProv === 'local_clone') {
          App._field(vBody, T('settings.baseUrl'), tts.localCloneBaseUrl,
            function (v) { Config.set('tts.localCloneBaseUrl', v.trim()); },
            { hint: T('settings.localClone.baseHint') });
          App._select(vBody, T('settings.localClone.format'), tts.localCloneFormat || 'openai', [
            { v: 'openai', t: T('settings.localClone.format.openai') },
            { v: 'f5_cosy', t: T('settings.localClone.format.f5_cosy') },
            { v: 'chat_audio', t: T('settings.localClone.format.chat_audio') }
          ], function (v) { Config.set('tts.localCloneFormat', v); Settings.buildSettings(); });
          var lcGrid = makeGrid(vBody, 2);
          App._field(lcGrid, T('settings.model'), tts.localCloneModel,
            function (v) { Config.set('tts.localCloneModel', v.trim()); });
          App._field(lcGrid, T('settings.localClone.voice'), tts.localCloneVoice,
            function (v) { Config.set('tts.localCloneVoice', v.trim()); });
          App._field(vBody, T('settings.sherpa.refAudio'), tts.localCloneRefAudio,
            function (v) { Config.set('tts.localCloneRefAudio', v.trim()); });
          if (window.RyzaLocalTts && RyzaLocalTts.pickReferenceAudio) {
            var lcRefRow = document.createElement('div');
            lcRefRow.className = 'btn-row compact';
            var bLcRef = document.createElement('button');
            bLcRef.type = 'button'; bLcRef.className = 'btn';
            bLcRef.textContent = T('settings.sherpa.pickRef');
            bLcRef.onclick = function () { Settings._pickTtsRefAudio('tts.localCloneRefAudio', T); };
            lcRefRow.appendChild(bLcRef);
            vBody.appendChild(lcRefRow);
          }
          App._field(vBody, T('settings.sherpa.refText'), tts.localCloneRefText,
            function (v) { Config.set('tts.localCloneRefText', v); });
          App._field(vBody, T('settings.apiKey'), tts.localCloneApiKey,
            function (v) { Config.set('tts.localCloneApiKey', v); }, { password: true });
          App._select(vBody, T('settings.ttsMode'), tts.mode === 'off' ? 'off' : 'clone', [
            { v: 'clone', t: T('settings.ttsMode.clone') },
            { v: 'off', t: T('settings.ttsMode.off') }
          ], function (v) { Config.set('tts.mode', v); Settings.buildSettings(); });
        } else if (Providers.isLocal(ttsProv)) {
          var lrow = Providers.get(ttsProv);
          App._field(vBody, T('settings.baseUrl'),
            tts[lrow.creds.baseUrl.split('.').pop()],
            function (v) { Config.set(lrow.creds.baseUrl, v); },
            { hint: T('settings.localEngineHint') });
          App._field(vBody, T('settings.localStyle'), tts[lrow.creds.voice.split('.').pop()],
            function (v) { Config.set(lrow.creds.voice, v); });
          App._field(vBody, T('settings.styleHint'), tts.styleHint,
            function (v) { Config.set('tts.styleHint', v); },
            { multi: true, hint: T('settings.styleHint.hint') });
        } else {
          App._field(vBody, T('settings.baseUrl'), tts.baseUrl,
            function (v) { Config.set('tts.baseUrl', v); });
          App._field(vBody, T('settings.apiKey'), tts.apiKey,
            function (v) { Config.set('tts.apiKey', v); },
            { password: true });
          App._select(vBody, T('settings.ttsMode'), tts.mode, [
            { v: 'clone', t: T('settings.ttsMode.clone') },
            { v: 'preset', t: T('settings.ttsMode.preset') },
            { v: 'off', t: T('settings.ttsMode.off') }
          ], function (v) { Config.set('tts.mode', v); Settings.buildSettings(); });
          if (tts.mode === 'clone') {
            App._field(vBody, T('settings.model'), tts.modelClone,
              function (v) { Config.set('tts.modelClone', v); },
              { hint: '克隆通道使用的模型 id（服务端提供，如 MiMo 的声音克隆模型）' });
            App._field(vBody, T('settings.refAudio'), tts.reference,
              function (v) { Config.set('tts.reference', v); },
              { hint: '必须是 wav 或 mp3；APK 里的原声是 m4a，需先转码' });
          } else if (tts.mode === 'preset') {
            App._field(vBody, T('settings.model'), tts.modelPreset,
              function (v) { Config.set('tts.modelPreset', v); },
              { hint: '预设音色通道使用的模型 id（服务端提供）' });
            App._field(vBody, T('settings.presetVoice'), tts.presetVoice,
              function (v) { Config.set('tts.presetVoice', v); });
          }
          App._field(vBody, T('settings.styleHint'), tts.styleHint,
            function (v) { Config.set('tts.styleHint', v); },
            { hint: T('settings.styleHint.hint') });
        }

        var ttsTestRow = document.createElement('div');
        ttsTestRow.className = 'btn-row compact';
        var bTtsInline = document.createElement('button');
        bTtsInline.type = 'button'; bTtsInline.className = 'btn';
        bTtsInline.textContent = T('settings.testTts');
        bTtsInline.onclick = function () { Settings._testTts(); };
        ttsTestRow.appendChild(bTtsInline);
        vBody.appendChild(ttsTestRow);

        /* Speech-to-Text (STT) — detail fields appear only when enabled */
        App._title(vBody, T('settings.stt'));
        App._switch(vBody, T('settings.stt'), sttOn,
          function (v) {
            Config.set('app.stt', v ? 'on' : 'off');
            if (window.Voice && !v) Voice.stop();
            if (App._setupMic) App._setupMic();
            App._syncMic();
            Settings.buildSettings();
          });
        if (sttOn) {
          if (window.Providers && window.Stt) {
            App._select(vBody, T('settings.stt.engine'), Config.section('stt').engine || 'auto', [
              { v: 'auto', t: T('settings.stt.engine.auto') },
              { v: 'webSpeech', t: T('settings.stt.engine.webSpeech') },
              { v: 'capture', t: T('settings.stt.engine.capture') }
            ], function (v) {
              Config.set('stt.engine', v);
              if (window.Voice) { Voice.stop(); App._setupMic(); }
            });
            var sttProv = Providers.idsOfKind('stt');
            if (sttProv.length) {
              App._select(vBody, T('settings.stt.provider'), Config.section('stt').provider || sttProv[0],
                sttProv.map(function (id) {
                  var r = Providers.get(id);
                  return { v: id, t: T((r && r.label) || id) };
                }),
                function (v) { Config.set('stt.provider', v); App.buildSettings(); });
            }
            App._field(vBody, T('settings.stt.baseUrl'), Config.section('stt').baseUrl,
              function (v) { Config.set('stt.baseUrl', v.trim()); if (window.Voice) App._setupMic(); },
              { hint: T('settings.stt.baseUrl.hint') });
            App._field(vBody, T('settings.stt.apiKey'), Config.section('stt').apiKey,
              function (v) { Config.set('stt.apiKey', v.trim()); },
              { password: true });
            App._field(vBody, T('settings.stt.model'), Config.section('stt').model,
              function (v) { Config.set('stt.model', v.trim()); },
              { hint: T('settings.stt.model.hint') });
          }
          App._switch(vBody, T('settings.autoSend'), app.autoSend,
            function (v) { Config.set('app.autoSend', !!v); });
          App._switch(vBody, T('settings.bargeIn'), !!app.bargeIn,
            function (v) { Config.set('app.bargeIn', !!v); App._syncBargeIn(); });
          var bargeBox = document.createElement('div');
          bargeBox.className = 'field';
          var bargeHint = document.createElement('div');
          bargeHint.className = 'hint';
          bargeHint.textContent = T('settings.bargeInHint');
          bargeBox.appendChild(bargeHint);
          vBody.appendChild(bargeBox);
        }
      }

      /* ============================================================= 3. Memory */
      if (showCat('memory')) {
        var mBody = makeCard(w, 'memory', T('settings.cat.memory'),
          mem.enabled !== false ? 'ON' : 'OFF', false);
        App._switch(mBody, T('settings.memoryOn'), mem.enabled !== false,
          function (v) { Config.set('memory.enabled', v); Settings.buildSettings(); });
        var mGrid = makeGrid(mBody, 3);
        App._field(mGrid, T('settings.turnsPerSession'), mem.turnsPerSession,
          function (v) { Config.set('memory.turnsPerSession', Math.max(2, parseInt(v, 10) || 8)); });
        App._field(mGrid, T('settings.sessionCap'), mem.sessionCap,
          function (v) { Config.set('memory.sessionCap', Math.max(2, parseInt(v, 10) || 8)); });
        App._field(mGrid, T('settings.summaryCap'), mem.summaryCap,
          function (v) { Config.set('memory.summaryCap', Math.max(2, parseInt(v, 10) || 8)); });
      }

      /* =========================================================== 4. Language */
      if (showCat('lang')) {
        var lBody = makeCard(w, 'lang', T('settings.cat.lang'),
          String(app.lang || 'zh').toUpperCase(), false);
        var langOpts = Langs.ALL.map(function (o) { return { v: o.v, t: T(o.k) }; });
        var langGrid = makeGrid(lBody, 2);
        App._select(langGrid, T('settings.lang.ui'), app.lang, langOpts,
          function (v) {
            Config.set('app.lang', v); I18n.setLang(v); App.applyI18n(document);
            App._relocalize();
          });
        App._select(langGrid, T('settings.lang.voice'), (Config.section('voice') || {}).lang || 'auto', langOpts,
          function (v) { Config.set('voice.lang', v); });
        App._select(langGrid, T('settings.lang.llm'), llm.lang || 'auto', langOpts,
          function (v) { Config.set('llm.lang', v); });
        App._select(langGrid, T('settings.lang.tts'), tts.lang || 'auto', langOpts,
          function (v) { Config.set('tts.lang', v); });
        var lh = document.createElement('div');
        lh.className = 'hint'; lh.textContent = T('settings.lang.ttsHint');
        lBody.appendChild(lh);
      }

      /* =============================================== 5. Display & Performance */
      if (showCat('display')) {
        var dBody = makeCard(w, 'display', T('settings.cat.display'),
          String(app.perfMode || 'auto').toUpperCase(), tab === 'display');

        App._select(dBody, T('settings.perfMode'), app.perfMode || 'auto', [
          { v: 'auto', t: T('settings.perfMode.auto') },
          { v: 'high', t: T('settings.perfMode.high') },
          { v: 'eco', t: T('settings.perfMode.eco') }
        ], function (v) {
          Config.set('app.perfMode', v);
          if (window.Avatar && Avatar.resize) Avatar.resize();
          Settings.buildSettings();
        });

        var aGrid = makeGrid(dBody, 2);
        App._range(aGrid, T('settings.volume'), app.volume,
          function (v) {
            Config.set('app.volume', v);
            if (window.Sound) Sound.applyVolumes();
          });
        App._range(aGrid, T('vol.bgm'), (Config.section('audio') || {}).bgm, function (v) {
          Config.set('audio.bgm', v); if (window.Sound) Sound.applyVolumes();
        });
        App._range(aGrid, T('vol.ambient'), (Config.section('audio') || {}).ambient, function (v) {
          Config.set('audio.ambient', v); if (window.Sound) Sound.applyVolumes();
        });
        App._range(aGrid, T('vol.voice'), (Config.section('audio') || {}).voice, function (v) {
          Config.set('audio.voice', v);
        });
        App._range(dBody, T('vol.se'), (Config.section('audio') || {}).se, function (v) {
          Config.set('audio.se', v);
        });

        var sp = document.createElement('div');
        sp.className = 'field';
        var spl = document.createElement('label');
        spl.textContent = T('settings.speed');
        sp.appendChild(spl);
        var seg = document.createElement('div');
        seg.className = 'speed-seg';
        Config.TEXT_SPEEDS.forEach(function (o) {
          var b = document.createElement('button');
          b.type = 'button';
          var cur = Config.textSpeed();
          b.className = Math.abs(cur - o.v) < 3 ? 'on' : '';
          b.innerHTML = '<img alt="" src="assets/icons/' + o.icon + '.svg">';
          b.onclick = function () {
            Config.set('app.textSpeed', o.v);
            seg.querySelectorAll('button').forEach(function (x) { x.classList.remove('on'); });
            b.classList.add('on');
            if (App._syncSpeedBtn) App._syncSpeedBtn();
          };
          seg.appendChild(b);
        });
        sp.appendChild(seg);
        dBody.appendChild(sp);

        App._switch(dBody, T('settings.voice'), app.voice,
          function (v) { Config.set('app.voice', v); if (App._syncVoicePill) App._syncVoicePill(); });
        App._switch(dBody, T('settings.bubble'), app.showBubble !== false,
          function (v) { Config.set('app.showBubble', v); });
        App._switch(dBody, T('settings.showOriginal'), app.showOriginal !== false,
          function (v) { Config.set('app.showOriginal', v); });
        App._switch(dBody, T('settings.vibration'), app.vibration,
          function (v) { Config.set('app.vibration', v); });
        App._switch(dBody, T('settings.rim'), app.rim !== false,
          function (v) { Config.set('app.rim', v); });
        App._switch(dBody, T('settings.nsfw'), !!(window.Nsfw && Nsfw.enabled()),
          function (v) { if (window.Nsfw) Nsfw.setEnabled(v); });
      }

      /* ==================================================== 6. World & Balance */
      if (showCat('world')) {
        var wBody = makeCard(w, 'world', T('settings.cat.world'),
          app.cheat ? '🍎∞' : null, tab === 'world');
        App._select(wBody, T('settings.npcFreq'), app.npcFrequency || 'normal', [
          { v: 'restrained', t: T('settings.npcFreq.restrained') },
          { v: 'normal', t: T('settings.npcFreq.normal') },
          { v: 'frequent', t: T('settings.npcFreq.frequent') },
          { v: 'lively', t: T('settings.npcFreq.lively') }
        ], function (v) { Config.set('app.npcFrequency', v); });

        App._select(wBody, T('settings.timeMode'), app.timeMode || 'real', [
          { v: 'real',   t: T('time.real') },
          { v: 'flow',   t: T('time.flow') },
          { v: 'manual', t: T('time.manual') }
        ], function (v) {
          Config.set('app.timeMode', v);
          if (v === 'flow') {
            Config.set('state.gameHour', new Date().getHours());
            Config.set('state.gameClockAt', Date.now());
            Config.set('state.todManualUntil', 0);
          }
          Settings.buildSettings();
          App._tickTime();
        });
        if (app.timeMode === 'flow') {
          App._select(wBody, T('settings.flowSpeed'), String(app.flowSpeed || 60), [
            { v: '15',  t: T('speed.slow') },
            { v: '60',  t: T('speed.mid') },
            { v: '180', t: T('speed.fast') },
            { v: '360', t: T('speed.vfast') }
          ], function (v) {
            Config.set('app.flowSpeed', Number(v));
            App._tickTime();
          });
        }

        var cheatHint = document.createElement('div');
        cheatHint.className = 'hint';
        cheatHint.textContent = T('cheat.desc');
        wBody.appendChild(cheatHint);
        App._switch(wBody, T('cheat.title') + (app.cheat ? ' 🍎∞' : ''),
          app.cheat,
          function (v) {
            Config.set('app.cheat', v);
            App.toast(v ? T('cheat.on') : T('cheat.off'));
            App.refreshHud();
            Settings.buildSettings();
          });
        var g = document.createElement('div');
        g.className = 'hint';
        g.textContent = T('stamina.faintMsg');
        wBody.appendChild(g);
      }

      /* =============================================================== 7. Data */
      if (showCat('data')) {
        var dataBody = makeCard(w, 'data', T('settings.cat.data'), null, tab === 'world');
        var row = document.createElement('div');
        row.className = 'btn-row compact';
        var bTest = document.createElement('button');
        bTest.type = 'button'; bTest.className = 'btn'; bTest.textContent = T('settings.testLlm');
        bTest.onclick = function () { Settings._testLlm(); };
        var bTts = document.createElement('button');
        bTts.type = 'button'; bTts.className = 'btn'; bTts.textContent = T('settings.testTts');
        bTts.onclick = function () { Settings._testTts(); };
        row.appendChild(bTest); row.appendChild(bTts);
        dataBody.appendChild(row);

        var row2 = document.createElement('div');
        row2.className = 'btn-row compact';
        var bExp = document.createElement('button');
        bExp.type = 'button'; bExp.className = 'btn'; bExp.textContent = T('settings.export');
        bExp.onclick = function () {
          var txt = Config.exportJSON();
          if (navigator.clipboard) navigator.clipboard.writeText(txt);
          App.toast(I18n.t('toast.copied'));
          console.log(txt);
        };
        var bImp = document.createElement('button');
        bImp.type = 'button'; bImp.className = 'btn'; bImp.textContent = T('settings.import');
        bImp.onclick = function () {
          var txt = prompt('粘贴配置 JSON');
          if (!txt) return;
          try { Config.importJSON(txt); Settings.buildSettings(); Settings.buildCharaForm();
                App.toast(I18n.t('toast.saved')); }
          catch (e) { App.toast('配置解析失败：' + e.message, true); }
        };
        row2.appendChild(bExp); row2.appendChild(bImp);
        dataBody.appendChild(row2);

        var bErase = document.createElement('button');
        bErase.type = 'button';
        bErase.className = 'btn danger'; bErase.textContent = T('settings.erase');
        bErase.onclick = function () {
          App.openModal({
            title: T('settings.erase'),
            okLabel: T('settings.eraseOk'),
            build: function (body) {
              var p = document.createElement('p');
              p.className = 'onb-sub';
              p.textContent = T('settings.eraseMsg');
              body.appendChild(p);
            },
            onOk: function () {
              Config.eraseAll();
              location.reload();
            }
          });
        };
        var row3 = document.createElement('div');
        row3.className = 'btn-row compact';
        row3.appendChild(bErase);
        dataBody.appendChild(row3);
      }

      var restoreScroll = function () {
        if (prevScroll) w.scrollTop = prevScroll;
        if (parentView && prevViewScroll) parentView.scrollTop = prevViewScroll;
      };
      restoreScroll();
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(restoreScroll);
    },

    _testLlm: function () {
      if (!Config.llmReady()) { App.toast(I18n.t('toast.needKey'), true); return; }
      App.toast('测试中…');
      var outLg = (window.Api && Api.replyLang) ? Api.replyLang() : 'ja';
      var probeMsg = outLg === 'ja' ? '短く一言、あいさつして。' : 'Say a short, cheerful hello in one sentence.';
      /* stand-alone: testing the endpoint must not supersede (and so silently
         discard) a reply the player is waiting for. */
      Api.chat([], probeMsg, { mode: 'chat', style: 'text', standalone: true })
        .then(function (r) { App.toast('OK：' + r.text); })
        .catch(function (e) { App.toast('失败：' + e.message, true); });
    },

    _testTts: function () {
      var tts = Config.section('tts');
      /* One resolver decides which credentials are in play (providers.js) —
         the ternary chain that used to live here drifted from Api.speak's own
         branch list. */
      var cred = Providers.credentials(tts);
      if (!cred.capabilities.local && !cred.apiKey) { App.toast(I18n.t('toast.needKey'), true); return; }
      var model = cred.model;
      if (!cred.capabilities.local && cred.id !== 'fish' && Api.isPlaceholderModel(model)) {
        App.toast(I18n.t('toast.needModel'), true); return;
      }
      App.toast('合成中…');
      var ttsLg = (window.Langs ? Langs.tts() : 'ja');
      var sampleLine = ttsLg === 'ja' ? 'やあ、聞こえてる？' : 'Hey there! Ready for some alchemy?';
      /* no explicit mode → Api.speak uses the live talk mode, so this
         doubles as a preview of the per-mode voice direction. */
      Api.speak(sampleLine).then(function (url) {
        if (!url) { App.toast('语音已关闭'); return; }
        App.playUrl(url);
        App.toast('OK');
      }).catch(function (e) { App.toast('失败：' + e.message, true); });
    },

    buildCharaForm: function () {
      var w = document.getElementById('chara-form');
      w.innerHTML = '';
      var T = function (k) { return I18n.t(k); };
      var c = Config.section('chara'), p = Config.section('profile');

      App._title(w, 'ライザ（キャラ設定）');
      App._field(w, T('chara.personality'), c.personality,
        function (v) { Config.set('chara.personality', v); });
      App._field(w, T('chara.likes'), c.likes,
        function (v) { Config.set('chara.likes', v); });
      App._field(w, T('chara.dislikes'), c.dislikes,
        function (v) { Config.set('chara.dislikes', v); });
      App._field(w, T('chara.situation'), c.situation,
        function (v) { Config.set('chara.situation', v); });
      App._field(w, T('chara.callMe'), c.callMe,
        function (v) { Config.set('chara.callMe', v); });
      App._field(w, T('chara.extra'), c.extra,
        function (v) { Config.set('chara.extra', v); }, { multi: true });
      App._field(w, T('chara.override'), c.systemPromptOverride,
        function (v) { Config.set('chara.systemPromptOverride', v); },
        { multi: true, hint: T('chara.override.hint') });

      App._title(w, 'あなた（プレイヤー設定）');
      App._field(w, T('onb.name'), p.name,
        function (v) { Config.set('profile.name', v); });
      App._field(w, T('onb.birthday'), p.birthday,
        function (v) { Config.set('profile.birthday', v); }, { type: 'date' });
      App._select(w, T('onb.gender'), p.gender || '', [
        { v: '', t: '—' },
        { v: 'female', t: T('onb.gender.female') },
        { v: 'male', t: T('onb.gender.male') },
        { v: 'other', t: T('onb.gender.other') }
      ], function (v) { Config.set('profile.gender', v); });
      App._field(w, T('profile.appearance'), p.appearance,
        function (v) { Config.set('profile.appearance', v); });
      App._field(w, T('profile.background'), p.background,
        function (v) { Config.set('profile.background', v); });
      App._field(w, T('profile.hobby'), p.hobby,
        function (v) { Config.set('profile.hobby', v); });
      App._field(w, T('profile.interest'), p.interest,
        function (v) { Config.set('profile.interest', v); });
      App._field(w, T('profile.futureGoals'), p.futureGoals,
        function (v) { Config.set('profile.futureGoals', v); });
      App._field(w, T('profile.personality'), p.personality,
        function (v) { Config.set('profile.personality', v); });

      App._title(w, T('slot.title'));
      Settings._renderSlots(w);

      var row = document.createElement('div');
      row.className = 'btn-row';
      var b = document.createElement('button');
      b.className = 'btn primary'; b.textContent = T('chara.saveBack');
      b.onclick = function () {
        Config.save();          // the label promises a save, so do one
        App.toast(I18n.t('toast.saved')); App.showView('talk');
      };
      row.appendChild(b);
      var b2 = document.createElement('button');
      b2.className = 'btn danger'; b2.textContent = T('chara.clearMemory');
      b2.onclick = function () {
        if (confirm(T('chara.clearMemory.confirm'))) {
          App.history = []; App.toast(I18n.t('chara.clearMemory.done'));
        }
      };
      row.appendChild(b2);
      w.appendChild(row);
    },

    /* -------------------------------------------------------- save slots */
    _loadSlots: function () {
      var slots;
      try { slots = JSON.parse(localStorage.getItem(SAVE_KEY) || '[]'); }
      catch (e) { slots = []; }
      while (slots.length < 3) slots.push(null);
      return slots.slice(0, 3);
    },

    /* false = nothing was written, and the caller already has been told. */
    _writeSlots: function (slots) {
      try {
        localStorage.setItem(SAVE_KEY, JSON.stringify(slots));
        return true;
      } catch (e) {
        App.toast(I18n.t('slot.saveFail'), true);
        return false;
      }
    },

    _snapshot: function () {
      var st = Config.section('state');
      var place = World.find(st.stage);
      return {
        at: Date.now(),
        day: st.day,
        label: place ? (place.area + ' / ' + place.stage) : st.stage,
        settings: JSON.parse(Config.exportJSON()),
        history: App.history,
        memory: App.memory,
        longmem: window.Memory ? Memory.snapshot() : null,
        longterm: window.LongTerm ? LongTerm.snapshot() : null,
        game: Game.snapshot(),
        daily: JSON.parse(localStorage.getItem('ryza.daily.v1') || 'null'),
        alarms: Alarm.items
      };
    },

    _applySnapshot: function (snap) {
      if (!snap || !snap.settings) {
        App.toast(I18n.t('slot.loadFail'), true);
        return false;
      }
      Config.importJSON(JSON.stringify(snap.settings));
      App.history = snap.history || [];
      App.memory = snap.memory || [];
      App.saveMemory();
      if (window.Memory) Memory.restore(snap.longmem);
      if (window.LongTerm && snap.longterm) LongTerm.restore(snap.longterm);
      Game.restoreSnapshot(snap.game);
      try { localStorage.setItem('ryza.daily.v1', JSON.stringify(snap.daily || { lastDate: '', streak: 0, claimedDays: [] })); } catch (e) {}
      Daily.load();
      Quests.ensure();
      Alarm.items = snap.alarms || [];
      Alarm.save();
      var st = Config.section('state');
      Avatar.loadSkin(st.skin);
      App._loadSceneFor(st.stage, st.tod);
      if (window.Sound) {
        Sound.setPlace(st.stage, st.tod, World.backgroundFor(st.stage));
        Sound.setRoute('talk');
      }
      App.updateHud();
      App.renderWorld();
      Alarm.render(document.getElementById('alarm-list'), App.playFile);
      Quests.render(document.getElementById('quest-list'), {});
      Daily.render(document.getElementById('daily-body'));
      App.renderMemory();
      Settings.buildSettings();
      Settings.buildCharaForm();
      App.renderSkins();
      I18n.setLang(Config.section('app').lang);
      App.applyI18n(document);
      return true;
    },

    _renderSlots: function (wrap) {
      var slots = Settings._loadSlots();
      slots.forEach(function (s, i) {
        var row = document.createElement('div');
        row.className = 'slot-row';
        var info = document.createElement('div');
        info.className = 'slot-info';
        if (s) {
          var d = new Date(s.at);
          info.textContent = (i + 1) + '. ' + (s.label || '') +
            ' · day ' + (s.day || 1) + ' · ' +
            'Lv' + (s.game ? 1 + Math.floor(Math.sqrt((s.game.exp_total || 0) / 30)) : '?') + ' · ' +
            d.toLocaleDateString() + ' ' + d.toLocaleTimeString();
        } else {
          info.textContent = (i + 1) + '. ' + I18n.t('slot.empty');
        }
        var save = document.createElement('button');
        save.type = 'button';
        save.className = 'mini-btn';
        save.textContent = I18n.t('slot.save');
        save.onclick = function () {
          var all = Settings._loadSlots();
          all[i] = Settings._snapshot();
          if (!Settings._writeSlots(all)) return;
          Settings.buildCharaForm();
          App.toast(I18n.t('toast.saved'));
        };
        var load = document.createElement('button');
        load.type = 'button';
        load.className = 'mini-btn';
        load.textContent = I18n.t('slot.load');
        load.disabled = !s;
        load.onclick = function () {
          var all = Settings._loadSlots();
          if (!all[i]) return;
          if (!Settings._applySnapshot(all[i])) return;
          App.toast(I18n.t('slot.load'));
          App.showView('talk');
        };
        row.appendChild(info);
        row.appendChild(save);
        row.appendChild(load);
        wrap.appendChild(row);
      });
    }
  };

  global.Settings = Settings;
})(typeof window !== 'undefined' ? window : globalThis);
