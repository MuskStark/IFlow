// Admin API tests (§3): bootstrap/password gate, login lockout, cookie flags,
// CSRF origin enforcement, role checks, admin management, package staging with
// server-side SHA-256, rollout batching driven by the fake clock, audit
// redaction, and the grants/bans endpoints.
package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// uploadPackage posts a multipart package upload with the given file bytes.
func (h *fleetHarness) uploadPackage(t *testing.T, cookie, kind, filename string, content []byte, extra map[string]string) *http.Response {
	t.Helper()
	var buf bytes.Buffer
	writer := multipart.NewWriter(&buf)
	_ = writer.WriteField("kind", kind)
	for k, v := range extra {
		_ = writer.WriteField(k, v)
	}
	part, _ := writer.CreateFormFile("file", filename)
	_, _ = part.Write(content)
	_ = writer.Close()
	req, err := http.NewRequest("POST", h.ts.URL+"/api/admin/packages", &buf)
	if err != nil {
		t.Fatal(err)
	}
	req.Header.Set("Content-Type", writer.FormDataContentType())
	req.Header.Set("Origin", h.ts.URL)
	req.AddCookie(&http.Cookie{Name: adminCookieName, Value: cookie})
	resp, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func decodeAdminBody(t *testing.T, resp *http.Response) map[string]any {
	t.Helper()
	raw, err := io.ReadAll(resp.Body)
	if err != nil {
		t.Fatal(err)
	}
	var out map[string]any
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("response not JSON: %v (%s)", err, raw)
	}
	return out
}

// buildFyp creates an in-memory plugin .fyp: a zip with manifest.json.
func buildFyp(t *testing.T, id, name, version string) []byte {
	t.Helper()
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	w, err := zw.Create("manifest.json")
	if err != nil {
		t.Fatal(err)
	}
	manifest := fmt.Sprintf(`{"id":%q,"name":%q,"version":%q,"schemaVersion":1}`, id, name, version)
	if _, err := w.Write([]byte(manifest)); err != nil {
		t.Fatal(err)
	}
	if err := zw.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// ---- bootstrap + password gate ----

func TestBootstrapAdminRequiresPasswordChange(t *testing.T) {
	h := newFleetHarness(t)
	password, created := h.bootstrap(t)
	if !created {
		t.Fatal("bootstrap must create the first admin")
	}
	cookie := h.loginAs(t, bootstrapAdminName, password)

	// Every other admin endpoint is locked until the password is changed —
	// reads and mutating calls alike.
	for _, tc := range []struct{ method, path string }{
		{http.MethodGet, "/api/admin/terminals"},
		{http.MethodGet, "/api/admin/overview"},
		{http.MethodPost, "/api/admin/groups"},
	} {
		resp := h.adminRequest(t, tc.method, tc.path, nil, cookie, true)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s during gate status = %d, want 403", tc.method, tc.path, resp.StatusCode)
		}
		// §3 error shape: {"error":{"code","message"}} as JSON — the console
		// matches on error.code === "password-change-required" to pop the
		// forced change-password drawer, so both fields are load-bearing.
		if ct := resp.Header.Get("Content-Type"); !strings.Contains(ct, "application/json") {
			t.Fatalf("gate Content-Type = %q, want application/json", ct)
		}
		body := decodeAdminBody(t, resp)
		errObj, ok := body["error"].(map[string]any)
		if !ok {
			t.Fatalf("gate body shape = %v, want {\"error\":{\"code\",\"message\"}}", body)
		}
		if errObj["code"] != "password-change-required" {
			t.Fatalf("gate error code = %v", errObj)
		}
		if msg, _ := errObj["message"].(string); !strings.Contains(msg, "POST /api/admin/password") {
			t.Fatalf("gate error message = %q, want a hint pointing at POST /api/admin/password", msg)
		}
	}

	// Health stays reachable during the gate so the console can show server state.
	if resp := h.adminRequest(t, http.MethodGet, "/api/admin/health", nil, cookie, false); resp.StatusCode != http.StatusOK {
		t.Fatalf("health during gate status = %d, want 200", resp.StatusCode)
	}

	// Changing it unlocks the API.
	h.adminJSON(t, "POST", "/api/admin/password", map[string]any{
		"currentPassword": password, "newPassword": "new-strong-pass",
	}, cookie)
	if resp := h.adminRequest(t, "GET", "/api/admin/terminals", nil, cookie, true); resp.StatusCode != http.StatusOK {
		t.Fatalf("after password change status = %d, want 200", resp.StatusCode)
	}

	// The bootstrap password no longer works.
	if resp := h.adminRequest(t, "POST", "/api/admin/login", map[string]any{
		"username": bootstrapAdminName, "password": password}, "", true); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("old password status = %d, want 401", resp.StatusCode)
	}
}

func TestNoSecondBootstrap(t *testing.T) {
	h := newFleetHarness(t)
	if _, created := h.bootstrap(t); !created {
		t.Fatal("first bootstrap must create")
	}
	var buf bytes.Buffer
	if err := h.fleet.ensureBootstrapAdmin(&buf); err != nil {
		t.Fatal(err)
	}
	if buf.Len() != 0 {
		t.Fatalf("second bootstrap must print nothing, got %q", buf.String())
	}
}

// ---- login: cookies, lockout ----

