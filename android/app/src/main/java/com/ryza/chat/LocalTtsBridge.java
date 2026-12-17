package com.ryza.chat;

import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Bundle;
import android.os.Environment;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.speech.tts.TextToSpeech;
import android.speech.tts.UtteranceProgressListener;
import android.speech.tts.Voice;
import android.webkit.JavascriptInterface;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Method;
import java.net.HttpURLConnection;
import java.net.InetAddress;
import java.net.URL;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicReference;
import java.util.zip.ZipEntry;
import java.util.zip.ZipInputStream;

/**
 * On-device & local TTS bridge for Android:
 *  - sherpa_onnx : OfflineTts (ZipVoice / Pocket-TTS zero-shot voice cloning,
 *                  plus Kokoro, VITS/Piper, Matcha, Kitten, Supertonic) via reflection
 *                  so non-NPU dependency-free APK builds still compile cleanly.
 *  - android_tts : Zero-download offline Android TextToSpeech synthesis to WAV.
 *  - local_clone : Forwarding to local/LAN OpenAI / F5-TTS / CosyVoice / Chat-Audio servers.
 */
public final class LocalTtsBridge {
    public interface PickerLauncher {
        void launch();
    }

    private final Context appContext;
    private final PickerLauncher modelPickerLauncher;
    private final PickerLauncher refPickerLauncher;

    private final Object sherpaLock = new Object();
    private Object cachedTts = null;
    private String cachedModelDir = "";
    private String cachedArch = "";

    private final Object androidTtsLock = new Object();
    private TextToSpeech androidTts = null;
    private volatile boolean androidTtsReady = false;
    private final AtomicReference<CountDownLatch> pendingAndroidUtterance = new AtomicReference<>(null);
    private final AtomicReference<String> pendingAndroidError = new AtomicReference<>(null);

    public LocalTtsBridge(Context ctx, PickerLauncher modelPickerLauncher, PickerLauncher refPickerLauncher) {
        this.appContext = ctx.getApplicationContext();
        this.modelPickerLauncher = modelPickerLauncher;
        this.refPickerLauncher = refPickerLauncher;
    }

    @JavascriptInterface
    public String probe() {
        try {
            return buildStatusJson().toString();
        } catch (Exception e) {
            return "{\"sherpaSdkPresent\":false,\"androidTtsReady\":false,\"models\":[]}";
        }
    }

    @JavascriptInterface
    public boolean isAvailable(String provider) {
        if ("android_tts".equals(provider) || "local_clone".equals(provider)) return true;
        if ("sherpa_onnx".equals(provider)) return hasClass("com.k2fsa.sherpa.onnx.OfflineTts");
        return false;
    }

    @JavascriptInterface
    public String scanModels() {
        return scanModelsArray().toString();
    }

    @JavascriptInterface
    public void pickModelArchive() {
        if (modelPickerLauncher != null) modelPickerLauncher.launch();
    }

    @JavascriptInterface
    public void pickReferenceAudio() {
        if (refPickerLauncher != null) refPickerLauncher.launch();
    }

    public String importModelArchiveFromUri(Uri uri) throws IOException {
        if (uri == null) throw new IOException("No file selected");
        String[] meta = queryDisplayMeta(uri);
        String name = meta[0].isEmpty() ? ("tts_model_" + System.currentTimeMillis()) : meta[0];
        String safe = name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (safe.isEmpty() || ".".equals(safe) || "..".equals(safe)) {
            safe = "tts_model_" + System.currentTimeMillis();
        }
        String low = safe.toLowerCase(Locale.ROOT);
        if (low.endsWith(".zip")) {
            String stem = safe.substring(0, safe.length() - 4);
            if (stem.isEmpty()) stem = "sherpa_model";
            File rootDir = new File(new File(appContext.getFilesDir(), "local_tts"), stem);
            if (!rootDir.exists() && !rootDir.mkdirs()) {
                throw new IOException("Unable to create folder: " + rootDir.getAbsolutePath());
            }
            String canonRoot = rootDir.getCanonicalPath();
            try (InputStream is = appContext.getContentResolver().openInputStream(uri);
                 ZipInputStream zis = new ZipInputStream(is)) {
                if (is == null) throw new IOException("Cannot open zip URI");
                byte[] buf = new byte[32 * 1024];
                ZipEntry entry;
                while ((entry = zis.getNextEntry()) != null) {
                    if (entry.isDirectory()) continue;
                    File dest = new File(rootDir, entry.getName());
                    if (!dest.getCanonicalPath().startsWith(canonRoot + File.separator)) {
                        throw new IOException("Blocked unsafe zip entry: " + entry.getName());
                    }
                    File parent = dest.getParentFile();
                    if (parent != null && !parent.exists()) parent.mkdirs();
                    try (OutputStream os = new FileOutputStream(dest)) {
                        int n;
                        while ((n = zis.read(buf)) >= 0) os.write(buf, 0, n);
                    }
                }
            }
            return unwrapSingleModelSubdir(rootDir).getAbsolutePath();
        }

        File direct = tryResolveReadableFile(uri, name);
        if (direct != null && direct.getParentFile() != null) {
            return direct.getParentFile().getAbsolutePath();
        }

        File destDir = new File(new File(appContext.getFilesDir(), "local_tts"), "imported");
        if (!destDir.exists() && !destDir.mkdirs()) {
            throw new IOException("Unable to create import folder");
        }
        File outFile = new File(destDir, safe);
        try (InputStream is = appContext.getContentResolver().openInputStream(uri);
             OutputStream os = new FileOutputStream(outFile)) {
            if (is == null) throw new IOException("Cannot open model file URI");
            byte[] buf = new byte[64 * 1024];
            int n;
            while ((n = is.read(buf)) >= 0) os.write(buf, 0, n);
        }
        return destDir.getAbsolutePath();
    }

