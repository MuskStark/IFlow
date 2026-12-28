// §5 tests: publisher trust anchors (PEM loading, GET /api/admin/publishers),
// package upload verification states (signature-required / unknown-publisher /
// signature-invalid / namespace-mismatch), .fyp manifest and app-filename
// metadata, rollout eligibility (§5.3), the §5.4 command shapes and the §5.6
// result state machine (applying → installed via a later check-in). All keys
// are throwaway Ed25519 pairs generated in-test.
package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// addPublisher writes a throwaway Ed25519 key pair into the harness's
// publishers dir (PEM + optional namespaces sidecar) and reloads the anchors.
// Returns the private key so the test can sign uploads; the public half is
// what the server stores.
func (h *fleetHarness) addPublisher(t *testing.T, keyID string, namespaces ...string) ed25519.PrivateKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatalf("generate ed25519 key: %v", err)
	}
	der, err := x509.MarshalPKIXPublicKey(pub)
	if err != nil {
		t.Fatalf("marshal PKIX public key: %v", err)
	}
	dir := filepath.Join(h.fleet.dataDirPath(), "publishers")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatalf("create publishers dir: %v", err)
	}
	pemBytes := pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der})
	if err := os.WriteFile(filepath.Join(dir, keyID+".pem"), pemBytes, 0o600); err != nil {
		t.Fatalf("write publisher PEM: %v", err)
	}
	if namespaces != nil {
		side, _ := json.Marshal(map[string]any{"namespaces": namespaces})
		if err := os.WriteFile(filepath.Join(dir, keyID+".json"), side, 0o600); err != nil {
			t.Fatalf("write publisher sidecar: %v", err)
		}
	}
	h.fleet.loadPublishers()
	return priv
}

// signBytes returns the base64 Ed25519 signature over the exact bytes (§5.1).
func signBytes(priv ed25519.PrivateKey, content []byte) string {
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, content))
}

// uploadSigned stages a signed upload through the admin API and returns the
// decoded package map (fatal on a non-200).
func (h *fleetHarness) uploadSigned(t *testing.T, cookie, kind, filename string, content []byte, priv ed25519.PrivateKey, keyID string) map[string]any {
	t.Helper()
	resp := h.uploadPackage(t, cookie, kind, filename, content, map[string]string{
		"signature": signBytes(priv, content), "keyId": keyID,
	})
	if resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("signed upload status = %d, want 200 (body %s)", resp.StatusCode, raw)
	}
	return decodeAdminBody(t, resp)["package"].(map[string]any)
}

// uploadErrCode uploads and returns the HTTP status + the error code the server
// answered with ("" on a 200).
func (h *fleetHarness) uploadErrCode(t *testing.T, cookie, kind, filename string, content []byte, extra map[string]string) (int, string) {
	t.Helper()
	resp := h.uploadPackage(t, cookie, kind, filename, content, extra)
	body := decodeAdminBody(t, resp)
	code := ""
	if errObj, ok := body["error"].(map[string]any); ok {
		code, _ = errObj["code"].(string)
	}
	return resp.StatusCode, code
}

// appZip is a minimal non-zip payload used for negative app-kind uploads.
var appZip = []byte("PK\x03\x04-not-really-a-zip")

// ---- trust anchors ----

