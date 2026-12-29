// Terminal API tests (§2 of docs/fleet-protocol.md): MAC authentication, the
// check-in flow (register → sighting → overdue → maintenance session lifecycle),
// the command queue (at-least-once delivery, 24 h expiry, kiosk gating), log
// upload caps/filters, defaults/policy revisions and fleet.json corruption
// handling. All servers bind ephemeral loopback ports via httptest.
package main

import (
	"bytes"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fleetHarness wires a GrantServer with a fleet state behind one httptest server,
// with an injectable fake clock and a fast PBKDF2 work factor.
type fleetHarness struct {
	t      *testing.T
	ts     *httptest.Server
	fleet  *FleetState
	now    time.Time
	admins map[string]string // username -> password (created via loginAs)
}

func newFleetHarness(t *testing.T) *fleetHarness {
	t.Helper()
	key, err := hex.DecodeString(testKeyHex)
	if err != nil {
		t.Fatalf("bad test key: %v", err)
	}
	dir := t.TempDir()
	fleet, err := openFleetState(fleetOptions{
		DataDir:    dir,
		MacKey:     key,
		LedgerPath: filepath.Join(dir, "grants.jsonl"),
		BansPath:   filepath.Join(dir, "bans.jsonl"),
	})
	if err != nil {
		t.Fatalf("open fleet state: %v", err)
	}
	t.Cleanup(func() { _ = fleet.Close() })
	h := &fleetHarness{t: t, fleet: fleet, now: time.Unix(1_734_000_000, 0), admins: map[string]string{}}
	fleet.now = func() time.Time { return h.now }
	fleet.hashIterations = 1000 // keep login tests fast; production uses 600k
	srv := &GrantServer{macKey: key, grant: time.Hour, limiter: newRateLimiter(30, 30),
		bans:       &banSet{path: filepath.Join(dir, "bans.jsonl")},
		ledgerPath: filepath.Join(dir, "grants.jsonl"),
		fleet:      fleet}
	h.ts = httptest.NewServer(srv.routes("/v1/grant"))
	t.Cleanup(h.ts.Close)
	return h
}

// advance moves the fake clock forward.
func (h *fleetHarness) advance(d time.Duration) { h.now = h.now.Add(d) }

// fleetSign computes the §2.1 MAC headers for a request.
func fleetSign(key []byte, deviceID string, body []byte, tsMillis int64, nonce string) http.Header {
	sum := sha256.Sum256(body)
	message := nonce + ":" + strconvI64(tsMillis) + ":" + deviceID + ":" + hex.EncodeToString(sum[:])
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(message))
	header := http.Header{}
	header.Set("X-Fleet-Device", deviceID)
	header.Set("X-Fleet-Ts", strconvI64(tsMillis))
	header.Set("X-Fleet-Nonce", nonce)
	header.Set("X-Fleet-Mac", hex.EncodeToString(mac.Sum(nil)))
	return header
}

func strconvI64(v int64) string { return fmt.Sprintf("%d", v) }

// signedPost POSTs a JSON body with valid §2.1 authentication.
func (h *fleetHarness) signedPost(t *testing.T, path, deviceID string, body any) *http.Response {
	t.Helper()
	raw, err := json.Marshal(body)
	if err != nil {
		t.Fatalf("marshal body: %v", err)
	}
	return h.signedRaw(t, "POST", path, deviceID, raw, nil)
}

// signedRaw posts raw bytes with full control over the auth headers.
func (h *fleetHarness) signedRaw(t *testing.T, method, path, deviceID string, body []byte, mutate func(*http.Request)) *http.Response {
	t.Helper()
	key, _ := hex.DecodeString(testKeyHex)
	nonce := randomHex(16)
	req, err := http.NewRequest(method, h.ts.URL+path, bytes.NewReader(body))
	if err != nil {
		t.Fatalf("new request: %v", err)
	}
	for k, v := range fleetSign(key, deviceID, body, h.now.UnixMilli(), nonce) {
		req.Header[k] = v
	}
	if mutate != nil {
		mutate(req)
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, path, err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

// checkinBody builds a minimal valid §2.2 check-in request.
func checkinBody(deviceID string) map[string]any {
	return map[string]any{
		"protocol":    1,
		"deviceId":    deviceID,
		"machineCode": strings.Repeat("9", 64),
		"terminal": map[string]any{
			"name": "front-desk-1", "group": "lobby", "tags": []string{"ops"},
			"os": "UOS 22", "arch": "x86_64", "installType": "user-dir", "appVersion": "4.0.8",
		},
		"status": map[string]any{
			"app": map[string]any{"state": "running", "backendHealth": "ok", "backendHealthMs": 168, "uptimeSeconds": 93120, "errors24h": 0},
			"plugins": []map[string]any{
				{"id": "fan.summer.excel", "name": "Excel", "version": "4.0.8", "enabled": true, "state": "ok"},
			},
			"kiosk": nil,
		},
		"applied":   map[string]any{"defaultsRevision": 1, "policyRevision": 1},
		"clientSeq": 1,
	}
}

// doCheckin performs an authenticated check-in and decodes the §2.2 response.
func (h *fleetHarness) doCheckin(t *testing.T, deviceID string, body map[string]any) checkinResponse {
	t.Helper()
	resp := h.signedPost(t, "/v1/checkin", deviceID, body)
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("checkin status = %d, want 200 (body %s)", resp.StatusCode, raw)
	}
	var out checkinResponse
	if err := json.NewDecoder(resp.Body).Decode(&out); err != nil {
		t.Fatalf("checkin response is not JSON: %v", err)
	}
	return out
}

// loginAs logs in and returns the session cookie value.
func (h *fleetHarness) loginAs(t *testing.T, username, password string) string {
	t.Helper()
	return h.doLogin(t, username, password)
}

func (h *fleetHarness) doLogin(t *testing.T, username, password string) string {
	t.Helper()
	// Login is a mutating call (§3): the harness sends Origin like the browser does.
	resp := h.adminRequest(t, "POST", "/api/admin/login", map[string]any{"username": username, "password": password}, "", true)
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("login status = %d, want 200 (body %s)", resp.StatusCode, raw)
	}
	for _, cookie := range resp.Cookies() {
		if cookie.Name == adminCookieName && cookie.Value != "" {
			return cookie.Value
		}
	}
	t.Fatal("login response carried no session cookie")
	return ""
}