    public String importRefAudioFromUri(Uri uri) throws IOException {
        if (uri == null) throw new IOException("No file selected");
        String[] meta = queryDisplayMeta(uri);
        String name = meta[0].isEmpty() ? ("ref_" + System.currentTimeMillis() + ".wav") : meta[0];
        String safe = name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (safe.isEmpty() || ".".equals(safe) || "..".equals(safe)) {
            safe = "ref_" + System.currentTimeMillis() + ".wav";
        }
        File direct = tryResolveReadableFile(uri, name);
        if (direct != null && direct.canRead()) {
            return direct.getAbsolutePath();
        }
        File dir = new File(appContext.getFilesDir(), "local_tts_refs");
        if (!dir.exists() && !dir.mkdirs()) {
            throw new IOException("Unable to create reference folder");
        }
        File dest = new File(dir, safe);
        try (InputStream is = appContext.getContentResolver().openInputStream(uri);
             OutputStream os = new FileOutputStream(dest)) {
            if (is == null) throw new IOException("Cannot open reference audio URI");
            byte[] buf = new byte[32 * 1024];
            int n;
            while ((n = is.read(buf)) >= 0) os.write(buf, 0, n);
        }
        return dest.getAbsolutePath();
    }

    public LocalLlmBridge.HttpReply handleHttp(String method, String path, byte[] body) {
        try {
            if ("GET".equals(method) && "/_local_tts/status".equals(path)) {
                return jsonReply(200, buildStatusJson().toString());
            }
            if ("GET".equals(method) && "/_local_tts/models".equals(path)) {
                return jsonReply(200, scanModelsArray().toString());
            }
            if ("POST".equals(method) && "/_local_tts/unload".equals(path)) {
                unloadSherpa();
                return jsonReply(200, "{\"ok\":true}");
            }
            if ("POST".equals(method) && "/_local_tts/speak".equals(path)) {
                return handleSpeak(body);
            }
            return jsonError(404, "unknown local tts route: " + path);
        } catch (Throwable t) {
            Throwable cause = t.getCause() != null ? t.getCause() : t;
            return jsonError(500, String.valueOf(cause.getMessage()));
        }
    }

    public void onLowMemory() {
        unloadSherpa();
    }

    public void close() {
        unloadSherpa();
        synchronized (androidTtsLock) {
            if (androidTts != null) {
                try { androidTts.shutdown(); } catch (Exception ignored) {}
                androidTts = null;
                androidTtsReady = false;
            }
        }
    }

    private JSONObject buildStatusJson() throws Exception {
        JSONObject o = new JSONObject();
        o.put("sherpaSdkPresent", hasClass("com.k2fsa.sherpa.onnx.OfflineTts"));
        o.put("androidTtsReady", true);
        synchronized (sherpaLock) {
            o.put("loadedModelDir", cachedModelDir);
            o.put("loadedArch", cachedArch);
        }
        o.put("models", scanModelsArray());
        return o;
    }

    private JSONArray scanModelsArray() {
        JSONArray arr = new JSONArray();
        List<File> roots = new ArrayList<>();
        roots.add(new File(appContext.getFilesDir(), "local_tts"));
        roots.add(new File("/storage/emulated/0/Download"));
        roots.add(new File("/storage/emulated/0/Documents"));
        for (File root : roots) {
            scanDirRecursive(root, 0, 2, arr);
        }
        return arr;
    }

    private static void scanDirRecursive(File dir, int depth, int maxDepth, JSONArray arr) {
        if (dir == null || !dir.isDirectory() || !dir.canRead()) return;
        String arch = detectArch(dir);
        if (!arch.isEmpty()) {
            try {
                JSONObject item = new JSONObject();
                item.put("name", dir.getName());
                item.put("path", dir.getAbsolutePath());
                item.put("arch", arch);
                arr.put(item);
            } catch (Exception ignored) {}
            if (depth > 0) return;
        }
        if (depth >= maxDepth) return;
        File[] children = dir.listFiles();
        if (children == null) return;
        for (File ch : children) {
            if (ch.isDirectory() && !ch.getName().startsWith(".")) {
                scanDirRecursive(ch, depth + 1, maxDepth, arr);
            }
        }
    }

    private static File unwrapSingleModelSubdir(File dir) {
        if (!detectArch(dir).isEmpty()) return dir;
        File[] children = dir.listFiles();
        if (children != null) {
            for (File ch : children) {
                if (ch.isDirectory() && !detectArch(ch).isEmpty()) return ch;
            }
        }
        return dir;
    }

    static String detectArch(File dir) {
        if (dir == null || !dir.isDirectory()) return "";
        File[] files = dir.listFiles();
        if (files == null || files.length == 0) return "";
        boolean hasLmFlow = false, hasLmMain = false, hasTextCond = false;
        boolean hasEncoder = false, hasDecoder = false, hasVocoder = false;
        boolean hasAcoustic = false, hasDurPred = false, hasVecEst = false;
        boolean hasVoices = false, hasTokens = false, hasOnnx = false;
        String dirLow = dir.getName().toLowerCase(Locale.ROOT);
        for (File f : files) {
            if (!f.isFile()) continue;
            String n = f.getName().toLowerCase(Locale.ROOT);
            if (n.endsWith(".onnx")) hasOnnx = true;
            if ("tokens.txt".equals(n)) hasTokens = true;
            if ("voices.bin".equals(n)) hasVoices = true;
            if (n.contains("lm_flow") && n.endsWith(".onnx")) hasLmFlow = true;
            if (n.contains("lm_main") && n.endsWith(".onnx")) hasLmMain = true;
            if (n.contains("text_conditioner") && n.endsWith(".onnx")) hasTextCond = true;
            if (n.contains("encoder") && n.endsWith(".onnx")) hasEncoder = true;
            if (n.contains("decoder") && n.endsWith(".onnx")) hasDecoder = true;
            if ((n.contains("vocoder") || n.contains("vocos") || n.contains("hifigan")) && n.endsWith(".onnx")) hasVocoder = true;
            if ((n.contains("model-steps") || n.contains("acoustic")) && n.endsWith(".onnx")) hasAcoustic = true;
            if (n.contains("duration_predictor") && n.endsWith(".onnx")) hasDurPred = true;
            if (n.contains("vector_estimator") && n.endsWith(".onnx")) hasVecEst = true;
        }
        if (hasLmFlow || hasLmMain || hasTextCond) return "pocket";
        if (hasDurPred && hasVecEst) return "supertonic";
        if (hasEncoder && hasDecoder && (hasVocoder || findSiblingFile(dir, "vocos") != null)) return "zipvoice";
        if (hasVoices && hasTokens && hasOnnx) {
            return dirLow.contains("kitten") ? "kitten" : "kokoro";
        }
        if (hasAcoustic && hasVocoder && hasTokens) return "matcha";
        if (hasOnnx && hasTokens) return "vits";
        return "";
    }

