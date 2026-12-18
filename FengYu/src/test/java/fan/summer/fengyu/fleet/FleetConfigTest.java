package fan.summer.fengyu.fleet;

import org.junit.jupiter.api.Test;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

/** Config resolution: baked values win, operator fallbacks apply, clamps hold. */
class FleetConfigTest {

    private static final byte[] BAKED_KEY = new byte[] {1, 2, 3, 4};

    @Test
    void bakedEndpointAndKeyWinOverOperatorOverrides() {
        FleetConfig config = FleetConfig.of("https://baked.example:8443", BAKED_KEY, "dev1", "mc1",
                "http://operator.example", "abcdef", "caf e".trim(),
                3600, 10, "terminal-1");
        assertEquals("https://baked.example:8443", config.endpointBase());
        assertTrue(config.enabled());
        assertEquals("dev1", config.deviceId());
        assertEquals("terminal-1", config.name());
    }

    @Test
    void operatorEndpointAndHexKeyUsedWhenNothingBaked() {
        FleetConfig config = FleetConfig.of("", null, "device-op", "",
                "http://10.0.0.5:8080/", "aabbccdd", "",
                3600, 10, null);
        assertEquals("http://10.0.0.5:8080", config.endpointBase());
        assertEquals(4, config.key().length);
        assertTrue(config.enabled());
        assertEquals("", config.tlsPinSha256());
    }

    @Test
    void inertWithoutEndpointOrKeyOrDevice() {
        assertFalse(FleetConfig.of("", null, "", "", "", "", "", 3600, 10, null).enabled());
        assertFalse(FleetConfig.of("https://x", new byte[0], "d", "", "", "", "", 3600, 10, null).enabled());
        assertFalse(FleetConfig.of("https://x", new byte[] {1}, "", "", "", "", "", 3600, 10, null).enabled());
        assertFalse(FleetConfig.of("", null, "d", "", "http://x", "bad-hex!!", "", 3600, 10, null).enabled());
        assertFalse(FleetConfig.of("", null, "d", "", "", "aabb", "", 3600, 10, null).enabled());
    }

    @Test
    void serverIntervalMayOnlyMoveWithinTheContractBand() {
        assertEquals(60, FleetConfig.clampInterval(1));
        assertEquals(86_400, FleetConfig.clampInterval(1_000_000));
        assertEquals(3600, FleetConfig.clampInterval(3600));
    }

    @Test
    void hexKeyDecodeFailuresStayInert() {
        assertFalse(FleetConfig.of("", null, "d", "", "http://x", "xyz", "", 3600, 10, null).enabled());
    }

    @Test
    void pinIsNormalizedLowercase() {
        FleetConfig config = FleetConfig.of("", BAKED_KEY, "d", "", "", "", "CAFEBABE", 3600, 10, null);
        assertEquals("cafebabe", config.tlsPinSha256());
    }
}
