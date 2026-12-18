package fan.summer.fengyu.fleet;

import com.fasterxml.jackson.databind.DeserializationFeature;
import com.fasterxml.jackson.databind.json.JsonMapper;

/**
 * Shared JSON mapper factory for the fleet agent: tolerant on read (the server may add
 * fields), deterministic on write (ordered maps so payload snapshots stay diffable).
 */
final class FleetJson {

    private FleetJson() {}

    static JsonMapper mapper() {
        return JsonMapper.builder()
                .configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false)
                .build();
    }
}