    private LocalLlmBridge.HttpReply handleSpeak(byte[] rawBody) throws Exception {
        String textJson = rawBody == null ? "{}" : new String(rawBody, StandardCharsets.UTF_8);
        JSONObject req = new JSONObject(textJson);
        String provider = req.optString("provider", "").trim();
        String text = req.optString("text", "").trim();
        if (text.isEmpty()) return jsonError(400, "Empty TTS text");

        if ("android_tts".equals(provider)) {
            byte[] wav = synthesizeAndroidTts(
                text,
                req.optString("lang", "en"),
                req.optString("voice", ""),
                (float) req.optDouble("speed", 1.0),
                (float) req.optDouble("pitch", 1.05)
            );
            return new LocalLlmBridge.HttpReply(200, "audio/wav", wav);
        }
        if ("sherpa_onnx".equals(provider)) {
            byte[] wav = synthesizeSherpaOnnx(req, text);
            return new LocalLlmBridge.HttpReply(200, "audio/wav", wav);
        }
        if ("local_clone".equals(provider)) {
            return forwardLocalClone(req, text);
        }
        return jsonError(400, "Unsupported local TTS provider: " + provider);
    }

    /* ----------------------------------------------------------- Android TTS */
    private TextToSpeech ensureAndroidTts() throws Exception {
        synchronized (androidTtsLock) {
            if (androidTts != null && androidTtsReady) return androidTts;
            final CountDownLatch initLatch = new CountDownLatch(1);
            final int[] statusHolder = new int[] { TextToSpeech.ERROR };
            androidTts = new TextToSpeech(appContext, status -> {
                statusHolder[0] = status;
                androidTtsReady = (status == TextToSpeech.SUCCESS);
                initLatch.countDown();
            });
            androidTts.setOnUtteranceProgressListener(new UtteranceProgressListener() {
                @Override public void onStart(String utteranceId) {}
                @Override public void onDone(String utteranceId) {
                    CountDownLatch l = pendingAndroidUtterance.getAndSet(null);
                    if (l != null) l.countDown();
                }
                @Override public void onError(String utteranceId) {
                    pendingAndroidError.set("Android TTS synthesis failed");
                    CountDownLatch l = pendingAndroidUtterance.getAndSet(null);
                    if (l != null) l.countDown();
                }
            });
            boolean ok = initLatch.await(8, TimeUnit.SECONDS);
            if (!ok || !androidTtsReady) {
                throw new IllegalStateException("Android TextToSpeech init failed (status=" + statusHolder[0] + ")");
            }
            return androidTts;
        }
    }

    private byte[] synthesizeAndroidTts(String text, String langCode, String voiceHint, float speed, float pitch) throws Exception {
        TextToSpeech tts = ensureAndroidTts();
        File outFile = new File(appContext.getCacheDir(), "android_tts_" + System.nanoTime() + ".wav");
        try {
            synchronized (androidTtsLock) {
                Locale loc = resolveLocale(langCode);
                tts.setLanguage(loc);
                if (voiceHint != null && !voiceHint.trim().isEmpty()) {
                    String low = voiceHint.trim().toLowerCase(Locale.ROOT);
                    try {
                        Set<Voice> voices = tts.getVoices();
                        if (voices != null) {
                            for (Voice v : voices) {
                                if (v != null && v.getName() != null &&
                                    v.getName().toLowerCase(Locale.ROOT).contains(low)) {
                                    tts.setVoice(v);
                                    break;
                                }
                            }
                        }
                    } catch (Throwable ignored) {}
                }
                tts.setSpeechRate(Math.max(0.4f, Math.min(2.5f, speed <= 0 ? 1.0f : speed)));
                tts.setPitch(Math.max(0.5f, Math.min(2.0f, pitch <= 0 ? 1.0f : pitch)));

                CountDownLatch done = new CountDownLatch(1);
                pendingAndroidError.set(null);
                pendingAndroidUtterance.set(done);
                String uid = "ryza_" + System.nanoTime();
                int rc = tts.synthesizeToFile(text, new Bundle(), outFile, uid);
                if (rc != TextToSpeech.SUCCESS) {
                    pendingAndroidUtterance.set(null);
                    throw new IllegalStateException("Android TextToSpeech synthesizeToFile returned error " + rc);
                }
                if (!done.await(30, TimeUnit.SECONDS)) {
                    pendingAndroidUtterance.set(null);
                    throw new IllegalStateException("Android TextToSpeech timed out");
                }
                String err = pendingAndroidError.getAndSet(null);
                if (err != null) throw new IllegalStateException(err);
            }
            if (!outFile.exists() || outFile.length() < 44) {
                throw new IllegalStateException("Android TextToSpeech produced empty output");
            }
            return readFileBytes(outFile);
        } finally {
            if (outFile.exists()) outFile.delete();
        }
    }

