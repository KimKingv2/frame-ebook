package com.kimkingv2.frameebook;

import android.app.Activity;
import android.net.Uri;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.os.Bundle;
import android.os.Build;
import android.view.Gravity;
import android.widget.FrameLayout;
import android.view.View;
import android.view.ViewGroup;
import android.view.WindowInsets;
import android.view.WindowManager;
import android.webkit.CookieManager;
import android.webkit.ConsoleMessage;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import android.webkit.ServiceWorkerClient;
import android.webkit.ServiceWorkerController;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.LinearLayout;
import android.widget.ProgressBar;
import android.widget.TextView;

import androidx.webkit.JavaScriptReplyProxy;
import androidx.webkit.WebMessageCompat;
import androidx.webkit.WebViewCompat;
import androidx.webkit.WebViewFeature;

import org.json.JSONException;
import org.json.JSONObject;

import java.util.Collections;

import java.io.ByteArrayInputStream;
import java.nio.charset.StandardCharsets;
import java.util.LinkedHashMap;
import java.util.Locale;
import java.util.Map;

public final class MainActivity extends Activity {
    private static final String HOME_URL = "https://frame-ebook.pages.dev/";
    private static final String SECURE_BRIDGE_ORIGIN = "https://frame-ebook.pages.dev";
    private static final String SECURE_BRIDGE_NAME = "FrameLocalOpenListSecure";
    private static final int COLOR_BACKGROUND = Color.rgb(16, 14, 21);
    private static final int COLOR_SURFACE = Color.rgb(28, 24, 36);
    private static final int COLOR_ACCENT = Color.rgb(155, 123, 222);

    private FrameLayout root;
    private WebView webView;
    private View toolbarView;
    private FrameLayout.LayoutParams webViewLayoutParams;
    private boolean accessAuthMode;
    private View fullscreenView;
    private WebChromeClient.CustomViewCallback fullscreenCallback;
    private int savedSystemUiVisibility;
    private boolean hadFullscreenWindowFlag;
    private TextView statusView;
    private ProgressBar progressBar;
    private FrameEbookDirectTransport directTransport;