// adminRequest performs an admin API call with an optional session cookie and an
// Origin header (send=true mirrors the browser console which always sets it).
func (h *fleetHarness) adminRequest(t *testing.T, method, path string, body any, cookie string, origin bool) *http.Response {
	t.Helper()
	var reader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			t.Fatalf("marshal admin body: %v", err)
		}
		reader = bytes.NewReader(raw)
	} else if method == http.MethodPost || method == http.MethodPut || method == http.MethodPatch || method == http.MethodDelete {
		reader = bytes.NewReader(nil)
	}
	req, err := http.NewRequest(method, h.ts.URL+path, reader)
	if err != nil {
		t.Fatalf("new admin request: %v", err)
	}
	if cookie != "" {
		req.AddCookie(&http.Cookie{Name: adminCookieName, Value: cookie})
	}
	if origin {
		req.Header.Set("Origin", h.ts.URL)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatalf("%s %s failed: %v", method, path, err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

// adminJSON performs an admin call and decodes the JSON response.
func (h *fleetHarness) adminJSON(t *testing.T, method, path string, body any, cookie string) map[string]any {
	t.Helper()
	resp := h.adminRequest(t, method, path, body, cookie, true)
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatalf("read admin response: %v", err)
	}
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("%s %s status = %d, want 200 (body %s)", method, path, resp.StatusCode, raw)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("admin response is not JSON: %v (%s)", err, raw)
	}
	return out
}

// setupAdmin bootstraps the one-time admin, logs in, and changes its password so
// the rest of the admin API is unlocked. Returns the session cookie.
func (h *fleetHarness) setupAdmin(t *testing.T) string {
	t.Helper()
	bootstrapPassword, created := h.bootstrap(t)
	if !created {
		t.Fatal("expected bootstrap admin creation")
	}
	cookie := h.doLogin(t, bootstrapAdminName, bootstrapPassword)
	h.adminJSON(t, "POST", "/api/admin/password", map[string]any{
		"currentPassword": bootstrapPassword, "newPassword": "changed-password-9",
	}, cookie)
	h.admins[bootstrapAdminName] = "changed-password-9"
	return cookie
}

// bootstrap runs ensureBootstrapAdmin and returns the printed one-time password.
func (h *fleetHarness) bootstrap(t *testing.T) (string, bool) {
	t.Helper()
	var buf bytes.Buffer
	err := h.fleet.ensureBootstrapAdmin(&buf)
	if err != nil {
		t.Fatalf("bootstrap admin: %v", err)
	}
	out := buf.String()
	if out == "" {
		return "", false
	}
	marker := "one-time password: "
	idx := strings.Index(out, marker)
	if idx < 0 {
		t.Fatalf("bootstrap output did not include the password: %q", out)
	}
	rest := out[idx+len(marker):]
	if nl := strings.IndexAny(rest, "\r\n"); nl >= 0 {
		rest = rest[:nl]
	}
	return strings.TrimSpace(rest), true
}

// ---- MAC authentication (§2.1) ----