    private static Locale resolveLocale(String code) {
        String c = code == null ? "en" : code.trim().toLowerCase(Locale.ROOT);
        if ("ja".equals(c)) return Locale.JAPAN;
        if ("zh".equals(c)) return Locale.SIMPLIFIED_CHINESE;
        if ("zh-tw".equals(c)) return Locale.TRADITIONAL_CHINESE;
        if ("hi".equals(c)) return new Locale("hi", "IN");
        if ("id".equals(c)) return new Locale("in", "ID");
        if ("pt-br".equals(c)) return new Locale("pt", "BR");
        return Locale.US;
    }

    /* ----------------------------------------------------------- Sherpa-ONNX */
    private byte[] synthesizeSherpaOnnx(JSONObject req, String text) throws Exception {
        if (!hasClass("com.k2fsa.sherpa.onnx.OfflineTts")) {
            throw new IllegalStateException("Sherpa-ONNX runtime not bundled in this APK (install the NPU/Full build)");
        }
        String rawDir = req.optString("modelDir", "").trim();
        if (rawDir.isEmpty()) {
            throw new IllegalArgumentException("Please select or import a Sherpa-ONNX TTS model folder first");
        }
        File dir = new File(rawDir);
        if (!dir.isDirectory()) {
            throw new IllegalArgumentException("Sherpa-ONNX model folder not found: " + rawDir);
        }
        String arch = req.optString("arch", "auto").trim().toLowerCase(Locale.ROOT);
        if (arch.isEmpty() || "auto".equals(arch)) {
            arch = detectArch(dir);
            if (arch.isEmpty()) arch = "vits";
        }
        int sid = req.optInt("sid", 0);
        float speed = (float) req.optDouble("speed", 1.0);
        if (speed <= 0f) speed = 1.0f;
        int steps = Math.max(1, Math.min(32, req.optInt("steps", 5)));
        String refAudio = req.optString("refAudio", "").trim();
        String refText = req.optString("refText", "").trim();

        synchronized (sherpaLock) {
            if (cachedTts == null || !rawDir.equals(cachedModelDir) || !arch.equals(cachedArch)) {
                unloadSherpaLocked();
                cachedTts = buildSherpaOfflineTts(dir, arch);
                cachedModelDir = rawDir;
                cachedArch = arch;
            }
            Object genAudio = invokeSherpaGenerate(cachedTts, arch, text, sid, speed, steps, refAudio, refText);
            float[] samples = (float[]) genAudio.getClass().getMethod("getSamples").invoke(genAudio);
            int sampleRate = ((Number) genAudio.getClass().getMethod("getSampleRate").invoke(genAudio)).intValue();
            if (samples == null || samples.length == 0 || sampleRate <= 0) {
                throw new IllegalStateException("Sherpa-ONNX generated empty audio");
            }
            return encodeFloatPcmToWav(samples, sampleRate);
        }
    }

