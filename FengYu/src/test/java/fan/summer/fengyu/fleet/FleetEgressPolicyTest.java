package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;

import java.io.IOException;

import static org.junit.jupiter.api.Assertions.assertDoesNotThrow;
import static org.junit.jupiter.api.Assertions.assertThrows;

/**
 * The deliberate UrlPolicy carve-out: fleet traffic is pinned to EXACTLY the configured
 * endpoint origin (scheme + host + port) and nothing else.
 */
class FleetEgressPolicyTest {

    @Test
    void sameOriginRequestsPassIncludingPlainHttp() {
        assertDoesNotThrow(() ->
                FleetEgressPolicy.requireSameOrigin("http://10.0.0.5:8080", "http://10.0.0.5:8080/v1/checkin"));
        assertDoesNotThrow(() ->
                FleetEgressPolicy.requireSameOrigin("https://fleet.example", "https://fleet.example/v1/logs"));
    }

    @Test
    void crossOriginRedirectTargetsAreRefused() {
        assertThrows(IOException.class, () ->
                FleetEgressPolicy.requireSameOrigin("https://fleet.example", "https://evil.example/v1/checkin"));
        assertThrows(IOException.class, () ->
                FleetEgressPolicy.requireSameOrigin("http://10.0.0.5:8080", "http://10.0.0.5:9090/v1/checkin"));
        assertThrows(IOException.class, () ->
                FleetEgressPolicy.requireSameOrigin("http://10.0.0.5:8080", "https://10.0.0.5:8080/v1/checkin"));
    }

    @Test
    void nonHttpSchemesAreRefused() {
        assertThrows(IOException.class, () ->
                FleetEgressPolicy.requireSameOrigin("https://fleet.example", "file:///etc/passwd"));
        assertThrows(IOException.class, () ->
                FleetEgressPolicy.requireSameOrigin("ftp://fleet.example", "ftp://fleet.example/x"));
    }

    @Test
    void defaultPortsAreEquivalent() {
        assertDoesNotThrow(() ->
                FleetEgressPolicy.requireSameOrigin("https://fleet.example", "https://fleet.example:443/v1/logs"));
    }

    @Test
    void malformedUrlsAreRefused() {
        assertThrows(IOException.class, () ->
                FleetEgressPolicy.requireSameOrigin("not a url", "http://x.example/v1/checkin"));
    }
}