func TestFleetMACAuth(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("a", 64)
	validBody := checkinBody(device)

	t.Run("valid signature is accepted", func(t *testing.T) {
		resp := h.doCheckin(t, device, validBody)
		if resp.Protocol != 1 {
			t.Fatalf("protocol = %d, want 1", resp.Protocol)
		}
	})

	t.Run("rejections are 401 without detail", func(t *testing.T) {
		key, _ := hex.DecodeString(testKeyHex)
		body, _ := json.Marshal(validBody)
		nonce := randomHex(16)
		tsMillis := h.now.UnixMilli()

		cases := []struct {
			name   string
			mutate func(*http.Request)
		}{
			{"bad mac", func(r *http.Request) { r.Header.Set("X-Fleet-Mac", strings.Repeat("0", 64)) }},
			{"stale ts", func(r *http.Request) { r.Header.Set("X-Fleet-Ts", strconvI64(tsMillis-301_000)) }},
			{"future ts", func(r *http.Request) { r.Header.Set("X-Fleet-Ts", strconvI64(tsMillis+301_000)) }},
			{"malformed ts", func(r *http.Request) { r.Header.Set("X-Fleet-Ts", "not-a-number") }},
			{"short nonce", func(r *http.Request) { r.Header.Set("X-Fleet-Nonce", "abcd") }},
			{"missing mac header", func(r *http.Request) { r.Header.Del("X-Fleet-Mac") }},
			{"missing device header", func(r *http.Request) { r.Header.Del("X-Fleet-Device") }},
			{"unknown device id", func(r *http.Request) { r.Header.Set("X-Fleet-Device", "short") }},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				resp := h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
					for k, v := range fleetSign(key, device, body, tsMillis, nonce) {
						r.Header[k] = v
					}
					tc.mutate(r)
				})
				if resp.StatusCode != http.StatusUnauthorized {
					t.Fatalf("status = %d, want 401", resp.StatusCode)
				}
				raw, _ := io.ReadAll(resp.Body)
				if len(raw) != 0 {
					t.Fatalf("401 must carry no detail, got %q", raw)
				}
			})
		}

		t.Run("wrong key", func(t *testing.T) {
			other := fleetSign([]byte("another-key-32-bytes-long-aaaaaaaaaa"), device, body, tsMillis, nonce)
			resp := h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
				for k, v := range other {
					r.Header[k] = v
				}
			})
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("wrong-key status = %d, want 401", resp.StatusCode)
			}
		})

		t.Run("mac signed for a different device", func(t *testing.T) {
			other := fleetSign(key, strings.Repeat("b", 64), body, tsMillis, nonce)
			resp := h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
				// auth headers name device a… but the MAC was computed for device b…
				for k, v := range other {
					r.Header[k] = v
				}
				r.Header.Set("X-Fleet-Device", device)
			})
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("cross-device mac status = %d, want 401", resp.StatusCode)
			}
		})

		t.Run("mac over a different body", func(t *testing.T) {
			other := fleetSign(key, device, []byte(`{"protocol":1}`), tsMillis, nonce)
			resp := h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
				for k, v := range other {
					r.Header[k] = v
				}
			})
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("cross-body mac status = %d, want 401", resp.StatusCode)
			}
		})

		t.Run("replayed nonce is rejected once, then allowed after the window", func(t *testing.T) {
			nonce := randomHex(16)
			first := fleetSign(key, device, body, tsMillis, nonce)
			resp := h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
				for k, v := range first {
					r.Header[k] = v
				}
			})
			if resp.StatusCode != http.StatusOK {
				t.Fatalf("first use of nonce status = %d, want 200", resp.StatusCode)
			}
			resp = h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
				for k, v := range first {
					r.Header[k] = v
				}
			})
			if resp.StatusCode != http.StatusUnauthorized {
				t.Fatalf("replayed nonce status = %d, want 401", resp.StatusCode)
			}
			// After the 10-minute replay window the nonce is forgotten: the same
			// nonce with a freshly signed (in-window) timestamp works again.
			h.advance(11 * time.Minute)
			fresh := fleetSign(key, device, body, h.now.UnixMilli(), nonce)
			resp = h.signedRaw(t, "POST", "/v1/checkin", device, body, func(r *http.Request) {
				for k, v := range fresh {
					r.Header[k] = v
				}
			})
			if resp.StatusCode == http.StatusUnauthorized {
				t.Fatal("nonce older than the replay window should be acceptable again")
			}
		})
	})
}

// ---- check-in flow: register → sighting → overdue ----

func TestCheckinRegistersTerminalAndGrantRecordsSighting(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("c", 64)

	resp := h.doCheckin(t, device, checkinBody(device))
	if resp.CheckIntervalSeconds != 3600 || resp.OverdueGraceSeconds != 1800 {
		t.Fatalf("policy defaults wrong: interval=%d grace=%d", resp.CheckIntervalSeconds, resp.OverdueGraceSeconds)
	}
	if resp.DefaultsRevision != 1 || resp.PolicyRevision != 1 {
		t.Fatalf("revisions = %d/%d, want 1/1", resp.DefaultsRevision, resp.PolicyRevision)
	}
	if resp.Session != nil || len(resp.Commands) != 0 {
		t.Fatalf("fresh terminal must have no session/commands: %+v", resp)
	}

	// The terminal is visible in the admin list with its attributes.
	cookie := h.setupAdmin(t)
	items := h.adminJSON(t, "GET", "/api/admin/terminals", nil, cookie)["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("terminals = %d, want 1", len(items))
	}
	terminal := items[0].(map[string]any)
	if terminal["deviceId"] != device || terminal["appVersion"] != "4.0.8" || terminal["group"] != "lobby" {
		t.Fatalf("terminal projection wrong: %+v", terminal)
	}
	if terminal["kioskActivated"] != false || terminal["overdue"] != false {
		t.Fatalf("kiosk/overdue flags wrong: %+v", terminal)
	}

	// processCheckin must store the status block verbatim, so the detail view (and the
	// console's 后端健康/运行时长 gauges) see exactly the reported backend health and
	// uptime — not derived or dropped fields.
	stored := h.adminJSON(t, "GET", "/api/admin/terminals/"+device, nil, cookie)["status"].(map[string]any)
	app := stored["app"].(map[string]any)
	if app["state"] != "running" || app["backendHealth"] != "ok" || app["backendHealthMs"] != float64(168) {
		t.Fatalf("status.app health fields not stored verbatim: %+v", app)
	}
	if app["uptimeSeconds"] != float64(93120) {
		t.Fatalf("status.app.uptimeSeconds not stored: %+v", app)
	}

	// A grant contact (clientId = deviceId) advances lastSeenAt without inventing status.
	h.advance(2 * time.Hour)
	before := int64(h.adminJSON(t, "GET", "/api/admin/terminals/"+device, nil, cookie)["lastSeenAt"].(float64))
	grantBody := fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":%q}`, goldenNonce, device, strings.Repeat("9", 64))
	grantResp, err := http.Post(h.ts.URL+"/v1/grant", "application/json", strings.NewReader(grantBody))
	if err != nil {
		t.Fatalf("grant post: %v", err)
	}
	grantResp.Body.Close()
	if grantResp.StatusCode != http.StatusOK {
		t.Fatalf("grant status = %d, want 200", grantResp.StatusCode)
	}
	detail := h.adminJSON(t, "GET", "/api/admin/terminals/"+device, nil, cookie)
	after := int64(detail["lastSeenAt"].(float64))
	if after <= before {
		t.Fatalf("sighting must advance lastSeenAt: before=%d after=%d", before, after)
	}
	if after != h.now.UnixMilli() {
		t.Fatalf("sighting ts = %d, want the fleet clock %d", after, h.now.UnixMilli())
	}

	// A grant contact for a brand-new device creates a minimal sighting-only
	// terminal: identity + lastSeen, no invented status.
	sightingOnly := strings.Repeat("f", 64)
	grantBody2 := fmt.Sprintf(`{"nonce":%q,"clientId":%q}`, strings.Repeat("2", 64), sightingOnly)
	grantResp2, err := http.Post(h.ts.URL+"/v1/grant", "application/json", strings.NewReader(grantBody2))
	if err != nil {
		t.Fatalf("grant post: %v", err)
	}
	grantResp2.Body.Close()
	bare := h.adminJSON(t, "GET", "/api/admin/terminals/"+sightingOnly, nil, cookie)
	if bare["appState"] != "" || bare["appVersion"] != "" {
		t.Fatalf("sighting-only terminal must carry no status, got %+v", bare)
	}
	if int64(bare["lastSeenAt"].(float64)) != h.now.UnixMilli() {
		t.Fatalf("sighting-only terminal lastSeenAt = %v", bare["lastSeenAt"])
	}
}

