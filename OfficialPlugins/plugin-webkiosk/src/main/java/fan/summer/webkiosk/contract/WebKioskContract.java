package fan.summer.webkiosk.contract;

import fan.summer.fengyu.sdk.RpcContext;
import fan.summer.fengyu.sdk.contract.FengYuContract;
import fan.summer.fengyu.sdk.contract.FengYuField;
import fan.summer.fengyu.sdk.contract.FengYuRpc;
import fan.summer.fengyu.sdk.contract.FengYuSensitive;

import java.util.List;

/**
 * Code-first RPC contract for the Web Kiosk plugin. The DevKit annotation processor extracts
 * this interface at compile time; the CLI Manifest Compiler merges it with
 * {@code manifest.base.json} into the final {@code manifest.json}.
 *
 * <p>The kiosk opens one web page in a locked fullscreen browser window that keeps its own
 * login profile. A memory guard reloads the page before a leaking dashboard exhausts the tab
 * heap, and a watchdog relaunches the window whenever the browser process goes away.
 */
@FengYuContract
public interface WebKioskContract {

    @FengYuRpc(name = "start",
            description = "Open the saved URL in the locked fullscreen kiosk window (persistent login profile, memory guard, relaunch watchdog). Saves a provided url first.",
            timeoutSeconds = 60)
    StatusOutput start(StartInput input, RpcContext context);

    @FengYuRpc(name = "stop",
            description = "Close the kiosk window and stop the guard. The login profile is kept for the next start.")
    StatusOutput stop(StopInput input, RpcContext context);

    @FengYuRpc(name = "status",
            description = "Report the kiosk state: running flag, page URL/title, heap and DOM usage against the thresholds, reload counter, login state and last error.")
    StatusOutput status(StatusInput input, RpcContext context);

    @FengYuRpc(name = "reload",
            description = "Reload the kiosk page now (same effect as the automatic guard reload). No-op when the kiosk is not running.")
    ReloadOutput reload(ReloadInput input, RpcContext context);

    @FengYuRpc(name = "getSettings",
            description = "Return the saved kiosk settings. The auto-login password is never returned; hasPassword reports whether one is stored.")
    KioskConfig getSettings(GetSettingsInput input, RpcContext context);

    @FengYuRpc(name = "saveSettings",
            description = "Validate and persist the kiosk settings. Null/blank fields keep their current value; thresholds apply to a running kiosk immediately, other fields on its next launch.")
    KioskConfig saveSettings(SaveSettingsInput input, RpcContext context);

    @FengYuRpc(name = "detectBrowsers",
            description = "List the Chromium-based browsers found on this machine (Edge, Chrome, Chromium and common domestic builds), most preferred first.")
    DetectOutput detectBrowsers(DetectInput input, RpcContext context);

    // ---- inputs -------------------------------------------------------------

    record StartInput(
            @FengYuField(description = "Page to open. When given it replaces the saved URL before launching.")
            String url
    ) {}

    record StopInput() {}

    record StatusInput() {}

    record ReloadInput(
            @FengYuField(description = "Free-text reason recorded with the reload (shown in the status and the log).")
            String reason
    ) {}

    record GetSettingsInput() {}

    record DetectInput() {}

    record SaveSettingsInput(
            @FengYuField(description = "Absolute http(s) URL of the dashboard.")
            String url,

            @FengYuField(description = "Executable of the browser to use. Empty = the first browser found by detectBrowsers. Omit the field to keep the stored path; a blank value clears it back to auto-detect.")
            String browserPath,

            @FengYuField(description = "Reload the page once the JavaScript heap reaches this many MB (the leaking-dashboard guard).",
                    minimum = 128, maximum = 8192)
            Integer heapLimitMb,

            @FengYuField(description = "Reload the page once the DOM holds this many nodes.", minimum = 10000, maximum = 5000000)
            Integer nodeLimit,

            @FengYuField(description = "Reload the page at least this often, in minutes. 0 disables the age-based reload.",
                    minimum = 0, maximum = 10080)
            Integer maxSessionMinutes,

            @FengYuField(description = "Seconds between memory samples.", minimum = 5, maximum = 600)
            Integer checkIntervalSeconds,

            @FengYuField(description = "Minimum seconds between two guard reloads, so a page that legitimately sits near the threshold cannot trigger a reload storm.",
                    minimum = 10, maximum = 3600)
            Integer minReloadIntervalSeconds,

            @FengYuField(description = "Relaunch the window automatically when the browser process exits or crashes (keeps the display fullscreen unattended).")
            Boolean autoRelaunch,

            @FengYuField(description = "Fill the login form automatically whenever the kiosk lands on the login page after a reload or relaunch.")
            Boolean autoLoginEnabled,

            @FengYuField(description = "Login user name.")
            String loginUsername,

            @FengYuSensitive
            @FengYuField(description = "Login password. Scrubbed from all logs and responses; blank keeps the stored one.")
            String loginPassword,

            @FengYuField(description = "Forget the stored login password.")
            Boolean clearPassword,

            @FengYuField(description = "CSS selector of the user-name field. Empty = auto-detect.")
            String userSelector,

            @FengYuField(description = "CSS selector of the password field. Empty = auto-detect.")
            String passwordSelector,

            @FengYuField(description = "CSS selector of the submit button. Empty = first submit button, or Enter when the page has none.")
            String submitSelector,

            @FengYuField(description = "Regular expression matched against the page URL to recognise the login page.")
            String loginUrlPattern,

            @FengYuField(description = "Extra browser command-line arguments, one per line or separated by spaces.")
            String extraArgs
    ) {}

