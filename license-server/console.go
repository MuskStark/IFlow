// Console hosting (§3 host side): the operator console's static files live in
// license-server/console/ (owned separately) and are embedded at build time with
// go:embed. index.html is served with Cache-Control: no-store, MIME types are set
// explicitly, paths cannot escape the embedded tree, and unknown non-asset GET
// paths fall back to index.html (SPA routing). While the console directory has no
// index.html (e.g. mid-development), "/" answers 503 with a placeholder page.
package main

import (
	"bytes"
	"embed"
	"io"
	"io/fs"
	"mime"
	"net/http"
	"path"
	"strings"
	"time"
)

// The non-"all" embed form skips every entry whose name begins with "." or "_"
// at any depth, so the console developer's dev harness in console/_mock/
// (mock server + screenshots) stays out of production binaries.
//
//go:embed console
var embeddedConsole embed.FS

// consolePlaceholder is served when the embedded console has no index.html yet.
const consolePlaceholder = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>iFlow fleet console</title></head>
<body style="font-family: system-ui, sans-serif; max-width: 40rem; margin: 4rem auto;">
<h1>iFlow fleet console</h1>
<p>The console bundle is not built into this binary yet (license-server/console/index.html
is missing). Rebuild the server once the console sources are in place.</p>
<p style="color:#666">HTTP 503 — console not built.</p>
</body></html>
`

// newConsoleHandler serves the embedded console tree at /.
func newConsoleHandler() http.Handler {
	sub, err := fs.Sub(embeddedConsole, "console")
	if err != nil {
		// The embed directive guarantees the root exists; this is unreachable.
		panic("license-server: embedded console missing: " + err.Error())
	}
	return &consoleHandler{fsys: sub}
}

type consoleHandler struct {
	fsys fs.FS
}

func (h *consoleHandler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if r.Method != http.MethodGet && r.Method != http.MethodHead {
		w.Header().Set("Allow", "GET, HEAD")
		http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
		return
	}
	name := strings.TrimPrefix(r.URL.Path, "/")
	if name == "" {
		name = "index.html"
	}
	// API namespaces never fall back to the SPA, even if routing hands them here.
	if name == "api" || strings.HasPrefix(name, "api/") || name == "v1" || strings.HasPrefix(name, "v1/") {
		http.NotFound(w, r)
		return
	}
	// The console developer's mock fixtures stay out of production builds (both
	// the historic mock/ layout and the underscore-excluded _mock/ layout).
	if strings.HasPrefix(name, "mock/") || name == "mock" ||
		strings.HasPrefix(name, "_mock/") || name == "_mock" {
		http.NotFound(w, r)
		return
	}
	name = path.Clean(name)
	if name == ".." || strings.HasPrefix(name, "../") || strings.HasPrefix(name, "/") {
		http.NotFound(w, r)
		return
	}
	if file, err := h.fsys.Open(name); err == nil {
		info, statErr := file.Stat()
		if statErr == nil && !info.IsDir() {
			defer file.Close()
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			if ct := consoleMime(name); ct != "" {
				w.Header().Set("Content-Type", ct)
			}
			serveConsoleFile(w, r, file, path.Base(name), info.ModTime())
			return
		}
		_ = file.Close()
	}

	// Not a file: SPA fallback for extension-less routes, 404 for asset misses,
	// 503 while the console has no index.html at all.
	if index, err := h.fsys.Open("index.html"); err == nil {
		info, statErr := index.Stat()
		if statErr == nil && !info.IsDir() {
			defer index.Close()
			if strings.Contains(path.Base(name), ".") {
				http.NotFound(w, r)
				return
			}
			w.Header().Set("Cache-Control", "no-store")
			w.Header().Set("X-Content-Type-Options", "nosniff")
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			serveConsoleFile(w, r, index, "index.html", info.ModTime())
			return
		}
		_ = index.Close()
	}
	w.Header().Set("Cache-Control", "no-store")
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	w.WriteHeader(http.StatusServiceUnavailable)
	_, _ = w.Write([]byte(consolePlaceholder))
}

// serveConsoleFile serves an embedded file with range support when the underlying
// fs.File is seekable, and with a full in-memory read otherwise.
func serveConsoleFile(w http.ResponseWriter, r *http.Request, file fs.File, name string, mod time.Time) {
	if rs, ok := file.(io.ReadSeeker); ok {
		http.ServeContent(w, r, name, mod, rs)
		return
	}
	data, err := io.ReadAll(file)
	if err != nil {
		http.Error(w, "read error", http.StatusInternalServerError)
		return
	}
	http.ServeContent(w, r, name, mod, bytes.NewReader(data))
}

// consoleMime maps the console's file types explicitly so serving never depends on
// the host machine's mime database.
func consoleMime(name string) string {
	switch strings.ToLower(path.Ext(name)) {
	case ".html", ".htm":
		return "text/html; charset=utf-8"
	case ".js", ".mjs":
		return "text/javascript; charset=utf-8"
	case ".css":
		return "text/css; charset=utf-8"
	case ".json", ".map":
		return "application/json; charset=utf-8"
	case ".svg":
		return "image/svg+xml"
	case ".png":
		return "image/png"
	case ".jpg", ".jpeg":
		return "image/jpeg"
	case ".gif":
		return "image/gif"
	case ".webp":
		return "image/webp"
	case ".ico":
		return "image/x-icon"
	case ".woff":
		return "font/woff"
	case ".woff2":
		return "font/woff2"
	case ".txt":
		return "text/plain; charset=utf-8"
	}
	if guessed := mime.TypeByExtension(strings.ToLower(path.Ext(name))); guessed != "" {
		return guessed
	}
	return "application/octet-stream"
}