func TestOverdueComputation(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("d", 64)
	h.doCheckin(t, device, checkinBody(device))
	cookie := h.setupAdmin(t)

	h.advance(time.Duration(defaultCheckIntervalSeconds)*time.Second + time.Duration(overdueGraceSeconds)*time.Second - time.Minute)
	list := h.adminJSON(t, "GET", "/api/admin/terminals", nil, cookie)
	if list["items"].([]any)[0].(map[string]any)["overdue"] != false {
		t.Fatal("terminal within interval+grace must not be overdue")
	}
	h.advance(2 * time.Minute)
	list = h.adminJSON(t, "GET", "/api/admin/terminals", nil, cookie)
	if list["items"].([]any)[0].(map[string]any)["overdue"] != true {
		t.Fatal("terminal past interval+grace must be overdue")
	}
}

// ---- maintenance sessions ----

func TestSessionLifecycle(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("e", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device)) // register the terminal first

	// Admin requests a session: state "requested".
	started := h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/session", nil, cookie)
	session := started["session"].(map[string]any)
	if session["state"] != sessionStateRequested {
		t.Fatalf("session state = %v, want requested", session["state"])
	}

	// A second session while one is open → 409.
	if resp := h.adminRequest(t, "POST", "/api/admin/terminals/"+device+"/session", nil, cookie, true); resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate session status = %d, want 409", resp.StatusCode)
	}

	// The terminal's next check activates it and carries the session block.
	resp := h.doCheckin(t, device, checkinBody(device))
	if resp.Session == nil || resp.Session.PollSeconds != defaultSessionPollSeconds {
		t.Fatalf("check-in must carry the session with pollSeconds=%d, got %+v", defaultSessionPollSeconds, resp.Session)
	}
	// session.ack is queued so the ack stream carries the activation.
	foundAck := false
	for _, cmd := range resp.Commands {
		if cmd.Type == "session.ack" {
			foundAck = true
		}
	}
	if !foundAck {
		t.Fatal("session activation must queue a session.ack command")
	}

	// Session ends when endsAt passes.
	h.advance(time.Duration(defaultSessionMinutes)*time.Minute + time.Minute)
	resp = h.doCheckin(t, device, checkinBody(device))
	if resp.Session != nil {
		t.Fatalf("session must be ended after endsAt, got %+v", resp.Session)
	}

	// Admin stop: request, activate, then DELETE.
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/session", nil, cookie)
	h.doCheckin(t, device, checkinBody(device))
	if resp := h.adminRequest(t, "DELETE", "/api/admin/terminals/"+device+"/session", nil, cookie, true); resp.StatusCode != http.StatusOK {
		t.Fatalf("session delete status = %d, want 200", resp.StatusCode)
	}
	resp = h.doCheckin(t, device, checkinBody(device))
	if resp.Session != nil {
		t.Fatalf("deleted session must disappear, got %+v", resp.Session)
	}

	// Unknown terminal → 404.
	if resp := h.adminRequest(t, "POST", "/api/admin/terminals/does-not-exist/session", nil, cookie, true); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown terminal session status = %d, want 404", resp.StatusCode)
	}
}

// ---- command queue ----