    private Object buildSherpaOfflineTts(File dir, String arch) throws Exception {
        Class<?> ttsCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTts");
        Class<?> cfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsConfig");
        Class<?> modelCfgCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsModelConfig");

        Object modelCfg = newKotlinDataInstance(modelCfgCls);
        String tokens = pathIfExists(dir, "tokens.txt");
        String lexicon = pathIfExists(dir, "lexicon.txt");
        String dataDir = dirIfExists(dir, "espeak-ng-data");
        if (dataDir.isEmpty() && dir.getParentFile() != null) {
            dataDir = dirIfExists(dir.getParentFile(), "espeak-ng-data");
        }
        String voices = pathIfExists(dir, "voices.bin");

        if ("zipvoice".equals(arch)) {
            Class<?> zCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsZipVoiceModelConfig");
            Object z = newKotlinDataInstance(zCls);
            String enc = findFileMatch(dir, ".onnx", "encoder");
            String dec = findFileMatch(dir, ".onnx", "decoder");
            String voc = findFileMatch(dir, ".onnx", "vocoder", "vocos", "hifigan");
            if (voc.isEmpty() && dir.getParentFile() != null) {
                voc = findFileMatch(dir.getParentFile(), ".onnx", "vocos", "vocoder");
            }
            if (enc.isEmpty() || dec.isEmpty() || voc.isEmpty() || tokens.isEmpty()) {
                throw new IllegalArgumentException("ZipVoice folder needs encoder.onnx, decoder.onnx, vocos/vocoder.onnx, tokens.txt");
            }
            setStr(z, "setTokens", tokens);
            setStr(z, "setEncoder", enc);
            setStr(z, "setDecoder", dec);
            setStr(z, "setVocoder", voc);
            if (!lexicon.isEmpty()) setStr(z, "setLexicon", lexicon);
            if (!dataDir.isEmpty()) setStr(z, "setDataDir", dataDir);
            invokeSetter(modelCfg, "setZipvoice", z);
        } else if ("pocket".equals(arch)) {
            Class<?> pCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsPocketModelConfig");
            Object p = newKotlinDataInstance(pCls);
            String lmFlow = findFileMatch(dir, ".onnx", "lm_flow");
            String lmMain = findFileMatch(dir, ".onnx", "lm_main");
            String enc = findFileMatch(dir, ".onnx", "encoder");
            String dec = findFileMatch(dir, ".onnx", "decoder");
            String cond = findFileMatch(dir, ".onnx", "text_conditioner");
            String vocab = findFileMatch(dir, ".json", "vocab");
            String scores = findFileMatch(dir, ".json", "token_scores", "scores");
            if (lmFlow.isEmpty() || lmMain.isEmpty() || enc.isEmpty() || dec.isEmpty() || cond.isEmpty()) {
                throw new IllegalArgumentException("Pocket-TTS folder missing lm_flow/lm_main/encoder/decoder/text_conditioner .onnx");
            }
            setStr(p, "setLmFlow", lmFlow);
            setStr(p, "setLmMain", lmMain);
            setStr(p, "setEncoder", enc);
            setStr(p, "setDecoder", dec);
            setStr(p, "setTextConditioner", cond);
            setStr(p, "setVocabJson", vocab);
            setStr(p, "setTokenScoresJson", scores);
            invokeSetter(modelCfg, "setPocket", p);
        } else if ("kokoro".equals(arch)) {
            Class<?> kCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsKokoroModelConfig");
            Object k = newKotlinDataInstance(kCls);
            String m = findPrimaryOnnx(dir);
            if (m.isEmpty() || voices.isEmpty() || tokens.isEmpty()) {
                throw new IllegalArgumentException("Kokoro folder needs model.onnx, voices.bin, tokens.txt");
            }
            setStr(k, "setModel", m);
            setStr(k, "setVoices", voices);
            setStr(k, "setTokens", tokens);
            if (!lexicon.isEmpty()) setStr(k, "setLexicon", lexicon);
            if (!dataDir.isEmpty()) setStr(k, "setDataDir", dataDir);
            invokeSetter(modelCfg, "setKokoro", k);
        } else if ("kitten".equals(arch)) {
            Class<?> kCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsKittenModelConfig");
            Object k = newKotlinDataInstance(kCls);
            String m = findPrimaryOnnx(dir);
            setStr(k, "setModel", m);
            setStr(k, "setVoices", voices);
            setStr(k, "setTokens", tokens);
            if (!lexicon.isEmpty()) setStr(k, "setLexicon", lexicon);
            if (!dataDir.isEmpty()) setStr(k, "setDataDir", dataDir);
            invokeSetter(modelCfg, "setKitten", k);
        } else if ("matcha".equals(arch)) {
            Class<?> mCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsMatchaModelConfig");
            Object m = newKotlinDataInstance(mCls);
            String ac = findFileMatch(dir, ".onnx", "model-steps", "acoustic");
            String voc = findFileMatch(dir, ".onnx", "vocos", "hifigan", "vocoder");
            if (voc.isEmpty() && dir.getParentFile() != null) {
                voc = findFileMatch(dir.getParentFile(), ".onnx", "vocos", "hifigan");
            }
            setStr(m, "setAcousticModel", ac);
            setStr(m, "setVocoder", voc);
            setStr(m, "setTokens", tokens);
            if (!lexicon.isEmpty()) setStr(m, "setLexicon", lexicon);
            if (!dataDir.isEmpty()) setStr(m, "setDataDir", dataDir);
            invokeSetter(modelCfg, "setMatcha", m);
        } else if ("supertonic".equals(arch)) {
            Class<?> sCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsSupertonicModelConfig");
            Object s = newKotlinDataInstance(sCls);
            setStr(s, "setDurationPredictor", findFileMatch(dir, ".onnx", "duration_predictor"));
            setStr(s, "setTextEncoder", findFileMatch(dir, ".onnx", "text_encoder"));
            setStr(s, "setVectorEstimator", findFileMatch(dir, ".onnx", "vector_estimator"));
            setStr(s, "setVocoder", findFileMatch(dir, ".onnx", "vocoder"));
            setStr(s, "setTtsJson", findFileMatch(dir, ".json", "tts"));
            setStr(s, "setUnicodeIndexer", findFileMatch(dir, ".json", "unicode_indexer", "indexer"));
            setStr(s, "setVoiceStyle", findFileMatch(dir, ".bin", "voice_style", "style"));
            invokeSetter(modelCfg, "setSupertonic", s);
        } else {
            Class<?> vCls = Class.forName("com.k2fsa.sherpa.onnx.OfflineTtsVitsModelConfig");
            Object v = newKotlinDataInstance(vCls);
            String m = findPrimaryOnnx(dir);
            if (m.isEmpty() || tokens.isEmpty()) {
                throw new IllegalArgumentException("VITS/Piper folder needs *.onnx and tokens.txt");
            }
            setStr(v, "setModel", m);
            setStr(v, "setTokens", tokens);
            if (!lexicon.isEmpty()) setStr(v, "setLexicon", lexicon);
            if (!dataDir.isEmpty()) setStr(v, "setDataDir", dataDir);
            invokeSetter(modelCfg, "setVits", v);
        }

        invokeSetter(modelCfg, "setNumThreads", 4);
        invokeSetter(modelCfg, "setProvider", "cpu");
        invokeSetter(modelCfg, "setDebug", false);

        Object cfg = newKotlinDataInstance(cfgCls);
        invokeSetter(cfg, "setModel", modelCfg);
        invokeSetter(cfg, "setSilenceScale", 0.2f);
        String fst = findAllMatchingPaths(dir, ".fst");
        if (!fst.isEmpty()) setStr(cfg, "setRuleFsts", fst);

        Constructor<?> ctor = ttsCls.getConstructor(android.content.res.AssetManager.class, cfgCls);
        return ctor.newInstance(null, cfg);
    }

    private Object invokeSherpaGenerate(Object tts, String arch, String text, int sid, float speed, int steps, String refAudioPath, String refText) throws Exception {
        try {
            Class<?> genCfgCls = Class.forName("com.k2fsa.sherpa.onnx.GenerationConfig");
            Object genCfg = newKotlinDataInstance(genCfgCls);
            invokeSetter(genCfg, "setSid", sid);
            invokeSetter(genCfg, "setSpeed", speed);
            invokeSetter(genCfg, "setSilenceScale", 0.2f);
            invokeSetter(genCfg, "setNumSteps", steps);
            if ("zipvoice".equals(arch) || "pocket".equals(arch)) {
                if (refAudioPath == null || refAudioPath.isEmpty()) {
                    throw new IllegalArgumentException("Zero-shot cloning (" + arch + ") requires a reference .wav clip");
                }
                WavData wav = readReferenceWav(refAudioPath);
                invokeSetter(genCfg, "setReferenceAudio", wav.samples);
                invokeSetter(genCfg, "setReferenceSampleRate", wav.sampleRate);
                if (refText != null && !refText.isEmpty()) {
                    setStr(genCfg, "setReferenceText", refText);
                }
            }
            Method m = tts.getClass().getMethod("generateWithConfig", String.class, genCfgCls);
            return m.invoke(tts, text, genCfg);
        } catch (ClassNotFoundException | NoSuchMethodException e) {
            Method m = tts.getClass().getMethod("generate", String.class, int.class, float.class);
            return m.invoke(tts, text, sid, speed);
        }
    }