    // ---- outputs ------------------------------------------------------------

    record LoginConfig(
            @FengYuField(description = "true when the login form is filled automatically.")
            boolean enabled,

            @FengYuField(description = "Login user name.", nullable = true)
            String username,

            @FengYuField(description = "true when a login password is stored (the password itself is never returned).")
            boolean hasPassword,

            @FengYuField(description = "CSS selector of the user-name field (empty = auto-detect).", nullable = true)
            String userSelector,

            @FengYuField(description = "CSS selector of the password field (empty = auto-detect).", nullable = true)
            String passwordSelector,

            @FengYuField(description = "CSS selector of the submit button (empty = auto-detect).", nullable = true)
            String submitSelector,

            @FengYuField(description = "Regular expression matched against the page URL to recognise the login page.", required = true)
            String loginUrlPattern
    ) {}

    record KioskConfig(
            @FengYuField(description = "Absolute http(s) URL of the dashboard.", required = true)
            String url,

            @FengYuField(description = "Executable of the browser to use (empty = auto-detect).", nullable = true)
            String browserPath,

            @FengYuField(description = "JavaScript-heap reload threshold in MB.", required = true)
            int heapLimitMb,

            @FengYuField(description = "DOM-node reload threshold.", required = true)
            int nodeLimit,

            @FengYuField(description = "Age-based reload interval in minutes (0 = off).", required = true)
            int maxSessionMinutes,

            @FengYuField(description = "Seconds between memory samples.", required = true)
            int checkIntervalSeconds,

            @FengYuField(description = "Minimum seconds between two guard reloads.", required = true)
            int minReloadIntervalSeconds,

            @FengYuField(description = "Relaunch the window when the browser process exits.")
            boolean autoRelaunch,

            @FengYuField(description = "Automatic login form settings.")
            LoginConfig autoLogin,

            @FengYuField(description = "Extra browser command-line arguments.", nullable = true)
            String extraArgs
    ) {}

    record StatusOutput(
            @FengYuField(description = "true when the request itself succeeded.")
            boolean success,

            @FengYuField(description = "Short localized result summary.", required = true)
            String summary,

            @FengYuField(description = "true while the kiosk window is open and guarded.")
            boolean running,

            @FengYuField(description = "running | stopped | error")
            String state,

            @FengYuField(description = "Page currently shown in the kiosk.", nullable = true)
            String url,

            @FengYuField(description = "Title of the page currently shown.", nullable = true)
            String title,

            @FengYuField(description = "Browser executable in use.", nullable = true)
            String browserPath,

            @FengYuField(description = "JavaScript heap currently used by the page, in MB.")
            int heapUsedMb,

            @FengYuField(description = "JavaScript heap size limit of the browser (the tab ceiling), in MB; 0 while unknown.")
            int heapSizeLimitMb,

            @FengYuField(description = "DOM nodes currently held by the page.")
            int nodes,

            @FengYuField(description = "Seconds since the kiosk window was last launched.")
            long uptimeSeconds,

            @FengYuField(description = "Reloads performed since the worker started (automatic + manual).")
            long reloadCount,

            @FengYuField(description = "Reason of the most recent reload.", nullable = true)
            String lastReloadReason,

            @FengYuField(description = "ISO-8601 time of the most recent reload.", nullable = true)
            String lastReloadAt,

            @FengYuField(description = "logged-in | login-page | unknown — derived from the page URL and the login URL pattern.")
            String loggedIn,

            @FengYuField(description = "Most recent launch/guard error.", nullable = true)
            String lastError,

            @FengYuField(description = "Settings currently in effect.")
            KioskConfig config
    ) {}

    record ReloadOutput(
            @FengYuField(description = "true when the reload was issued.")
            boolean success,

            @FengYuField(description = "Short localized result summary.", required = true)
            String summary,

            @FengYuField(description = "Total reloads after this one.")
            long reloadCount
    ) {}

    record BrowserInfo(
            @FengYuField(description = "Display name (Edge, Google Chrome, Chromium, …).", required = true)
            String name,

            @FengYuField(description = "Absolute path of the executable.", required = true)
            String path
    ) {}

    record DetectOutput(
            @FengYuField(description = "true when the scan succeeded.")
            boolean success,

            @FengYuField(description = "Short localized result summary.", required = true)
            String summary,

            @FengYuField(description = "Browsers found, most preferred first.", required = true)
            List<BrowserInfo> browsers
    ) {}
}
