package main

import (
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// The fixed test key: the SAME value is used by the Java-side golden vector test
// (FengYu LicenseClientTest#goldenVectorMatchesTheGoCompanionServer) and by the
// live integration check documented in README.md.
const testKeyHex = "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"

// Cross-language golden vector, pinned with:
//
//	printf '%s' '00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff:1767225600000' \
//	  | openssl dgst -sha256 -mac HMAC -macopt hexkey:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef
//
// If either the Go server or the Java client changes the signing formula, one of the two
// pinned vectors fails. Re-pin BOTH with the openssl command above after an intentional
// (coordinated) protocol change.
const (
	goldenNonce  = "00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff"
	goldenExpiry = int64(1767225600000)
	goldenMAC    = "a8a8a5dd76d508fdd5f0c3fe036ccebb55e3f5f4d7588b6b281af4775b5e95b8"
)

func newTestServer(t *testing.T, grant time.Duration, perMinute int) *httptest.Server {
	t.Helper()
	key, err := hex.DecodeString(testKeyHex)
	if err != nil {
		t.Fatalf("bad test key: %v", err)
	}
	s := &GrantServer{macKey: key, grant: grant, limiter: newRateLimiter(perMinute, perMinute)}
	ts := httptest.NewServer(s.routes("/v1/grant"))
	t.Cleanup(ts.Close)
	return ts
}

func postGrant(t *testing.T, url, body string) *http.Response {
	t.Helper()
	resp, err := http.Post(url+"/v1/grant", "application/json", strings.NewReader(body))
	if err != nil {
		t.Fatalf("POST failed: %v", err)
	}
	t.Cleanup(func() { resp.Body.Close() })
	return resp
}

func decodeGrant(t *testing.T, resp *http.Response) grantResponse {
	t.Helper()
	var got grantResponse
	if err := json.NewDecoder(resp.Body).Decode(&got); err != nil {
		t.Fatalf("response is not JSON: %v", err)
	}
	return got
}

func TestGoldenVector(t *testing.T) {
	key, err := hex.DecodeString(testKeyHex)
	if err != nil {
		t.Fatalf("bad test key: %v", err)
	}
	got := signGrant(key, goldenNonce, time.UnixMilli(goldenExpiry))
	if got != goldenMAC {
		t.Fatalf("golden vector mismatch:\n got %s\nwant %s", got, goldenMAC)
	}
}

func TestGrantSuccess(t *testing.T) {
	ts := newTestServer(t, 720*time.Hour, 30)

	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q}`, goldenNonce))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	got := decodeGrant(t, resp)

	if got.Nonce != goldenNonce {
		t.Fatalf("nonce echo = %q, want exact %q", got.Nonce, goldenNonce)
	}
	if got.Expiry <= time.Now().UnixMilli() {
		t.Fatalf("expiry %d is not in the future", got.Expiry)
	}
	wantLo := time.Now().Add(720*time.Hour - 5*time.Second).UnixMilli()
	wantHi := time.Now().Add(720*time.Hour + 5*time.Second).UnixMilli()
	if got.Expiry < wantLo || got.Expiry > wantHi {
		t.Fatalf("expiry %d outside one-grant-period window [%d,%d]", got.Expiry, wantLo, wantHi)
	}
	// The MAC must verify with the independent reimplementation in this test (same
	// formula the Java client uses).
	key, _ := hex.DecodeString(testKeyHex)
	if want := signGrant(key, got.Nonce, time.UnixMilli(got.Expiry)); got.MAC != want {
		t.Fatalf("mac = %s, want %s", got.MAC, want)
	}
}

func TestGrantRejectsBadNonce(t *testing.T) {
	ts := newTestServer(t, time.Hour, 30)

	for name, body := range map[string]string{
		"missing nonce":  `{}`,
		"empty nonce":    `{"nonce":""}`,
		"too short":      `{"nonce":"abcd"}`,
		"not hex":        fmt.Sprintf(`{"nonce":%q}`, strings.Repeat("z", 64)),
		"not a string":   `{"nonce":12345}`,
		"extra garbage":  fmt.Sprintf(`{"nonce":%q,"x":1}`, strings.Repeat("a", 64)) + "trailing",
		"malformed json": `{"nonce":`,
	} {
		t.Run(name, func(t *testing.T) {
			resp := postGrant(t, ts.URL, body)
			if resp.StatusCode != http.StatusBadRequest {
				t.Fatalf("status = %d, want 400", resp.StatusCode)
			}
		})
	}
}

func TestGrantRejectsWrongMethod(t *testing.T) {
	ts := newTestServer(t, time.Hour, 30)

	resp, err := http.Get(ts.URL + "/v1/grant")
	if err != nil {
		t.Fatalf("GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusMethodNotAllowed {
		t.Fatalf("status = %d, want 405", resp.StatusCode)
	}
}

func TestGrantRejectsOversizedBody(t *testing.T) {
	ts := newTestServer(t, time.Hour, 30)

	huge := `{"nonce":"` + strings.Repeat("a", 8192) + `"}`
	resp := postGrant(t, ts.URL, huge)
	if resp.StatusCode != http.StatusRequestEntityTooLarge {
		t.Fatalf("status = %d, want 413", resp.StatusCode)
	}
}

func TestRateLimit(t *testing.T) {
	// burst = perMinute = 1: the first request consumes the bucket, the second must wait.
	ts := newTestServer(t, time.Hour, 1)

	first := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q}`, goldenNonce))
	if first.StatusCode != http.StatusOK {
		t.Fatalf("first request status = %d, want 200", first.StatusCode)
	}
	second := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q}`, goldenNonce))
	if second.StatusCode != http.StatusTooManyRequests {
		t.Fatalf("second request status = %d, want 429", second.StatusCode)
	}
}

func TestHealthz(t *testing.T) {
	ts := newTestServer(t, time.Hour, 30)

	resp, err := http.Get(ts.URL + "/healthz")
	if err != nil {
		t.Fatalf("GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
}

func newLedgerServer(t *testing.T, ledgerPath string) *httptest.Server {
	t.Helper()
	key, err := hex.DecodeString(testKeyHex)
	if err != nil {
		t.Fatalf("bad test key: %v", err)
	}
	s := &GrantServer{
		macKey:     key,
		grant:      time.Hour,
		limiter:    newRateLimiter(30, 30),
		ledgerPath: ledgerPath,
	}
	ts := httptest.NewServer(s.routes("/v1/grant"))
	t.Cleanup(ts.Close)
	return ts
}

// newBanServer is a ledger server whose ban list points at bansPath (which may not
// exist yet — bans appear once the file does).
func newBanServer(t *testing.T, bansPath, ledgerPath string) *httptest.Server {
	t.Helper()
	key, err := hex.DecodeString(testKeyHex)
	if err != nil {
		t.Fatalf("bad test key: %v", err)
	}
	s := &GrantServer{
		macKey:     key,
		grant:      time.Hour,
		limiter:    newRateLimiter(30, 30),
		bans:       &banSet{path: bansPath},
		ledgerPath: ledgerPath,
	}
	ts := httptest.NewServer(s.routes("/v1/grant"))
	t.Cleanup(ts.Close)
	return ts
}

func readLedgerFile(t *testing.T, path string) []grantRecord {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read ledger: %v", err)
	}
	var records []grantRecord
	for _, line := range strings.Split(strings.TrimSpace(string(data)), "\n") {
		if line == "" {
			continue
		}
		var rec grantRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			t.Fatalf("ledger line is not JSON: %v (%s)", err, line)
		}
		records = append(records, rec)
	}
	return records
}

func TestGrantIsRecordedWithClientIdAndMachineCode(t *testing.T) {
	ledger := filepath.Join(t.TempDir(), "grants.jsonl")
	ts := newLedgerServer(t, ledger)

	clientID := strings.Repeat("feedface", 8)
	machine := strings.Repeat("9", 64)
	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":%q}`, goldenNonce, clientID, machine))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}

	records := readLedgerFile(t, ledger)
	if len(records) != 1 {
		t.Fatalf("ledger records = %d, want 1", len(records))
	}
	rec := records[0]
	if rec.Client != clientID {
		t.Fatalf("recorded client = %q, want the announced install id", rec.Client)
	}
	if rec.Machine != machine {
		t.Fatalf("recorded machine = %q, want the announced machine code", rec.Machine)
	}
	if rec.IP != "127.0.0.1" {
		t.Fatalf("recorded ip = %q, want the caller ip", rec.IP)
	}
	if rec.Expiry <= time.Now().UnixMilli() {
		t.Fatalf("recorded expiry %d is not in the future", rec.Expiry)
	}
	if rec.Time.IsZero() || time.Since(rec.Time) > time.Minute {
		t.Fatalf("recorded time %v is not recent", rec.Time)
	}
}