func TestPublishersLoadingAndEndpoint(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)

	// No anchors configured: the console must be able to see that.
	list := h.adminJSON(t, "GET", "/api/admin/publishers", nil, cookie)
	if got := len(list["items"].([]any)); got != 0 {
		t.Fatalf("publishers with no dir = %d, want 0", got)
	}

	// Two keys with namespaces; one junk .pem and one RSA key must be skipped.
	h.addPublisher(t, "beta-2027", "app")
	h.addPublisher(t, "alpha-2026", "fan.summer.", "fan.winter.")
	dir := filepath.Join(h.fleet.dataDirPath(), "publishers")
	if err := os.WriteFile(filepath.Join(dir, "broken.pem"), []byte("not a pem"), 0o600); err != nil {
		t.Fatal(err)
	}
	h.fleet.loadPublishers()

	list = h.adminJSON(t, "GET", "/api/admin/publishers", nil, cookie)
	items := list["items"].([]any)
	if len(items) != 2 {
		t.Fatalf("publishers = %d, want 2 (broken.pem skipped)", len(items))
	}
	first := items[0].(map[string]any)
	if first["keyId"] != "alpha-2026" { // sorted by key id
		t.Fatalf("first publisher = %v, want alpha-2026", first["keyId"])
	}
	ns := first["namespaces"].([]any)
	if len(ns) != 2 || ns[0] != "fan.summer." {
		t.Fatalf("namespaces from sidecar = %v", ns)
	}
	fp, _ := first["fingerprint"].(string)
	if !strings.HasPrefix(fp, "sha256:") || len(fp) != len("sha256:")+64 {
		t.Fatalf("fingerprint = %q, want sha256:<64 hex>", fp)
	}
	if strings.Contains(fp, strings.Repeat("0", 16)) && fp == "sha256:"+strings.Repeat("0", 64) {
		t.Fatal("fingerprint must not be all zeros")
	}
}

// ---- upload verification states (§5.1) ----

func TestUploadVerificationStates(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	content := buildFyp(t, "fan.summer.excel", "Excel 拆分器", "4.0.9")

	// No anchors: every upload is refused, complete signature fields or not.
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, map[string]string{
		"signature": "AAAA", "keyId": "ops",
	}); status != http.StatusBadRequest || code != "no-publishers-configured" {
		t.Fatalf("upload with no publishers = %d/%s, want 400/no-publishers-configured", status, code)
	}

	priv := h.addPublisher(t, "ops", "fan.summer.")

	// Missing signature or keyId → signature-required.
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, nil); status != http.StatusBadRequest || code != "signature-required" {
		t.Fatalf("unsigned upload = %d/%s, want 400/signature-required", status, code)
	}
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, map[string]string{
		"signature": signBytes(priv, content),
	}); status != http.StatusBadRequest || code != "signature-required" {
		t.Fatalf("upload without keyId = %d/%s, want 400/signature-required", status, code)
	}

	// Unknown key → unknown-publisher.
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, map[string]string{
		"signature": signBytes(priv, content), "keyId": "ghost",
	}); status != http.StatusBadRequest || code != "unknown-publisher" {
		t.Fatalf("unknown key upload = %d/%s, want 400/unknown-publisher", status, code)
	}

	// Wrong key's signature (or tampered bytes) → signature-invalid.
	other := h.addPublisher(t, "other", "fan.summer.")
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, map[string]string{
		"signature": signBytes(other, content), "keyId": "ops",
	}); status != http.StatusBadRequest || code != "signature-invalid" {
		t.Fatalf("foreign-key upload = %d/%s, want 400/signature-invalid", status, code)
	}
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, map[string]string{
		"signature": signBytes(priv, append(content, 'x')), "keyId": "ops",
	}); status != http.StatusBadRequest || code != "signature-invalid" {
		t.Fatalf("tampered upload = %d/%s, want 400/signature-invalid", status, code)
	}

	// Valid signature → stored with verified metadata.
	pkg := h.uploadSigned(t, cookie, "plugin", "excel.fyp", content, priv, "ops")
	if pkg["verified"] != true || pkg["keyId"] != "ops" {
		t.Fatalf("verified metadata missing: %+v", pkg)
	}
	if pkg["pluginId"] != "fan.summer.excel" || pkg["version"] != "4.0.9" || pkg["name"] != "Excel 拆分器" {
		t.Fatalf("manifest metadata wrong: %+v", pkg)
	}
	namespaces, _ := pkg["namespaces"].([]any)
	if len(namespaces) != 1 || namespaces[0] != "fan.summer." {
		t.Fatalf("stored namespaces = %v, want the key's namespaces", namespaces)
	}

	// Namespace rule: the key covers fan.summer.* only.
	otherNS := h.addPublisher(t, "restricted", "fan.winter.")
	if status, code := h.uploadErrCode(t, cookie, "plugin", "excel.fyp", content, map[string]string{
		"signature": signBytes(otherNS, content), "keyId": "restricted",
	}); status != http.StatusBadRequest || code != "namespace-mismatch" {
		t.Fatalf("out-of-namespace plugin = %d/%s, want 400/namespace-mismatch", status, code)
	}
	// App packages need the "app" namespace.
	appContent := []byte("PK fake app archive")
	if status, code := h.uploadErrCode(t, cookie, "app", "iFlow-4.0.9-win-x64-portable.zip", appContent, map[string]string{
		"signature": signBytes(priv, appContent), "keyId": "ops",
	}); status != http.StatusBadRequest || code != "namespace-mismatch" {
		t.Fatalf("app upload without app namespace = %d/%s, want 400/namespace-mismatch", status, code)
	}
	appKey := h.addPublisher(t, "app-pub", "app")
	pkg = h.uploadSigned(t, cookie, "app", "iFlow-4.0.9-win-x64-portable.zip", appContent, appKey, "app-pub")
	if pkg["verified"] != true || pkg["platform"] != "windows" || pkg["arch"] != "x64" || pkg["version"] != "4.0.9" {
		t.Fatalf("app package metadata wrong: %+v", pkg)
	}
}