func TestLoginCookieAttributes(t *testing.T) {
	h := newFleetHarness(t)
	password, _ := h.bootstrap(t)
	cookie := h.loginAs(t, bootstrapAdminName, password)

	// Re-login to inspect the raw Set-Cookie attributes.
	resp := h.adminRequest(t, "POST", "/api/admin/login", map[string]any{
		"username": bootstrapAdminName, "password": password}, "", true)
	for _, c := range resp.Cookies() {
		if c.Name != adminCookieName {
			continue
		}
		if !c.HttpOnly {
			t.Fatal("session cookie must be HttpOnly")
		}
		if c.SameSite != http.SameSiteStrictMode {
			t.Fatalf("SameSite = %v, want Strict", c.SameSite)
		}
		if c.Path != "/" {
			t.Fatalf("Path = %q, want /", c.Path)
		}
		if c.Secure {
			t.Fatal("plain-HTTP login must not set Secure")
		}
		if c.MaxAge != int(adminSessionIdle.Seconds()) {
			t.Fatalf("MaxAge = %d, want %d", c.MaxAge, int(adminSessionIdle.Seconds()))
		}
	}
	_ = cookie

	// Over TLS the cookie must carry Secure.
	tlsGrant := &GrantServer{macKey: h.fleet.macKey, grant: time.Hour,
		limiter: newRateLimiter(30, 30), fleet: h.fleet}
	tlsServer := httptest.NewTLSServer(tlsGrant.routes("/v1/grant"))
	defer tlsServer.Close()
	req, _ := http.NewRequest("POST", tlsServer.URL+"/api/admin/login",
		strings.NewReader(fmt.Sprintf(`{"username":%q,"password":%q}`, bootstrapAdminName, password)))
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set("Origin", tlsServer.URL)
	tlsResp, err := tlsServer.Client().Do(req) // trust the test server's self-signed cert
	if err != nil {
		t.Fatal(err)
	}
	defer tlsResp.Body.Close()
	if tlsResp.StatusCode != http.StatusOK {
		t.Fatalf("TLS login status = %d", tlsResp.StatusCode)
	}
	secure := false
	for _, c := range tlsResp.Cookies() {
		if c.Name == adminCookieName && c.Secure {
			secure = true
		}
	}
	if !secure {
		t.Fatal("TLS login must set Secure on the session cookie")
	}
}

func TestLoginLockout(t *testing.T) {
	h := newFleetHarness(t)
	password, _ := h.bootstrap(t)

	for i := 0; i < loginFailLimit; i++ {
		resp := h.adminRequest(t, "POST", "/api/admin/login", map[string]any{
			"username": bootstrapAdminName, "password": "wrong"}, "", true)
		if resp.StatusCode != http.StatusUnauthorized {
			t.Fatalf("attempt %d status = %d, want 401", i+1, resp.StatusCode)
		}
	}
	// Even the CORRECT password is now rejected for this IP+username.
	resp := h.adminRequest(t, "POST", "/api/admin/login", map[string]any{
		"username": bootstrapAdminName, "password": password}, "", true)
	if resp.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("locked login status = %d, want 429", resp.StatusCode)
	}
	// A different username is not affected.
	resp = h.adminRequest(t, "POST", "/api/admin/login", map[string]any{
		"username": "someone-else", "password": password}, "", true)
	if resp.StatusCode == http.StatusTooManyRequests {
		t.Fatal("lockout must be per IP+username, not global")
	}
	// The window slides: after 5 minutes the lock lifts.
	h.advance(loginFailWindow + time.Minute)
	if resp := h.adminRequest(t, "POST", "/api/admin/login", map[string]any{
		"username": bootstrapAdminName, "password": password}, "", true); resp.StatusCode != http.StatusOK {
		t.Fatalf("post-window login status = %d, want 200", resp.StatusCode)
	}
}

// ---- CSRF ----

func TestMutatingCallsRequireSameOrigin(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)

	mutating := []struct{ method, path string }{
		{"POST", "/api/admin/terminals"},
		{"POST", "/api/admin/groups"},
		{"PUT", "/api/admin/settings/defaults"},
		{"POST", "/api/admin/logout"},
	}
	for _, m := range mutating {
		// No Origin/Referer at all → 403.
		resp := h.adminRequest(t, m.method, m.path, map[string]any{}, cookie, false)
		if resp.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s without Origin status = %d, want 403", m.method, m.path, resp.StatusCode)
		}
		// Foreign origin → 403.
		req, _ := http.NewRequest(m.method, h.ts.URL+m.path, bytes.NewReader([]byte(`{}`)))
		req.Header.Set("Origin", "https://evil.example")
		req.Header.Set("Content-Type", "application/json")
		req.AddCookie(&http.Cookie{Name: adminCookieName, Value: cookie})
		foreign, err := http.DefaultClient.Do(req)
		if err != nil {
			t.Fatal(err)
		}
		foreign.Body.Close()
		if foreign.StatusCode != http.StatusForbidden {
			t.Fatalf("%s %s with foreign Origin status = %d, want 403", m.method, m.path, foreign.StatusCode)
		}
	}
	// Referer also satisfies the check.
	req, _ := http.NewRequest("POST", h.ts.URL+"/api/admin/groups", bytes.NewReader([]byte(`{"name":"referered"}`)))
	req.Header.Set("Referer", h.ts.URL+"/console/index.html")
	req.Header.Set("Content-Type", "application/json")
	req.AddCookie(&http.Cookie{Name: adminCookieName, Value: cookie})
	viaReferer, err := http.DefaultClient.Do(req)
	if err != nil {
		t.Fatal(err)
	}
	defer viaReferer.Body.Close()
	if viaReferer.StatusCode != http.StatusOK {
		t.Fatalf("POST with matching Referer status = %d, want 200", viaReferer.StatusCode)
	}
	// GETs are never CSRF-gated.
	if resp := h.adminRequest(t, "GET", "/api/admin/terminals", nil, cookie, false); resp.StatusCode != http.StatusOK {
		t.Fatalf("GET without Origin status = %d, want 200", resp.StatusCode)
	}
}

// ---- roles + admin management ----