func TestCommandQueueDeliveryAndAck(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("f", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device)) // register first

	queued := h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "app.restart", "params": map[string]any{}}, cookie)
	command := queued["command"].(map[string]any)
	commandID := command["id"].(string)
	if command["state"] != commandStateQueued || command["issuedBy"] != "admin" {
		t.Fatalf("queued command wrong: %+v", command)
	}

	// Delivered on the next check, and redelivered until acked (at-least-once).
	resp := h.doCheckin(t, device, checkinBody(device))
	if len(resp.Commands) != 1 || resp.Commands[0].ID != commandID {
		t.Fatalf("command not delivered: %+v", resp.Commands)
	}
	resp = h.doCheckin(t, device, checkinBody(device))
	if len(resp.Commands) != 1 {
		t.Fatalf("unacked command must be redelivered, got %+v", resp.Commands)
	}

	// Ack it: gone from responses, recorded in history with the ack result.
	body := checkinBody(device)
	body["acks"] = []map[string]any{{
		"commandId": commandID, "ok": true, "result": map[string]any{"restarted": true},
		"finishedAt": h.now.UnixMilli(),
	}}
	resp = h.doCheckin(t, device, body)
	if len(resp.Commands) != 0 {
		t.Fatalf("acked command must stop being delivered, got %+v", resp.Commands)
	}
	history := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)
	cmds := history["items"].([]any)
	if len(cmds) != 1 {
		t.Fatalf("command history = %d, want 1", len(cmds))
	}
	stored := cmds[0].(map[string]any)
	if stored["state"] != commandStateExecuted {
		t.Fatalf("acked command state = %v, want acked", stored["state"])
	}
	ack := stored["ack"].(map[string]any)
	if ack["ok"] != true {
		t.Fatalf("ack not stored: %+v", stored)
	}
}

func TestCommandExpiryAfter24h(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("10", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device))

	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "app.restart", "params": map[string]any{}}, cookie)
	h.advance(24*time.Hour + time.Minute)
	// The operator session is idle-expired after 24 h (12 h idle window) — log in again.
	cookie = h.loginAs(t, bootstrapAdminName, h.admins[bootstrapAdminName])

	resp := h.doCheckin(t, device, checkinBody(device))
	if len(resp.Commands) != 0 {
		t.Fatalf("expired command must not be delivered, got %+v", resp.Commands)
	}
	history := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)
	if history["items"].([]any)[0].(map[string]any)["state"] != commandStateExpired {
		t.Fatal("command must be marked expired after 24 h")
	}
}

func TestKioskCommandGating(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("11", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device)) // kiosk: null

	// kiosk.* for a terminal without a kiosk block → 409.
	if resp := h.adminRequest(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "kiosk.reload", "params": map[string]any{"reason": "manual"}}, cookie, true); resp.StatusCode != http.StatusConflict {
		t.Fatalf("kiosk command on non-kiosk terminal status = %d, want 409", resp.StatusCode)
	}

	// Terminal reports a kiosk block → command accepted and delivered.
	body := checkinBody(device)
	body["status"].(map[string]any)["kiosk"] = map[string]any{
		"state": "running", "url": "https://kiosk.example/", "loggedIn": "yes",
	}
	h.doCheckin(t, device, body)
	queued := h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "kiosk.reload", "params": map[string]any{"reason": "manual"}}, cookie)
	if queued["command"].(map[string]any)["state"] != commandStateQueued {
		t.Fatalf("kiosk command not queued: %+v", queued)
	}
	resp := h.doCheckin(t, device, body)
	if len(resp.Commands) != 1 || resp.Commands[0].Type != "kiosk.reload" {
		t.Fatalf("kiosk command not delivered: %+v", resp.Commands)
	}
}

// The kiosk.open entry point must be queueable while the kiosk is NOT running: the
// terminal only reports a live kiosk block after something opened one, so gating open on
// kioskActive made a stopped kiosk impossible to re-open remotely (observed live).
func TestKioskOpenAllowedForWebkioskCapableTerminal(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("14", 64)
	cookie := h.setupAdmin(t)
	body := checkinBody(device)
	body["status"].(map[string]any)["plugins"] = append(
		body["status"].(map[string]any)["plugins"].([]map[string]any),
		map[string]any{"id": "fan.summer.webkiosk", "name": "Web Kiosk", "version": "4.0.8", "enabled": true, "state": "ok"})
	h.doCheckin(t, device, body) // webkiosk enabled, kiosk block null

	// kiosk.open with a valid url → queued (the other kiosk ops still require a live kiosk).
	queued := h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "kiosk.open", "params": map[string]any{"url": "https://kiosk.example/"}}, cookie)
	if queued["command"].(map[string]any)["state"] != commandStateQueued {
		t.Fatalf("kiosk.open not queued for a webkiosk-capable terminal: %+v", queued)
	}
	if resp := h.adminRequest(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "kiosk.reload", "params": map[string]any{"reason": "manual"}}, cookie, true); resp.StatusCode != http.StatusConflict {
		t.Fatalf("kiosk.reload without a live kiosk status = %d, want 409", resp.StatusCode)
	}
	// A terminal without the webkiosk module cannot even kiosk.open.
	other := strings.Repeat("15", 64)
	h.doCheckin(t, other, checkinBody(other))
	if resp := h.adminRequest(t, "POST", "/api/admin/terminals/"+other+"/commands",
		map[string]any{"type": "kiosk.open", "params": map[string]any{"url": "https://kiosk.example/"}}, cookie, true); resp.StatusCode != http.StatusConflict {
		t.Fatalf("kiosk.open without the webkiosk module status = %d, want 409", resp.StatusCode)
	}
}

