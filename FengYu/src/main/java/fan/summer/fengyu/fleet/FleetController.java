package fan.summer.fengyu.fleet;

import org.springframework.web.bind.annotation.PostMapping;
import org.springframework.web.bind.annotation.RequestMapping;
import org.springframework.web.bind.annotation.RestController;

import java.util.Map;

/**
 * Local trigger for a fleet check — the backend half of the desktop's future
 * "立即连接云端" (connect to the cloud now) button. Protected by the launch-token
 * {@code TokenAuthFilter} like every other {@code /api/**} path (no exemption added);
 * never accepts a remote trigger.
 */
@RestController
@RequestMapping("/api/fleet")
public class FleetController {

    private final FleetAgent agent;

    public FleetController(FleetAgent agent) {
        this.agent = agent;
    }

    /** Wakes the agent for an immediate check-in cycle; {@code false} when inert. */
    @PostMapping("/check-now")
    public Map<String, Object> checkNow() {
        return Map.of("triggered", agent.checkNow());
    }
}