    @Override
    protected void onCreate(Bundle savedInstanceState) {
        super.onCreate(savedInstanceState);
        if (Build.VERSION.SDK_INT >= 35) {
            // Match FRAME Audio: Android 15 edge-to-edge is handled explicitly.
            getWindow().setStatusBarColor(Color.TRANSPARENT);
            getWindow().setNavigationBarColor(Color.TRANSPARENT);
            getWindow().getDecorView().setSystemUiVisibility(
                    View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                            | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                            | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
            );
        } else {
            // Before Android 15, decor fitting already excludes system bars.
            // Do not apply the same insets again or the Access form loses height.
            getWindow().setStatusBarColor(COLOR_SURFACE);
            getWindow().setNavigationBarColor(COLOR_BACKGROUND);
        }

        root = new FrameLayout(this);
        root.setBackgroundColor(COLOR_BACKGROUND);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 35) {
                android.graphics.Insets safe = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout()
                );
                view.setPadding(safe.left, safe.top, safe.right, safe.bottom);
            } else {
                // The Android decor view has already reserved the system bars.
                view.setPadding(0, 0, 0, 0);
            }
            return insets;
        });

        LinearLayout chrome = new LinearLayout(this);
        toolbarView = chrome;
        chrome.setOrientation(LinearLayout.VERTICAL);
        chrome.setBackgroundColor(COLOR_BACKGROUND);

        LinearLayout toolbar = new LinearLayout(this);
        toolbar.setOrientation(LinearLayout.HORIZONTAL);
        toolbar.setGravity(Gravity.CENTER_VERTICAL);
        toolbar.setPadding(dp(12), dp(6), dp(12), dp(6));
        toolbar.setBackgroundColor(COLOR_SURFACE);

        TextView brand = new TextView(this);
        brand.setText("FRAME  EBOOK");
        brand.setTextColor(Color.WHITE);
        brand.setTextSize(15);
        brand.setTypeface(Typeface.DEFAULT, Typeface.BOLD);
        brand.setLetterSpacing(0.06f);
        toolbar.addView(brand, new LinearLayout.LayoutParams(0, dp(44), 1f));

        Button backButton = makeToolbarButton("‹");
        backButton.setContentDescription("返回上一頁");
        toolbar.addView(backButton, new LinearLayout.LayoutParams(dp(44), dp(44)));

        Button reloadButton = makeToolbarButton("↻");
        reloadButton.setContentDescription("重新載入");
        toolbar.addView(reloadButton, new LinearLayout.LayoutParams(dp(44), dp(44)));

        chrome.addView(toolbar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(56)));

        progressBar = new ProgressBar(this, null, android.R.attr.progressBarStyleHorizontal);
        progressBar.setMax(100);
        progressBar.setProgress(0);
        progressBar.setProgressTintList(android.content.res.ColorStateList.valueOf(COLOR_ACCENT));
        progressBar.setIndeterminateTintList(android.content.res.ColorStateList.valueOf(COLOR_ACCENT));
        chrome.addView(progressBar, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(2)));

        statusView = new TextView(this);
        statusView.setText("正在連線至 FRAME Ebook…");
        statusView.setTextColor(Color.rgb(188, 178, 205));
        statusView.setTextSize(11);
        statusView.setSingleLine(true);
        statusView.setPadding(dp(14), dp(5), dp(14), dp(5));
        statusView.setBackgroundColor(Color.rgb(21, 18, 28));
        chrome.addView(statusView, new LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT, dp(26)));

        webView = new WebView(this);
        // Remove any legacy WebView HTTP resource cache at startup. This does
        // not clear DOM storage/IndexedDB, which stores only the D1 catalog
        // snapshot and R2 cover thumbnails for the cloud bookshelf.
        webView.clearCache(true);
        webView.setBackgroundColor(COLOR_BACKGROUND);
        webView.setVerticalScrollBarEnabled(true);
        webView.setOverScrollMode(View.OVER_SCROLL_IF_CONTENT_SCROLLS);
        webView.setDefaultFocusHighlightEnabled(false);
        webView.setLayerType(View.LAYER_TYPE_HARDWARE, null);
        installSecureCredentialBridge(webView);
        WebSettings settings = webView.getSettings();
        // Book archives must never be served from or added to WebView's HTTP
        // resource cache. IndexedDB remains enabled separately for catalog and
        // thumbnail metadata; this setting does not disable DOM storage.
        settings.setCacheMode(WebSettings.LOAD_NO_CACHE);
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setDatabaseEnabled(true);
        // Honor mobile viewport metadata on both FRAME Reader and hosted
        // Cloudflare Access pages. Do not force desktop-width overview scaling.
        settings.setTextZoom(100);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        // The HTTPS reader needs HTTP only for user-configured local OpenList endpoints.
        // The request guard below blocks all non-local cleartext destinations.
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_ALWAYS_ALLOW);
        settings.setMediaPlaybackRequiresUserGesture(true);
        settings.setSafeBrowsingEnabled(true);
        String userAgent = settings.getUserAgentString();
        if (userAgent == null) userAgent = "";
        if (!userAgent.contains("FRAMEReaderAndroid/1")) {
            settings.setUserAgentString(userAgent.trim() + " FRAMEReaderAndroid/1");
        }

        CookieManager cookies = CookieManager.getInstance();
        cookies.setAcceptCookie(true);
        // Match FRAME Audio's WebView cookie policy for Cloudflare Access.
        cookies.setAcceptThirdPartyCookies(webView, true);

        directTransport = new FrameEbookDirectTransport(this::setStatus);
        // Also observe requests issued from a Service Worker, if an older
        // WebView session still has one registered for this origin.
        ServiceWorkerController.getInstance().setServiceWorkerClient(new ServiceWorkerClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(WebResourceRequest request) {
                WebResourceResponse blocked = guardNonLocalCleartextRequest(request);
                if (blocked != null) return blocked;
                return directTransport.intercept(request);
            }
        });
        webView.setWebViewClient(new WebViewClient() {
            @Override
            public WebResourceResponse shouldInterceptRequest(
                    WebView view, WebResourceRequest request) {
                WebResourceResponse blocked = guardNonLocalCleartextRequest(request);
                if (blocked != null) return blocked;
                WebResourceResponse nativeResponse = directTransport.intercept(request);
                if (nativeResponse != null) return nativeResponse;
                return super.shouldInterceptRequest(view, request);
            }

            @Override
            public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
                Uri target = request.getUrl();
                if (shouldKeepNavigationInWebView(target)) return false;
                if (request.isForMainFrame()) {
                    setStatus("安全限制：已阻止非 HTTPS 頁面導航。");
                }
                return true;
            }

            @SuppressWarnings("deprecation")
            @Override
            public boolean shouldOverrideUrlLoading(WebView view, String url) {
                return !shouldKeepNavigationInWebView(Uri.parse(url));
            }

            @Override
            public void onPageStarted(WebView view, String url, android.graphics.Bitmap favicon) {
                progressBar.setProgress(0);
                updatePageChromeMode(url);
                setStatus("正在載入 FRAME Ebook…");
            }

            @Override
            public void onPageFinished(WebView view, String url) {
                updatePageChromeMode(url);
                if (accessAuthMode) {
                    revealAccessSubmitControl(view);
                } else {
                    if (progressBar.getProgress() >= 100) progressBar.setVisibility(View.GONE);
                    setStatus("已連線 · " + getWebViewVersionLabel() + " · Android 原生 302 通道已啟用");
                }
                CookieManager.getInstance().flush();
            }

            @Override
            public void onReceivedError(
                    WebView view, WebResourceRequest request, WebResourceError error) {
                if (request.isForMainFrame()) {
                    setStatus("頁面載入失敗：" + error.getDescription());
                }
            }
        });

        webView.setWebChromeClient(new WebChromeClient() {
            @Override
            public void onShowCustomView(View view, CustomViewCallback callback) {
                if (fullscreenView != null) {
                    callback.onCustomViewHidden();
                    return;
                }
                if (root == null) {
                    callback.onCustomViewHidden();
                    return;
                }
                fullscreenView = view;
                fullscreenCallback = callback;
                savedSystemUiVisibility = getWindow().getDecorView().getSystemUiVisibility();
                hadFullscreenWindowFlag = (getWindow().getAttributes().flags
                        & WindowManager.LayoutParams.FLAG_FULLSCREEN) != 0;

                if (webView != null) webView.setVisibility(View.GONE);
                if (toolbarView != null) toolbarView.setVisibility(View.GONE);
                if (statusView != null) statusView.setVisibility(View.GONE);

                if (root != null) {
                    root.addView(view, new FrameLayout.LayoutParams(
                            ViewGroup.LayoutParams.MATCH_PARENT,
                            ViewGroup.LayoutParams.MATCH_PARENT
                    ));
                }
                getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
                getWindow().getDecorView().setSystemUiVisibility(
                        savedSystemUiVisibility
                                | View.SYSTEM_UI_FLAG_LAYOUT_STABLE
                                | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_FULLSCREEN
                                | View.SYSTEM_UI_FLAG_HIDE_NAVIGATION
                                | View.SYSTEM_UI_FLAG_IMMERSIVE_STICKY
                );
            }

            @Override
            public void onHideCustomView() {
                hideFullscreenCustomView(false);
            }

            @Override
            public boolean onConsoleMessage(ConsoleMessage message) {
                if (message != null && message.messageLevel() == ConsoleMessage.MessageLevel.ERROR) {
                    String detail = message.message();
                    if (detail != null && !detail.isEmpty()) {
                        if (detail.length() > 125) detail = detail.substring(0, 125) + "…";
                        String source = message.sourceId();
                        if (source != null && !source.isEmpty()) {
                            if (source.startsWith("blob:")) {
                                source = "EPUB Blob 章節";
                            } else {
                                Uri sourceUri = Uri.parse(source);
                                String host = sourceUri.getHost();
                                String path = sourceUri.getPath();
                                source = (host == null ? "" : host)
                                        + (path == null ? "" : path);
                                if (source.isEmpty()) source = sourceUri.getScheme();
                            }
                            if (source.length() > 58) source = source.substring(0, 58) + "…";
                        }
                        setStatus("頁面 JavaScript 錯誤：" + detail
                                + "（第 " + message.lineNumber() + " 行"
                                + (source == null || source.isEmpty() ? "" : " · " + source) + "）");
                    }
                }
                return true;
            }

            @Override
            public void onProgressChanged(WebView view, int newProgress) {
                progressBar.setProgress(newProgress);
                if (accessAuthMode) {
                    progressBar.setVisibility(View.GONE);
                } else if (newProgress >= 100) {
                    progressBar.setVisibility(View.GONE);
                } else {
                    progressBar.setVisibility(View.VISIBLE);
                }
            }
        });

        webViewLayoutParams = new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
        );
        webViewLayoutParams.topMargin = dp(84);
        root.addView(webView, webViewLayoutParams);
        root.addView(chrome, new FrameLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.WRAP_CONTENT,
                Gravity.TOP
        ));
        setContentView(root);
        root.requestApplyInsets();

        backButton.setOnClickListener(v -> {
            if (webView.canGoBack()) webView.goBack();
            else webView.loadUrl(HOME_URL);
        });
        reloadButton.setOnClickListener(v -> webView.reload());

        if (savedInstanceState != null) {
            webView.restoreState(savedInstanceState);
        }
        if (webView.getUrl() == null) {
            webView.loadUrl(HOME_URL);
        } else {
            updatePageChromeMode(webView.getUrl());
        }
    }

    /**
     * Cloudflare Access verification runs inside this WebView so its session
     * cookie is shared with FRAME Reader. Hide the app's fixed chrome while the
     * hosted login form is active, giving the form the full available viewport.
     */
    private void updatePageChromeMode(String rawUrl) {
        accessAuthMode = isCloudflareAccessUrl(rawUrl);
        int visibility = accessAuthMode ? View.GONE : View.VISIBLE;

        if (toolbarView != null) toolbarView.setVisibility(visibility);
        if (statusView != null) statusView.setVisibility(visibility);
        if (webView != null && webViewLayoutParams != null) {
            int topInset = accessAuthMode ? 0 : dp(84);
            if (webViewLayoutParams.topMargin != topInset) {
                webViewLayoutParams.topMargin = topInset;
                webView.setLayoutParams(webViewLayoutParams);
            }
        }
        if (progressBar != null) {
            if (accessAuthMode || progressBar.getProgress() >= 100) {
                progressBar.setVisibility(View.GONE);
            } else {
                progressBar.setVisibility(View.VISIBLE);
            }
        }
    }

    /**
     * Cloudflare Access can place its final verification button just below a
     * short mobile WebView viewport. Keep the hosted form scrollable and bring
     * its primary action into view without changing normal Reader pages.
     */
    /**
     * Cloudflare Access may render or resize its primary action after the first
     * page-finished callback. Observe the hosted form briefly and scroll every
     * scrollable ancestor as well as the WebView viewport when the action is clipped.
     */
    private void revealAccessSubmitControl(WebView target) {
        String script = """
                (function () {
                  var deadline = Date.now() + 60000;
                  var observer = null;
                  var observedRoots = new WeakSet();
                  var interval = 0;
                  var frame = 0;

                  function stop() {
                    if (interval) window.clearInterval(interval);
                    if (observer) observer.disconnect();
                    if (frame) window.cancelAnimationFrame(frame);
                    window.removeEventListener("resize", schedule);
                    if (window.visualViewport) {
                      window.visualViewport.removeEventListener("resize", schedule);
                    }
                  }

                  function observeRoot(root) {
                    if (!observer || !root || observedRoots.has(root)) return;
                    observedRoots.add(root);
                    try {
                      observer.observe(root, {
                        childList: true, subtree: true, characterData: true
                      });
                    } catch (ignored) {}
                  }

                  function collectControls() {
                    var controls = [];
                    var visited = new WeakSet();
                    var selector = 'button, input[type="submit"], input[type="button"], [role="button"]';

                    function walk(root) {
                      if (!root || visited.has(root) || !root.querySelectorAll) return;
                      visited.add(root);
                      observeRoot(root);
                      root.querySelectorAll(selector).forEach(function (node) {
                        controls.push(node);
                      });
                      root.querySelectorAll("*").forEach(function (node) {
                        if (node.shadowRoot) walk(node.shadowRoot);
                        if (node.tagName === "IFRAME") {
                          try {
                            if (node.contentDocument) walk(node.contentDocument);
                          } catch (ignored) {}
                        }
                      });
                    }

                    walk(document);
                    return controls;
                  }

                  function scrollActionIntoView(action) {
                    action.scrollIntoView({ block: "nearest", inline: "nearest" });
                    var node = action.parentElement;
                    while (node) {
                      var style = window.getComputedStyle(node);
                      var overflowY = style.overflowY || style.overflow;
                      if (/(auto|scroll|hidden)/.test(overflowY)
                          && node.scrollHeight > node.clientHeight + 2) {
                        var box = node.getBoundingClientRect();
                        var rect = action.getBoundingClientRect();
                        if (rect.bottom > box.bottom - 14) {
                          node.scrollTop += rect.bottom - box.bottom + 14;
                        } else if (rect.top < box.top + 14) {
                          node.scrollTop -= box.top + 14 - rect.top;
                        }
                      }
                      node = node.parentElement
                        || (node.getRootNode && node.getRootNode().host)
                        || null;
                    }

                    var rect = action.getBoundingClientRect();
                    var viewport = window.visualViewport;
                    var top = viewport ? viewport.offsetTop : 0;
                    var bottom = top + (viewport ? viewport.height : window.innerHeight);
                    if (rect.bottom > bottom - 14) {
                      window.scrollBy(0, rect.bottom - bottom + 14);
                    } else if (rect.top < top + 14) {
                      window.scrollBy(0, rect.top - top - 14);
                    }
                  }

                  function reveal() {
                    var html = document.documentElement;
                    var body = document.body;
                    if (html) html.style.setProperty("overflow-y", "auto", "important");
                    if (body) body.style.setProperty("overflow-y", "auto", "important");

                    var controls = collectControls();
                    if (!controls.length) return;

                    var matching = [];
                    var visible = [];
                    controls.forEach(function (el) {
                      var rect = el.getBoundingClientRect();
                      var style = window.getComputedStyle(el);
                      var label = String(el.innerText || el.textContent || el.value
                        || el.getAttribute("aria-label") || "").toLowerCase();
                      var isSubmit = /continue|verify|submit|send|confirm|next|確定|繼續|驗證|登入/.test(label)
                        || el.matches('button[type="submit"], input[type="submit"]');
                      if (isSubmit) matching.push(el);
                      if (rect.width > 0 && rect.height > 0
                          && style.display !== "none"
                          && style.visibility !== "hidden"
                          && style.opacity !== "0") visible.push(el);
                    });

                    var action = matching.length
                      ? matching[matching.length - 1]
                      : (visible.length ? visible[visible.length - 1] : null);
                    if (!action) return;

                    // Some mobile Access layouts keep the submit control in the
                    // DOM but clip it with hidden/zero-size styling. Reveal only
                    // the selected primary action; never enable a disabled control.
                    action.hidden = false;
                    var actionStyle = window.getComputedStyle(action);
                    if (actionStyle.display === "none") {
                      action.style.setProperty("display",
                        action.tagName === "INPUT" ? "inline-block" : "inline-flex", "important");
                    }
                    if (actionStyle.visibility === "hidden") {
                      action.style.setProperty("visibility", "visible", "important");
                    }
                    if (actionStyle.opacity === "0") {
                      action.style.setProperty("opacity", "1", "important");
                    }
                    action.style.setProperty("max-height", "none", "important");
                    action.style.setProperty("clip-path", "none", "important");
                    scrollActionIntoView(action);
                  }

                  function schedule() {
                    if (frame) return;
                    frame = window.requestAnimationFrame(function () {
                      frame = 0;
                      reveal();
                    });
                  }

                  observer = new MutationObserver(schedule);
                  observeRoot(document);
                  reveal();
                  window.addEventListener("resize", schedule, { passive: true });
                  if (window.visualViewport) {
                    window.visualViewport.addEventListener("resize", schedule, { passive: true });
                  }
                  interval = window.setInterval(function () {
                    if (Date.now() >= deadline) {
                      stop();
                      return;
                    }
                    reveal();
                  }, 300);
                })();
                """;
        target.evaluateJavascript(script, null);
    }

    /**
     * Foliate renders EPUB sections in sandboxed iframe documents backed by
     * Blob URLs. Android Audio already keeps these schemes inside its WebView;
     * blocking blob: here prevents the iframe load event and causes a 45s timeout.
     */
    private boolean shouldKeepNavigationInWebView(Uri uri) {
        if (uri == null || uri.getScheme() == null) return false;
        String scheme = uri.getScheme().toLowerCase(Locale.ROOT);
        return "https".equals(scheme)
                || "about".equals(scheme)
                || "blob".equals(scheme);
    }

    private boolean isCloudflareAccessUrl(String rawUrl) {
        if (rawUrl == null || rawUrl.isEmpty()) return false;
        try {
            Uri uri = Uri.parse(rawUrl);
            String host = uri.getHost();
            String path = uri.getPath();
            if (host == null) return false;

            host = host.toLowerCase(Locale.ROOT);
            boolean accessHost = "cloudflareaccess.com".equals(host)
                    || host.endsWith(".cloudflareaccess.com");
            boolean accessPath = "frame-ebook.pages.dev".equals(host)
                    && path != null
                    && ("/cdn-cgi/access".equals(path)
                        || path.startsWith("/cdn-cgi/access/"));
            return accessHost || accessPath;
        } catch (Exception ignored) {
            return false;
        }
    }

    private String getWebViewVersionLabel() {
        try {
            android.content.pm.PackageInfo info = WebView.getCurrentWebViewPackage();
            if (info != null && info.versionName != null && !info.versionName.isEmpty()) {
                return "WebView " + info.versionName;
            }
        } catch (Exception ignored) {
            // Keep the app usable even if Android cannot expose the provider version.
        }
        return "WebView 版本未知";
    }

    /**
     * Exposes encrypted Local OpenList credential storage only to the exact
     * FRAME Reader HTTPS origin. The Cloud Manager runs in a same-origin iframe,
     * so same-origin frames are intentionally supported; third-party origins are not.
     */
    private void installSecureCredentialBridge(WebView target) {
        if (!WebViewFeature.isFeatureSupported(WebViewFeature.WEB_MESSAGE_LISTENER)) {
            setStatus("此 Android WebView 不支援安全憑證儲存橋接，將無法跨頁保存本地登入。");
            return;
        }
        WebViewCompat.addWebMessageListener(
                target,
                SECURE_BRIDGE_NAME,
                Collections.singleton(SECURE_BRIDGE_ORIGIN),
                new WebViewCompat.WebMessageListener() {
                    @Override
                    public void onPostMessage(
                            WebView view,
                            WebMessageCompat message,
                            Uri sourceOrigin,
                            boolean isMainFrame,
                            JavaScriptReplyProxy replyProxy) {
                        if (sourceOrigin == null
                                || !"https".equalsIgnoreCase(sourceOrigin.getScheme())
                                || !SECURE_BRIDGE_ORIGIN.equalsIgnoreCase(
                                        sourceOrigin.getScheme() + "://" + sourceOrigin.getHost())) {
                            return;
                        }
                        JSONObject response = new JSONObject();
                        try {
                            JSONObject request = new JSONObject(message.getData());
                            String requestId = request.optString("requestId", "");
                            String action = request.optString("action", "");
                            response.put("requestId", requestId);
                            response.put("ok", true);

                            switch (action) {
                                case "load": {
                                    JSONObject credentials = EncryptedLocalOpenListStore.read(MainActivity.this);
                                    response.put("credentials", credentials == null ? JSONObject.NULL : credentials);
                                    break;
                                }
                                case "save": {
                                    String baseUrl = request.optString("baseUrl", "").trim();
                                    String token = request.optString("token", "");
                                    if (!isValidLocalOpenListBaseUrl(baseUrl)
                                            || token.trim().isEmpty()
                                            || token.length() > 8192) {
                                        throw new IllegalArgumentException("本地 OpenList 憑證格式不正確。");
                                    }
                                    EncryptedLocalOpenListStore.save(MainActivity.this, baseUrl, token);
                                    response.put("saved", true);
                                    break;
                                }
                                case "clear": {
                                    EncryptedLocalOpenListStore.clear(MainActivity.this);
                                    response.put("cleared", true);
                                    break;
                                }
                                default:
                                    throw new IllegalArgumentException("不支援的安全儲存操作。");
                            }
                        } catch (Exception error) {
                            try {
                                response.put("ok", false);
                                response.put("error", "Android 安全憑證儲存失敗。");
                            } catch (JSONException ignored) {}
                            setStatus("本地 OpenList 安全憑證儲存失敗。");
                        }
                        replyProxy.postMessage(response.toString());
                    }
                }
        );
    }

    private boolean isValidLocalOpenListBaseUrl(String rawValue) {
        Uri uri;
        try {
            uri = Uri.parse(rawValue);
        } catch (Exception error) {
            return false;
        }
        String scheme = uri.getScheme();
        String host = uri.getHost();
        if (scheme == null || host == null || host.isEmpty()
                || (!"http".equalsIgnoreCase(scheme) && !"https".equalsIgnoreCase(scheme))
                || uri.getUserInfo() != null || uri.getQuery() != null || uri.getFragment() != null) {
            return false;
        }
        return !"http".equalsIgnoreCase(scheme) || isAllowedLocalHttpHost(host);
    }

    /**
     * Mixed HTTP is needed only for explicitly configured local OpenList endpoints.
     * Block public/non-local HTTP resources before they reach the WebView network stack.
     */
    private WebResourceResponse guardNonLocalCleartextRequest(WebResourceRequest request) {
        if (request == null) return null;
        Uri uri = request.getUrl();
        if (!"http".equalsIgnoreCase(uri.getScheme()) || isAllowedLocalHttpHost(uri.getHost())) {
            return null;
        }

        String host = uri.getHost() == null ? "unknown" : uri.getHost();
        setStatus("安全限制：已封鎖非本地 HTTP 連線（" + host + "）");
        byte[] body = "{\"error\":\"Cleartext HTTP is restricted to local network hosts.\"}"
                .getBytes(StandardCharsets.UTF_8);
        Map<String, String> headers = new LinkedHashMap<>();
        headers.put("Cache-Control", "no-store");
        headers.put("Content-Length", String.valueOf(body.length));
        return new WebResourceResponse(
                "application/json", "UTF-8", 403, "Forbidden", headers,
                new ByteArrayInputStream(body)
        );
    }

    private boolean isAllowedLocalHttpHost(String rawHost) {
        if (rawHost == null || rawHost.isEmpty()) return false;
        String host = rawHost.toLowerCase(Locale.ROOT);
        if ("localhost".equals(host) || "::1".equals(host)
                || "0:0:0:0:0:0:0:1".equals(host)) return true;

        String[] octets = host.split("\\.", -1);
        if (octets.length != 4) return false;
        int[] values = new int[4];
        try {
            for (int i = 0; i < 4; i++) {
                if (octets[i].isEmpty() || octets[i].length() > 3) return false;
                values[i] = Integer.parseInt(octets[i]);
                if (values[i] < 0 || values[i] > 255) return false;
            }
        } catch (NumberFormatException error) {
            return false;
        }

        int a = values[0];
        int b = values[1];
        return a == 10
                || a == 127
                || (a == 172 && b >= 16 && b <= 31)
                || (a == 192 && b == 168)
                || (a == 169 && b == 254)
                // Tailscale IPv4 addresses use the CGNAT 100.64.0.0/10 range.
                || (a == 100 && b >= 64 && b <= 127);
    }

    private Button makeToolbarButton(String label) {
        Button button = new Button(this);
        button.setText(label);
        button.setTextColor(Color.WHITE);
        button.setTextSize(23);
        button.setAllCaps(false);
        button.setPadding(0, 0, 0, 0);
        button.setBackground(makeRoundedBackground(Color.rgb(43, 36, 54), dp(12)));
        return button;
    }

    private GradientDrawable makeRoundedBackground(int color, int radius) {
        GradientDrawable drawable = new GradientDrawable();
        drawable.setColor(color);
        drawable.setCornerRadius(radius);
        return drawable;
    }

    private int dp(float value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void setStatus(String message) {
        runOnUiThread(() -> {
            if (statusView != null) statusView.setText(message);
        });
    }

    @Override
    public void onBackPressed() {
        if (fullscreenView != null) {
            hideFullscreenCustomView(true);
            return;
        }
        if (webView != null && webView.canGoBack()) webView.goBack();
        else super.onBackPressed();
    }

    private void hideFullscreenCustomView(boolean notifyWebView) {
        if (fullscreenView == null) return;
        View customView = fullscreenView;
        WebChromeClient.CustomViewCallback callback = fullscreenCallback;
        fullscreenView = null;
        fullscreenCallback = null;

        if (root != null) root.removeView(customView);
        if (webView != null) webView.setVisibility(View.VISIBLE);
        if (hadFullscreenWindowFlag) {
            getWindow().addFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        } else {
            getWindow().clearFlags(WindowManager.LayoutParams.FLAG_FULLSCREEN);
        }
        getWindow().getDecorView().setSystemUiVisibility(savedSystemUiVisibility);
        if (webView != null) updatePageChromeMode(webView.getUrl());
        if (root != null) root.requestApplyInsets();

        if (notifyWebView && callback != null) callback.onCustomViewHidden();
    }

    @Override
    protected void onResume() {
        super.onResume();
        if (webView != null) webView.onResume();
    }

    @Override
    protected void onPause() {
        if (webView != null) webView.onPause();
        super.onPause();
    }

    @Override
    protected void onSaveInstanceState(Bundle outState) {
        if (webView != null) webView.saveState(outState);
        super.onSaveInstanceState(outState);
    }

    @Override
    protected void onDestroy() {
        if (fullscreenView != null) hideFullscreenCustomView(true);
        if (webView != null) {
            webView.stopLoading();
            webView.setWebChromeClient(null);
            webView.setWebViewClient(null);
            webView.destroy();
            webView = null;
        }
        super.onDestroy();
    }
}