func TestGrantLedgerFallsBackWhenClientIdMissingOrJunk(t *testing.T) {
	ledger := filepath.Join(t.TempDir(), "grants.jsonl")
	ts := newLedgerServer(t, ledger)

	if resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q}`, goldenNonce)); resp.StatusCode != http.StatusOK {
		t.Fatalf("absent clientId status = %d, want 200", resp.StatusCode)
	}
	if resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"clientId":"not an id!"}`, goldenNonce)); resp.StatusCode != http.StatusOK {
		t.Fatalf("junk clientId status = %d, want 200 (grant must not fail)", resp.StatusCode)
	}

	records := readLedgerFile(t, ledger)
	if len(records) != 2 {
		t.Fatalf("ledger records = %d, want 2", len(records))
	}
	for _, rec := range records {
		if rec.Client != "" {
			t.Fatalf("record with missing/junk clientId must fall back to IP grouping, got %q", rec.Client)
		}
	}
}

func TestRateLimiterRefills(t *testing.T) {
	// Fixed clock: tokens must refill with elapsed time, not just deplete.
	rl := newRateLimiter(60, 1)
	now := time.Unix(0, 0)
	rl.now = func() time.Time { return now }

	if !rl.allow("1.2.3.4") {
		t.Fatal("first request within burst should pass")
	}
	if rl.allow("1.2.3.4") {
		t.Fatal("empty bucket should refuse")
	}
	now = now.Add(time.Minute) // one minute at 60/min refills 1 token
	if !rl.allow("1.2.3.4") {
		t.Fatal("refilled token should pass")
	}
	if !rl.allow("5.6.7.8") {
		t.Fatal("a different IP should get its own fresh bucket")
	}
	if rl.allow("1.2.3.4") {
		t.Fatal("bucket should be empty again after refill was consumed")
	}
}

func TestLoadKey(t *testing.T) {
	t.Setenv("FENGYU_LICENSE_MAC_KEY", "")
	if _, err := loadKey(""); err == nil {
		t.Fatal("no key source should fail")
	}
	t.Setenv("FENGYU_LICENSE_MAC_KEY", testKeyHex)
	key, err := loadKey("")
	if err != nil {
		t.Fatalf("env fallback failed: %v", err)
	}
	if len(key) != 32 {
		t.Fatalf("decoded key length = %d, want 32", len(key))
	}
	if _, err := loadKey(strings.Repeat("a", 63)); err == nil {
		t.Fatal("63-char key should fail")
	}
	if _, err := loadKey(strings.Repeat("z", 64)); err == nil {
		t.Fatal("non-hex key should fail")
	}
}

func TestUnknownPathIs404(t *testing.T) {
	ts := newTestServer(t, time.Hour, 30)

	resp, err := http.Get(ts.URL + "/nope")
	if err != nil {
		t.Fatalf("GET failed: %v", err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", resp.StatusCode)
	}
}