// ---- §5.2 metadata: .fyp manifest + app filenames ----

func TestPackageMetadataRules(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	pluginKey := h.addPublisher(t, "ops", "fan.summer.")
	appKey := h.addPublisher(t, "app-pub", "app")

	// A .fyp without a usable manifest is rejected outright.
	resp := h.uploadPackage(t, cookie, "plugin", "junk.fyp", []byte("not a zip"), map[string]string{
		"signature": signBytes(pluginKey, []byte("not a zip")), "keyId": "ops",
	})
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("non-zip .fyp status = %d, want 400", resp.StatusCode)
	}
	if code := decodeAdminBody(t, resp)["error"].(map[string]any)["code"]; code != "invalid-package" {
		t.Fatalf("non-zip .fyp code = %v, want invalid-package", code)
	}

	// manifest.json without id/version is rejected.
	empty := buildFyp(t, "", "NoId", "")
	if status, code := h.uploadErrCode(t, cookie, "plugin", "empty.fyp", empty, map[string]string{
		"signature": signBytes(pluginKey, empty), "keyId": "ops",
	}); status != http.StatusBadRequest || code != "invalid-package" {
		t.Fatalf("manifest without id/version = %d/%s, want 400/invalid-package", status, code)
	}

	// App kinds: pinned filename patterns.
	cases := []struct {
		filename              string
		wantVersion, wantPlat string
		wantArch              string
		wantOK                bool
	}{
		{"iFlow-4.0.9-win-x64-portable.zip", "4.0.9", "windows", "x64", true},
		{"iFlow-4.1.0-beta.2-win-arm64-portable.zip", "4.1.0-beta.2", "windows", "arm64", true},
		{"iFlow-UOS-4.0.9-linux-x64-portable.zip", "4.0.9", "linux", "x64", true},
		{"iFlow-UOS-4.0.9-linux-arm64-portable.zip", "4.0.9", "linux", "arm64", true},
		{"app-4.0.9.exe", "", "", "", false},
		{"iFlow-4.0.9-win-ia32-portable.zip", "", "", "", false},
		{"iFlow-UOS-4.0.9-linux-x64.tar.gz", "", "", "", false},
		{"iFlow-4.0.9-portable.zip", "", "", "", false},
	}
	for _, tc := range cases {
		v, p, a, ok := appPackageMeta(tc.filename)
		if ok != tc.wantOK || v != tc.wantVersion || p != tc.wantPlat || a != tc.wantArch {
			t.Fatalf("appPackageMeta(%q) = %q/%q/%q/%v, want %q/%q/%q/%v",
				tc.filename, v, p, a, ok, tc.wantVersion, tc.wantPlat, tc.wantArch, tc.wantOK)
		}
	}

	// Unrecognised app names are rejected at the API with a signed upload.
	if status, code := h.uploadErrCode(t, cookie, "app", "app-4.0.9.exe", appZip, map[string]string{
		"signature": signBytes(appKey, appZip), "keyId": "app-pub",
	}); status != http.StatusBadRequest || code != "invalid-package" {
		t.Fatalf("bad app filename = %d/%s, want 400/invalid-package", status, code)
	}
	pkg := h.uploadSigned(t, cookie, "app", "iFlow-UOS-4.0.9-linux-arm64-portable.zip", appZip, appKey, "app-pub")
	if pkg["platform"] != "linux" || pkg["arch"] != "arm64" || pkg["version"] != "4.0.9" {
		t.Fatalf("uos package metadata wrong: %+v", pkg)
	}
}

