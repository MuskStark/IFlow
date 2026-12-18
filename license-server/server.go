// Package main implements the companion grant server for FengYu's recurring
// authorization guard (循环授权): one endpoint that exchanges a fresh client nonce for
// a signed one-month authorization, exactly matching the protocol contract documented
// in FengYu's Java `fan.summer.fengyu.license.LicenseClient` javadoc.
//
//	POST <path>
//	Content-Type: application/json
//
//	{"nonce":"<64 hex chars, fresh per request>"}
//
//	→ 200
//	{"expiry":<epoch millis>,"nonce":"<exact echo>","mac":"<hex>"}
//
//	mac = hex(HMAC-SHA256(macKey, UTF-8("<nonce>:<expiryMillis>")))
//
// The mac key MUST be the same 64-hex value configured in the client's gitignored
// FengYu/license-build.properties (license.mac-key). The server intentionally stays a
// few hundred lines of stdlib-only Go: no framework, no external dependencies.
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"
)

// The request is a tiny JSON object; anything larger is rejected before parsing.
const maxRequestBytes = 4096

// The client sends 32 random bytes hex-encoded; be liberal about case (the echo is
// byte-exact either way) and strict about length/alphabet.
var noncePattern = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)

// clientIdPattern gates what reaches the grant ledger: the FengYu client sends a stable
// 64-hex installation id (LicenseIdentity); anything else is ignored so the client
// falls back to caller-IP grouping instead of polluting the ledger.
var clientIdPattern = regexp.MustCompile(`^[0-9a-fA-F]{8,128}$`)

// machineCodePattern: the FengYu client sends SHA-256 of its normalized hardware id
// (MachineCode), always 64 hex chars.
var machineCodePattern = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)

// GrantServer serves the grant exchange. It is stateless apart from the rate limiter
// and ban list and safe for concurrent use. When ledgerPath is set, every successful
// grant is appended to that JSON-lines ledger for the `grants` query command.
// When fleet is set, the same handler tree also exposes the fleet control center
// (terminal API + admin console) and each grant contact is recorded as a sighting.
type GrantServer struct {
	macKey     []byte
	grant      time.Duration
	limiter    *rateLimiter
	bans       *banSet
	ledgerPath string
	ledgerMu   sync.Mutex
	fleet      *FleetState
}

type grantRequest struct {
	Nonce       string `json:"nonce"`
	ClientID    string `json:"clientId"`
	MachineCode string `json:"machineCode"`
}

type grantResponse struct {
	Expiry int64  `json:"expiry"`
	Nonce  string `json:"nonce"`
	MAC    string `json:"mac"`
}

func (s *GrantServer) routes(grantPath string) http.Handler {
	mux := http.NewServeMux()
	// Method-scoped patterns: Go 1.22+ mux answers other methods with 405 itself.
	mux.HandleFunc("POST "+grantPath, s.handleGrant)
	mux.HandleFunc("GET "+grantPath, func(w http.ResponseWriter, _ *http.Request) {
		writeError(w, http.StatusMethodNotAllowed, "method not allowed")
	})
	mux.HandleFunc("GET /healthz", s.handleHealth)
	if s.fleet != nil {
		// Subtree dispatchers; the exact grant patterns above win over "/v1/".
		mux.Handle("/v1/", s.fleet.terminalAPI())
		mux.Handle("/api/admin/", s.fleet.adminAPI())
		mux.Handle("/", newConsoleHandler())
	}
	return mux
}

func (s *GrantServer) handleGrant(w http.ResponseWriter, r *http.Request) {
	// Per-handler deadlines replace the former global Read/Write timeouts so the
	// fleet endpoints can opt into longer windows (package upload/download).
	setDeadline(w, 10*time.Second)
	ip := remoteIP(r)
	if !s.limiter.allow(ip) {
		writeError(w, http.StatusTooManyRequests, "rate limit exceeded")
		return
	}
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxRequestBytes))
	if err != nil {
		var tooLarge *http.MaxBytesError
		if asMaxBytes(err, &tooLarge) {
			writeError(w, http.StatusRequestEntityTooLarge, "request body too large")
		} else {
			writeError(w, http.StatusBadRequest, "could not read request body")
		}
		return
	}
	var req grantRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, http.StatusBadRequest, "malformed JSON body")
		return
	}
	if !noncePattern.MatchString(req.Nonce) {
		writeError(w, http.StatusBadRequest, "nonce must be 64 hex chars")
		return
	}

	machine := validMachineCode(req.MachineCode)
	client := validClientID(req.ClientID)
	if s.bans.banned(ip, client, machine) {
		log.Printf("grant refused ip=%s machine=%s client=%s reason=banned", ip, displayID(machine), displayID(client))
		writeError(w, http.StatusForbidden, "banned")
		return
	}

	expiry := time.Now().Add(s.grant)
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusOK)
	_ = json.NewEncoder(w).Encode(grantResponse{
		Expiry: expiry.UnixMilli(),
		Nonce:  req.Nonce,
		MAC:    signGrant(s.macKey, req.Nonce, expiry),
	})
	s.record(grantRecord{
		Time:    time.Now().UTC(),
		Machine: machine,
		Client:  client,
		IP:      ip,
		Expiry:  expiry.UnixMilli(),
		Nonce:   req.Nonce,
	})
	if s.fleet != nil {
		// §2.7: record the contact as a terminal sighting (device id = clientId),
		// without inventing any status for it.
		s.fleet.recordSighting(client, machine, ip, s.fleet.now())
	}
	log.Printf("grant ok ip=%s machine=%s client=%s expiry=%d", ip, displayID(machine), displayID(client), expiry.UnixMilli())
}