func TestAdminRolesAndManagement(t *testing.T) {
	h := newFleetHarness(t)
	ownerCookie := h.setupAdmin(t)

	// Owner creates an operator (like every admin, they must change the initial
	// password before the rest of the console accepts calls).
	h.adminJSON(t, "POST", "/api/admin/admins", map[string]any{
		"username": "ops1", "password": "operator-pass-1", "role": "operator",
	}, ownerCookie)
	opsCookie := h.loginAs(t, "ops1", "operator-pass-1")
	h.adminJSON(t, "POST", "/api/admin/password", map[string]any{
		"currentPassword": "operator-pass-1", "newPassword": "operator-pass-2",
	}, opsCookie)

	// Operator is denied admin management.
	if resp := h.adminRequest(t, "GET", "/api/admin/admins", nil, opsCookie, true); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("operator GET admins status = %d, want 403", resp.StatusCode)
	}
	// Operator may use normal endpoints.
	if resp := h.adminRequest(t, "GET", "/api/admin/terminals", nil, opsCookie, true); resp.StatusCode != http.StatusOK {
		t.Fatalf("operator GET terminals status = %d, want 200", resp.StatusCode)
	}

	// The admin list never leaks password material.
	list := h.adminJSON(t, "GET", "/api/admin/admins", nil, ownerCookie)
	raw, _ := json.Marshal(list)
	if strings.Contains(string(raw), "salt") || strings.Contains(string(raw), "hash") {
		t.Fatalf("admin list leaked hash material: %s", raw)
	}

	// Duplicate username → 409.
	if resp := h.adminRequest(t, "POST", "/api/admin/admins", map[string]any{
		"username": "ops1", "password": "whatever-123", "role": "operator"}, ownerCookie, true); resp.StatusCode != http.StatusConflict {
		t.Fatalf("duplicate admin status = %d, want 409", resp.StatusCode)
	}

	// Self-delete and last-owner protections.
	if resp := h.adminRequest(t, "DELETE", "/api/admin/admins/admin", nil, ownerCookie, true); resp.StatusCode != http.StatusConflict {
		t.Fatalf("self-delete status = %d, want 409", resp.StatusCode)
	}
	if resp := h.adminRequest(t, "DELETE", "/api/admin/admins/ops1", nil, ownerCookie, true); resp.StatusCode != http.StatusOK {
		t.Fatalf("delete operator status = %d, want 200", resp.StatusCode)
	}
	// The deleted admin's session dies.
	if resp := h.adminRequest(t, "GET", "/api/admin/terminals", nil, opsCookie, true); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("deleted admin session status = %d, want 401", resp.StatusCode)
	}
}

// ---- packages ----

func TestPackageUploadDownloadAndRevoke(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	device := strings.Repeat("20", 64)
	priv := h.addPublisher(t, "publisher-2026", "fan.summer.")

	content := buildFyp(t, "fan.summer.excel", "Excel 拆分器", "4.0.8")
	resp := h.uploadPackage(t, cookie, "plugin", "excel-4.0.8.fyp", content, map[string]string{
		"signature": signBytes(priv, content), "keyId": "publisher-2026",
	})
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("upload status = %d (%s)", resp.StatusCode, raw)
	}
	pkg := decodeAdminBody(t, resp)["package"].(map[string]any)
	sum := sha256.Sum256(content)
	if pkg["sha256"] != hex.EncodeToString(sum[:]) {
		t.Fatalf("server-side sha256 = %v, want %x", pkg["sha256"], sum)
	}
	if pkg["size"].(float64) != float64(len(content)) {
		t.Fatalf("size = %v, want %d", pkg["size"], len(content))
	}
	if pkg["name"] != "Excel 拆分器" || pkg["version"] != "4.0.8" {
		t.Fatalf("manifest metadata not extracted: %+v", pkg)
	}
	// §5.1: the verified package carries the verifying key id + its namespaces.
	if pkg["verified"] != true || pkg["keyId"] != "publisher-2026" || pkg["pluginId"] != "fan.summer.excel" {
		t.Fatalf("verified metadata wrong: %+v", pkg)
	}
	if ns, _ := pkg["namespaces"].([]any); len(ns) != 1 || ns[0] != "fan.summer." {
		t.Fatalf("stored namespaces = %v", ns)
	}
	if pkg["state"] != packageStatePublished || pkg["kind"] != "plugin" {
		t.Fatalf("state/kind wrong: %+v", pkg)
	}
	packageID := pkg["id"].(string)

	// Terminal download with the empty-body MAC.
	download := h.signedRaw(t, "GET", "/v1/packages/"+packageID, device, nil, nil)
	if download.StatusCode != http.StatusOK {
		t.Fatalf("download status = %d, want 200", download.StatusCode)
	}
	if ct := download.Header.Get("Content-Type"); ct != "application/octet-stream" {
		t.Fatalf("download content type = %q", ct)
	}
	if got := download.Header.Get("X-Package-Sha256"); got != hex.EncodeToString(sum[:]) {
		t.Fatalf("X-Package-Sha256 = %q, want %x", got, sum)
	}
	body, _ := io.ReadAll(download.Body)
	if !bytes.Equal(body, content) {
		t.Fatal("downloaded bytes differ from the upload")
	}

	// Unauthenticated download is 401.
	raw, _ := http.Get(h.ts.URL + "/v1/packages/" + packageID)
	raw.Body.Close()
	if raw.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated download status = %d, want 401", raw.StatusCode)
	}

	// Revoked packages disappear for terminals.
	h.adminJSON(t, "PATCH", "/api/admin/packages/"+packageID, map[string]any{"state": "revoked"}, cookie)
	download = h.signedRaw(t, "GET", "/v1/packages/"+packageID, device, nil, nil)
	if download.StatusCode != http.StatusNotFound {
		t.Fatalf("revoked download status = %d, want 404", download.StatusCode)
	}

	// A missing package is a 404 too.
	download = h.signedRaw(t, "GET", "/v1/packages/pkg_nope", device, nil, nil)
	if download.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown package download status = %d, want 404", download.StatusCode)
	}
}

func TestPackageUploadCap(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	h.fleet.mu.Lock()
	h.fleet.packageCapBytes = 128
	h.fleet.mu.Unlock()
	resp := h.uploadPackage(t, cookie, "app", "big.bin", bytes.Repeat([]byte("x"), 256), nil)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("oversized upload status = %d, want 413", resp.StatusCode)
	}
}

