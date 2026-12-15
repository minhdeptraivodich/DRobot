package vn.drobot.mobile;

import android.app.Activity;
import android.app.AlertDialog;
import android.content.Intent;
import android.net.Uri;
import android.net.http.SslError;
import android.os.Build;
import android.os.Bundle;
import android.text.InputType;
import android.util.Base64;
import android.view.View;
import android.view.WindowInsets;
import android.webkit.CookieManager;
import android.webkit.HttpAuthHandler;
import android.webkit.SslErrorHandler;
import android.webkit.WebChromeClient;
import android.webkit.WebResourceError;
import android.webkit.WebResourceRequest;
import android.webkit.WebSettings;
import android.webkit.WebView;
import android.webkit.WebViewClient;
import android.widget.Button;
import android.widget.EditText;
import android.widget.LinearLayout;
import android.widget.TextView;
import android.widget.Toast;

import java.io.InputStream;
import java.io.OutputStream;
import java.net.HttpURLConnection;
import java.net.URL;
import java.nio.charset.StandardCharsets;
import java.util.Locale;
import java.util.regex.Matcher;
import java.util.regex.Pattern;

public final class MainActivity extends Activity {
    private static final int SAVE_CSV = 4;
    private static final String REALM = "Robot Data Server";
    private static final Pattern CSV_NAME = Pattern.compile("filename=\"?([a-zA-Z0-9_.-]{1,100}\\.csv)\"?");
    private WebView web;
    private TextView status;
    private String base, basicAuth, pendingCsv;
    private AlertDialog authDialog;
    private boolean monitoring;
    private int loadVersion;

    @Override public void onCreate(Bundle state) {
        super.onCreate(state);
        monitoring = getPackageName().endsWith(".monitoring");
        base = TunnelUrl.validate(getPreferences(MODE_PRIVATE).getString("tunnel", ""));
        if (state != null) pendingCsv = state.getString("pendingCsv");
        LinearLayout root = new LinearLayout(this);
        root.setOrientation(LinearLayout.VERTICAL);
        root.setOnApplyWindowInsetsListener((view, insets) -> {
            if (Build.VERSION.SDK_INT >= 30) {
                android.graphics.Insets bars = insets.getInsets(
                        WindowInsets.Type.systemBars() | WindowInsets.Type.displayCutout());
                view.setPadding(bars.left, bars.top, bars.right, bars.bottom);
            }
            return insets;
        });
        LinearLayout toolbar = new LinearLayout(this);
        status = new TextView(this);
        status.setPadding(dp(10), dp(8), dp(4), dp(8));
        status.setGravity(android.view.Gravity.CENTER_VERTICAL);
        toolbar.addView(status, new LinearLayout.LayoutParams(0, -1, 1));
        Button refresh = new Button(this);
        refresh.setText("Tải lại");
        refresh.setOnClickListener(v -> {
            if (base == null) configure();
            else load(base, false);
        });
        toolbar.addView(refresh);
        Button link = new Button(this);
        link.setText("Đổi link");
        link.setOnClickListener(v -> configure());
        toolbar.addView(link);
        root.addView(toolbar);
        web = new WebView(this);
        root.addView(web, new LinearLayout.LayoutParams(-1, 0, 1));
        setContentView(root);
        if (Build.VERSION.SDK_INT >= 30) root.requestApplyInsets();
        WebSettings settings = web.getSettings();
        settings.setJavaScriptEnabled(true);
        settings.setDomStorageEnabled(true);
        settings.setAllowFileAccess(false);
        settings.setAllowContentAccess(false);
        settings.setMixedContentMode(WebSettings.MIXED_CONTENT_NEVER_ALLOW);
        settings.setSupportMultipleWindows(false);
        settings.setJavaScriptCanOpenWindowsAutomatically(false);
        CookieManager.getInstance().setAcceptThirdPartyCookies(web, false);
        web.setWebViewClient(new Client());
        // Without this, Android silently cancels the dashboard's window.confirm().
        // Keep the real confirmation prompt; never approve a motion request automatically.
        web.setWebChromeClient(new WebChromeClient());
        web.setFocusableInTouchMode(true);
        web.setDownloadListener((url, agent, disposition, mime, size) -> download(url, disposition, mime));
        if (base == null) {
            status.setText("Chưa có link tunnel");
            configure();
        } else {
            load(base, false);
        }
    }

    private int dp(int value) {
        return Math.round(value * getResources().getDisplayMetrics().density);
    }