    private static Object newKotlinDataInstance(Class<?> cls) throws Exception {
        try {
            return cls.getConstructor().newInstance();
        } catch (NoSuchMethodException ignored) {}
        for (Constructor<?> c : cls.getConstructors()) {
            Class<?>[] pt = c.getParameterTypes();
            Object[] args = new Object[pt.length];
            boolean ok = true;
            for (int i = 0; i < pt.length; i++) {
                Class<?> t = pt[i];
                if (t == String.class) args[i] = "";
                else if (t == int.class || t == Integer.class) args[i] = 0;
                else if (t == float.class || t == Float.class) args[i] = 0f;
                else if (t == double.class || t == Double.class) args[i] = 0.0;
                else if (t == boolean.class || t == Boolean.class) args[i] = Boolean.FALSE;
                else if (t == long.class || t == Long.class) args[i] = 0L;
                else if (t.getName().startsWith("com.k2fsa.sherpa.onnx.OfflineTts")) {
                    args[i] = newKotlinDataInstance(t);
                } else if (!t.isPrimitive()) {
                    args[i] = null;
                } else {
                    ok = false;
                    break;
                }
            }
            if (ok) return c.newInstance(args);
        }
        throw new IllegalStateException("No usable constructor for " + cls.getName());
    }

    private static void setStr(Object target, String method, String val) {
        if (val == null) return;
        invokeSetter(target, method, val);
    }

    private static void invokeSetter(Object target, String method, Object arg) {
        if (target == null) return;
        for (Method m : target.getClass().getMethods()) {
            if (!m.getName().equals(method) || m.getParameterCount() != 1) continue;
            Class<?> p = m.getParameterTypes()[0];
            if (arg == null) {
                if (!p.isPrimitive()) {
                    try { m.invoke(target, new Object[] { null }); } catch (Exception ignored) {}
                }
                return;
            }
            if (p.isAssignableFrom(arg.getClass())
                || (p == int.class && arg instanceof Integer)
                || (p == float.class && arg instanceof Float)
                || (p == boolean.class && arg instanceof Boolean)) {
                try { m.invoke(target, arg); } catch (Exception ignored) {}
                return;
            }
        }
    }

    private void unloadSherpa() {
        synchronized (sherpaLock) {
            unloadSherpaLocked();
        }
    }

    private void unloadSherpaLocked() {
        if (cachedTts != null) {
            try { cachedTts.getClass().getMethod("free").invoke(cachedTts); } catch (Exception ignored) {}
            cachedTts = null;
        }
        cachedModelDir = "";
        cachedArch = "";
    }

    /* ----------------------------------------------------------- WAV codecs */
    private static final class WavData {
        final float[] samples;
        final int sampleRate;
        WavData(float[] samples, int sampleRate) {
            this.samples = samples;
            this.sampleRate = sampleRate;
        }
    }

    private WavData readReferenceWav(String refPath) throws IOException {
        byte[] raw;
        File f = new File(refPath);
        if (f.isFile()) {
            raw = readFileBytes(f);
        } else {
            String assetPath = refPath.startsWith("/") ? refPath.substring(1) : refPath;
            try (InputStream is = appContext.getAssets().open(assetPath)) {
                raw = readStreamBytes(is);
            }
        }
        return parseWav(raw);
    }

    static WavData parseWav(byte[] wav) throws IOException {
        if (wav == null || wav.length < 44
            || wav[0] != 'R' || wav[1] != 'I' || wav[2] != 'F' || wav[3] != 'F'
            || wav[8] != 'W' || wav[9] != 'A' || wav[10] != 'V' || wav[11] != 'E') {
            throw new IOException("Reference audio must be a standard PCM WAV file");
        }
        ByteBuffer bb = ByteBuffer.wrap(wav).order(ByteOrder.LITTLE_ENDIAN);
        int audioFmt = 1, channels = 1, sampleRate = 24000, bitsPerSample = 16;
        int dataOffset = -1, dataLen = 0;
        int pos = 12;
        while (pos + 8 <= wav.length) {
            String chunkId = new String(wav, pos, 4, StandardCharsets.US_ASCII);
            int chunkSize = bb.getInt(pos + 4);
            int chunkStart = pos + 8;
            if ("fmt ".equals(chunkId) && chunkStart + 16 <= wav.length) {
                audioFmt = bb.getShort(chunkStart) & 0xFFFF;
                channels = Math.max(1, bb.getShort(chunkStart + 2) & 0xFFFF);
                sampleRate = bb.getInt(chunkStart + 4);
                bitsPerSample = bb.getShort(chunkStart + 14) & 0xFFFF;
            } else if ("data".equals(chunkId)) {
                dataOffset = chunkStart;
                dataLen = Math.min(Math.max(0, chunkSize), wav.length - chunkStart);
                break;
            }
            pos = chunkStart + chunkSize + (chunkSize & 1);
        }
        if (dataOffset < 0 || dataLen <= 0) {
            throw new IOException("WAV missing PCM data chunk");
        }
        int bytesPerSample = Math.max(1, bitsPerSample / 8);
        int frameBytes = bytesPerSample * channels;
        int frames = dataLen / frameBytes;
        float[] mono = new float[frames];
        for (int i = 0; i < frames; i++) {
            float sum = 0f;
            int base = dataOffset + i * frameBytes;
            for (int ch = 0; ch < channels; ch++) {
                int p = base + ch * bytesPerSample;
                float s;
                if (audioFmt == 3 && bitsPerSample == 32) {
                    s = bb.getFloat(p);
                } else if (bitsPerSample == 16) {
                    s = bb.getShort(p) / 32768f;
                } else if (bitsPerSample == 8) {
                    s = ((wav[p] & 0xFF) - 128) / 128f;
                } else {
                    s = 0f;
                }
                sum += s;
            }
            mono[i] = sum / channels;
        }
        return new WavData(mono, sampleRate);
    }