// ---- §5.3 rollout eligibility ----

// checkinWithPlugins registers a terminal whose last check-in reports the given
// plugin set (id → version) and the given terminal block overrides.
func (h *fleetHarness) checkinWithPlugins(t *testing.T, deviceID string, plugins []map[string]any, override map[string]any) {
	t.Helper()
	body := checkinBody(deviceID)
	status := body["status"].(map[string]any)
	status["plugins"] = plugins
	status["kiosk"] = nil
	for k, v := range override {
		body["terminal"].(map[string]any)[k] = v
	}
	h.doCheckin(t, deviceID, body)
}

func pluginEntry(id, version string) map[string]any {
	return map[string]any{"id": id, "name": id, "version": version, "enabled": true, "state": "ok"}
}

func TestRolloutEligibilityPlugin(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	priv := h.addPublisher(t, "ops", "fan.summer.")

	older := "1" + strings.Repeat("1", 63) // has excel 4.0.8 → eligible
	same := "2" + strings.Repeat("2", 63)  // has excel 4.0.9 → not-newer
	newer := "3" + strings.Repeat("3", 63) // has excel 4.1.0 → not-newer
	missing := "4" + strings.Repeat("4", 63)
	h.checkinWithPlugins(t, older, []map[string]any{pluginEntry("fan.summer.excel", "4.0.8")}, nil)
	h.checkinWithPlugins(t, same, []map[string]any{pluginEntry("fan.summer.excel", "4.0.9")}, nil)
	h.checkinWithPlugins(t, newer, []map[string]any{pluginEntry("fan.summer.excel", "4.1.0")}, nil)
	h.checkinWithPlugins(t, missing, []map[string]any{pluginEntry("fan.summer.mail", "1.0.0")}, nil)

	content := buildFyp(t, "fan.summer.excel", "Excel", "4.0.9")
	pkg := h.uploadSigned(t, cookie, "plugin", "excel.fyp", content, priv, "ops")

	// Without allowMissing the never-installed terminal is not-eligible.
	created := h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{older, same, newer, missing}},
		"batches":   []map[string]any{{"count": 10, "observeSeconds": 0}},
	}, cookie)
	ro := created["rollout"].(map[string]any)
	if got := len(ro["deviceIds"].([]any)); got != 1 {
		t.Fatalf("eligible targets = %d, want 1", got)
	}
	skipped := map[string]string{}
	for _, b := range ro["batches"].([]any) {
		for _, term := range b.(map[string]any)["terminals"].([]any) {
			tm := term.(map[string]any)
			if tm["state"] == "not-eligible" {
				skipped[tm["deviceId"].(string)] = tm["detail"].(string)
			}
		}
	}
	if len(skipped) != 3 {
		t.Fatalf("not-eligible entries = %v, want 3", skipped)
	}
	if skipped[same] != reasonNotNewer || skipped[newer] != reasonNotNewer {
		t.Fatalf("version reasons wrong: %v", skipped)
	}
	if skipped[missing] != reasonPluginMissing {
		t.Fatalf("missing-plugin reason = %q, want %q", skipped[missing], reasonPluginMissing)
	}
	// The ineligible terminal never received a command.
	for _, c := range h.fleet.data.Terminals[missing].Commands {
		if c.RolloutID == ro["id"].(string) {
			t.Fatal("not-eligible terminal must never be queued")
		}
	}

	// allowMissing opts the never-installed terminal in.
	created = h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"], "allowMissing": true,
		"targets": map[string]any{"deviceIds": []string{older, missing}},
		"batches": []map[string]any{{"count": 10, "observeSeconds": 0}},
	}, cookie)
	if got := len(created["rollout"].(map[string]any)["deviceIds"].([]any)); got != 2 {
		t.Fatalf("allowMissing eligible targets = %d, want 2", got)
	}
}