func TestPackageUploadKindValidation(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	appKey := h.addPublisher(t, "app-pub", "app")
	if resp := h.uploadPackage(t, cookie, "widget", "x.bin", []byte("x"), nil); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("bad kind status = %d, want 400", resp.StatusCode)
	}
	// §5.2: app uploads must carry one of the pinned portable filenames.
	if resp := h.uploadPackage(t, cookie, "app", "app-4.0.9.exe", []byte("binary"), map[string]string{
		"signature": signBytes(appKey, []byte("binary")), "keyId": "app-pub",
	}); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unrecognised app filename status = %d, want 400", resp.StatusCode)
	}
	name := "iFlow-4.0.9-win-x64-portable.zip"
	if resp := h.uploadPackage(t, cookie, "app", name, []byte("binary"), map[string]string{
		"signature": signBytes(appKey, []byte("binary")), "keyId": "app-pub",
	}); resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("portable app upload status = %d (%s)", resp.StatusCode, raw)
	}
}

// ---- rollouts ----

func registerNTerminals(t *testing.T, h *fleetHarness, start, n int, group string, version string) []string {
	t.Helper()
	ids := make([]string, n)
	for i := range ids {
		ids[i] = fmt.Sprintf("%064d", start+i)
		body := checkinBody(ids[i])
		status := body["status"].(map[string]any)
		status["kiosk"] = nil
		body["terminal"].(map[string]any)["group"] = group
		body["terminal"].(map[string]any)["appVersion"] = version
		h.doCheckin(t, ids[i], body)
	}
	return ids
}

func TestRolloutBatchingWithFakeClock(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	priv := h.addPublisher(t, "ops", "fan.summer.")
	ids := registerNTerminals(t, h, 0, 4, "lobby", "4.0.8")
	content := buildFyp(t, "fan.summer.excel", "Excel", "4.0.9")
	pkg := h.uploadSigned(t, cookie, "plugin", "excel.fyp", content, priv, "ops")

	created := h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": ids, "groups": []string{}, "versions": []string{}},
		"window":    map[string]any{"startAt": 0, "endAt": 0},
		"batches":   []map[string]any{{"count": 2, "observeSeconds": 600}},
	}, cookie)
	rollout := created["rollout"].(map[string]any)
	rolloutID := rollout["id"].(string)
	if rollout["state"] != rolloutStateRunning {
		t.Fatalf("open window must start the rollout, state = %v", rollout["state"])
	}
	if int(rollout["delivered"].(float64)) != 2 {
		t.Fatalf("first batch must deliver 2, delivered = %v", rollout["delivered"])
	}

	// Delivered devices appear under batches[].terminals in the pending state.
	batches := rollout["batches"].([]any)
	if len(batches) != 1 {
		t.Fatalf("batches = %d, want 1", len(batches))
	}
	terminals := batches[0].(map[string]any)["terminals"].([]any)
	// All 4 targets appear under the single batch (the undelivered remainder folds
	// into the last listed batch); the two not yet handed a command are pending too.
	if len(terminals) != 4 {
		t.Fatalf("batch terminals = %d, want 4", len(terminals))
	}
	for _, term := range terminals {
		if term.(map[string]any)["state"] != "pending" {
			t.Fatalf("device state = %v, want pending", term.(map[string]any)["state"])
		}
	}
	if int(rollout["delivered"].(float64)) != 2 {
		t.Fatalf("delivered = %v, want 2", rollout["delivered"])
	}
	progress := rollout["progress"].(map[string]any)
	if int(progress["pending"].(float64)) != 4 || int(progress["total"].(float64)) != 4 {
		t.Fatalf("progress wrong: %+v", progress)
	}

	// Wait period not elapsed → second batch not delivered yet.
	h.advance(5 * time.Minute)
	h.fleet.advance()
	rollout = h.adminJSON(t, "GET", "/api/admin/rollouts/"+rolloutID, nil, cookie)["rollout"].(map[string]any)
	if int(rollout["delivered"].(float64)) != 2 {
		t.Fatalf("observe period blocks the next batch, delivered = %v", rollout["delivered"])
	}

	// Ack the first batch; after the observe window the second batch flows.
	for _, id := range ids[:2] {
		h.fleet.mu.Lock()
		var cmdID string
		for _, c := range h.fleet.data.Terminals[id].Commands {
			if c.RolloutID == rolloutID {
				cmdID = c.ID
			}
		}
		h.fleet.mu.Unlock()
		body := checkinBody(id)
		body["acks"] = []map[string]any{{"commandId": cmdID, "ok": true, "result": map[string]any{"installed": true}, "finishedAt": h.now.UnixMilli()}}
		h.doCheckin(t, id, body)
	}
	h.advance(11 * time.Minute)
	h.fleet.advance()
	rollout = h.adminJSON(t, "GET", "/api/admin/rollouts/"+rolloutID, nil, cookie)["rollout"].(map[string]any)
	if int(rollout["delivered"].(float64)) != 4 {
		t.Fatalf("second batch must deliver the remaining 2 (final wave), delivered = %v", rollout["delivered"])
	}

	// Ack the rest → rollout completes.
	for _, id := range ids[2:] {
		h.fleet.mu.Lock()
		var cmdID string
		for _, c := range h.fleet.data.Terminals[id].Commands {
			if c.RolloutID == rolloutID {
				cmdID = c.ID
			}
		}
		h.fleet.mu.Unlock()
		body := checkinBody(id)
		body["acks"] = []map[string]any{{"commandId": cmdID, "ok": true, "finishedAt": h.now.UnixMilli()}}
		h.doCheckin(t, id, body)
	}
	h.fleet.advance()
	rollout = h.adminJSON(t, "GET", "/api/admin/rollouts/"+rolloutID, nil, cookie)["rollout"].(map[string]any)
	if rollout["state"] != rolloutStateCompleted {
		t.Fatalf("rollout state = %v, want completed", rollout["state"])
	}
	// Per-device results are derived from the acks (pinned vocabulary).
	finalProgress := rollout["progress"].(map[string]any)
	if int(finalProgress["installed"].(float64)) != 4 || int(finalProgress["failed"].(float64)) != 0 || int(finalProgress["pending"].(float64)) != 0 {
		t.Fatalf("progress wrong: %+v", finalProgress)
	}
	for _, b := range rollout["batches"].([]any) {
		for _, term := range b.(map[string]any)["terminals"].([]any) {
			if term.(map[string]any)["state"] != "installed" {
				t.Fatalf("device result = %v, want installed", term.(map[string]any)["state"])
			}
		}
	}
}