func TestCommandParamValidation(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("12", 64)
	cookie := h.setupAdmin(t)
	// Activate the kiosk so kiosk.* params reach their validators (the 409 gate for
	// non-kiosk terminals is covered by TestKioskCommandGating). kiosk.open additionally
	// needs the webkiosk module enabled (the remote-start entry point).
	body := checkinBody(device)
	body["status"].(map[string]any)["plugins"] = append(
		body["status"].(map[string]any)["plugins"].([]map[string]any),
		map[string]any{"id": "fan.summer.webkiosk", "name": "Web Kiosk", "version": "4.0.8", "enabled": true, "state": "ok"})
	body["status"].(map[string]any)["kiosk"] = map[string]any{"state": "running", "url": "https://kiosk.example/"}
	h.doCheckin(t, device, body)

	cases := []struct {
		name   string
		body   map[string]any
		status int
	}{
		{"unknown type", map[string]any{"type": "hack.the.planet", "params": map[string]any{}}, 400},
		{"bad log level", map[string]any{"type": "logging.setLevel", "params": map[string]any{"level": "TRACE"}}, 400},
		{"bad url scheme", map[string]any{"type": "kiosk.open", "params": map[string]any{"url": "file:///etc/passwd"}}, 400},
		{"relative url", map[string]any{"type": "kiosk.navigate", "params": map[string]any{"url": "/nope"}}, 400},
		{"bad zoom", map[string]any{"type": "kiosk.setZoom", "params": map[string]any{"factor": 0}}, 400},
		{"missing enabled", map[string]any{"type": "plugin.setEnabled", "params": map[string]any{"pluginId": "x"}}, 400},
		{"bad update target", map[string]any{"type": "update.apply", "params": map[string]any{"target": "kernel"}}, 400},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			resp := h.adminRequest(t, "POST", "/api/admin/terminals/"+device+"/commands", tc.body, cookie, true)
			if resp.StatusCode != tc.status {
				t.Fatalf("status = %d, want %d", resp.StatusCode, tc.status)
			}
		})
	}
}

// ---- log upload (§2.5) ----

func TestLogsUploadFiltersAndSessionGate(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("13", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device))

	// Without a session: the admin logs endpoint answers 409 session-required.
	resp := h.adminRequest(t, "GET", "/api/admin/terminals/"+device+"/logs", nil, cookie, true)
	if resp.StatusCode != http.StatusConflict {
		t.Fatalf("logs without session status = %d, want 409", resp.StatusCode)
	}
	var errBody struct {
		Error struct {
			Code string `json:"code"`
		} `json:"error"`
	}
	_ = json.NewDecoder(resp.Body).Decode(&errBody)
	if errBody.Error.Code != "session-required" {
		t.Fatalf("error code = %q, want session-required", errBody.Error.Code)
	}

	// Session + activation.
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/session", nil, cookie)
	checkinResp := h.doCheckin(t, device, checkinBody(device))
	sessionID := checkinResp.Session.ID

	// Upload two chunks: app lines and a plugin source.
	logsBody := map[string]any{
		"protocol": 1, "deviceId": device, "sessionId": sessionID, "clientSeq": 7,
		"chunks": []map[string]any{
			{"source": "app", "lines": []map[string]any{
				{"ts": h.now.UnixMilli(), "level": "INFO", "logger": "app.main", "msg": "service started"},
				{"ts": h.now.UnixMilli(), "level": "ERROR", "logger": "app.db", "msg": "disk nearly full"},
			}},
			{"source": "plugin:fan.summer.excel", "lines": []map[string]any{
				{"ts": h.now.UnixMilli(), "level": "WARN", "logger": "excel", "msg": "slow split"},
			}},
		},
	}
	logResp := h.signedPost(t, "/v1/logs", device, logsBody)
	if logResp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(logResp.Body)
		t.Fatalf("logs upload status = %d, want 200 (%s)", logResp.StatusCode, raw)
	}
	var logsOut checkinResponse
	_ = json.NewDecoder(logResp.Body).Decode(&logsOut)
	if logsOut.Session == nil {
		t.Fatal("logs response must carry the session like a check-in response")
	}

	// Filters: q, level, source, limit.
	got := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs", nil, cookie)
	if got["sessionId"] != sessionID {
		t.Fatalf("sessionId = %v, want %v", got["sessionId"], sessionID)
	}
	if got["collected"].(float64) != 3 {
		t.Fatalf("collected = %v, want 3", got["collected"])
	}
	if len(got["items"].([]any)) != 3 {
		t.Fatalf("items = %d, want 3", len(got["items"].([]any)))
	}
	filtered := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs?level=error", nil, cookie)
	if len(filtered["items"].([]any)) != 1 {
		t.Fatalf("level filter items = %d, want 1", len(filtered["items"].([]any)))
	}
	bySource := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs?source=plugin:fan.summer.excel", nil, cookie)
	if len(bySource["items"].([]any)) != 1 {
		t.Fatalf("source filter items = %d, want 1", len(bySource["items"].([]any)))
	}
	byQ := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs?q=disk", nil, cookie)
	if len(byQ["items"].([]any)) != 1 {
		t.Fatalf("q filter items = %d, want 1", len(byQ["items"].([]any)))
	}
	limited := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs?limit=2", nil, cookie)
	if len(limited["items"].([]any)) != 2 {
		t.Fatalf("limit items = %d, want 2", len(limited["items"].([]any)))
	}

	// Uploading to a foreign/unknown session → 409.
	badSession := map[string]any{"protocol": 1, "deviceId": device, "sessionId": "s_deadbeef", "chunks": []map[string]any{}}
	if resp := h.signedPost(t, "/v1/logs", device, badSession); resp.StatusCode != http.StatusConflict {
		t.Fatalf("unknown session upload status = %d, want 409", resp.StatusCode)
	}

	// After the session ends, logs stay readable ("during/after a session").
	h.adminRequest(t, "DELETE", "/api/admin/terminals/"+device+"/session", nil, cookie, true)
	after := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs", nil, cookie)
	if len(after["items"].([]any)) != 3 {
		t.Fatalf("logs after session end = %d, want 3", len(after["items"].([]any)))
	}
}

