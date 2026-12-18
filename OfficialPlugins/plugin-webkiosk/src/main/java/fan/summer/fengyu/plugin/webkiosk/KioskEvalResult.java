package fan.summer.fengyu.plugin.webkiosk;

import com.google.gson.JsonElement;

/**
 * The outcome of one {@code kiosk_eval} round trip. {@code value} is the raw JSON answer element
 * (null when the script returned {@code undefined}/null or the answer carried no value); the
 * page script text is never part of this object, so it cannot leak through a log or a summary.
 *
 * @param success true when the script ran in the page
 * @param value   the script's JSON-serialisable result, or null
 * @param summary short shell-side note (sanitised; never the script text)
 */
record KioskEvalResult(boolean success, JsonElement value, String summary) {}