func TestRolloutEligibilityApp(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	appKey := h.addPublisher(t, "app-pub", "app")

	mk := func(id, os, arch, installType, appVersion string) string {
		device := strings.Repeat(id, 64)
		h.checkinWithPlugins(t, device, []map[string]any{}, map[string]any{
			"os": os, "arch": arch, "installType": installType, "appVersion": appVersion,
		})
		return device
	}
	good := mk("1", "UOS 22", "x86_64", "user-dir", "4.0.8")
	sysInst := mk("2", "UOS 22", "x86_64", "system", "4.0.8")
	winBox := mk("3", "Windows 11", "x86_64", "user-dir", "4.0.8")
	armBox := mk("4", "UOS 22", "arm64", "user-dir", "4.0.8")
	current := mk("5", "UOS 22", "x86_64", "user-dir", "4.0.9")

	content := []byte("PK fake uos app")
	pkg := h.uploadSigned(t, cookie, "app", "iFlow-UOS-4.0.9-linux-x64-portable.zip", content, appKey, "app-pub")
	created := h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{good, sysInst, winBox, armBox, current}},
		"batches":   []map[string]any{{"count": 10, "observeSeconds": 0}},
	}, cookie)
	ro := created["rollout"].(map[string]any)
	if got := len(ro["deviceIds"].([]any)); got != 1 {
		t.Fatalf("eligible app targets = %d, want 1 (good)", got)
	}
	reasons := map[string]string{}
	for _, b := range ro["batches"].([]any) {
		for _, term := range b.(map[string]any)["terminals"].([]any) {
			tm := term.(map[string]any)
			if tm["state"] == "not-eligible" {
				reasons[tm["deviceId"].(string)] = tm["detail"].(string)
			}
		}
	}
	if len(reasons) != 4 {
		t.Fatalf("not-eligible app targets = %v, want 4", reasons)
	}
	if reasons[sysInst] != reasonSystemInstall || reasons[winBox] != reasonPlatformMismatch ||
		reasons[armBox] != reasonArchMismatch || reasons[current] != reasonNotNewer {
		t.Fatalf("app reasons wrong: %v", reasons)
	}

	// Every resolved target ineligible → the rollout is refused.
	if resp := h.adminRequest(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{sysInst}},
		"batches":   []map[string]any{{"count": 1, "observeSeconds": 0}},
	}, cookie, true); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("all-ineligible rollout status = %d, want 400", resp.StatusCode)
	}
}

// ---- §5.3 preview ----