func TestLogsCaps(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("14", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device))
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/session", nil, cookie)
	sessionID := h.doCheckin(t, device, checkinBody(device)).Session.ID

	t.Run("over 500 lines per request is rejected", func(t *testing.T) {
		lines := []map[string]any{}
		for i := 0; i < maxLogLinesPerRequest+1; i++ {
			lines = append(lines, map[string]any{"ts": 1, "level": "INFO", "logger": "x", "msg": "m"})
		}
		body := map[string]any{"protocol": 1, "deviceId": device, "sessionId": sessionID,
			"chunks": []map[string]any{{"source": "app", "lines": lines}}}
		if resp := h.signedPost(t, "/v1/logs", device, body); resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("501-line upload status = %d, want 400", resp.StatusCode)
		}
	})

	t.Run("body over 1 MiB is rejected with 413", func(t *testing.T) {
		lines := []map[string]any{}
		for i := 0; i < 400; i++ { // 400 lines × ~3 KiB ≈ 1.2 MiB, under the 500-line cap
			lines = append(lines, map[string]any{"ts": 1, "level": "INFO", "logger": strings.Repeat("L", 200), "msg": strings.Repeat("m", 2800)})
		}
		body := map[string]any{"protocol": 1, "deviceId": device, "sessionId": sessionID,
			"chunks": []map[string]any{{"source": "app", "lines": lines}}}
		if resp := h.signedPost(t, "/v1/logs", device, body); resp.StatusCode != http.StatusRequestEntityTooLarge {
			t.Fatalf("oversized upload status = %d, want 413", resp.StatusCode)
		}
	})

	t.Run("invalid source and level are rejected", func(t *testing.T) {
		line := []map[string]any{{"ts": 1, "level": "INFO", "msg": "m"}}
		badSource := map[string]any{"protocol": 1, "deviceId": device, "sessionId": sessionID,
			"chunks": []map[string]any{{"source": "kernel", "lines": line}}}
		if resp := h.signedPost(t, "/v1/logs", device, badSource); resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("bad source status = %d, want 400", resp.StatusCode)
		}
		badLevel := map[string]any{"protocol": 1, "deviceId": device, "sessionId": sessionID,
			"chunks": []map[string]any{{"source": "app", "lines": []map[string]any{{"ts": 1, "level": "LOUD", "msg": "m"}}}}}
		if resp := h.signedPost(t, "/v1/logs", device, badLevel); resp.StatusCode != http.StatusBadRequest {
			t.Fatalf("bad level status = %d, want 400", resp.StatusCode)
		}
	})

	t.Run("log ring keeps the newest 20000 lines", func(t *testing.T) {
		const waves = 45 // 45 × 500 = 22500 lines total, pushing past the 20k ring
		for wave := 0; wave < waves; wave++ {
			lines := []map[string]any{}
			for i := 0; i < maxLogLinesPerRequest; i++ {
				lines = append(lines, map[string]any{"ts": 1, "level": "INFO", "logger": "x", "msg": fmt.Sprintf("line-%d", wave*maxLogLinesPerRequest+i)})
			}
			body := map[string]any{"protocol": 1, "deviceId": device, "sessionId": sessionID,
				"chunks": []map[string]any{{"source": "app", "lines": lines}}}
			if resp := h.signedPost(t, "/v1/logs", device, body); resp.StatusCode != http.StatusOK {
				t.Fatalf("wave %d upload failed: %d", wave, resp.StatusCode)
			}
		}
		got := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/logs?limit=20000", nil, cookie)
		if collected := got["collected"].(float64); collected != waves*maxLogLinesPerRequest {
			t.Fatalf("collected = %v, want %d", collected, waves*maxLogLinesPerRequest)
		}
		items := got["items"].([]any)
		if len(items) != maxLogLinesPerSession {
			t.Fatalf("ring size = %d, want %d", len(items), maxLogLinesPerSession)
		}
		last := items[len(items)-1].(map[string]any)
		if last["msg"] != fmt.Sprintf("line-%d", waves*maxLogLinesPerRequest-1) {
			t.Fatalf("newest line = %v, want line-%d", last["msg"], waves*maxLogLinesPerRequest-1)
		}
	})
}

// ---- defaults / locks / policy (§2.4) ----