// validClientID normalizes the announced client id: empty when absent or malformed.
func validClientID(clientID string) string {
	clientID = strings.TrimSpace(clientID)
	if !clientIdPattern.MatchString(clientID) {
		return ""
	}
	return clientID
}

// validMachineCode normalizes the announced hardware code: empty when absent or malformed.
func validMachineCode(machineCode string) string {
	machineCode = strings.TrimSpace(machineCode)
	if !machineCodePattern.MatchString(machineCode) {
		return ""
	}
	return machineCode
}

func displayID(v string) string {
	if v == "" {
		return "-"
	}
	return v
}

// record appends one grant to the JSON-lines ledger. Writes are serialized; the file is
// reopened per record so live rotation/truncation by the operator keeps working, and a
// failing ledger never breaks the grant itself.
func (s *GrantServer) record(rec grantRecord) {
	if s.ledgerPath == "" {
		return
	}
	line, err := json.Marshal(rec)
	if err != nil {
		log.Printf("ledger marshal failed: %v", err)
		return
	}
	s.ledgerMu.Lock()
	defer s.ledgerMu.Unlock()
	file, err := os.OpenFile(s.ledgerPath, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		log.Printf("ledger open %s failed: %v", s.ledgerPath, err)
		return
	}
	defer file.Close()
	if _, err := file.Write(append(line, '\n')); err != nil {
		log.Printf("ledger write %s failed: %v", s.ledgerPath, err)
	}
}

func (s *GrantServer) handleHealth(w http.ResponseWriter, _ *http.Request) {
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write([]byte("ok\n"))
}

// signGrant computes hex(HMAC-SHA256(key, "<nonce>:<expiryMillis>")).
//
// This exact message format is verified by FengYu's Java LicenseClient; changing it on
// either side breaks every deployed client. The cross-language golden vector pinned in
// server_test.go (and in the Java LicenseClientTest) guards against drift.
func signGrant(key []byte, nonce string, expiry time.Time) string {
	mac := hmac.New(sha256.New, key)
	mac.Write([]byte(nonce + ":" + strconv.FormatInt(expiry.UnixMilli(), 10)))
	return hex.EncodeToString(mac.Sum(nil))
}

func writeError(w http.ResponseWriter, status int, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]string{"error": message})
}

// remoteIP strips the port from RemoteAddr. Behind a reverse proxy this is the proxy's
// address — see the README for the allowlist/X-Forwarded-For caveat before deploying
// behind one.
func remoteIP(r *http.Request) string {
	host, _, err := net.SplitHostPort(r.RemoteAddr)
	if err != nil {
		return r.RemoteAddr
	}
	return host
}

// asMaxBytes reports whether err came from http.MaxBytesReader's size cap.
func asMaxBytes(err error, target **http.MaxBytesError) bool {
	for err != nil {
		if e, ok := err.(*http.MaxBytesError); ok {
			*target = e
			return true
		}
		u, ok := err.(interface{ Unwrap() error })
		if !ok {
			return false
		}
		err = u.Unwrap()
	}
	return false
}

// rateLimiter is a small per-IP token bucket. The Java client polls at most a few times
// per day per installation, so the defaults are generous; the limiter only blunts
// abusive traffic against the public endpoint.
type rateLimiter struct {
	mu      sync.Mutex
	buckets map[string]*limiterBucket
	rate    float64 // tokens per second
	burst   int
	now     func() time.Time
}

type limiterBucket struct {
	tokens float64
	last   time.Time
}

func newRateLimiter(perMinute int, burst int) *rateLimiter {
	if perMinute < 1 {
		perMinute = 1
	}
	if burst < 1 {
		burst = 1
	}
	return &rateLimiter{
		buckets: make(map[string]*limiterBucket),
		rate:    float64(perMinute) / 60.0,
		burst:   burst,
		now:     time.Now,
	}
}

func (l *rateLimiter) allow(key string) bool {
	l.mu.Lock()
	defer l.mu.Unlock()
	now := l.now()
	b, ok := l.buckets[key]
	if !ok {
		l.buckets[key] = &limiterBucket{tokens: float64(l.burst) - 1, last: now}
		return true
	}
	b.tokens = min(float64(l.burst), b.tokens+now.Sub(b.last).Seconds()*l.rate)
	b.last = now
	if b.tokens < 1 {
		// Opportunistically forget long-idle buckets so the map cannot grow forever.
		if len(l.buckets) > 4096 {
			for k, v := range l.buckets {
				if now.Sub(v.last) > 15*time.Minute {
					delete(l.buckets, k)
				}
			}
		}
		return false
	}
	b.tokens--
	return true
}