func TestRolloutWindowAndTargets(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	priv := h.addPublisher(t, "ops", "fan.summer.")
	ids := registerNTerminals(t, h, 0, 3, "lobby", "4.0.8")
	registerNTerminals(t, h, 10, 2, "backoffice", "4.0.7")
	content := buildFyp(t, "fan.summer.excel", "Excel", "4.0.9")
	pkg := h.uploadSigned(t, cookie, "plugin", "excel.fyp", content, priv, "ops")

	// Future window: nothing is delivered.
	startAt := h.now.Add(2 * time.Hour).UnixMilli()
	created := h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{}, "groups": []string{"lobby"}, "versions": []string{"4.0.7"}},
		"window":    map[string]any{"startAt": startAt, "endAt": 0},
		"batches":   []map[string]any{{"count": 10, "observeSeconds": 0}},
	}, cookie)
	rollout := created["rollout"].(map[string]any)
	if rollout["state"] != rolloutStatePending {
		t.Fatalf("future window state = %v, want pending", rollout["state"])
	}
	// Target expansion: 3 lobby + 2 backoffice, deduplicated.
	if got := len(rollout["deviceIds"].([]any)); got != 5 {
		t.Fatalf("resolved targets = %d, want 5", got)
	}
	if int(rollout["delivered"].(float64)) != 0 {
		t.Fatalf("nothing may be delivered before the window, delivered = %v", rollout["delivered"])
	}

	// The window opens: the single batch delivers everyone (state stays "running"
	// until the queued commands are acked or expire).
	h.advance(3 * time.Hour)
	h.fleet.advance()
	rollout = h.adminJSON(t, "GET", "/api/admin/rollouts/"+rollout["id"].(string), nil, cookie)["rollout"].(map[string]any)
	if rollout["state"] != rolloutStateRunning || int(rollout["delivered"].(float64)) != 5 {
		t.Fatalf("after the window the single batch delivers everyone, state = %v delivered = %v",
			rollout["state"], rollout["delivered"])
	}

	// Unknown targets are rejected.
	if resp := h.adminRequest(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{"no-such-device"}, "groups": []string{}, "versions": []string{}},
		"batches":   []map[string]any{{"count": 1, "observeSeconds": 0}},
	}, cookie, true); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("unknown device target status = %d, want 400", resp.StatusCode)
	}
	// Window end before start → 400.
	if resp := h.adminRequest(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": ids[:1], "groups": []string{}, "versions": []string{}},
		"window":    map[string]any{"startAt": 200, "endAt": 100},
		"batches":   []map[string]any{{"count": 1, "observeSeconds": 0}},
	}, cookie, true); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("inverted window status = %d, want 400", resp.StatusCode)
	}

	// Cancel stops delivery and cancels queued commands.
	created = h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": ids, "groups": []string{}, "versions": []string{}},
		"batches":   []map[string]any{{"count": 1, "observeSeconds": 3600}},
	}, cookie)
	rolloutID := created["rollout"].(map[string]any)["id"].(string)
	if resp := h.adminRequest(t, "DELETE", "/api/admin/rollouts/"+rolloutID, nil, cookie, true); resp.StatusCode != http.StatusOK {
		t.Fatalf("cancel status = %d, want 200", resp.StatusCode)
	}
	rollout = h.adminJSON(t, "GET", "/api/admin/rollouts/"+rolloutID, nil, cookie)["rollout"].(map[string]any)
	if rollout["state"] != rolloutStateCancelled {
		t.Fatalf("cancelled rollout state = %v", rollout["state"])
	}
	// Unknown rollout → 404.
	if resp := h.adminRequest(t, "GET", "/api/admin/rollouts/r_missing", nil, cookie, true); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown rollout status = %d, want 404", resp.StatusCode)
	}
}

// ---- audit ----

func TestAuditRedactionAndCommandAcks(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	device := strings.Repeat("30", 64)
	h.doCheckin(t, device, checkinBody(device))

	// Queue a command with a secret-looking param key.
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands", map[string]any{
		"type": "settings.apply",
		"params": map[string]any{
			"scope": "platform", "key": "logLevel", "value": "DEBUG",
			"token": "super-secret", "nested": map[string]any{"password": "hunter2"},
		},
	}, cookie)

	// Ack it.
	h.fleet.mu.Lock()
	var cmdID string
	for _, c := range h.fleet.data.Terminals[device].Commands {
		cmdID = c.ID
	}
	h.fleet.mu.Unlock()
	body := checkinBody(device)
	body["acks"] = []map[string]any{{"commandId": cmdID, "ok": true, "result": map[string]any{"secret": "x"}, "finishedAt": h.now.UnixMilli()}}
	h.doCheckin(t, device, body)

	entries := h.adminJSON(t, "GET", "/api/admin/audit?pageSize=200", nil, cookie)["items"].([]any)
	if len(entries) == 0 {
		t.Fatal("audit must have entries")
	}
	raw, _ := json.Marshal(entries)
	if strings.Contains(string(raw), "super-secret") || strings.Contains(string(raw), "hunter2") {
		t.Fatalf("audit leaked secrets: %s", raw)
	}
	foundAck := false
	for _, e := range entries {
		entry := e.(map[string]any)
		if entry["action"] == "command.ack" {
			foundAck = true
			if entry["actor"] != "terminal:"+device {
				t.Fatalf("ack actor = %v", entry["actor"])
			}
		}
	}
	if !foundAck {
		t.Fatal("command ack must be audited")
	}
	// Mutating admin calls are audited with the actor.
	foundCmd := false
	for _, e := range entries {
		if e.(map[string]any)["action"] == "terminal.command" {
			foundCmd = true
		}
	}
	if !foundCmd {
		t.Fatal("terminal.command must be audited")
	}
}