func TestRolloutPreview(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	priv := h.addPublisher(t, "ops", "fan.summer.")
	older := "1" + strings.Repeat("1", 63)
	missing := "2" + strings.Repeat("2", 63)
	h.checkinWithPlugins(t, older, []map[string]any{pluginEntry("fan.summer.excel", "4.0.8")}, nil)
	h.checkinWithPlugins(t, missing, []map[string]any{}, nil)

	content := buildFyp(t, "fan.summer.excel", "Excel", "4.0.9")
	pkg := h.uploadSigned(t, cookie, "plugin", "excel.fyp", content, priv, "ops")

	preview := h.adminJSON(t, "POST", "/api/admin/rollouts/preview", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{older, missing}},
	}, cookie)
	if int(preview["eligible"].(float64)) != 1 || int(preview["notEligible"].(float64)) != 1 || int(preview["total"].(float64)) != 2 {
		t.Fatalf("preview counts wrong: %+v", preview)
	}
	info := preview["package"].(map[string]any)
	if info["kind"] != "plugin" || info["pluginId"] != "fan.summer.excel" || info["version"] != "4.0.9" {
		t.Fatalf("preview package info wrong: %+v", info)
	}
	byID := map[string]map[string]any{}
	for _, it := range preview["items"].([]any) {
		item := it.(map[string]any)
		byID[item["deviceId"].(string)] = item
	}
	if !byID[older]["eligible"].(bool) || byID[older]["currentVersion"] != "4.0.8" {
		t.Fatalf("preview row for the eligible terminal wrong: %+v", byID[older])
	}
	if byID[missing]["eligible"].(bool) || byID[missing]["reason"] != reasonPluginMissing {
		t.Fatalf("preview row for the missing terminal wrong: %+v", byID[missing])
	}

	// Preview creates nothing.
	list := h.adminJSON(t, "GET", "/api/admin/rollouts", nil, cookie)
	if got := len(list["items"].([]any)); got != 0 {
		t.Fatalf("preview must not create rollouts, got %d", got)
	}
}

// ---- §5.4 command shapes ----

