package com.ryza.chat;

import android.content.ComponentCallbacks2;
import android.content.Context;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.Environment;
import android.os.StatFs;
import android.provider.DocumentsContract;
import android.provider.OpenableColumns;
import android.webkit.JavascriptInterface;
import org.json.JSONArray;
import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.Proxy;
import java.net.HttpURLConnection;
import java.net.InetSocketAddress;
import java.net.Socket;
import java.net.URL;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Locale;
import java.util.concurrent.CountDownLatch;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicReference;

/**
 * On-device LLM bridge for LiteRT-LM (.litertlm) and Qualcomm QNN / GenieX.
 *
 * Uses reflection for optional SDKs (com.google.ai.edge.litertlm.* and
 * com.qualcomm.qti.geniex.*) so this class still compiles cleanly with only
 * android.jar in the no-Gradle build pipeline (scripts/build_apk.ps1), while
 * activating in-process NPU/GPU inference automatically when built with
 * Gradle -PenableOnDeviceNpu=true. Also bridges to local loopback OpenAI
 * servers (GenieX :18181, GenieAPIService :8910, LiteRT-LM HTTP :8080).
 */
public final class LocalLlmBridge {
    private static final int PORT_GENIEX = 18181;
    private static final int PORT_GENIE_SERVICE = 8910;
    private static final int PORT_LITERT_HTTP = 8080;

    public interface ModelPickLauncher {
        void launchModelPicker();
    }

    public interface ImportProgressListener {
        void onProgress(int pct, long copied, long total, String name);
    }

    public static final class HttpReply {
        public final int status;
        public final String contentType;
        public final byte[] body;

        public HttpReply(int status, String contentType, byte[] body) {
            this.status = status;
            this.contentType = contentType;
            this.body = body;
        }
    }

    private final Context appContext;
    private final ModelPickLauncher pickLauncher;
    private final ExecutorService inferenceExec = Executors.newSingleThreadExecutor();
    private final ScheduledExecutorService idleScheduler = Executors.newSingleThreadScheduledExecutor();
    private final Object engineLock = new Object();

    private Object activeEngine = null;
    private String activeModelPath = "";
    private String activeBackend = "";
    private String lastFallbackFrom = "";
    private int activeKeepAliveSec = 300;
    private ScheduledFuture<?> idleUnloadTask = null;

    private volatile String prefImportMode = "auto";
    private volatile boolean prefAutoUnloadLowMem = true;
    private volatile boolean prefAutoBackendFallback = true;
    private volatile String lastUnloadReason = "";

    private volatile Future<?> activeInferenceFuture = null;
    private volatile HttpURLConnection activeUpstreamConn = null;
    private volatile Object activeConversation = null;
    private final AtomicBoolean activeCancelled = new AtomicBoolean(false);

    public LocalLlmBridge(Context context, ModelPickLauncher pickLauncher) {
        this.appContext = context.getApplicationContext();
        this.pickLauncher = pickLauncher;
    }

    private static boolean hasClass(String name) {
        try {
            Class.forName(name);
            return true;
        } catch (Throwable t) {
            return false;
        }
    }

    private static boolean probeTcp(int port, int timeoutMs) {
        try (Socket s = new Socket()) {
            s.connect(new InetSocketAddress("127.0.0.1", port), timeoutMs);
            return true;
        } catch (IOException ignored) {
            return false;
        }
    }

    private static String detectSoc() {
        try {
            if (Build.VERSION.SDK_INT >= 31 && Build.SOC_MODEL != null && !Build.SOC_MODEL.isEmpty()) {
                return Build.SOC_MODEL;
            }
        } catch (Throwable ignored) {}
        return Build.HARDWARE != null ? Build.HARDWARE : "unknown";
    }

    private boolean hasQnnHtpLib() {
        String nativeDir = appContext.getApplicationInfo().nativeLibraryDir;
        String[] candidates = new String[] {
            nativeDir + "/libQnnHtp.so",
            nativeDir + "/libLiteRtDispatch_Qualcomm.so",
            "/vendor/lib64/libQnnHtp.so",
            "/odm/lib64/libQnnHtp.so"
        };
        for (String p : candidates) {
            if (new File(p).exists()) return true;
        }
        return false;
    }

    private File modelsDir() {
        File dir = new File(appContext.getFilesDir(), "models");
        if (!dir.exists()) dir.mkdirs();
        return dir;
    }