// Composite password-ish keys (loginPwd inside the defaults doc) must be redacted in
// the audit too — the exact-match table missed them (observed live: defaults.update
// wrote the webkiosk loginPwd verbatim into audit.jsonl).
func TestAuditRedactsCompositePasswordKeys(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	h.adminJSON(t, "PUT", "/api/admin/settings/defaults", map[string]any{
		"platform": map[string]any{"logLevel": "WARN"},
		"plugins": map[string]any{
			"fan.summer.webkiosk": map[string]any{"loginPwd": "hunter2", "refreshMin": "5", "keyId": "k1"},
		},
		"locks": []string{"platform.logLevel"},
	}, cookie)
	entries := h.adminJSON(t, "GET", "/api/admin/audit?pageSize=50", nil, cookie)["items"].([]any)
	raw, _ := json.Marshal(entries)
	if strings.Contains(string(raw), "hunter2") {
		t.Fatalf("audit leaked a composite password key: %s", raw)
	}
	if !strings.Contains(string(raw), "keyId") {
		t.Fatalf("keyId is an identifier and must stay visible: %s", raw)
	}
}

// ---- grants / bans endpoints ----

func TestGrantsAndBansAdminEndpoints(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)

	// One grant lands in the ledger.
	grantBody := fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":%q}`, goldenNonce, strings.Repeat("b", 64), strings.Repeat("7", 64))
	resp, err := http.Post(h.ts.URL+"/v1/grant", "application/json", strings.NewReader(grantBody))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()

	items := h.adminJSON(t, "GET", "/api/admin/grants", nil, cookie)["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("grants items = %d, want 1", len(items))
	}
	// §3 pinned row shape: {clientId, machineCode, name, expiry, lastIssuedAt, lastIp}.
	grant := items[0].(map[string]any)
	if grant["clientId"] != strings.Repeat("b", 64) || grant["machineCode"] != strings.Repeat("7", 64) {
		t.Fatalf("grant identity fields wrong: %+v", grant)
	}
	for _, key := range []string{"expiry", "lastIssuedAt", "lastIp", "name"} {
		if _, ok := grant[key]; !ok {
			t.Fatalf("grant row missing %q: %+v", key, grant)
		}
	}

	// Ban via the API (§3 body: {machineCode, clientId, ip, reason}), list it, delete it.
	banCode := strings.Repeat("7", 64)
	created := h.adminJSON(t, "POST", "/api/admin/bans",
		map[string]any{"machineCode": banCode, "reason": "crack"}, cookie)["ban"].(map[string]any)
	if created["id"] != banCode || created["machineCode"] != banCode || created["reason"] != "crack" {
		t.Fatalf("created ban view wrong: %+v", created)
	}
	bans := h.adminJSON(t, "GET", "/api/admin/bans", nil, cookie)["items"].([]any)
	if len(bans) != 1 {
		t.Fatalf("bans items = %d, want 1", len(bans))
	}
	row := bans[0].(map[string]any)
	for _, key := range []string{"id", "machineCode", "clientId", "ip", "reason", "createdAt", "createdBy"} {
		if _, ok := row[key]; !ok {
			t.Fatalf("ban row missing %q: %+v", key, row)
		}
	}
	// The ban takes effect on the next grant exchange.
	grantBody = fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":%q}`, strings.Repeat("3", 64), strings.Repeat("b", 64), strings.Repeat("7", 64))
	resp, err = http.Post(h.ts.URL+"/v1/grant", "application/json", strings.NewReader(grantBody))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned grant status = %d, want 403", resp.StatusCode)
	}
	h.adminJSON(t, "DELETE", "/api/admin/bans/"+strings.Repeat("7", 64), nil, cookie)
	if resp := h.adminRequest(t, "DELETE", "/api/admin/bans/"+strings.Repeat("7", 64), nil, cookie, true); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("double unban status = %d, want 404", resp.StatusCode)
	}
}

// ---- overview ----

func TestOverviewShape(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	ids := registerNTerminals(t, h, 0, 2, "lobby", "4.0.8")

	overview := h.adminJSON(t, "GET", "/api/admin/overview", nil, cookie)
	totals := overview["totals"].(map[string]any)
	if int(totals["terminals"].(float64)) != 2 || int(totals["healthy"].(float64)) != 2 {
		t.Fatalf("totals wrong: %+v", totals)
	}
	if int(totals["activeSessions"].(float64)) != 0 {
		t.Fatalf("activeSessions = %v", totals["activeSessions"])
	}
	versions := overview["versions"].([]any)
	if len(versions) != 1 || versions[0].(map[string]any)["version"] != "4.0.8" {
		t.Fatalf("versions wrong: %+v", versions)
	}
	modules := overview["modules"].([]any)
	if len(modules) != 1 || modules[0].(map[string]any)["id"] != "fan.summer.excel" {
		t.Fatalf("modules wrong: %+v", modules)
	}
	groups := overview["groups"].([]any)
	if len(groups) != 1 || groups[0].(map[string]any)["total"].(float64) != 2 {
		t.Fatalf("groups wrong: %+v", groups)
	}
	if _, ok := overview["licenses"].(map[string]any)["expiring30d"]; !ok {
		t.Fatal("licenses.expiring30d missing")
	}
	if overview["recentAudit"] == nil {
		t.Fatal("recentAudit missing")
	}

	// An overdue terminal shows up in totals and attention.
	h.advance(time.Duration(defaultCheckIntervalSeconds+overdueGraceSeconds)*time.Second + time.Minute)
	overview = h.adminJSON(t, "GET", "/api/admin/overview", nil, cookie)
	totals = overview["totals"].(map[string]any)
	if int(totals["overdue"].(float64)) != 2 || int(totals["healthy"].(float64)) != 0 {
		t.Fatalf("overdue/healthy totals wrong: %+v", totals)
	}
	attention := overview["attention"].([]any)
	if len(attention) == 0 {
		t.Fatal("overdue terminals must appear in attention")
	}
	_ = ids
}