func TestDefaultsRevisionsAndClamping(t *testing.T) {
	h := newFleetHarness(t)
	device := strings.Repeat("15", 64)
	cookie := h.setupAdmin(t)
	h.doCheckin(t, device, checkinBody(device))

	put := func(platform map[string]any) map[string]any {
		return h.adminJSON(t, "PUT", "/api/admin/settings/defaults", map[string]any{
			"platform": platform, "plugins": map[string]any{}, "locks": []string{"platform.logLevel"},
		}, cookie)
	}
	out := put(map[string]any{"logLevel": "DEBUG"})
	if out["defaultsRevision"].(float64) != 2 {
		t.Fatalf("defaultsRevision = %v, want 2", out["defaultsRevision"])
	}
	if out["policyRevision"].(float64) != 1 {
		t.Fatalf("policyRevision must not bump without a policy change, got %v", out["policyRevision"])
	}

	// checkIntervalSeconds: policy travels inside defaults.platform and is clamped.
	out = put(map[string]any{"logLevel": "DEBUG", "checkIntervalSeconds": 5})
	if out["defaultsRevision"].(float64) != 3 {
		t.Fatalf("defaultsRevision = %v, want 3", out["defaultsRevision"])
	}
	if out["policyRevision"].(float64) != 2 {
		t.Fatalf("policyRevision = %v, want 2 (checkIntervalSeconds changed)", out["policyRevision"])
	}
	resp := h.doCheckin(t, device, checkinBody(device))
	if resp.CheckIntervalSeconds != minCheckIntervalSeconds {
		t.Fatalf("checkIntervalSeconds = %d, want clamped %d", resp.CheckIntervalSeconds, minCheckIntervalSeconds)
	}
	if resp.DefaultsRevision != 3 || resp.PolicyRevision != 2 {
		t.Fatalf("check-in revisions = %d/%d, want 3/2", resp.DefaultsRevision, resp.PolicyRevision)
	}
	if resp.Defaults.Platform["logLevel"] != "DEBUG" {
		t.Fatalf("defaults.platform not served: %+v", resp.Defaults.Platform)
	}

	out = put(map[string]any{"checkIntervalSeconds": 999999})
	resp = h.doCheckin(t, device, checkinBody(device))
	if resp.CheckIntervalSeconds != maxCheckIntervalSeconds {
		t.Fatalf("checkIntervalSeconds = %d, want clamped %d", resp.CheckIntervalSeconds, maxCheckIntervalSeconds)
	}
}

// ---- storage: atomic writes and corruption handling ----

func TestFleetStorageAtomicityAndCorruption(t *testing.T) {
	t.Run("save leaves a valid fleet.json and no tmp file", func(t *testing.T) {
		h := newFleetHarness(t)
		h.doCheckin(t, strings.Repeat("16", 64), checkinBody(strings.Repeat("16", 64)))
		raw, err := os.ReadFile(h.fleet.path)
		if err != nil {
			t.Fatalf("fleet.json missing: %v", err)
		}
		var data fleetData
		if err := json.Unmarshal(raw, &data); err != nil {
			t.Fatalf("fleet.json is not valid JSON: %v", err)
		}
		if len(data.Terminals) != 1 {
			t.Fatalf("terminals persisted = %d, want 1", len(data.Terminals))
		}
		if _, err := os.Stat(h.fleet.path + ".tmp"); !os.IsNotExist(err) {
			t.Fatal("tmp file must not survive a save")
		}
	})

	t.Run("corrupt fleet.json refuses to start and is kept aside", func(t *testing.T) {
		dir := t.TempDir()
		bad := []byte(`{"terminals": {"a": truncat`)
		if err := os.WriteFile(filepath.Join(dir, "fleet.json"), bad, 0o600); err != nil {
			t.Fatal(err)
		}
		_, err := openFleetState(fleetOptions{DataDir: dir})
		if err == nil {
			t.Fatal("openFleetState must refuse a corrupt fleet.json")
		}
		if !strings.Contains(err.Error(), "corrupt") {
			t.Fatalf("error must explain the corruption, got: %v", err)
		}
		matches, _ := filepath.Glob(filepath.Join(dir, "fleet.json.corrupt-*"))
		if len(matches) != 1 {
			t.Fatalf("corrupt backup files = %d, want 1", len(matches))
		}
		kept, _ := os.ReadFile(matches[0])
		if !bytes.Equal(kept, bad) {
			t.Fatal("the corrupt bytes must be preserved verbatim")
		}
	})

	t.Run("state survives a reload", func(t *testing.T) {
		dir := t.TempDir()
		key, _ := hex.DecodeString(testKeyHex)
		fleet, err := openFleetState(fleetOptions{DataDir: dir, MacKey: key})
		if err != nil {
			t.Fatal(err)
		}
		device := strings.Repeat("17", 64)
		fleet.recordSighting(device, strings.Repeat("8", 64), "1.2.3.4", time.Now())
		if err := fleet.Close(); err != nil {
			t.Fatalf("close: %v", err)
		}
		reloaded, err := openFleetState(fleetOptions{DataDir: dir, MacKey: key})
		if err != nil {
			t.Fatalf("reload: %v", err)
		}
		defer reloaded.Close()
		reloaded.mu.Lock()
		t2 := reloaded.data.Terminals[device]
		reloaded.mu.Unlock()
		if t2 == nil || t2.LastIP != "1.2.3.4" {
			t.Fatalf("sighting not reloaded: %+v", t2)
		}
	})
}