func TestInstallCommandShapes(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	device := strings.Repeat("12", 64)
	body := checkinBody(device)
	body["status"].(map[string]any)["kiosk"] = nil
	h.doCheckin(t, device, body)

	pluginKey := h.addPublisher(t, "ops", "fan.summer.")
	appKey := h.addPublisher(t, "app-pub", "app")
	pluginContent := buildFyp(t, "fan.summer.excel", "Excel", "4.0.9")
	plugin := h.uploadSigned(t, cookie, "plugin", "excel.fyp", pluginContent, pluginKey, "ops")
	appContent := []byte("PK fake app")
	app := h.uploadSigned(t, cookie, "app", "iFlow-4.0.9-win-x64-portable.zip", appContent, appKey, "app-pub")

	post := func(params map[string]any, typ string) *http.Response {
		return h.adminRequest(t, "POST", "/api/admin/terminals/"+device+"/commands",
			map[string]any{"type": typ, "params": params}, cookie, true)
	}

	// Old update.apply shape is gone.
	if resp := post(map[string]any{"target": "app", "version": "4.0.9"}, "update.apply"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("legacy update.apply shape status = %d, want 400", resp.StatusCode)
	}
	// plugin.install: all six fields, consistent with the package.
	full := map[string]any{
		"packageId": plugin["id"], "sha256": plugin["sha256"], "signature": plugin["signature"],
		"keyId": plugin["keyId"], "pluginId": plugin["pluginId"], "version": plugin["version"],
	}
	if resp := post(full, "plugin.install"); resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("valid plugin.install status = %d (%s)", resp.StatusCode, raw)
	}
	for _, tc := range []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"missing keyId", func(p map[string]any) { delete(p, "keyId") }},
		{"missing signature", func(p map[string]any) { p["signature"] = "" }},
		{"wrong pluginId", func(p map[string]any) { p["pluginId"] = "fan.summer.other" }},
		{"wrong version", func(p map[string]any) { p["version"] = "9.9.9" }},
		{"wrong sha", func(p map[string]any) { p["sha256"] = strings.Repeat("a", 64) }},
	} {
		t.Run("plugin.install "+tc.name, func(t *testing.T) {
			p := map[string]any{}
			for k, v := range full {
				p[k] = v
			}
			tc.mutate(p)
			if resp := post(p, "plugin.install"); resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", resp.StatusCode)
			}
		})
	}
	// plugin.install must refuse an app package.
	if resp := post(map[string]any{
		"packageId": app["id"], "sha256": app["sha256"], "signature": app["signature"],
		"keyId": app["keyId"], "pluginId": "x", "version": app["version"],
	}, "plugin.install"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("plugin.install with app package status = %d, want 400", resp.StatusCode)
	}

	// update.apply: the §5.4 shape, consistent with the app package.
	appParams := map[string]any{
		"packageId": app["id"], "sha256": app["sha256"], "signature": app["signature"],
		"keyId": app["keyId"], "version": app["version"],
		"platform": app["platform"], "arch": app["arch"],
	}
	if resp := post(appParams, "update.apply"); resp.StatusCode != http.StatusOK {
		raw, _ := io.ReadAll(resp.Body)
		t.Fatalf("valid update.apply status = %d (%s)", resp.StatusCode, raw)
	}
	for _, tc := range []struct {
		name   string
		mutate func(map[string]any)
	}{
		{"missing platform", func(p map[string]any) { delete(p, "platform") }},
		{"wrong arch", func(p map[string]any) { p["arch"] = "ia32" }},
		{"wrong platform", func(p map[string]any) { p["platform"] = "linux" }},
		{"missing version", func(p map[string]any) { p["version"] = "" }},
	} {
		t.Run("update.apply "+tc.name, func(t *testing.T) {
			p := map[string]any{}
			for k, v := range appParams {
				p[k] = v
			}
			tc.mutate(p)
			if resp := post(p, "update.apply"); resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", resp.StatusCode)
			}
		})
	}
	// update.apply must refuse a plugin package.
	if resp := post(map[string]any{
		"packageId": plugin["id"], "sha256": plugin["sha256"], "signature": plugin["signature"],
		"keyId": plugin["keyId"], "version": plugin["version"],
		"platform": "windows", "arch": "x64",
	}, "update.apply"); resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("update.apply with plugin package status = %d, want 400", resp.StatusCode)
	}
}

// ---- §5.6 result derivation ----

