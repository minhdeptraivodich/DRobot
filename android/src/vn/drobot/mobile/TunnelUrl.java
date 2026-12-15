package vn.drobot.mobile;

import java.net.URI;
import java.util.Locale;
import java.util.regex.Pattern;

final class TunnelUrl {
    private static final Pattern HOST = Pattern.compile("[a-z0-9]+(?:-[a-z0-9]+)*\\.trycloudflare\\.com");

    private TunnelUrl() {}

    static String validate(String input) {
        URI url = parse(input.trim());
        if (url == null || !https(url) || !HOST.matcher(host(url)).matches()
                || "api.trycloudflare.com".equals(host(url))
                || !(url.getRawPath().isEmpty() || "/".equals(url.getRawPath()))
                || url.getRawQuery() != null || url.getRawFragment() != null) return null;
        return "https://" + host(url) + "/";
    }

    static boolean sameOrigin(String base, String target) {
        URI origin = parse(base);
        URI url = parse(target);
        return origin != null && url != null && https(url) && host(origin).equals(host(url));
    }

    private static boolean https(URI url) {
        return "https".equalsIgnoreCase(url.getScheme()) && url.getHost() != null
                && url.getRawUserInfo() == null && (url.getPort() == -1 || url.getPort() == 443);
    }

    private static String host(URI url) {
        return url.getHost() == null ? "" : url.getHost().toLowerCase(Locale.ROOT);
    }

    private static URI parse(String value) {
        if (value == null) return null;
        try { return URI.create(value); }
        catch (IllegalArgumentException invalid) { return null; }
    }
}