    @JavascriptInterface
    public String getHardwareInfo() {
        try {
            JSONObject hw = new JSONObject();
            hw.put("soc", detectSoc());
            hw.put("hardware", Build.HARDWARE == null ? "" : Build.HARDWARE);
            hw.put("abi", Build.SUPPORTED_ABIS != null && Build.SUPPORTED_ABIS.length > 0 ? Build.SUPPORTED_ABIS[0] : "");
            hw.put("qnnHtpDetected", hasQnnHtpLib());
            hw.put("litertSdkPresent", hasClass("com.google.ai.edge.litertlm.Engine"));
            hw.put("geniexSdkPresent", hasClass("com.qualcomm.qti.geniex.GenieX")
                || hasClass("com.qualcomm.qti.genie.Genie"));
            hw.put("modelsDir", modelsDir().getAbsolutePath());
            hw.put("activeModel", activeModelPath);
            hw.put("activeBackend", activeBackend);
            hw.put("lastUnloadReason", lastUnloadReason);
            hw.put("lastFallbackFrom", lastFallbackFrom);
            return hw.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    @JavascriptInterface
    public void setPrefs(String json) {
        if (json == null || json.isEmpty()) return;
        try {
            JSONObject obj = new JSONObject(json);
            String mode = obj.optString("importMode", "").trim();
            if ("auto".equals(mode) || "reference".equals(mode) || "copy".equals(mode)) {
                prefImportMode = mode;
            }
            if (obj.has("autoUnloadLowMem")) prefAutoUnloadLowMem = obj.optBoolean("autoUnloadLowMem", true);
            if (obj.has("autoBackendFallback")) prefAutoBackendFallback = obj.optBoolean("autoBackendFallback", true);
        } catch (Exception ignored) {}
    }

    @JavascriptInterface
    public String getLastUnloadReason() {
        return lastUnloadReason;
    }

    public void onTrimMemory(int level) {
        if (prefAutoUnloadLowMem && level >= ComponentCallbacks2.TRIM_MEMORY_RUNNING_LOW) {
            synchronized (engineLock) {
                if (activeEngine != null) {
                    closeEnginesOnly();
                    lastUnloadReason = "low_memory";
                }
            }
        }
    }

    @JavascriptInterface
    public boolean isAvailable(String provider) {
        if ("litertlm".equals(provider)) {
            return hasClass("com.google.ai.edge.litertlm.Engine") || probeTcp(PORT_LITERT_HTTP, 150);
        }
        if ("qnn_geniex".equals(provider)) {
            return hasClass("com.qualcomm.qti.geniex.GenieX")
                || hasClass("com.qualcomm.qti.genie.Genie")
                || probeTcp(PORT_GENIEX, 150)
                || probeTcp(PORT_GENIE_SERVICE, 150);
        }
        return false;
    }

    @JavascriptInterface
    public String probeJson() {
        try {
            JSONObject out = new JSONObject();
            out.put("hardware", new JSONObject(getHardwareInfo()));
            JSONObject servers = new JSONObject();
            servers.put("geniex", probeTcp(PORT_GENIEX, 180));
            servers.put("genie_service", probeTcp(PORT_GENIE_SERVICE, 180));
            servers.put("litertlm_http", probeTcp(PORT_LITERT_HTTP, 180));
            out.put("servers", servers);
            return out.toString();
        } catch (Exception e) {
            return "{}";
        }
    }

    @JavascriptInterface
    public boolean pickModelFile() {
        if (pickLauncher == null) return false;
        pickLauncher.launchModelPicker();
        return true;
    }

    public String importModelFromUri(Uri uri) throws IOException {
        return importModelFromUri(uri, null);
    }

    public String importModelFromUri(Uri uri, ImportProgressListener listener) throws IOException {
        if (uri == null) throw new IOException("No URI provided");
        String[] meta = queryDisplayMeta(uri);
        String name = meta[0];
        long expectedSize = 0L;
        try { if (!meta[1].isEmpty()) expectedSize = Long.parseLong(meta[1]); } catch (NumberFormatException ignored) {}
        if (name == null || name.isEmpty()) name = "model_" + System.currentTimeMillis() + ".litertlm";
        name = name.replaceAll("[^A-Za-z0-9._-]", "_");

        if (!"copy".equalsIgnoreCase(prefImportMode)) {
            File direct = tryResolveReadablePath(uri, name, expectedSize);
            if (direct != null) {
                long sz = expectedSize > 0 ? expectedSize : direct.length();
                if (listener != null) listener.onProgress(100, sz, sz, direct.getName());
                return direct.getAbsolutePath();
            }
            if ("reference".equalsIgnoreCase(prefImportMode)) {
                throw new IOException("Selected file cannot be read in-place without copying; switch Import Mode to Auto or Copy.");
            }
        }

        File dir = modelsDir();
        if (expectedSize > 0) {
            StatFs sf = new StatFs(dir.getAbsolutePath());
            long avail = sf.getAvailableBytes();
            long need = expectedSize + (64L * 1024L * 1024L);
            if (avail < need) {
                throw new IOException("Not enough storage for copy: need "
                    + (need / (1024L * 1024L)) + " MB, available " + (avail / (1024L * 1024L)) + " MB");
            }
        }

        File outFile = new File(dir, name);
        try (InputStream in = appContext.getContentResolver().openInputStream(uri);
             OutputStream out = new FileOutputStream(outFile)) {
            if (in == null) throw new IOException("Unable to open chosen model stream");
            byte[] buf = new byte[128 * 1024];
            long copied = 0L;
            int lastPct = -1;
            long lastEmit = 0L;
            int n;
            while ((n = in.read(buf)) >= 0) {
                out.write(buf, 0, n);
                copied += n;
                if (listener != null) {
                    int pct = expectedSize > 0 ? (int) Math.min(99L, (copied * 100L) / expectedSize) : 0;
                    long now = System.currentTimeMillis();
                    if (pct >= lastPct + 2 || now - lastEmit >= 150L) {
                        lastPct = pct;
                        lastEmit = now;
                        listener.onProgress(pct, copied, expectedSize, name);
                    }
                }
            }
            out.flush();
            if (listener != null) listener.onProgress(100, copied, expectedSize > 0 ? expectedSize : copied, name);
        } catch (IOException e) {
            if (outFile.exists()) outFile.delete();
            throw e;
        }
        return outFile.getAbsolutePath();
    }

    private File tryResolveReadablePath(Uri uri, String cleanName, long expectedSize) {
        if ("file".equalsIgnoreCase(uri.getScheme()) && uri.getPath() != null) {
            File f = new File(uri.getPath());
            if (f.isFile() && f.canRead()) return f;
        }
        try {
            if (DocumentsContract.isDocumentUri(appContext, uri)) {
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
        if (dl.isFile() && dl.canRead() && (expectedSize <= 0 || dl.length() == expectedSize)) return dl;
        File docs = new File("/storage/emulated/0/Documents", cleanName);
        if (docs.isFile() && docs.canRead() && (expectedSize <= 0 || docs.length() == expectedSize)) return docs;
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

    public HttpReply handleHttp(String method, String path, byte[] body) {
        try {
            if ("GET".equals(method) && "/_local_llm/status".equals(path)) {
                return jsonReply(200, probeJson());
            }
            if ("GET".equals(method) && "/_local_llm/models".equals(path)) {
                return jsonReply(200, listModelsJson());
            }
            if ("POST".equals(method) && "/_local_llm/warmup".equals(path)) {
                return handleWarmup(body);
            }
            if ("POST".equals(method) && "/_local_llm/delete".equals(path)) {
                return handleDelete(body);
            }
            if ("POST".equals(method) && "/_local_llm/unload".equals(path)) {
                closeEnginesOnly();
                lastUnloadReason = "manual";
                return jsonReply(200, "{\"ok\":true}");
            }
            if ("POST".equals(method) && "/_local_llm/cancel".equals(path)) {
                cancelActiveInference();
                return jsonReply(200, "{\"ok\":true}");
            }
            if ("POST".equals(method) && "/_local_llm/validate".equals(path)) {
                return handleValidateBundle(body);
            }
            if ("POST".equals(method) && "/_local_llm/chat/completions".equals(path)) {
                return handleChatCompletions(body);
            }
            return jsonError(404, "unknown local llm route: " + path);
        } catch (Exception e) {
            return jsonError(500, String.valueOf(e.getMessage()));
        }
    }

    public void cancelActiveInference() {
        activeCancelled.set(true);
        Future<?> fut = activeInferenceFuture;
        activeInferenceFuture = null;
        if (fut != null) fut.cancel(true);
        HttpURLConnection conn = activeUpstreamConn;
        activeUpstreamConn = null;
        if (conn != null) {
            try { conn.disconnect(); } catch (Exception ignored) {}
        }
        Object conv = activeConversation;
        activeConversation = null;
        if (conv != null) {
            try { conv.getClass().getMethod("cancelProcess").invoke(conv); } catch (Exception ignored) {}
            if (conv instanceof AutoCloseable) {
                try { ((AutoCloseable) conv).close(); } catch (Exception ignored) {}
            }
        }
    }

    private HttpReply handleValidateBundle(byte[] rawBody) throws Exception {
        String text = rawBody == null ? "{}" : new String(rawBody, StandardCharsets.UTF_8);
        JSONObject req = new JSONObject(text);
        String rawPath = req.optString("path", "").trim();
        JSONObject out = new JSONObject();
        out.put("ok", true);
        if (rawPath.isEmpty()) {
            out.put("valid", false).put("detail", "No bundle path specified");
            return jsonReply(200, out.toString());
        }
        File f = new File(rawPath);
        File dir = f.isDirectory() ? f : f.getParentFile();
        if (dir == null || !dir.exists() || !dir.isDirectory()) {
            out.put("valid", false).put("detail", "Directory does not exist: " + rawPath);
            return jsonReply(200, out.toString());
        }
        File cfgFile = "genie_config.json".equalsIgnoreCase(f.getName()) ? f : new File(dir, "genie_config.json");
        boolean hasConfig = false;
        if (cfgFile.isFile()) {
            try (InputStream is = appContext.getContentResolver().openInputStream(Uri.fromFile(cfgFile))) {
                byte[] buf = new byte[(int) Math.min(cfgFile.length(), 1024 * 1024)];
                int n = is != null ? is.read(buf) : 0;
                if (n > 0) {
                    new JSONObject(new String(buf, 0, n, StandardCharsets.UTF_8));
                    hasConfig = true;
                }
            } catch (Exception ignored) {}
        }
        int contextCount = 0;
        boolean hasTokenizer = false;
        File[] files = dir.listFiles();
        if (files != null) {
            for (File item : files) {
                if (!item.isFile()) continue;
                String low = item.getName().toLowerCase(Locale.ROOT);
                if (low.endsWith(".bin") || low.endsWith(".ctx") || low.endsWith(".litertlm")) contextCount++;
                if (low.contains("tokenizer") && (low.endsWith(".json") || low.endsWith(".model"))) hasTokenizer = true;
            }
        }
        boolean valid = hasConfig && contextCount > 0;
        out.put("valid", valid)
           .put("hasConfig", hasConfig)
           .put("contextCount", contextCount)
           .put("hasTokenizer", hasTokenizer)
           .put("detail", valid ? "Ready (" + contextCount + " context file(s))" : "Missing genie_config.json or context .bin");
        return jsonReply(200, out.toString());
    }

    public HttpReply handleUploadStream(String rawUrl, long contentLength, InputStream in) {
        String name = "model_" + System.currentTimeMillis() + ".litertlm";
        int q = rawUrl.indexOf('?');
        if (q >= 0) {
            for (String kv : rawUrl.substring(q + 1).split("&")) {
                int eq = kv.indexOf('=');
                if (eq > 0 && "name".equals(kv.substring(0, eq))) {
                    try { name = URLDecoder.decode(kv.substring(eq + 1), "UTF-8"); } catch (Exception ignored) {}
                }
            }
        }
        String safe = name.replaceAll("[^A-Za-z0-9._-]", "_");
        if (safe.isEmpty() || safe.equals(".") || safe.equals("..")) {
            safe = "model_" + System.currentTimeMillis() + ".litertlm";
        }
        File outFile = new File(modelsDir(), safe);
        long written = 0;
        try (OutputStream out = new FileOutputStream(outFile)) {
            byte[] buf = new byte[64 * 1024];
            long remaining = contentLength > 0 ? contentLength : Long.MAX_VALUE;
            while (remaining > 0) {
                int toRead = (int) Math.min(buf.length, remaining);
                int n = in.read(buf, 0, toRead);
                if (n < 0) break;
                out.write(buf, 0, n);
                written += n;
                if (contentLength > 0) remaining -= n;
            }
            out.flush();
            JSONObject res = new JSONObject();
            res.put("ok", true);
            res.put("id", safe);
            res.put("name", safe);
            res.put("path", outFile.getAbsolutePath());
            res.put("size", written);
            return jsonReply(200, res.toString());
        } catch (Exception e) {
            if (outFile.exists()) outFile.delete();
            return jsonError(500, "Model upload failed: " + e.getMessage());
        }
    }

    private HttpReply handleDelete(byte[] rawBody) throws Exception {
        String text = rawBody == null ? "{}" : new String(rawBody, StandardCharsets.UTF_8);
        JSONObject req = new JSONObject(text);
        String name = req.optString("name", "").trim();
        if (name.isEmpty()) return jsonError(400, "missing model name");
        String safe = new File(name).getName();
        File dir = modelsDir().getCanonicalFile();
        File target = new File(dir, safe).getCanonicalFile();
        if (!target.getPath().startsWith(dir.getPath() + File.separator)) {
            return jsonError(403, "forbidden path");
        }
        if (target.exists() && target.isFile()) {
            if (target.getAbsolutePath().equals(activeModelPath)) closeEnginesOnly();
            target.delete();
        }
        return jsonReply(200, "{\"ok\":true}");
    }

    private void armKeepAlive(int sec) {
        synchronized (engineLock) {
            activeKeepAliveSec = sec;
            if (idleUnloadTask != null) {
                idleUnloadTask.cancel(false);
                idleUnloadTask = null;
            }
            if (sec > 0 && !idleScheduler.isShutdown()) {
                idleUnloadTask = idleScheduler.schedule(this::closeEnginesOnly, sec, TimeUnit.SECONDS);
            }
        }
    }

    private HttpReply handleWarmup(byte[] rawBody) throws Exception {
        String text = rawBody == null ? "{}" : new String(rawBody, StandardCharsets.UTF_8);
        JSONObject req = new JSONObject(text);
        String provider = req.optString("provider", "litertlm");
        String model = req.optString("model", "");
        String modelPath = req.optString("modelPath", "");
        String backend = req.optString("backend", "npu");
        String prefill = req.optString("prefillPrompt", "");
        int keepAlive = req.optInt("keepAliveSec", 300);
        boolean allowFallback = req.optBoolean("autoFallback", prefAutoBackendFallback);

        long t0 = System.currentTimeMillis();
        if ("litertlm".equals(provider)) {
            if (hasClass("com.google.ai.edge.litertlm.Engine") && !modelPath.isEmpty()) {
                return inferenceExec.submit(() -> runLiteRtWarmup(modelPath, backend, prefill, keepAlive, allowFallback, t0)).get();
            }
            if (probeTcp(PORT_LITERT_HTTP, 180)) {
                HttpReply r = forwardWarmupHttp("http://127.0.0.1:" + PORT_LITERT_HTTP + "/v1/chat/completions", model, prefill);
                if (r.status >= 200 && r.status < 300) {
                    long total = System.currentTimeMillis() - t0;
                    JSONObject out = new JSONObject()
                        .put("ok", true).put("coldMs", 0).put("prefillMs", total).put("totalMs", total)
                        .put("backend", backend).put("soc", detectSoc()).put("model", model)
                        .put("prefilled", !prefill.isEmpty());
                    return jsonReply(200, out.toString());
                }
                return r;
            }
            return jsonError(503, "LiteRT-LM runtime unavailable for warmup");
        }
        if ("qnn_geniex".equals(provider)) {
            String target = probeTcp(PORT_GENIEX, 180)
                ? "http://127.0.0.1:" + PORT_GENIEX + "/v1/chat/completions"
                : (probeTcp(PORT_GENIE_SERVICE, 180)
                    ? "http://127.0.0.1:" + PORT_GENIE_SERVICE + "/v1/chat/completions"
                    : "");
            if (target.isEmpty()) {
                return jsonError(503, "Qualcomm GenieX / GenieAPIService not listening on 127.0.0.1:18181 or :8910");
            }
            HttpReply r = forwardWarmupHttp(target, model, prefill);
            if (r.status >= 200 && r.status < 300) {
                long total = System.currentTimeMillis() - t0;
                JSONObject out = new JSONObject()
                    .put("ok", true).put("coldMs", 0).put("prefillMs", total).put("totalMs", total)
                    .put("backend", backend).put("soc", detectSoc()).put("model", model)
                    .put("prefilled", !prefill.isEmpty());
                return jsonReply(200, out.toString());
            }
            return r;
        }
        return jsonError(400, "Unsupported warmup provider: " + provider);
    }

    private HttpReply forwardWarmupHttp(String targetUrl, String model, String prefill) throws Exception {
        JSONArray msgs = new JSONArray();
        if (prefill != null && !prefill.isEmpty()) {
            msgs.put(new JSONObject().put("role", "system").put("content", prefill));
            msgs.put(new JSONObject().put("role", "user").put("content", "ok"));
        } else {
            msgs.put(new JSONObject().put("role", "user").put("content", "ping"));
        }
        JSONObject payload = new JSONObject()
            .put("model", (model == null || model.isEmpty()) ? "local-model" : model)
            .put("messages", msgs)
            .put("max_tokens", 1)
            .put("temperature", 0);
        return forwardLoopback(targetUrl, payload.toString().getBytes(StandardCharsets.UTF_8));
    }

    private HttpReply runLiteRtWarmup(String modelPath, String backendName, String prefill, int keepAlive, boolean allowFallback, long t0) {
        synchronized (engineLock) {
            try {
                File mf = new File(modelPath);
                if (!mf.exists()) {
                    return jsonError(404, "LiteRT-LM model file not found: " + modelPath);
                }
                String normBackend = backendName == null ? "npu" : backendName.toLowerCase(Locale.ROOT);
                long coldStart = System.currentTimeMillis();
                long coldMs = 0;
                if (activeEngine == null || !modelPath.equals(activeModelPath) || !normBackend.equals(activeBackend)) {
                    closeLocked();
                    initEngineWithFallback(modelPath, normBackend, allowFallback);
                    coldMs = System.currentTimeMillis() - coldStart;
                }
                long prefillMs = 0;
                boolean prefilled = false;
                if (prefill != null && !prefill.isEmpty()) {
                    long p0 = System.currentTimeMillis();
                    Object conv = createLiteRtConversation(activeEngine);
                    try {
                        invokeSendMessage(conv, "<system>\n" + prefill + "\n</system>\n\nUser: ok\n\nAssistant:");
                        prefilled = true;
                    } finally {
                        if (conv instanceof AutoCloseable) {
                            try { ((AutoCloseable) conv).close(); } catch (Exception ignored) {}
                        }
                    }
                    prefillMs = System.currentTimeMillis() - p0;
                }
                armKeepAlive(keepAlive);
                long totalMs = System.currentTimeMillis() - t0;
                JSONObject out = new JSONObject()
                    .put("ok", true)
                    .put("coldMs", coldMs)
                    .put("prefillMs", prefillMs)
                    .put("totalMs", totalMs)
                    .put("backend", activeBackend)
                    .put("fallbackFrom", lastFallbackFrom)
                    .put("soc", detectSoc())
                    .put("model", mf.getName())
                    .put("prefilled", prefilled);
                return jsonReply(200, out.toString());
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                return jsonError(500, "LiteRT-LM warmup error: " + cause.getMessage());
            }
        }
    }

    private void initEngineWithFallback(String modelPath, String requestedBackend, boolean allowFallback) throws Exception {
        String req = requestedBackend == null ? "npu" : requestedBackend.toLowerCase(Locale.ROOT);
        List<String> order = new ArrayList<>();
        order.add(req);
        if (allowFallback) {
            if (!"gpu".equals(req) && !"cpu".equals(req)) order.add("gpu");
            if (!"cpu".equals(req)) order.add("cpu");
        }
        Throwable lastErr = null;
        for (String cand : order) {
            try {
                Object eng = createLiteRtEngine(modelPath, cand);
                activeEngine = eng;
                activeModelPath = modelPath;
                activeBackend = cand;
                lastFallbackFrom = cand.equals(req) ? "" : req;
                return;
            } catch (Throwable t) {
                lastErr = t;
            }
        }
        if (lastErr instanceof Exception) throw (Exception) lastErr;
        throw new IllegalStateException(lastErr == null ? "Engine initialization failed" : String.valueOf(lastErr.getMessage()));
    }

    private String listModelsJson() throws Exception {
        JSONArray data = new JSONArray();
        addModelsFromDir(modelsDir(), "imported", data);
        addModelsFromDir(new File("/storage/emulated/0/Download"), "downloads", data);
        JSONObject out = new JSONObject();
        out.put("object", "list");
        out.put("data", data);
        return out.toString();
    }

    private static void addModelsFromDir(File dir, String source, JSONArray data) {
        if (dir == null || !dir.isDirectory() || !dir.canRead()) return;
        File[] files = dir.listFiles();
        if (files == null) return;
        for (File f : files) {
            if (!f.isFile()) continue;
            String low = f.getName().toLowerCase(Locale.ROOT);
            if (!low.endsWith(".litertlm") && !low.endsWith(".task") && !low.endsWith(".gguf") && !low.endsWith(".bin")) {
                continue;
            }
            try {
                JSONObject m = new JSONObject();
                m.put("id", f.getName());
                m.put("name", f.getName());
                m.put("path", f.getAbsolutePath());
                m.put("size", f.length());
                m.put("source", source);
                m.put("context_length", 4096);
                data.put(m);
            } catch (Exception ignored) {}
        }
    }

    public void handleChatHttp(byte[] rawBody, OutputStream out) throws IOException {
        try {
            String text = rawBody == null ? "{}" : new String(rawBody, StandardCharsets.UTF_8);
            final JSONObject req = new JSONObject(text);
            JSONObject local = req.optJSONObject("_local");
            boolean wantStream = req.optBoolean("stream", false) || (local != null && local.optBoolean("stream", false));
            if (!wantStream) {
                HttpReply r = handleChatCompletions(rawBody);
                writeHttpReply(out, r);
                return;
            }
            activeCancelled.set(false);
            String provider = local != null ? local.optString("provider", "litertlm") : "litertlm";
            String modelPath = local != null ? local.optString("modelPath", "") : "";
            String bundlePath = local != null ? local.optString("bundlePath", "") : "";
            String backend = local != null ? local.optString("backend", "npu") : "npu";
            boolean allowFallback = local != null ? local.optBoolean("autoFallback", prefAutoBackendFallback) : prefAutoBackendFallback;

            if ("litertlm".equals(provider)) {
                if (hasClass("com.google.ai.edge.litertlm.Engine") && !modelPath.isEmpty()) {
                    Future<?> fut = inferenceExec.submit(() -> streamLiteRtLm(req, modelPath, backend, allowFallback, out));
                    activeInferenceFuture = fut;
                    try {
                        fut.get();
                    } catch (Throwable t) {
                        if (!activeCancelled.get()) {
                            Throwable cause = t.getCause() != null ? t.getCause() : t;
                            writeHttpReply(out, jsonError(500, "LiteRT-LM stream error: " + cause.getMessage()));
                        }
                    } finally {
                        activeInferenceFuture = null;
                    }
                    return;
                }
                if (probeTcp(PORT_LITERT_HTTP, 180)) {
                    forwardLoopbackStream("http://127.0.0.1:" + PORT_LITERT_HTTP + "/v1/chat/completions", cleanPayload(req, true), backend, out);
                    return;
                }
                writeHttpReply(out, jsonError(503, "LiteRT-LM runtime unavailable"));
                return;
            }
            if ("qnn_geniex".equals(provider)) {
                if (probeTcp(PORT_GENIEX, 180)) {
                    forwardLoopbackStream("http://127.0.0.1:" + PORT_GENIEX + "/v1/chat/completions", cleanPayload(req, true), backend, out);
                    return;
                }
                if (probeTcp(PORT_GENIE_SERVICE, 180)) {
                    forwardLoopbackStream("http://127.0.0.1:" + PORT_GENIE_SERVICE + "/v1/chat/completions", cleanPayload(req, true), backend, out);
                    return;
                }
                writeHttpReply(out, jsonError(503, "Qualcomm GenieX / GenieAPIService not listening on 127.0.0.1:18181 or :8910"
                    + (bundlePath.isEmpty() ? "" : " (bundle: " + bundlePath + ")")));
                return;
            }
            writeHttpReply(out, jsonError(400, "Unsupported local provider: " + provider));
        } catch (Exception e) {
            writeHttpReply(out, jsonError(500, String.valueOf(e.getMessage())));
        }
    }

    private HttpReply handleChatCompletions(byte[] rawBody) throws Exception {
        String text = rawBody == null ? "{}" : new String(rawBody, StandardCharsets.UTF_8);
        final JSONObject req = new JSONObject(text);
        JSONObject local = req.optJSONObject("_local");
        String provider = local != null ? local.optString("provider", "litertlm") : "litertlm";
        String modelPath = local != null ? local.optString("modelPath", "") : "";
        String bundlePath = local != null ? local.optString("bundlePath", "") : "";
        String backend = local != null ? local.optString("backend", "npu") : "npu";
        boolean allowFallback = local != null ? local.optBoolean("autoFallback", prefAutoBackendFallback) : prefAutoBackendFallback;
        activeCancelled.set(false);

        if ("litertlm".equals(provider)) {
            if (hasClass("com.google.ai.edge.litertlm.Engine") && !modelPath.isEmpty()) {
                Future<HttpReply> fut = inferenceExec.submit(() -> runLiteRtLm(req, modelPath, backend, allowFallback));
                activeInferenceFuture = fut;
                try {
                    return fut.get();
                } finally {
                    activeInferenceFuture = null;
                }
            }
            if (probeTcp(PORT_LITERT_HTTP, 180)) {
                return forwardLoopback("http://127.0.0.1:" + PORT_LITERT_HTTP + "/v1/chat/completions", cleanPayload(req, false));
            }
            return jsonError(503, "LiteRT-LM runtime unavailable: select a .litertlm model (built with -PenableOnDeviceNpu=true) or start a local LiteRT-LM server on 127.0.0.1:8080");
        }

        if ("qnn_geniex".equals(provider)) {
            if (probeTcp(PORT_GENIEX, 180)) {
                return forwardLoopback("http://127.0.0.1:" + PORT_GENIEX + "/v1/chat/completions", cleanPayload(req, false));
            }
            if (probeTcp(PORT_GENIE_SERVICE, 180)) {
                return forwardLoopback("http://127.0.0.1:" + PORT_GENIE_SERVICE + "/v1/chat/completions", cleanPayload(req, false));
            }
            return jsonError(503, "Qualcomm GenieX / GenieAPIService not listening on 127.0.0.1:18181 or :8910"
                + (bundlePath.isEmpty() ? "" : " (bundle: " + bundlePath + ")"));
        }

        return jsonError(400, "Unsupported local provider: " + provider);
    }

    private static byte[] cleanPayload(JSONObject req, boolean keepStream) {
        try {
            JSONObject copy = new JSONObject(req.toString());
            copy.remove("_local");
            if (!keepStream) copy.remove("stream");
            return copy.toString().getBytes(StandardCharsets.UTF_8);
        } catch (Exception e) {
            return req.toString().getBytes(StandardCharsets.UTF_8);
        }
    }

    private static String extractSystemPrompt(JSONArray messages) {
        if (messages == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < messages.length(); i++) {
            JSONObject m = messages.optJSONObject(i);
            if (m == null) continue;
            if ("system".equalsIgnoreCase(m.optString("role", ""))) {
                String c = m.optString("content", "");
                if (!c.isEmpty()) {
                    if (sb.length() > 0) sb.append("\n\n");
                    sb.append(c);
                }
            }
        }
        return sb.toString();
    }

    private static String buildTranscriptPrompt(JSONArray messages) {
        return buildTranscriptPrompt(messages, true);
    }

    private static String buildTranscriptPrompt(JSONArray messages, boolean includeSystem) {
        if (messages == null) return "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < messages.length(); i++) {
            JSONObject m = messages.optJSONObject(i);
            if (m == null) continue;
            String role = m.optString("role", "user").toLowerCase(Locale.ROOT);
            String content = m.optString("content", "");
            if ("system".equals(role)) {
                if (includeSystem) sb.append("<system>\n").append(content).append("\n</system>\n\n");
            } else if ("assistant".equals(role)) {
                sb.append("Assistant: ").append(content).append("\n\n");
            } else {
                sb.append("User: ").append(content).append("\n\n");
            }
        }
        sb.append("Assistant:");
        return sb.toString();
    }

    /**
     * Reflection bridge to com.google.ai.edge.litertlm.Engine / EngineConfig /
     * Backend / Conversation so the APK can build with or without the Maven AAR.
     */
    private HttpReply runLiteRtLm(JSONObject req, String modelPath, String backendName, boolean allowFallback) {
        synchronized (engineLock) {
            try {
                File mf = new File(modelPath);
                if (!mf.exists()) {
                    return jsonError(404, "LiteRT-LM model file not found: " + modelPath);
                }
                String normBackend = backendName == null ? "npu" : backendName.toLowerCase(Locale.ROOT);
                if (activeEngine == null || !modelPath.equals(activeModelPath) || !normBackend.equals(activeBackend)) {
                    closeLocked();
                    initEngineWithFallback(modelPath, normBackend, allowFallback);
                }
                JSONArray msgs = req.optJSONArray("messages");
                String sysPrompt = extractSystemPrompt(msgs);
                ConversationHolder ch = createLiteRtConversationWithSystem(activeEngine, sysPrompt);
                Object conv = ch.conv;
                String prompt = buildTranscriptPrompt(msgs, !ch.systemInjected);
                activeConversation = conv;
                try {
                    String replyText = invokeSendMessage(conv, prompt);
                    armKeepAlive(activeKeepAliveSec);
                    JSONObject msg = new JSONObject().put("role", "assistant").put("content", replyText);
                    JSONObject choice = new JSONObject().put("index", 0).put("message", msg).put("finish_reason", "stop");
                    JSONObject meta = new JSONObject().put("backend", activeBackend).put("fallbackFrom", lastFallbackFrom);
                    JSONObject out = new JSONObject()
                        .put("id", "litertlm-" + System.currentTimeMillis())
                        .put("object", "chat.completion")
                        .put("model", mf.getName())
                        .put("_meta", meta)
                        .put("choices", new JSONArray().put(choice));
                    return jsonReply(200, out.toString());
                } finally {
                    activeConversation = null;
                    if (conv instanceof AutoCloseable) {
                        try { ((AutoCloseable) conv).close(); } catch (Exception ignored) {}
                    }
                }
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                return jsonError(500, "LiteRT-LM execution error: " + cause.getMessage());
            }
        }
    }

    private void streamLiteRtLm(JSONObject req, String modelPath, String backendName, boolean allowFallback, OutputStream out) {
        synchronized (engineLock) {
            Object conv = null;
            try {
                File mf = new File(modelPath);
                if (!mf.exists()) {
                    writeHttpReply(out, jsonError(404, "LiteRT-LM model file not found: " + modelPath));
                    return;
                }
                String normBackend = backendName == null ? "npu" : backendName.toLowerCase(Locale.ROOT);
                if (activeEngine == null || !modelPath.equals(activeModelPath) || !normBackend.equals(activeBackend)) {
                    closeLocked();
                    initEngineWithFallback(modelPath, normBackend, allowFallback);
                }
                JSONArray msgs = req.optJSONArray("messages");
                String sysPrompt = extractSystemPrompt(msgs);
                ConversationHolder ch = createLiteRtConversationWithSystem(activeEngine, sysPrompt);
                conv = ch.conv;
                String prompt = buildTranscriptPrompt(msgs, !ch.systemInjected);
                activeConversation = conv;

                Class<?> cbCls = null;
                Method sendAsync = null;
                try {
                    cbCls = Class.forName("com.google.ai.edge.litertlm.MessageCallback");
                    sendAsync = conv.getClass().getMethod("sendMessageAsync", String.class, cbCls);
                } catch (Throwable ignored) {}

                if (sendAsync == null || cbCls == null) {
                    String replyText = invokeSendMessage(conv, prompt);
                    armKeepAlive(activeKeepAliveSec);
                    writeSseHeaders(out);
                    JSONObject meta = new JSONObject().put("backend", activeBackend).put("fallbackFrom", lastFallbackFrom);
                    writeSseChunk(out, replyText, meta);
                    writeSseDone(out);
                    return;
                }

                writeSseHeaders(out);
                final CountDownLatch latch = new CountDownLatch(1);
                final AtomicReference<Throwable> errRef = new AtomicReference<>(null);
                final Object convRef = conv;
                Object proxy = Proxy.newProxyInstance(cbCls.getClassLoader(), new Class<?>[] { cbCls }, (p, method, args) -> {
                    String mName = method.getName();
                    if ("onMessage".equals(mName) && args != null && args.length > 0) {
                        if (!activeCancelled.get()) {
                            String chunk = extractMessageText(args[0]);
                            if (!chunk.isEmpty()) {
                                try {
                                    writeSseChunk(out, chunk, null);
                                } catch (IOException ioe) {
                                    errRef.compareAndSet(null, ioe);
                                    try { convRef.getClass().getMethod("cancelProcess").invoke(convRef); } catch (Exception ignored) {}
                                }
                            }
                        }
                        return null;
                    }
                    if ("onDone".equals(mName)) {
                        latch.countDown();
                        return null;
                    }
                    if ("onError".equals(mName)) {
                        if (args != null && args.length > 0 && args[0] instanceof Throwable) {
                            errRef.compareAndSet(null, (Throwable) args[0]);
                        }
                        latch.countDown();
                        return null;
                    }
                    return null;
                });

                sendAsync.invoke(conv, prompt, proxy);
                boolean finished = latch.await(180, TimeUnit.SECONDS);
                if (!finished) {
                    try { conv.getClass().getMethod("cancelProcess").invoke(conv); } catch (Exception ignored) {}
                }
                armKeepAlive(activeKeepAliveSec);
                JSONObject meta = new JSONObject().put("backend", activeBackend).put("fallbackFrom", lastFallbackFrom);
                writeSseChunk(out, "", meta);
                writeSseDone(out);
            } catch (Throwable t) {
                Throwable cause = t.getCause() != null ? t.getCause() : t;
                try { writeHttpReply(out, jsonError(500, "LiteRT-LM stream error: " + cause.getMessage())); } catch (IOException ignored) {}
            } finally {
                activeConversation = null;
                if (conv instanceof AutoCloseable) {
                    try { ((AutoCloseable) conv).close(); } catch (Exception ignored) {}
                }
            }
        }
    }

    private Object createLiteRtEngine(String modelPath, String normBackend) throws Exception {
        Class<?> engineCls = Class.forName("com.google.ai.edge.litertlm.Engine");
        Class<?> cfgCls = Class.forName("com.google.ai.edge.litertlm.EngineConfig");
        Class<?> backendBase = Class.forName("com.google.ai.edge.litertlm.Backend");
        Object backendObj = resolveLiteRtBackend(normBackend);
        String cachePath = appContext.getCacheDir().getAbsolutePath();

        Object cfg = null;
        try {
            Constructor<?> c7 = cfgCls.getConstructor(
                String.class, backendBase, backendBase, backendBase,
                Integer.class, Integer.class, String.class);
            cfg = c7.newInstance(modelPath, backendObj, null, null, Integer.valueOf(4096), null, cachePath);
        } catch (Throwable ignored) {}
        if (cfg == null) {
            try {
                Constructor<?> c2 = cfgCls.getConstructor(String.class, backendBase);
                cfg = c2.newInstance(modelPath, backendObj);
            } catch (Throwable ignored) {}
        }
        if (cfg == null) {
            for (Constructor<?> ctor : cfgCls.getConstructors()) {
                Class<?>[] pt = ctor.getParameterTypes();
                if (pt.length >= 2 && pt[0] == String.class && pt[1].isAssignableFrom(backendObj.getClass())) {
                    Object[] args = new Object[pt.length];
                    args[0] = modelPath;
                    args[1] = backendObj;
                    boolean intUsed = false;
                    for (int i = 2; i < pt.length; i++) {
                        if (!intUsed && (pt[i] == int.class || pt[i] == Integer.class)) {
                            args[i] = Integer.valueOf(4096);
                            intUsed = true;
                        } else if (pt[i] == String.class) {
                            args[i] = cachePath;
                        } else {
                            args[i] = null;
                        }
                    }
                    try {
                        cfg = ctor.newInstance(args);
                        break;
                    } catch (Throwable ignored) {}
                }
            }
        }
        if (cfg == null) throw new IllegalStateException("Compatible EngineConfig constructor not found");
        Object engine = engineCls.getConstructor(cfgCls).newInstance(cfg);
        Method init = engineCls.getMethod("initialize");
        init.invoke(engine);
        return engine;
    }

    private Object resolveLiteRtBackend(String normBackend) throws Exception {
        String nativeLibDir = appContext.getApplicationInfo().nativeLibraryDir;
        if ("npu".equals(normBackend)) {
            try {
                Class<?> npuCls = Class.forName("com.google.ai.edge.litertlm.Backend$NPU");
                try {
                    return npuCls.getConstructor(String.class).newInstance(nativeLibDir);
                } catch (NoSuchMethodException e) {
                    return npuCls.getConstructor().newInstance();
                }
            } catch (Throwable ignored) {}
        }
        if ("gpu".equals(normBackend)) {
            try {
                Class<?> gpuCls = Class.forName("com.google.ai.edge.litertlm.Backend$GPU");
                try {
                    return gpuCls.getConstructor().newInstance();
                } catch (NoSuchMethodException e) {
                    return gpuCls.getField("INSTANCE").get(null);
                }
            } catch (Throwable ignored) {}
        }
        Class<?> cpuCls = Class.forName("com.google.ai.edge.litertlm.Backend$CPU");
        try {
            return cpuCls.getConstructor().newInstance();
        } catch (NoSuchMethodException e) {
            return cpuCls.getField("INSTANCE").get(null);
        }
    }

    private static final class ConversationHolder {
        final Object conv;
        final boolean systemInjected;
        ConversationHolder(Object conv, boolean systemInjected) {
            this.conv = conv;
            this.systemInjected = systemInjected;
        }
    }

    private static ConversationHolder createLiteRtConversationWithSystem(Object engine, String systemPrompt) throws Exception {
        if (systemPrompt != null && !systemPrompt.isEmpty()) {
            try {
                Class<?> cfgCls = Class.forName("com.google.ai.edge.litertlm.ConversationConfig");
                Class<?> contentsCls = Class.forName("com.google.ai.edge.litertlm.Contents");
                Object sysContents = null;
                try {
                    Object comp = contentsCls.getField("Companion").get(null);
                    sysContents = comp.getClass().getMethod("of", String.class).invoke(comp, systemPrompt);
                } catch (Throwable ignored) {
                    try {
                        sysContents = contentsCls.getMethod("of", String.class).invoke(null, systemPrompt);
                    } catch (Throwable ignored2) {}
                }
                if (sysContents != null) {
                    for (Constructor<?> ctor : cfgCls.getConstructors()) {
                        Class<?>[] pt = ctor.getParameterTypes();
                        if (pt.length >= 1 && pt[0].isAssignableFrom(contentsCls)) {
                            Object[] args = new Object[pt.length];
                            args[0] = sysContents;
                            boolean ok = true;
                            for (int i = 1; i < pt.length; i++) {
                                if (pt[i] == boolean.class) args[i] = Boolean.FALSE;
                                else if (pt[i] == int.class) args[i] = Integer.valueOf(0);
                                else if (pt[i].isAssignableFrom(List.class)) args[i] = new ArrayList<>();
                                else if (!pt[i].isPrimitive()) args[i] = null;
                                else { ok = false; break; }
                            }
                            if (ok) {
                                try {
                                    Object convCfg = ctor.newInstance(args);
                                    Object conv = engine.getClass().getMethod("createConversation", cfgCls).invoke(engine, convCfg);
                                    return new ConversationHolder(conv, true);
                                } catch (Throwable ignored) {}
                            }
                        }
                    }
                }
            } catch (Throwable ignored) {}
        }
        return new ConversationHolder(createLiteRtConversation(engine), false);
    }

    private static Object createLiteRtConversation(Object engine) throws Exception {
        try {
            Class<?> cfgCls = Class.forName("com.google.ai.edge.litertlm.ConversationConfig");
            Object convCfg = cfgCls.getConstructor().newInstance();
            return engine.getClass().getMethod("createConversation", cfgCls).invoke(engine, convCfg);
        } catch (ClassNotFoundException | NoSuchMethodException e) {
            return engine.getClass().getMethod("createConversation").invoke(engine);
        }
    }

    private static String extractMessageText(Object msg) {
        if (msg == null) return "";
        if (msg instanceof String) return (String) msg;
        try {
            Object contents = msg.getClass().getMethod("getContents").invoke(msg);
            if (contents != null) {
                Object listObj = contents.getClass().getMethod("getContents").invoke(contents);
                if (listObj instanceof List<?>) {
                    StringBuilder sb = new StringBuilder();
                    for (Object part : (List<?>) listObj) {
                        if (part == null) continue;
                        try {
                            Object txt = part.getClass().getMethod("getText").invoke(part);
                            if (txt != null) sb.append(txt.toString());
                        } catch (NoSuchMethodException ignored) {}
                    }
                    if (sb.length() > 0) return sb.toString();
                }
            }
        } catch (Throwable ignored) {}
        return String.valueOf(msg);
    }

    private static String invokeSendMessage(Object conv, String prompt) throws Exception {
        try {
            Method m = conv.getClass().getMethod("sendMessage", String.class);
            return extractMessageText(m.invoke(conv, prompt));
        } catch (NoSuchMethodException e) {
            Class<?> msgCls = Class.forName("com.google.ai.edge.litertlm.Message");
            Object msgObj = null;
            try {
                Field comp = msgCls.getField("Companion");
                Object compObj = comp.get(null);
                msgObj = compObj.getClass().getMethod("user", String.class).invoke(compObj, prompt);
            } catch (Throwable t2) {
                msgObj = msgCls.getMethod("user", String.class).invoke(null, prompt);
            }
            Method m = conv.getClass().getMethod("sendMessage", msgCls);
            return extractMessageText(m.invoke(conv, msgObj));
        }
    }

    private static void writeHttpReply(OutputStream out, HttpReply r) throws IOException {
        String hdr = "HTTP/1.1 " + r.status + " OK\r\n"
            + "Content-Type: " + r.contentType + "\r\n"
            + "Content-Length: " + r.body.length + "\r\n"
            + "Cache-Control: no-store\r\n"
            + "Access-Control-Allow-Origin: *\r\n"
            + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.write(r.body);
        out.flush();
    }

    private static void writeSseHeaders(OutputStream out) throws IOException {
        String hdr = "HTTP/1.1 200 OK\r\n"
            + "Content-Type: text/event-stream; charset=utf-8\r\n"
            + "Cache-Control: no-store\r\n"
            + "Access-Control-Allow-Origin: *\r\n"
            + "Connection: close\r\n\r\n";
        out.write(hdr.getBytes(StandardCharsets.US_ASCII));
        out.flush();
    }

    private static void writeSseChunk(OutputStream out, String content, JSONObject meta) throws IOException {
        try {
            JSONObject ev = new JSONObject();
            JSONObject delta = new JSONObject().put("content", content == null ? "" : content);
            ev.put("choices", new JSONArray().put(new JSONObject().put("delta", delta)));
            if (meta != null) ev.put("_meta", meta);
            out.write(("data: " + ev.toString() + "\n\n").getBytes(StandardCharsets.UTF_8));
            out.flush();
        } catch (IOException e) {
            throw e;
        } catch (Exception ignored) {}
    }

    private static void writeSseDone(OutputStream out) throws IOException {
        out.write("data: [DONE]\n\n".getBytes(StandardCharsets.UTF_8));
        out.flush();
    }

    private void forwardLoopbackStream(String targetUrl, byte[] body, String backend, OutputStream out) throws IOException {
        HttpURLConnection up = null;
        try {
            up = (HttpURLConnection) new URL(targetUrl).openConnection();
            activeUpstreamConn = up;
            up.setRequestMethod("POST");
            up.setConnectTimeout(5000);
            up.setReadTimeout(180000);
            up.setDoOutput(true);
            up.setRequestProperty("Content-Type", "application/json");
            up.setRequestProperty("Accept", "text/event-stream, application/json");
            up.setRequestProperty("User-Agent", "RyzaChat/1.2.23");
            try (OutputStream os = up.getOutputStream()) {
                os.write(body);
                os.flush();
            }
            int code = up.getResponseCode();
            String ct = up.getContentType() == null ? "application/json" : up.getContentType();
            InputStream is = code >= 400 ? up.getErrorStream() : up.getInputStream();
            if (code >= 200 && code < 300 && ct.toLowerCase(Locale.ROOT).contains("text/event-stream") && is != null) {
                writeSseHeaders(out);
                byte[] buf = new byte[4096];
                int n;
                while (!activeCancelled.get() && (n = is.read(buf)) >= 0) {
                    out.write(buf, 0, n);
                    out.flush();
                }
                return;
            }
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (is != null) {
                byte[] tmp = new byte[16 * 1024];
                int n;
                while ((n = is.read(tmp)) >= 0) buf.write(tmp, 0, n);
            }
            writeHttpReply(out, new HttpReply(code, ct, buf.toByteArray()));
        } catch (IOException e) {
            if (!activeCancelled.get()) {
                writeHttpReply(out, jsonError(502, "Local LLM loopback forward failed: " + e.getMessage()));
            }
        } finally {
            activeUpstreamConn = null;
            if (up != null) up.disconnect();
        }
    }

    private HttpReply forwardLoopback(String targetUrl, byte[] body) {
        HttpURLConnection up = null;
        try {
            up = (HttpURLConnection) new URL(targetUrl).openConnection();
            activeUpstreamConn = up;
            up.setRequestMethod("POST");
            up.setConnectTimeout(5000);
            up.setReadTimeout(180000);
            up.setDoOutput(true);
            up.setRequestProperty("Content-Type", "application/json");
            up.setRequestProperty("User-Agent", "RyzaChat/1.2.23");
            try (OutputStream os = up.getOutputStream()) {
                os.write(body);
                os.flush();
            }
            int code = up.getResponseCode();
            InputStream is = code >= 400 ? up.getErrorStream() : up.getInputStream();
            ByteArrayOutputStream buf = new ByteArrayOutputStream();
            if (is != null) {
                byte[] tmp = new byte[16 * 1024];
                int n;
                while ((n = is.read(tmp)) >= 0) buf.write(tmp, 0, n);
            }
            String ct = up.getContentType() == null ? "application/json" : up.getContentType();
            return new HttpReply(code, ct, buf.toByteArray());
        } catch (IOException e) {
            return jsonError(502, "Local LLM loopback forward failed: " + e.getMessage());
        } finally {
            activeUpstreamConn = null;
            if (up != null) up.disconnect();
        }
    }

    private void closeLocked() {
        if (activeEngine instanceof AutoCloseable) {
            try { ((AutoCloseable) activeEngine).close(); } catch (Exception ignored) {}
        }
        activeEngine = null;
        activeModelPath = "";
        activeBackend = "";
    }

    private void closeEnginesOnly() {
        synchronized (engineLock) {
            if (idleUnloadTask != null) {
                idleUnloadTask.cancel(false);
                idleUnloadTask = null;
            }
            closeLocked();
        }
    }

    public void close() {
        closeEnginesOnly();
        idleScheduler.shutdownNow();
        inferenceExec.shutdownNow();
    }

    private static HttpReply jsonReply(int code, String json) {
        return new HttpReply(code, "application/json; charset=utf-8", json.getBytes(StandardCharsets.UTF_8));
    }

    private static HttpReply jsonError(int code, String msg) {
        String safe = String.valueOf(msg).replace("\"", "'");
        return jsonReply(code, "{\"error\":{\"message\":\"" + safe + "\"}}");
    }
}