// ---- contract additions (sessions, health, pinned shapes) ----

func TestAdminSessionsEndpoints(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	device := strings.Repeat("40", 64)
	h.doCheckin(t, device, checkinBody(device))

	// No sessions yet.
	if items := h.adminJSON(t, "GET", "/api/admin/sessions", nil, cookie)["items"].([]any); len(items) != 0 {
		t.Fatalf("sessions = %d, want 0", len(items))
	}
	if resp := h.adminRequest(t, "GET", "/api/admin/sessions/s_missing", nil, cookie, true); resp.StatusCode != http.StatusNotFound {
		t.Fatalf("unknown session status = %d, want 404", resp.StatusCode)
	}

	// Request a session: listed with the pinned shape.
	started := h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/session", nil, cookie)
	sessionID := started["session"].(map[string]any)["id"].(string)
	items := h.adminJSON(t, "GET", "/api/admin/sessions", nil, cookie)["items"].([]any)
	if len(items) != 1 {
		t.Fatalf("sessions = %d, want 1", len(items))
	}
	view := items[0].(map[string]any)
	for _, key := range []string{"id", "deviceId", "state", "requestedAt", "activatedAt", "endsAt", "endedAt", "pollSeconds"} {
		if _, ok := view[key]; !ok {
			t.Fatalf("session view missing %q: %+v", key, view)
		}
	}
	if view["id"] != sessionID || view["deviceId"] != device || view["state"] != "requested" {
		t.Fatalf("session view wrong: %+v", view)
	}
	got := h.adminJSON(t, "GET", "/api/admin/sessions/"+sessionID, nil, cookie)["session"].(map[string]any)
	if got["id"] != sessionID || got["state"] != "requested" {
		t.Fatalf("session get wrong: %+v", got)
	}

	// Activation is reflected; the terminal detail embeds the current session.
	h.doCheckin(t, device, checkinBody(device))
	got = h.adminJSON(t, "GET", "/api/admin/sessions/"+sessionID, nil, cookie)["session"].(map[string]any)
	if got["state"] != "active" || got["activatedAt"] == nil {
		t.Fatalf("activated session view wrong: %+v", got)
	}
	detail := h.adminJSON(t, "GET", "/api/admin/terminals/"+device, nil, cookie)
	detailSession := detail["session"].(map[string]any)
	if detailSession["id"] != sessionID {
		t.Fatalf("terminal detail session = %+v", detailSession)
	}

	// After the admin stops it, the detail session is null but the session view
	// remains (state ended).
	h.adminRequest(t, "DELETE", "/api/admin/terminals/"+device+"/session", nil, cookie, true)
	detail = h.adminJSON(t, "GET", "/api/admin/terminals/"+device, nil, cookie)
	if detail["session"] != nil {
		t.Fatalf("ended session must not be embedded, got %+v", detail["session"])
	}
	got = h.adminJSON(t, "GET", "/api/admin/sessions/"+sessionID, nil, cookie)["session"].(map[string]any)
	if got["state"] != "ended" || got["endedAt"] == nil {
		t.Fatalf("ended session view wrong: %+v", got)
	}
}

func TestAdminHealthEndpoint(t *testing.T) {
	h := newFleetHarness(t)
	password, created := h.bootstrap(t)
	if !created {
		t.Fatal("bootstrap must create the admin")
	}
	cookie := h.loginAs(t, bootstrapAdminName, password)

	// Health is allowed during the first-run password gate.
	health := h.adminJSON(t, "GET", "/api/admin/health", nil, cookie)
	for _, key := range []string{"serverTime", "version", "tls", "checkIntervalSeconds", "pendingCommands", "macKeyFingerprint"} {
		if _, ok := health[key]; !ok {
			t.Fatalf("health missing %q: %+v", key, health)
		}
	}
	if health["tls"] != false {
		t.Fatalf("tls = %v on a plain-HTTP harness", health["tls"])
	}
	if int(health["checkIntervalSeconds"].(float64)) != defaultCheckIntervalSeconds {
		t.Fatalf("checkIntervalSeconds = %v", health["checkIntervalSeconds"])
	}
	// The fingerprint is 16 hex chars of SHA-256 of the key — never the key.
	fp := health["macKeyFingerprint"].(string)
	if len(fp) != 16 {
		t.Fatalf("macKeyFingerprint length = %d, want 16", len(fp))
	}
	sum := sha256.Sum256(h.fleet.macKey)
	if fp != hex.EncodeToString(sum[:])[:16] {
		t.Fatalf("macKeyFingerprint = %q, want %x…", fp, sum)
	}
	if strings.Contains(health["macKeyFingerprint"].(string), testKeyHex) {
		t.Fatal("health must never carry the key itself")
	}

	// Unauthenticated access is still 401.
	if resp := h.adminRequest(t, "GET", "/api/admin/health", nil, "", true); resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("unauthenticated health status = %d, want 401", resp.StatusCode)
	}

	// pendingCommands counts queued commands fleet-wide.
	device := strings.Repeat("41", 64)
	h.adminJSON(t, "POST", "/api/admin/password", map[string]any{
		"currentPassword": password, "newPassword": "changed-password-9",
	}, cookie)
	h.doCheckin(t, device, checkinBody(device))
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "app.restart", "params": map[string]any{}}, cookie)
	health = h.adminJSON(t, "GET", "/api/admin/health", nil, cookie)
	if int(health["pendingCommands"].(float64)) != 1 {
		t.Fatalf("pendingCommands = %v, want 1", health["pendingCommands"])
	}
}

