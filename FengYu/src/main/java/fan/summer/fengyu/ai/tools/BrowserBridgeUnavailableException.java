package fan.summer.fengyu.ai.tools;

/** Thrown when the Electron browser bridge is unreachable, returns non-200, or times out. */
public class BrowserBridgeUnavailableException extends RuntimeException {
    public BrowserBridgeUnavailableException(String message) { super(message); }
    public BrowserBridgeUnavailableException(String message, Throwable cause) { super(message, cause); }
}