func TestAppRolloutResultStates(t *testing.T) {
	h := newFleetHarness(t)
	cookie := h.setupAdmin(t)
	appKey := h.addPublisher(t, "app-pub", "app")

	applied := "1" + strings.Repeat("1", 63) // ack ok → applying, then installed
	manualT := "2" + strings.Repeat("2", 63) // unsupported-by-shell → manual
	failedT := "3" + strings.Repeat("3", 63) // download-failed → failed
	for _, d := range []struct {
		id      string
		version string
	}{{applied, "4.0.8"}, {manualT, "4.0.8"}, {failedT, "4.0.8"}} {
		h.checkinWithPlugins(t, d.id, []map[string]any{}, map[string]any{
			"os": "UOS 22", "arch": "x86_64", "installType": "user-dir", "appVersion": d.version,
		})
	}
	content := []byte("PK fake app")
	pkg := h.uploadSigned(t, cookie, "app", "iFlow-UOS-4.0.9-linux-x64-portable.zip", content, appKey, "app-pub")
	created := h.adminJSON(t, "POST", "/api/admin/rollouts", map[string]any{
		"packageId": pkg["id"],
		"targets":   map[string]any{"deviceIds": []string{applied, manualT, failedT}},
		"batches":   []map[string]any{{"count": 10, "observeSeconds": 0}},
	}, cookie)
	roID := created["rollout"].(map[string]any)["id"].(string)

	cmdOf := func(device string) string {
		for _, c := range h.fleet.data.Terminals[device].Commands {
			if c.RolloutID == roID {
				return c.ID
			}
		}
		t.Fatalf("no rollout command for %s", device)
		return ""
	}
	ack := func(device string, ok bool, errText string) {
		body := checkinBody(device)
		body["status"].(map[string]any)["kiosk"] = nil
		body["terminal"].(map[string]any)["appVersion"] = "4.0.8"
		ackEntry := map[string]any{"commandId": cmdOf(device), "ok": ok, "finishedAt": h.now.UnixMilli()}
		if errText != "" {
			ackEntry["error"] = errText
		} else {
			ackEntry["result"] = map[string]any{"state": "applying", "targetVersion": "4.0.9"}
		}
		body["acks"] = []map[string]any{ackEntry}
		h.doCheckin(t, device, body)
	}
	stateOf := func(device string) string {
		ro := h.adminJSON(t, "GET", "/api/admin/rollouts/"+roID, nil, cookie)["rollout"].(map[string]any)
		for _, b := range ro["batches"].([]any) {
			for _, term := range b.(map[string]any)["terminals"].([]any) {
				tm := term.(map[string]any)
				if tm["deviceId"] == device {
					return tm["state"].(string)
				}
			}
		}
		return "?"
	}

	// update.apply ack ok → the job is armed: applying (not installed yet).
	ack(applied, true, "")
	ack(manualT, false, "unsupported-by-shell")
	ack(failedT, false, "download-failed")
	if got := stateOf(applied); got != "applying" {
		t.Fatalf("state after ok update.apply ack = %q, want applying", got)
	}
	if got := stateOf(manualT); got != "manual" {
		t.Fatalf("unsupported-by-shell state = %q, want manual", got)
	}
	if got := stateOf(failedT); got != "failed" {
		t.Fatalf("download-failed state = %q, want failed", got)
	}
	progress := h.adminJSON(t, "GET", "/api/admin/rollouts/"+roID, nil, cookie)["rollout"].(map[string]any)["progress"].(map[string]any)
	if int(progress["applying"].(float64)) != 1 || int(progress["manual"].(float64)) != 1 || int(progress["failed"].(float64)) != 1 {
		t.Fatalf("progress counters wrong: %+v", progress)
	}

	// A later check-in reporting appVersion >= package version → installed.
	body := checkinBody(applied)
	body["status"].(map[string]any)["kiosk"] = nil
	body["terminal"].(map[string]any)["appVersion"] = "4.0.9"
	h.doCheckin(t, applied, body)
	if got := stateOf(applied); got != "installed" {
		t.Fatalf("state after appVersion 4.0.9 check-in = %q, want installed", got)
	}
}

// ---- version ordering ----

func TestCompareVersions(t *testing.T) {
	cases := []struct {
		a, b string
		want int
	}{
		{"4.0.8", "4.0.9", -1},
		{"4.0.9", "4.0.10", -1}, // numeric, not lexicographic
		{"4.0.10", "4.0.9", 1},
		{"4.0", "4.0.0", 0},
		{"4.0.9", "4.0.9", 0},
		{"4.0.9-beta.1", "4.0.9", -1},
		{"4.0.9", "4.0.9-beta.1", 1},
		{"4.0.9-beta.1", "4.0.9-beta.2", -1},
		{"4.1", "4.0.9", 1},
		{"3.9.9", "4.0.0", -1},
	}
	for _, tc := range cases {
		if got := compareVersions(tc.a, tc.b); got != tc.want {
			t.Fatalf("compareVersions(%q,%q) = %d, want %d", tc.a, tc.b, got, tc.want)
		}
	}
	if !versionNotNewer("4.0.9", "4.0.9") || !versionNotNewer("4.1.0", "4.0.9") {
		t.Fatal("same or newer installed versions must count as not-newer")
	}
	if versionNotNewer("4.0.8", "4.0.9") {
		t.Fatal("older installed version must be newer-able")
	}
}