    static byte[] encodeFloatPcmToWav(float[] samples, int sampleRate) {
        int pcmBytes = samples.length * 2;
        ByteBuffer bb = ByteBuffer.allocate(44 + pcmBytes).order(ByteOrder.LITTLE_ENDIAN);
        bb.put("RIFF".getBytes(StandardCharsets.US_ASCII));
        bb.putInt(36 + pcmBytes);
        bb.put("WAVE".getBytes(StandardCharsets.US_ASCII));
        bb.put("fmt ".getBytes(StandardCharsets.US_ASCII));
        bb.putInt(16);
        bb.putShort((short) 1);
        bb.putShort((short) 1);
        bb.putInt(sampleRate);
        bb.putInt(sampleRate * 2);
        bb.putShort((short) 2);
        bb.putShort((short) 16);
        bb.put("data".getBytes(StandardCharsets.US_ASCII));
        bb.putInt(pcmBytes);
        for (float f : samples) {
            float clamped = Math.max(-1f, Math.min(1f, f));
            bb.putShort((short) Math.round(clamped * 32767f));
        }
        return bb.array();
    }

    /* --------------------------------------------------- Local Clone HTTP */
    private LocalLlmBridge.HttpReply forwardLocalClone(JSONObject req, String text) throws Exception {
        String base = req.optString("baseUrl", "http://127.0.0.1:8880/v1").trim();
        if (!isLocalCloneUrlAllowed(base)) {
            return jsonError(400, "Local clone URL must be loopback, private LAN (192.168/10/172.16-31), or https");
        }
        String format = req.optString("format", "openai").trim().toLowerCase(Locale.ROOT);
        String model = req.optString("model", "kokoro").trim();
        String voice = req.optString("voice", "af_bella").trim();
        String apiKey = req.optString("apiKey", "").trim();
        String refAudio = req.optString("refAudio", "").trim();
        String refText = req.optString("refText", "").trim();

        String cleanBase = base.replaceAll("/+$", "");
        String targetUrl;
        JSONObject body = new JSONObject();
        if ("f5_cosy".equals(format)) {
            targetUrl = cleanBase;
            body.put("text", text);
            body.put("voice", voice);
            body.put("ref_text", refText);
            if (!refAudio.isEmpty()) {
                body.put("ref_audio_b64", android.util.Base64.encodeToString(readRefBytesRaw(refAudio), android.util.Base64.NO_WRAP));
            }
        } else if ("chat_audio".equals(format)) {
            targetUrl = cleanBase.endsWith("/chat/completions") ? cleanBase : (cleanBase + "/chat/completions");
            body.put("model", model.isEmpty() ? "tts-1" : model);
            body.put("messages", new JSONArray().put(new JSONObject().put("role", "assistant").put("content", text)));
            JSONObject audio = new JSONObject().put("format", "wav");
            if (!refAudio.isEmpty()) {
                audio.put("voice", "data:audio/wav;base64," + android.util.Base64.encodeToString(readRefBytesRaw(refAudio), android.util.Base64.NO_WRAP));
            } else {
                audio.put("voice", voice);
            }
            body.put("audio", audio);
        } else {
            targetUrl = cleanBase.endsWith("/audio/speech") ? cleanBase : (cleanBase + "/audio/speech");
            body.put("model", model.isEmpty() ? "kokoro" : model);
            body.put("input", text);
            body.put("voice", voice.isEmpty() ? "af_bella" : voice);
            body.put("response_format", "wav");
        }

        HttpURLConnection conn = (HttpURLConnection) new URL(targetUrl).openConnection();
        conn.setRequestMethod("POST");
        conn.setConnectTimeout(6000);
        conn.setReadTimeout(120000);
        conn.setDoOutput(true);
        conn.setRequestProperty("Content-Type", "application/json");
        if (!apiKey.isEmpty()) conn.setRequestProperty("Authorization", "Bearer " + apiKey);
        byte[] payload = body.toString().getBytes(StandardCharsets.UTF_8);
        try (OutputStream os = conn.getOutputStream()) {
            os.write(payload);
            os.flush();
        }
        int code = conn.getResponseCode();
        InputStream is = code >= 400 ? conn.getErrorStream() : conn.getInputStream();
        byte[] resp = is == null ? new byte[0] : readStreamBytes(is);
        String ct = conn.getContentType() == null ? "audio/wav" : conn.getContentType();
        conn.disconnect();

        if (code >= 200 && code < 300 && ct.toLowerCase(Locale.ROOT).contains("application/json")) {
            JSONObject j = new JSONObject(new String(resp, StandardCharsets.UTF_8));
            JSONArray choices = j.optJSONArray("choices");
            if (choices != null && choices.length() > 0) {
                JSONObject msg = choices.optJSONObject(0).optJSONObject("message");
                JSONObject aud = msg == null ? null : msg.optJSONObject("audio");
                String b64 = aud == null ? "" : aud.optString("data", "");
                if (!b64.isEmpty()) {
                    return new LocalLlmBridge.HttpReply(200, "audio/wav", android.util.Base64.decode(b64, android.util.Base64.DEFAULT));
                }
            }
            String directB64 = j.optString("audio", "");
            if (!directB64.isEmpty()) {
                return new LocalLlmBridge.HttpReply(200, "audio/wav", android.util.Base64.decode(directB64, android.util.Base64.DEFAULT));
            }
        }
        return new LocalLlmBridge.HttpReply(code >= 100 && code <= 599 ? code : 502, ct, resp);
    }