    private void configure() {
        EditText input = new EditText(this);
        input.setSingleLine();
        input.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_URI);
        input.setHint("https://ten-link.trycloudflare.com");
        if (base != null) input.setText(base);
        AlertDialog dialog = new AlertDialog.Builder(this)
                .setTitle(monitoring ? "Link Web giám sát" : "Link Web điều khiển")
                .setMessage(monitoring ? "Dán HTTPS_URL của mục 4 trên máy chủ."
                        : "Dán HTTPS_URL của mục 10. Dừng robot trước khi đổi link.")
                .setView(input).setNegativeButton("Hủy", null).setPositiveButton("Mở", null).create();
        dialog.setOnShowListener(d -> dialog.getButton(AlertDialog.BUTTON_POSITIVE).setOnClickListener(v -> {
            String url = TunnelUrl.validate(input.getText().toString());
            if (url == null) {
                input.setError("Cần link HTTPS gốc có đuôi .trycloudflare.com");
                return;
            }
            dialog.dismiss();
            load(url, true);
        }));
        dialog.show();
    }

    private void load(String url, boolean remember) {
        if (!url.equals(base)) {
            if (authDialog != null) authDialog.cancel();
            basicAuth = null;
            pendingCsv = null;
            web.stopLoading();
            web.loadUrl("about:blank");
        }
        base = url;
        if (remember) getPreferences(MODE_PRIVATE).edit().putString("tunnel", url).apply();
        int ticket = ++loadVersion;
        status.setText("Đang kiểm tra link…");
        web.setVisibility(View.INVISIBLE);
        new Thread(() -> {
            String problem = verifyDashboard(url);
            runOnUiThread(() -> {
                if (isFinishing() || isDestroyed() || ticket != loadVersion) return;
                if (problem != null) {
                    status.setText(problem);
                    return;
                }
                status.setText(monitoring ? "Giám sát" : "Điều khiển");
                web.setVisibility(View.VISIBLE);
                web.requestFocus();
                web.loadUrl(url);
            });
        }, "drobot-check-link").start();
    }

    private String verifyDashboard(String url) {
        HttpURLConnection connection = null;
        try {
            connection = (HttpURLConnection) new URL(url + (monitoring ? "api/status" : "api/auth/me")).openConnection();
            connection.setConnectTimeout(8000);
            connection.setReadTimeout(8000);
            connection.setInstanceFollowRedirects(false);
            if (monitoring) connection.setRequestMethod("HEAD");
            int code = connection.getResponseCode();
            String challenge = connection.getHeaderField("WWW-Authenticate");
            String type = connection.getContentType();
            boolean valid = code == 401 && (monitoring
                    ? challenge != null && challenge.startsWith("Basic realm=\"" + REALM + "\"")
                    : challenge == null && type != null && type.startsWith("application/json"));
            if (valid) return null;
            if (code >= 500) return "Web hoặc tunnel chưa sẵn sàng";
            return monitoring ? "Không phải link giám sát (mục 4)" : "Không phải link điều khiển (mục 10)";
        } catch (java.io.IOException error) {
            return "Không kết nối được. Thử tải lại.";
        } finally {
            if (connection != null) connection.disconnect();
        }
    }

    private final class Client extends WebViewClient {
        @Override public boolean shouldOverrideUrlLoading(WebView view, WebResourceRequest request) {
            return request.isForMainFrame() && !TunnelUrl.sameOrigin(base, request.getUrl().toString());
        }

        @Override public void onReceivedSslError(WebView view, SslErrorHandler handler, SslError error) {
            handler.cancel();
        }

        @Override public void onReceivedError(WebView view, WebResourceRequest request, WebResourceError error) {
            if (request.isForMainFrame() && TunnelUrl.sameOrigin(base, request.getUrl().toString())) {
                status.setText("Lỗi kết nối · Kiểm tra link");
            }
        }

        @Override public void onReceivedHttpError(WebView view, WebResourceRequest request,
                                                  android.webkit.WebResourceResponse error) {
            if (request.isForMainFrame() && (error.getStatusCode() >= 500 || error.getStatusCode() == 404)) {
                status.setText("Tunnel chưa sẵn sàng (" + error.getStatusCode() + ")");
            }
        }

        @Override public void onReceivedHttpAuthRequest(WebView view, HttpAuthHandler handler, String host, String realm) {
            if (!monitoring || !REALM.equals(realm) || base == null || !host.equalsIgnoreCase(Uri.parse(base).getHost())
                    || authDialog != null) {
                handler.cancel();
                return;
            }
            basicAuth = null;
            LinearLayout fields = new LinearLayout(MainActivity.this);
            fields.setOrientation(LinearLayout.VERTICAL);
            fields.setPadding(dp(16), 0, dp(16), 0);
            EditText user = new EditText(MainActivity.this);
            user.setSingleLine();
            user.setHint("Tên đăng nhập");
            EditText password = new EditText(MainActivity.this);
            password.setHint("Mật khẩu");
            password.setInputType(InputType.TYPE_CLASS_TEXT | InputType.TYPE_TEXT_VARIATION_PASSWORD);
            fields.addView(user);
            fields.addView(password);
            authDialog = new AlertDialog.Builder(MainActivity.this).setTitle("Đăng nhập Web giám sát")
                    .setMessage(host).setView(fields)
                    .setNegativeButton("Hủy", (d, which) -> handler.cancel())
                    .setPositiveButton("Đăng nhập", (d, which) -> {
                        String name = user.getText().toString();
                        String pass = password.getText().toString();
                        basicAuth = "Basic " + Base64.encodeToString(
                                (name + ":" + pass).getBytes(StandardCharsets.UTF_8), Base64.NO_WRAP);
                        handler.proceed(name, pass);
                    }).setOnCancelListener(d -> handler.cancel()).create();
            authDialog.setOnDismissListener(d -> authDialog = null);
            authDialog.show();
        }
    }

    private void download(String url, String disposition, String mime) {
        if (!TunnelUrl.sameOrigin(base, url) || mime == null || !mime.toLowerCase(Locale.ROOT).startsWith("text/csv")) {
            toast("Không thể lưu tệp này trong app. Bạn có thể thử trên Chrome.");
            return;
        }
        if (pendingCsv != null) return;
        Matcher match = CSV_NAME.matcher(disposition == null ? "" : disposition);
        pendingCsv = url;
        Intent picker = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
                .setType("text/csv").putExtra(Intent.EXTRA_TITLE, match.find() ? match.group(1) : "robot.csv");
        try {
            startActivityForResult(picker, SAVE_CSV);
        } catch (android.content.ActivityNotFoundException error) {
            pendingCsv = null;
            toast("Điện thoại không có trình lưu tệp.");
        }
    }

    @Override protected void onSaveInstanceState(Bundle state) {
        super.onSaveInstanceState(state);
        if (pendingCsv != null) state.putString("pendingCsv", pendingCsv);
    }

    @Override protected void onActivityResult(int code, int result, Intent data) {
        super.onActivityResult(code, result, data);
        if (code != SAVE_CSV) return;
        String url = pendingCsv;
        pendingCsv = null;
        if (result != RESULT_OK || data == null || data.getData() == null || !TunnelUrl.sameOrigin(base, url)) return;
        Uri target = data.getData();
        String auth = basicAuth, cookie = CookieManager.getInstance().getCookie(url);
        new Thread(() -> {
            HttpURLConnection connection = null;
            try {
                connection = (HttpURLConnection) new URL(url).openConnection();
                connection.setConnectTimeout(12000);
                connection.setReadTimeout(12000);
                connection.setInstanceFollowRedirects(false);
                if (auth != null) connection.setRequestProperty("Authorization", auth);
                if (cookie != null) connection.setRequestProperty("Cookie", cookie);
                String type = connection.getContentType();
                if (connection.getResponseCode() != 200 || type == null ||
                        !type.toLowerCase(Locale.ROOT).startsWith("text/csv")) throw new java.io.IOException();
                try (InputStream in = connection.getInputStream(); OutputStream out = getContentResolver().openOutputStream(target)) {
                    if (out == null) throw new java.io.IOException();
                    byte[] bytes = new byte[8192];
                    for (int n; (n = in.read(bytes)) != -1; ) out.write(bytes, 0, n);
                }
                runOnUiThread(() -> toast("Đã lưu CSV."));
            } catch (Exception error) {
                runOnUiThread(() -> toast("Không lưu được CSV. Thử đăng nhập và tải lại."));
            } finally {
                if (connection != null) connection.disconnect();
            }
        }, "drobot-save-csv").start();
    }

    private void toast(String message) {
        Toast.makeText(this, message, Toast.LENGTH_LONG).show();
    }

    @Override public void onBackPressed() {
        android.webkit.WebBackForwardList history = web.copyBackForwardList();
        int previous = history.getCurrentIndex() - 1;
        if (previous >= 0 && TunnelUrl.sameOrigin(base, history.getItemAtIndex(previous).getUrl())) web.goBack();
        else super.onBackPressed();
    }

    @Override protected void onDestroy() {
        if (authDialog != null) authDialog.cancel();
        web.stopLoading();
        ((android.view.ViewGroup) web.getParent()).removeView(web);
        web.destroy();
        super.onDestroy();
    }
}