func TestPasswordMinimumLength(t *testing.T) {
	h := newFleetHarness(t)
	password, _ := h.bootstrap(t)
	cookie := h.loginAs(t, bootstrapAdminName, password)
	// 9 chars is rejected; 10 is accepted.
	if resp := h.adminRequest(t, "POST", "/api/admin/password", map[string]any{
		"currentPassword": password, "newPassword": "ninechars"}, cookie, true); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("9-char password status = %d, want 400", resp.StatusCode)
	}
	h.adminJSON(t, "POST", "/api/admin/password", map[string]any{
		"currentPassword": password, "newPassword": "ten-chars-ok",
	}, cookie)
	// Admin creation enforces the same minimum.
	if resp := h.adminRequest(t, "POST", "/api/admin/admins", map[string]any{
		"username": "shorty", "password": "ninechars", "role": "operator"}, cookie, true); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("9-char admin creation status = %d, want 400", resp.StatusCode)
	}
}

func TestCommandHistoryDeliveryStates(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	device := strings.Repeat("42", 64)
	h.doCheckin(t, device, checkinBody(device))

	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "app.collectDiagnostics", "params": map[string]any{}}, cookie)

	// Before delivery: queued.
	items := h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)["items"].([]any)
	if items[0].(map[string]any)["state"] != "queued" {
		t.Fatalf("fresh command state = %v, want queued", items[0].(map[string]any)["state"])
	}

	// After the terminal receives it: delivered; ack marks it executed with the
	// result attached.
	h.doCheckin(t, device, checkinBody(device))
	items = h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)["items"].([]any)
	if items[0].(map[string]any)["state"] != "delivered" {
		t.Fatalf("delivered command state = %v, want delivered", items[0].(map[string]any)["state"])
	}
	cmdID := items[len(items)-1].(map[string]any)["id"].(string)
	body := checkinBody(device)
	body["acks"] = []map[string]any{{"commandId": cmdID, "ok": true, "result": map[string]any{"bundle": "diag"}, "finishedAt": h.now.UnixMilli()}}
	h.doCheckin(t, device, body)
	items = h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)["items"].([]any)
	stored := items[0].(map[string]any)
	if stored["state"] != "executed" {
		t.Fatalf("acked command state = %v, want executed", stored["state"])
	}
	ack := stored["ack"].(map[string]any)
	if ack["ok"] != true || ack["result"] == nil {
		t.Fatalf("ack shape wrong: %+v", ack)
	}

	// A failing ack lands as failed with the error preserved.
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "app.restart", "params": map[string]any{}}, cookie)
	h.doCheckin(t, device, checkinBody(device))
	items = h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)["items"].([]any)
	cmdID = items[len(items)-1].(map[string]any)["id"].(string) // newest command sits last
	body = checkinBody(device)
	body["acks"] = []map[string]any{{"commandId": cmdID, "ok": false, "error": "shell unavailable", "finishedAt": h.now.UnixMilli()}}
	h.doCheckin(t, device, body)
	items = h.adminJSON(t, "GET", "/api/admin/terminals/"+device+"/commands", nil, cookie)["items"].([]any)
	stored = items[len(items)-1].(map[string]any)
	if stored["state"] != "failed" {
		t.Fatalf("failed command state = %v, want failed", stored["state"])
	}
	if stored["ack"].(map[string]any)["error"] != "shell unavailable" {
		t.Fatalf("ack error not preserved: %+v", stored["ack"])
	}
}

func TestOverviewPendingCommandsTotal(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	device := strings.Repeat("43", 64)
	h.doCheckin(t, device, checkinBody(device))
	h.adminJSON(t, "POST", "/api/admin/terminals/"+device+"/commands",
		map[string]any{"type": "app.restart", "params": map[string]any{}}, cookie)

	overview := h.adminJSON(t, "GET", "/api/admin/overview", nil, cookie)
	totals := overview["totals"].(map[string]any)
	if int(totals["pendingCommands"].(float64)) != 1 || int(totals["pendingActions"].(float64)) != 1 {
		t.Fatalf("pending totals wrong: %+v", totals)
	}
}

func TestConsoleMockIsNotServed(t *testing.T) {
	ts := consoleServer(t, map[string]string{
		"index.html":     "<html>spa</html>",
		"mock/data.json": `{"mock": true}`,
	})
	if resp, _, _ := get(t, ts.URL+"/mock/data.json"); resp != http.StatusNotFound {
		t.Fatalf("mock asset status = %d, want 404", resp)
	}
	if resp, _, _ := get(t, ts.URL+"/mock/sub/page.html"); resp != http.StatusNotFound {
		t.Fatalf("mock page status = %d, want 404", resp)
	}
	if resp, _, _ := get(t, ts.URL+"/"); resp != http.StatusOK {
		t.Fatalf("index status = %d, want 200", resp)
	}
}

// graceful shutdown persists state (the harness Close path is the same code).
func TestFleetCloseSavesState(t *testing.T) {
	dir := t.TempDir()
	fleet, err := openFleetState(fleetOptions{DataDir: dir})
	if err != nil {
		t.Fatal(err)
	}
	fleet.mu.Lock()
	_, _ = fleet.createAdminLocked("shutdown-user", "some-password-1", roleOwner, false)
	fleet.mu.Unlock()
	if err := fleet.Close(); err != nil {
		t.Fatalf("close: %v", err)
	}
	raw, err := os.ReadFile(filepath.Join(dir, "fleet.json"))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "shutdown-user") {
		t.Fatal("fleet.json must contain the admin after Close")
	}
}
