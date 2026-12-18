// Console hosting tests: the handler logic is exercised against fstest.MapFS
// doubles so the tests do not depend on what the console engineer currently has
// in license-server/console/. A smoke test pins the real embedded tree to
// answering / without panicking (200 with a built console, 503 while it is
// missing).
package main

import (
	"io"
	"io/fs"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"testing/fstest"
)

func consoleServer(t *testing.T, files map[string]string) *httptest.Server {
	t.Helper()
	var mapFS fstest.MapFS = fstest.MapFS{}
	for name, content := range files {
		mapFS[name] = &fstest.MapFile{Data: []byte(content)}
	}
	ts := httptest.NewServer(&consoleHandler{fsys: fs.FS(mapFS)})
	t.Cleanup(ts.Close)
	return ts
}

func get(t *testing.T, url string) (int, http.Header, string) {
	t.Helper()
	resp, err := http.Get(url)
	if err != nil {
		t.Fatalf("GET %s: %v", url, err)
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(resp.Body)
	return resp.StatusCode, resp.Header, string(body)
}

func TestConsoleServesIndexAndAssets(t *testing.T) {
	ts := consoleServer(t, map[string]string{
		"index.html":        "<!doctype html><html><body>console</body></html>",
		"assets/app.js":     "console.log('app')",
		"assets/app.css":    "body{}",
		"assets/logo.svg":   "<svg/>",
		"assets/app.js.map": "{}",
	})

	status, header, body := get(t, ts.URL+"/")
	if status != http.StatusOK || !strings.Contains(body, "console") {
		t.Fatalf("GET / = %d %q", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("index content type = %q", ct)
	}
	if cc := header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("index cache-control = %q, want no-store", cc)
	}

	status, header, _ = get(t, ts.URL+"/assets/app.js")
	if status != http.StatusOK || !strings.HasPrefix(header.Get("Content-Type"), "text/javascript") {
		t.Fatalf("js content type = %q status %d", header.Get("Content-Type"), status)
	}
	status, header, _ = get(t, ts.URL+"/assets/app.css")
	if status != http.StatusOK || !strings.HasPrefix(header.Get("Content-Type"), "text/css") {
		t.Fatalf("css content type = %q", header.Get("Content-Type"))
	}
	status, _, _ = get(t, ts.URL+"/assets/logo.svg")
	if status != http.StatusOK {
		t.Fatalf("svg status = %d", status)
	}
	status, header, _ = get(t, ts.URL+"/assets/app.js.map")
	if status != http.StatusOK || !strings.HasPrefix(header.Get("Content-Type"), "application/json") {
		t.Fatalf("map content type = %q", header.Get("Content-Type"))
	}
}

func TestConsoleSPAFallbackAndAssetMiss(t *testing.T) {
	ts := consoleServer(t, map[string]string{
		"index.html": "<html>spa</html>",
	})

	// Unknown extension-less route → index.html (SPA routing).
	status, header, body := get(t, ts.URL+"/terminals/abc/logs")
	if status != http.StatusOK || !strings.Contains(body, "spa") {
		t.Fatalf("SPA fallback = %d %q", status, body)
	}
	if ct := header.Get("Content-Type"); !strings.HasPrefix(ct, "text/html") {
		t.Fatalf("fallback content type = %q", ct)
	}
	if cc := header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("fallback cache-control = %q", cc)
	}

	// Missing asset (path with an extension) → plain 404, not HTML.
	status, _, _ = get(t, ts.URL+"/assets/missing.js")
	if status != http.StatusNotFound {
		t.Fatalf("missing asset status = %d, want 404", status)
	}
}

func TestConsolePathTraversal(t *testing.T) {
	ts := consoleServer(t, map[string]string{"index.html": "<html>ok</html>"})
	for _, path := range []string{
		"/../../etc/passwd",
		"/..%2f..%2fetc/passwd",
		"/a/../../../etc/passwd",
		"/console/../../server.go",
	} {
		status, _, body := get(t, ts.URL+path)
		if status == http.StatusOK && strings.Contains(body, "package main") {
			t.Fatalf("path %q escaped the embedded tree", path)
		}
		if status != http.StatusNotFound && status != http.StatusOK {
			t.Fatalf("path %q status = %d", path, status)
		}
	}
}

func TestConsoleNotBuiltAnswers503(t *testing.T) {
	ts := consoleServer(t, map[string]string{"assets/app.js": "console.log('x')"})
	status, header, body := get(t, ts.URL+"/")
	if status != http.StatusServiceUnavailable {
		t.Fatalf("missing index status = %d, want 503", status)
	}
	if !strings.Contains(body, "console not built") {
		t.Fatalf("placeholder page missing: %q", body)
	}
	if cc := header.Get("Cache-Control"); cc != "no-store" {
		t.Fatalf("placeholder cache-control = %q", cc)
	}
}

func TestConsoleRootSubtreeIsolation(t *testing.T) {
	// At the mux level the exact /v1 and /api/admin patterns win over the "/"
	// console fallback: the SPA must never swallow API paths.
	h := newFleetHarness(t)
	status, _, body := get(t, h.ts.URL+"/api/admin/terminals")
	if status != http.StatusUnauthorized || !strings.Contains(body, "unauthorized") {
		t.Fatalf("GET /api/admin/terminals = %d %q, want 401 JSON (console must not shadow /api)", status, body)
	}
	status, _, _ = get(t, h.ts.URL+"/api/nothing-here")
	if status != http.StatusNotFound {
		t.Fatalf("GET /api/nothing-here = %d, want 404", status)
	}
}

// The real embedded tree (whatever the console engineer has committed) must
// answer / without panicking: 200 when index.html exists, 503 while it does not.
func TestConsoleRealEmbedSmoke(t *testing.T) {
	h := newFleetHarness(t)
	status, _, _ := get(t, h.ts.URL+"/")
	if status != http.StatusOK && status != http.StatusServiceUnavailable {
		t.Fatalf("GET / = %d, want 200 or 503", status)
	}
	status, _, body := get(t, h.ts.URL+"/healthz")
	if status != http.StatusOK || !strings.Contains(body, "ok") {
		t.Fatalf("healthz = %d %q", status, body)
	}
	// Unknown /v1 paths stay 404 (not swallowed by the console fallback).
	status, _, _ = get(t, h.ts.URL+"/v1/definitely-not-a-thing")
	if status != http.StatusNotFound {
		t.Fatalf("unknown /v1 path = %d, want 404", status)
	}
}