    private byte[] readRefBytesRaw(String refPath) throws IOException {
        File f = new File(refPath);
        if (f.isFile()) return readFileBytes(f);
        String assetPath = refPath.startsWith("/") ? refPath.substring(1) : refPath;
        try (InputStream is = appContext.getAssets().open(assetPath)) {
            return readStreamBytes(is);
        }
    }

    private static boolean isLocalCloneUrlAllowed(String target) {
        try {
            URL u = new URL(target);
            String scheme = u.getProtocol().toLowerCase(Locale.ROOT);
            if ("https".equals(scheme)) return true;
            if (!"http".equals(scheme)) return false;
            String host = u.getHost();
            if (host == null || host.isEmpty()) return false;
            if ("localhost".equalsIgnoreCase(host) || "127.0.0.1".equals(host) || "::1".equals(host)) return true;
            InetAddress addr = InetAddress.getByName(host);
            return addr.isLoopbackAddress() || addr.isSiteLocalAddress();
        } catch (Exception e) {
            return false;
        }
    }

    /* ------------------------------------------------------------ Utilities */
    private static boolean hasClass(String name) {
        try {
            Class.forName(name, false, LocalTtsBridge.class.getClassLoader());
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    private static String pathIfExists(File dir, String name) {
        File f = new File(dir, name);
        return f.isFile() ? f.getAbsolutePath() : "";
    }

    private static String dirIfExists(File dir, String name) {
        File f = new File(dir, name);
        return f.isDirectory() ? f.getAbsolutePath() : "";
    }

    private static File findSiblingFile(File dir, String namePart) {
        File p = dir.getParentFile();
        if (p == null || !p.isDirectory()) return null;
        String found = findFileMatch(p, ".onnx", namePart);
        return found.isEmpty() ? null : new File(found);
    }

    private static String findFileMatch(File dir, String ext, String... needles) {
        File[] files = dir.listFiles();
        if (files == null) return "";
        for (File f : files) {
            if (!f.isFile()) continue;
            String low = f.getName().toLowerCase(Locale.ROOT);
            if (!low.endsWith(ext)) continue;
            for (String n : needles) {
                if (low.contains(n)) return f.getAbsolutePath();
            }
        }
        return "";
    }

    private static String findPrimaryOnnx(File dir) {
        File[] files = dir.listFiles();
        if (files == null) return "";
        String fallback = "";
        for (File f : files) {
            if (!f.isFile()) continue;
            String low = f.getName().toLowerCase(Locale.ROOT);
            if (!low.endsWith(".onnx")) continue;
            if (low.contains("model") || low.contains("int8")) return f.getAbsolutePath();
            if (fallback.isEmpty()) fallback = f.getAbsolutePath();
        }
        return fallback;
    }

    private static String findAllMatchingPaths(File dir, String ext) {
        File[] files = dir.listFiles();
        if (files == null) return "";
        StringBuilder sb = new StringBuilder();
        for (File f : files) {
            if (f.isFile() && f.getName().toLowerCase(Locale.ROOT).endsWith(ext)) {
                if (sb.length() > 0) sb.append(",");
                sb.append(f.getAbsolutePath());
            }
        }
        return sb.toString();
    }

    private File tryResolveReadableFile(Uri uri, String cleanName) {
        try {
            if (Build.VERSION.SDK_INT >= 19 && DocumentsContract.isDocumentUri(appContext, uri)) {
                String auth = uri.getAuthority();
                String docId = DocumentsContract.getDocumentId(uri);
                if ("com.android.externalstorage.documents".equals(auth) && docId != null) {
                    String[] parts = docId.split(":", 2);
                    if (parts.length == 2 && "primary".equalsIgnoreCase(parts[0])) {
                        File ext = new File(Environment.getExternalStorageDirectory(), parts[1]);
                        if (ext.isFile() && ext.canRead()) return ext;
                    }
                }
            }
        } catch (Throwable ignored) {}
        File dl = new File("/storage/emulated/0/Download", cleanName);
        if (dl.isFile() && dl.canRead()) return dl;
        File docs = new File("/storage/emulated/0/Documents", cleanName);
        if (docs.isFile() && docs.canRead()) return docs;
        return null;
    }

    private String[] queryDisplayMeta(Uri uri) {
        String name = "";
        String size = "";
        try (Cursor c = appContext.getContentResolver().query(uri, null, null, null, null)) {
            if (c != null && c.moveToFirst()) {
                int idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
                if (idx >= 0) name = c.getString(idx);
                int sidx = c.getColumnIndex(OpenableColumns.SIZE);
                if (sidx >= 0 && !c.isNull(sidx)) size = String.valueOf(c.getLong(sidx));
            }
        } catch (Exception ignored) {}
        if (name == null || name.isEmpty()) {
            String last = uri.getLastPathSegment();
            name = last == null ? "" : last.substring(last.lastIndexOf('/') + 1);
        }
        return new String[] { name == null ? "" : name, size };
    }

    private static byte[] readFileBytes(File f) throws IOException {
        try (InputStream is = new FileInputStream(f)) {
            return readStreamBytes(is);
        }
    }

    private static byte[] readStreamBytes(InputStream is) throws IOException {
        ByteArrayOutputStream bos = new ByteArrayOutputStream();
        byte[] buf = new byte[16 * 1024];
        int n;
        while ((n = is.read(buf)) >= 0) bos.write(buf, 0, n);
        return bos.toByteArray();
    }

    private static LocalLlmBridge.HttpReply jsonReply(int code, String json) {
        return new LocalLlmBridge.HttpReply(code, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private static LocalLlmBridge.HttpReply jsonError(int code, String msg) {
        String safe = String.valueOf(msg).replace("\"", "'");
        return jsonReply(code, "{\"error\":{\"message\":\"" + safe + "\"}}");
    }
}
