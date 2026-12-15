package vn.drobot.mobile;

final class TunnelUrlTest {
    private static void check(boolean condition) {
        if (!condition) throw new AssertionError();
    }

    public static void main(String[] args) {
        String base = TunnelUrl.validate(" https://Robot-Fixture.trycloudflare.com ");
        check("https://robot-fixture.trycloudflare.com/".equals(base));
        for (String invalid : new String[] {
                "http://robot-fixture.trycloudflare.com", "https://trycloudflare.com",
                "https://api.trycloudflare.com", "https://robot-fixture.trycloudflare.com.evil.test",
                "https://robot-fixture.trycloudflare.com:8443", "https://user@robot-fixture.trycloudflare.com",
                "https://robot-fixture.trycloudflare.com/api/status", "https://robot-fixture.trycloudflare.com/?q=x",
                "javascript:alert(1)", "https://127.0.0.1"
        }) check(TunnelUrl.validate(invalid) == null);
        check(TunnelUrl.sameOrigin(base, base + "api/runs/run-1/sensors/csv"));
        check(!TunnelUrl.sameOrigin(base, "https://other-fixture.trycloudflare.com/"));
        check(!TunnelUrl.sameOrigin(base, "http://robot-fixture.trycloudflare.com/"));
        check(!TunnelUrl.sameOrigin(base, "https://robot-fixture.trycloudflare.com:444/"));
        check(!TunnelUrl.sameOrigin(base, "file:///etc/passwd"));
        check(!TunnelUrl.sameOrigin(base, null));
        System.out.println("Tunnel URL checks passed.");
    }
}
