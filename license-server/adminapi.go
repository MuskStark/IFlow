// Admin console API (§3 of docs/fleet-protocol.md): cookie-session auth with a
// server-side session table, same-origin CSRF protection for mutating calls,
// per-IP+username login rate limiting, and every /api/admin/* endpoint. Errors use
// the documented {"error":{"code","message"}} shape.
package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	adminCookieName    = "fleet_session"
	adminSessionIdle   = 12 * time.Hour
	loginFailWindow    = 5 * time.Minute
	loginFailLimit     = 5
	bootstrapAdminName = "admin"
	defaultPageSize    = 50
	maxPageSize        = 200
	maxDefaultsBytes   = 64 << 10
	minPasswordLength  = 10
)

// serverVersion is the fleet server version reported by /api/admin/health; it
// follows the FengYu app release line and is bumped with app releases.
const serverVersion = "4.0.9"

// handleHealth implements GET /api/admin/health: server state for the console,
// allowed even during the first-run password gate. The MAC key is exposed only as
// a SHA-256 fingerprint prefix — never the key itself.
func (f *FleetState) handleHealth(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	nowMillis := f.now().UnixMilli()
	interval := f.data.Defaults.CheckIntervalSeconds
	f.mu.Unlock()
	fingerprint := ""
	if len(f.macKey) > 0 {
		sum := sha256.Sum256(f.macKey)
		fingerprint = hex.EncodeToString(sum[:])[:16]
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{
		"serverTime":           nowMillis,
		"version":              serverVersion,
		"tls":                  r.TLS != nil,
		"checkIntervalSeconds": interval,
		"pendingCommands":      f.countPendingCommands(),
		"macKeyFingerprint":    fingerprint,
	})
}

// countPendingCommands counts queued+delivered, unexpired commands fleet-wide.
func (f *FleetState) countPendingCommands() int {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.countPendingCommandsLocked(f.now().UnixMilli())
}

// handleSessionList implements GET /api/admin/sessions: every known maintenance
// session across terminals, newest first.
func (f *FleetState) handleSessionList(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	items := []map[string]any{}
	for _, t := range f.data.Terminals {
		if t.Session != nil {
			items = append(items, sessionViewOf(t.DeviceID, t.Session))
		}
	}
	f.mu.Unlock()
	sort.Slice(items, func(i, j int) bool {
		a, _ := items[i]["requestedAt"].(int64)
		b, _ := items[j]["requestedAt"].(int64)
		if a == b {
			return items[i]["id"].(string) < items[j]["id"].(string)
		}
		return a > b
	})
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
}

// handleSessionGet implements GET /api/admin/sessions/{id}.
func (f *FleetState) handleSessionGet(w http.ResponseWriter, r *http.Request, id string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	for _, t := range f.data.Terminals {
		if t.Session != nil && t.Session.ID == id {
			writeAdminJSON(w, http.StatusOK, map[string]any{"session": sessionViewOf(t.DeviceID, t.Session)})
			return
		}
	}
	writeAdminError(w, http.StatusNotFound, "not-found", "unknown session")
}

// adminSession is a server-side cookie session row (memory only; a restart logs
// operators out, which is acceptable for an operator console).
type adminSession struct {
	Username string
	LastSeen time.Time
}

type adminSessionView struct {
	Username string `json:"username"`
	Role     string `json:"role"`
}

type adminError struct {
	Code    string `json:"code"`
	Message string `json:"message"`
}

type adminErrorBody struct {
	Error adminError `json:"error"`
}

// writeAdminError emits the §3 error shape.
func writeAdminError(w http.ResponseWriter, status int, code, message string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(adminErrorBody{Error: adminError{Code: code, Message: message}})
}

// adminAPI returns the dispatcher for /api/admin/ (registered as a subtree).
func (f *FleetState) adminAPI() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		setDeadline(w, 30*time.Second)
		segs := splitAdminPath(r.URL.Path)
		if len(segs) == 0 {
			writeAdminError(w, http.StatusNotFound, "not-found", "unknown admin endpoint")
			return
		}
		// §3: every mutating call — login and logout included — must be same-origin
		// (login CSRF would let a hostile page sign the operator into an attacker
		// account). GETs pass through unchanged.
		if !sameOrigin(r) {
			writeAdminError(w, http.StatusForbidden, "csrf-origin", "Origin/Referer must match the served origin for mutating calls")
			return
		}
		// Credential endpoints run before the session check.
		switch {
		case segs[0] == "login" && r.Method == http.MethodPost:
			f.handleAdminLogin(w, r)
			return
		case segs[0] == "logout" && r.Method == http.MethodPost:
			f.handleAdminLogout(w, r)
			return
		}
		user, role, ok := f.authenticateAdmin(w, r)
		if !ok {
			return
		}
		// Until the bootstrap admin's one-time password has been changed, nothing
		// except the password change itself is accepted.
		if segs[0] == "password" && r.Method == http.MethodPost {
			f.handleAdminPassword(w, r, user)
			return
		}
		// Health stays available during the first-run password gate so the console
		// can display server state (it still requires a session).
		if segs[0] == "health" && r.Method == http.MethodGet {
			f.handleHealth(w, r)
			return
		}
		if f.mustChangePassword(user) {
			writeAdminError(w, http.StatusForbidden, "password-change-required", "change the bootstrap password via POST /api/admin/password first")
			return
		}
		f.dispatchAdmin(w, r, segs, user, role)
	})
}

// splitAdminPath returns the path segments below /api/admin/.
func splitAdminPath(p string) []string {
	rest := strings.TrimPrefix(p, "/api/admin/")
	if rest == "" || rest == p {
		return nil
	}
	parts := strings.Split(rest, "/")
	for _, part := range parts {
		if part == "" || part == "." || part == ".." {
			return nil // reject empty and traversal-ish segments outright
		}
	}
	return parts
}

// sameOrigin enforces the §3 CSRF rule: mutating calls must carry an Origin or
// Referer whose host matches the served host.
func sameOrigin(r *http.Request) bool {
	switch r.Method {
	case http.MethodPost, http.MethodPut, http.MethodPatch, http.MethodDelete:
	default:
		return true
	}
	source := r.Header.Get("Origin")
	if source == "" {
		source = r.Header.Get("Referer")
	}
	if source == "" {
		return false
	}
	u, err := url.Parse(source)
	if err != nil || u.Host == "" {
		return false
	}
	return u.Host == r.Host
}

// authenticateAdmin validates the cookie session and returns the admin identity.
func (f *FleetState) authenticateAdmin(w http.ResponseWriter, r *http.Request) (string, string, bool) {
	cookie, err := r.Cookie(adminCookieName)
	if err != nil || cookie.Value == "" {
		writeAdminError(w, http.StatusUnauthorized, "unauthorized", "admin session required")
		return "", "", false
	}
	f.mu.Lock()
	sess, ok := f.adminSessions[cookie.Value]
	if ok && f.now().Sub(sess.LastSeen) > adminSessionIdle {
		delete(f.adminSessions, cookie.Value)
		ok = false
	}
	if ok {
		sess.LastSeen = f.now()
		username := sess.Username
		if admin := f.data.Admins[username]; admin != nil {
			role := admin.Role
			f.mu.Unlock()
			return username, role, true
		}
		// The admin was deleted while the session was still live.
		delete(f.adminSessions, cookie.Value)
	}
	f.mu.Unlock()
	writeAdminError(w, http.StatusUnauthorized, "unauthorized", "admin session required")
	return "", "", false
}

// mustChangePassword reports whether the admin still carries the bootstrap flag.
func (f *FleetState) mustChangePassword(username string) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	a := f.data.Admins[username]
	return a != nil && a.MustChangePassword
}

func (f *FleetState) setSessionCookie(w http.ResponseWriter, id string, r *http.Request, maxAge int) {
	http.SetCookie(w, &http.Cookie{
		Name:     adminCookieName,
		Value:    id,
		Path:     "/",
		HttpOnly: true,
		SameSite: http.SameSiteStrictMode,
		Secure:   r.TLS != nil,
		MaxAge:   maxAge,
	})
}

// handleAdminLogin implements POST /api/admin/login with per-IP+username lockout.
func (f *FleetState) handleAdminLogin(w http.ResponseWriter, r *http.Request) {
	var req struct {
		Username string `json:"username"`
		Password string `json:"password"`
	}
	if err := decodeJSONBody(w, r, &req, 16<<10); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	ip := remoteIP(r)
	key := ip + "\x00" + req.Username
	f.mu.Lock()
	now := f.now()
	recent := f.loginFails[key][:0]
	for _, t := range f.loginFails[key] {
		if now.Sub(t) < loginFailWindow {
			recent = append(recent, t)
		}
	}
	f.loginFails[key] = recent
	if len(recent) >= loginFailLimit {
		f.mu.Unlock()
		writeAdminError(w, http.StatusTooManyRequests, "rate-limited", "too many failed logins; try again later")
		return
	}
	admin := f.data.Admins[req.Username]
	valid := admin != nil && verifyPassword(req.Password, admin.Salt, admin.Hash, admin.Iterations)
	if valid {
		delete(f.loginFails, key)
	} else {
		f.loginFails[key] = append(recent, now)
	}
	if !valid {
		f.mu.Unlock()
		writeAdminError(w, http.StatusUnauthorized, "invalid-credentials", "unknown username or wrong password")
		return
	}
	sessionID := randomHex(32)
	f.adminSessions[sessionID] = &adminSession{Username: req.Username, LastSeen: now}
	role := admin.Role
	f.mu.Unlock()
	// Note: role was captured under the lock; admin must not be dereferenced outside it.

	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: req.Username, Action: "admin.login", Object: ip})
	f.setSessionCookie(w, sessionID, r, int(adminSessionIdle.Seconds()))
	writeAdminJSON(w, http.StatusOK, map[string]any{"admin": adminSessionView{Username: req.Username, Role: role}})
}

// handleAdminLogout implements POST /api/admin/logout.
func (f *FleetState) handleAdminLogout(w http.ResponseWriter, r *http.Request) {
	if cookie, err := r.Cookie(adminCookieName); err == nil && cookie.Value != "" {
		f.mu.Lock()
		sess := f.adminSessions[cookie.Value]
		delete(f.adminSessions, cookie.Value)
		f.mu.Unlock()
		if sess != nil {
			f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: sess.Username, Action: "admin.logout"})
		}
	}
	f.setSessionCookie(w, "", r, 0)
	writeAdminJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleAdminPassword implements POST /api/admin/password {currentPassword,newPassword}.
func (f *FleetState) handleAdminPassword(w http.ResponseWriter, r *http.Request, user string) {
	var req struct {
		CurrentPassword string `json:"currentPassword"`
		NewPassword     string `json:"newPassword"`
	}
	if err := decodeJSONBody(w, r, &req, 16<<10); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	if len(req.NewPassword) < minPasswordLength || len(req.NewPassword) > 128 {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "newPassword must be at least 10 characters (max 128)")
		return
	}
	f.mu.Lock()
	admin := f.data.Admins[user]
	if admin == nil || !verifyPassword(req.CurrentPassword, admin.Salt, admin.Hash, admin.Iterations) {
		f.mu.Unlock()
		writeAdminError(w, http.StatusUnauthorized, "invalid-credentials", "current password is wrong")
		return
	}
	salt, err := hex.DecodeString(randomHex(8))
	if err != nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusInternalServerError, "internal", "salt generation failed")
		return
	}
	hash, err := passwordHash(req.NewPassword, salt, f.hashIterations)
	if err != nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusInternalServerError, "internal", "hashing failed")
		return
	}
	admin.Salt = hex.EncodeToString(salt)
	admin.Hash = hash
	admin.Iterations = f.hashIterations
	admin.MustChangePassword = false
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "admin.password_change", Object: user})
	writeAdminJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// dispatchAdmin routes the authenticated, CSRF-checked endpoints (§3).
func (f *FleetState) dispatchAdmin(w http.ResponseWriter, r *http.Request, segs []string, user, role string) {
	head := segs[0]
	switch {
	case head == "overview" && r.Method == http.MethodGet:
		f.handleOverview(w, r)
	case head == "terminals" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handleTerminalList(w, r)
	case head == "terminals" && len(segs) == 2:
		f.handleTerminalDetail(w, r, segs[1], user)
	case head == "terminals" && len(segs) == 3:
		f.handleTerminalSub(w, r, segs[1], segs[2], user)
	case head == "sessions" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handleSessionList(w, r)
	case head == "sessions" && len(segs) == 2 && r.Method == http.MethodGet:
		f.handleSessionGet(w, r, segs[1])
	case head == "settings" && len(segs) == 2 && segs[1] == "defaults":
		f.handleDefaults(w, r, user)
	case head == "groups" && len(segs) == 1 && (r.Method == http.MethodGet || r.Method == http.MethodPost):
		f.handleGroups(w, r, user)
	case head == "packages" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handlePackageList(w, r)
	case head == "packages" && len(segs) == 1 && r.Method == http.MethodPost:
		f.handlePackageUpload(w, r, user)
	case head == "packages" && len(segs) == 2 && r.Method == http.MethodPatch:
		f.handlePackagePatch(w, r, segs[1], user)
	case head == "publishers" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handlePublishersList(w, r)
	case head == "rollouts" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handleRolloutList(w, r)
	case head == "rollouts" && len(segs) == 1 && r.Method == http.MethodPost:
		f.handleRolloutCreate(w, r, user)
	case head == "rollouts" && len(segs) == 2 && segs[1] == "preview" && r.Method == http.MethodPost:
		f.handleRolloutPreview(w, r, user)
	case head == "rollouts" && len(segs) == 2 && r.Method == http.MethodGet:
		f.handleRolloutGet(w, r, segs[1])
	case head == "rollouts" && len(segs) == 2 && r.Method == http.MethodDelete:
		f.handleRolloutCancel(w, r, segs[1], user)
	case head == "grants" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handleGrantsList(w, r)
	case head == "bans" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handleBansList(w, r)
	case head == "bans" && len(segs) == 1 && r.Method == http.MethodPost:
		f.handleBanCreate(w, r, user)
	case head == "bans" && len(segs) == 2 && r.Method == http.MethodDelete:
		f.handleBanDelete(w, r, segs[1], user)
	case head == "audit" && len(segs) == 1 && r.Method == http.MethodGet:
		f.handleAuditList(w, r)
	case head == "admins":
		if role != roleOwner {
			writeAdminError(w, http.StatusForbidden, "forbidden", "owner role required")
			return
		}
		f.handleAdmins(w, r, segs, user)
	default:
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown admin endpoint")
	}
}

// decodeJSONBody parses a bounded JSON body into dst.
func decodeJSONBody(w http.ResponseWriter, r *http.Request, dst any, cap int64) error {
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, cap))
	if err != nil {
		return errors.New("request body too large or unreadable")
	}
	if len(bytes.TrimSpace(body)) == 0 {
		return nil // empty body: leave dst zero-valued (all fields optional)
	}
	if err := json.Unmarshal(body, dst); err != nil {
		return errors.New("malformed JSON body")
	}
	return nil
}

func writeAdminJSON(w http.ResponseWriter, status int, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(v)
}

// ---- overview ----

func (f *FleetState) handleOverview(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	now := f.now()
	nowMillis := now.UnixMilli()
	intervalMillis := int64(f.data.Defaults.CheckIntervalSeconds) * 1000
	overdue := func(t *Terminal) bool { return nowMillis > t.LastSeenAt+intervalMillis+overdueGraceSeconds*1000 }

	var healthy, overdueCount, appErrors, pending, activeSessions int
	versions := map[string]int{}
	type modAcc struct {
		name           string
		installed      int
		errors         int
		activatedKiosk int
	}
	modules := map[string]*modAcc{}
	groupCounts := map[string][5]int{} // total, running, errors, stopped, overdue
	overdueIDs := []string{}
	errorIDs := []string{}
	kioskErrorIDs := []string{}

	for _, t := range f.data.Terminals {
		total := groupCounts[t.Group]
		total[0]++
		groupCounts[t.Group] = total
		isOverdue := overdue(t)
		if isOverdue {
			overdueCount++
			total[4]++
			groupCounts[t.Group] = total
			overdueIDs = append(overdueIDs, t.DeviceID)
		}
		state := t.lastAppState()
		if t.AppVersion != "" {
			versions[t.AppVersion]++
		}
		hasError := state == "degraded" || t.appErrors24h() > 0
		running := state == "running"
		if running && !isOverdue {
			healthy++
		}
		if hasError {
			appErrors++
			total[2]++
			groupCounts[t.Group] = total
			errorIDs = append(errorIDs, t.DeviceID)
		}
		if running {
			total[1]++
		}
		if state == "stopped" {
			total[3]++
		}
		groupCounts[t.Group] = total
		if v := t.status(); v != nil {
			for _, p := range v.Plugins {
				m := modules[p.ID]
				if m == nil {
					m = &modAcc{name: p.Name}
					modules[p.ID] = m
				}
				if m.name == "" {
					m.name = p.Name
				}
				m.installed++
				if p.State == "error" {
					m.errors++
				}
			}
			if v.kioskActive() {
				if m := modules["fan.summer.webkiosk"]; m != nil {
					m.activatedKiosk++
				} else {
					modules["fan.summer.webkiosk"] = &modAcc{activatedKiosk: 1}
				}
			}
			if v.Kiosk != nil && !bytes.Equal(bytes.TrimSpace(v.Kiosk), []byte("null")) {
				var kiosk struct {
					LastError *string `json:"lastError"`
				}
				if json.Unmarshal(v.Kiosk, &kiosk) == nil && kiosk.LastError != nil && *kiosk.LastError != "" {
					kioskErrorIDs = append(kioskErrorIDs, t.DeviceID)
				}
			}
		}
		for _, c := range t.Commands {
			if c.State == commandStateQueued && nowMillis-c.Ts < commandExpiryMillis {
				pending++
			}
		}
		if s := t.openSession(); s != nil {
			activeSessions++
		}
	}

	versionList := []map[string]any{}
	for version, count := range versions {
		versionList = append(versionList, map[string]any{"version": version, "count": count})
	}
	sort.Slice(versionList, func(i, j int) bool { return versionList[i]["count"].(int) > versionList[j]["count"].(int) })

	moduleList := []map[string]any{}
	for id, m := range modules {
		moduleList = append(moduleList, map[string]any{
			"id": id, "name": m.name, "installed": m.installed, "errors": m.errors, "activatedKiosk": m.activatedKiosk,
		})
	}
	sort.Slice(moduleList, func(i, j int) bool {
		return moduleList[i]["id"].(string) < moduleList[j]["id"].(string)
	})

	groupList := []map[string]any{}
	for _, g := range f.data.Groups {
		c := groupCounts[g.Name]
		groupList = append(groupList, map[string]any{
			"name": g.Name, "createdAt": g.CreatedAt,
			"total": c[0], "running": c[1], "errors": c[2], "stopped": c[3], "overdue": c[4],
		})
	}

	var attention []map[string]any
	if len(overdueIDs) > 0 {
		attention = append(attention, map[string]any{"kind": "overdue", "severity": "warn",
			"text": fmt.Sprintf("%d terminal(s) overdue for their scheduled check", len(overdueIDs)), "terminalIds": overdueIDs})
	}
	if len(errorIDs) > 0 {
		attention = append(attention, map[string]any{"kind": "app-error", "severity": "error",
			"text": fmt.Sprintf("%d terminal(s) with app or plugin errors", len(errorIDs)), "terminalIds": errorIDs})
	}
	if len(kioskErrorIDs) > 0 {
		attention = append(attention, map[string]any{"kind": "kiosk-error", "severity": "error",
			"text": "kiosk reporting lastError", "terminalIds": kioskErrorIDs})
	}

	pendingCommands := f.countPendingCommandsLocked(nowMillis)

	windows := []map[string]any{}
	for _, ro := range f.data.Rollouts {
		if ro.State == rolloutStateCompleted || ro.State == rolloutStateCancelled {
			continue
		}
		name := ro.PackageID
		if pkg := f.data.Packages[ro.PackageID]; pkg != nil && pkg.Name != "" {
			name = pkg.Name
		}
		note := ro.State
		if note == "" {
			note = rolloutStatePending
		}
		windows = append(windows, map[string]any{
			"id": ro.ID, "name": name,
			"startAt": ro.WindowStart, "endAt": ro.WindowEnd, "note": note,
		})
	}
	terminalTotal := len(f.data.Terminals)
	f.mu.Unlock()

	expiring30d := f.expiringLicenses30d(now)

	writeAdminJSON(w, http.StatusOK, map[string]any{
		"totals": map[string]any{
			"terminals":       terminalTotal,
			"healthy":         healthy,
			"overdue":         overdueCount,
			"appErrors":       appErrors,
			"pendingActions":  pending,
			"pendingCommands": pendingCommands,
			"activeSessions":  activeSessions,
		},
		"versions":    versionList,
		"modules":     moduleList,
		"licenses":    map[string]any{"expiring30d": expiring30d},
		"groups":      groupList,
		"attention":   attention,
		"windows":     windows,
		"recentAudit": f.tailAudit(10),
	})
}

// expiringLicenses30d counts distinct granted identities whose latest expiry falls
// within the next 30 days, straight from the grants ledger.
func (f *FleetState) expiringLicenses30d(now time.Time) int {
	if f.ledgerPath == "" {
		return 0
	}
	records, err := readLedger(f.ledgerPath, io.Discard)
	if err != nil {
		return 0
	}
	summaries := summarize(records, now)
	count := 0
	limit := now.Add(30 * 24 * time.Hour).UnixMilli()
	for _, s := range summaries {
		if s.Active && s.Expiry <= limit {
			count++
		}
	}
	return count
}

// ---- terminals ----

func (f *FleetState) handleTerminalList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	group, query, state, module := q.Get("group"), q.Get("q"), q.Get("state"), q.Get("module")
	page := parsePositiveInt(q.Get("page"), 1, 1_000_000)
	pageSize := parsePositiveInt(q.Get("pageSize"), defaultPageSize, maxPageSize)

	f.mu.Lock()
	defer f.mu.Unlock()
	nowMillis := f.now().UnixMilli()

	items := []map[string]any{}
	for _, t := range f.data.Terminals {
		if group != "" && t.Group != group {
			continue
		}
		if module != "" && !terminalHasModule(t, module) {
			continue
		}
		if state != "" && !terminalMatchesState(t, state, nowMillis) {
			continue
		}
		if query != "" && !terminalMatchesQuery(t, query) {
			continue
		}
		items = append(items, f.terminalView(t, nowMillis))
	}
	total := len(items)
	sort.Slice(items, func(i, j int) bool {
		a, _ := items[i]["lastSeenAt"].(int64)
		b, _ := items[j]["lastSeenAt"].(int64)
		if a == b {
			return items[i]["deviceId"].(string) < items[j]["deviceId"].(string)
		}
		return a > b
	})
	start := (page - 1) * pageSize
	if start > len(items) {
		start = len(items)
	}
	end := start + pageSize
	if end > len(items) {
		end = len(items)
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items[start:end], "total": total, "page": page, "pageSize": pageSize})
}

func terminalHasModule(t *Terminal, id string) bool {
	if v := t.status(); v != nil {
		for _, p := range v.Plugins {
			if p.ID == id {
				return true
			}
		}
	}
	return false
}

func terminalMatchesState(t *Terminal, state string, nowMillis int64) bool {
	if state == "overdue" {
		return nowMillis > t.LastSeenAt+overdueGraceSeconds*1000
	}
	return t.lastAppState() == state
}

func terminalMatchesQuery(t *Terminal, q string) bool {
	lq := strings.ToLower(q)
	for _, s := range []string{t.DeviceID, t.MachineCode, t.Name, t.OS, t.AppVersion, t.Group} {
		if strings.Contains(strings.ToLower(s), lq) {
			return true
		}
	}
	for _, tag := range t.Tags {
		if strings.Contains(strings.ToLower(tag), lq) {
			return true
		}
	}
	return false
}

func (f *FleetState) handleTerminalDetail(w http.ResponseWriter, r *http.Request, id, user string) {
	switch r.Method {
	case http.MethodGet:
		f.mu.Lock()
		t := f.data.Terminals[id]
		if t == nil {
			f.mu.Unlock()
			writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
			return
		}
		view := f.terminalView(t, f.now().UnixMilli())
		var status json.RawMessage = []byte("null")
		if t.Status != nil {
			status = t.Status
		}
		settingsStates := map[string]string{}
		if v := t.status(); v != nil && v.Settings != nil {
			settingsStates = v.Settings
		}
		var sessionView map[string]any
		if s := t.Session; s != nil && s.State != sessionStateEnded {
			sessionView = sessionViewOf(t.DeviceID, s)
		}
		f.mu.Unlock()
		view["status"] = status
		view["settingsStates"] = settingsStates
		view["session"] = sessionView
		writeAdminJSON(w, http.StatusOK, view)
	case http.MethodPatch:
		var req struct {
			Name  *string   `json:"name"`
			Group *string   `json:"group"`
			Tags  *[]string `json:"tags"`
		}
		if err := decodeJSONBody(w, r, &req, 64<<10); err != nil {
			writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
			return
		}
		f.mu.Lock()
		t := f.data.Terminals[id]
		if t == nil {
			f.mu.Unlock()
			writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
			return
		}
		if req.Name != nil {
			if len(*req.Name) > 200 {
				f.mu.Unlock()
				writeAdminError(w, http.StatusBadRequest, "bad-request", "name too long")
				return
			}
			t.Name = strings.TrimSpace(*req.Name)
		}
		if req.Group != nil {
			if len(*req.Group) > 100 {
				f.mu.Unlock()
				writeAdminError(w, http.StatusBadRequest, "bad-request", "group too long")
				return
			}
			t.Group = strings.TrimSpace(*req.Group)
			if t.Group != "" {
				f.ensureGroupLocked(t.Group, f.now().UnixMilli())
			}
		}
		if req.Tags != nil {
			if len(*req.Tags) > 50 {
				f.mu.Unlock()
				writeAdminError(w, http.StatusBadRequest, "bad-request", "too many tags (max 50)")
				return
			}
			for _, tag := range *req.Tags {
				if len(tag) > 100 {
					f.mu.Unlock()
					writeAdminError(w, http.StatusBadRequest, "bad-request", "tag too long")
					return
				}
			}
			t.Tags = *req.Tags
		}
		saveErr := f.saveLocked()
		f.mu.Unlock()
		if saveErr != nil {
			writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
			return
		}
		f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "terminal.update", Object: id,
			Params: map[string]any{"name": req.Name, "group": req.Group, "tags": req.Tags}})
		f.mu.Lock()
		view := f.terminalView(t, f.now().UnixMilli())
		f.mu.Unlock()
		writeAdminJSON(w, http.StatusOK, view)
	default:
		writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "use GET or PATCH")
	}
}

// handleTerminalSub routes /terminals/{id}/{commands|session|logs}.
func (f *FleetState) handleTerminalSub(w http.ResponseWriter, r *http.Request, id, sub, user string) {
	switch sub {
	case "commands":
		switch r.Method {
		case http.MethodGet:
			f.mu.Lock()
			t := f.data.Terminals[id]
			if t == nil {
				f.mu.Unlock()
				writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
				return
			}
			items := []map[string]any{}
			for _, c := range t.Commands {
				items = append(items, renderCommand(c))
			}
			f.mu.Unlock()
			writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
		case http.MethodPost:
			f.handleCommandCreate(w, r, id, user)
		default:
			writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "use GET or POST")
		}
	case "session":
		switch r.Method {
		case http.MethodPost:
			f.handleSessionStart(w, r, id, user)
		case http.MethodDelete:
			f.handleSessionStop(w, r, id, user)
		default:
			writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "use POST or DELETE")
		}
	case "logs":
		if r.Method != http.MethodGet {
			writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "use GET")
			return
		}
		f.handleTerminalLogs(w, r, id)
	default:
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal resource")
	}
}

func renderCommand(c *Command) map[string]any {
	out := map[string]any{
		"id": c.ID, "type": c.Type, "params": c.Params, "issuedBy": c.IssuedBy,
		"ts": c.Ts, "state": c.State,
	}
	if c.RolloutID != "" {
		out["rolloutId"] = c.RolloutID
	}
	if c.Ack != nil {
		ack := map[string]any{"ok": c.Ack.OK, "finishedAt": c.Ack.FinishedAt}
		if c.Ack.Result != nil {
			ack["result"] = c.Ack.Result
		}
		if c.Ack.Error != nil {
			ack["error"] = *c.Ack.Error
		}
		out["ack"] = ack
	}
	return out
}

// handleCommandCreate implements POST /terminals/{id}/commands with the §2.3
// vocabulary and kiosk gating.
func (f *FleetState) handleCommandCreate(w http.ResponseWriter, r *http.Request, id, user string) {
	var req struct {
		Type   string          `json:"type"`
		Params json.RawMessage `json:"params"`
	}
	if err := decodeJSONBody(w, r, &req, 64<<10); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	if !commandTypes[req.Type] {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "unknown command type")
		return
	}
	if len(bytes.TrimSpace(req.Params)) == 0 {
		req.Params = json.RawMessage(`{}`)
	}
	if !json.Valid(req.Params) {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "params must be valid JSON")
		return
	}
	f.mu.Lock()
	t := f.data.Terminals[id]
	if t == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
		return
	}
	if code, msg := validateCommandParams(req.Type, req.Params, t, f.data.Packages); code != 0 {
		f.mu.Unlock()
		writeAdminError(w, code, msg[0], msg[1])
		return
	}
	nowMillis := f.now().UnixMilli()
	cmd := Command{
		ID: "c_" + randomHex(6), Type: req.Type, Params: req.Params,
		IssuedBy: user, Ts: nowMillis, State: commandStateQueued,
	}
	f.queueCommandLocked(t, cmd)
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "terminal.command", Object: id,
		Params: map[string]any{"type": req.Type, "params": json.RawMessage(req.Params), "commandId": cmd.ID}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"command": renderCommand(&cmd)})
}

// validateCommandParams checks per-type param shapes. Returns (0, _, _) when valid,
// otherwise (httpStatus, [code, message]).
func validateCommandParams(typ string, params json.RawMessage, t *Terminal, packages map[string]*Package) (int, []string) {
	var p map[string]any
	_ = json.Unmarshal(params, &p)
	if p == nil {
		p = map[string]any{}
	}
	if kioskCommandTypes[typ] && typ != "kiosk.open" && !t.status().kioskActive() {
		return http.StatusConflict, []string{"kiosk-required", "kiosk commands may only be queued for terminals reporting a kiosk block"}
	}
	// kiosk.open is the ENTRY point: a stopped (or never-started) kiosk can never report a
	// live block, so gating open on kioskActive would make remote (re-)start impossible.
	// It only needs the webkiosk module present and enabled on the terminal; the broker
	// refuses start requests on terminals without a desktop shell.
	if typ == "kiosk.open" && !terminalKioskCapable(t) {
		return http.StatusConflict, []string{"kiosk-required", "kiosk.open requires the fan.summer.webkiosk module enabled on the terminal"}
	}
	switch typ {
	case "logging.setLevel":
		level, _ := p["level"].(string)
		if !logLevels[level] {
			return http.StatusBadRequest, []string{"bad-request", "level must be INFO/WARN/ERROR/DEBUG"}
		}
	case "settings.apply":
		if _, ok := p["scope"].(string); !ok || p["scope"].(string) == "" {
			return http.StatusBadRequest, []string{"bad-request", "scope is required"}
		}
		if _, ok := p["key"].(string); !ok || p["key"].(string) == "" {
			return http.StatusBadRequest, []string{"bad-request", "key is required"}
		}
	case "plugin.setEnabled":
		if pluginID, _ := p["pluginId"].(string); pluginID == "" {
			return http.StatusBadRequest, []string{"bad-request", "pluginId is required"}
		}
		if _, ok := p["enabled"].(bool); !ok {
			return http.StatusBadRequest, []string{"bad-request", "enabled must be a boolean"}
		}
	case "plugin.install":
		// §5.4 shape: {packageId, sha256, signature, keyId, pluginId, version} —
		// all required, and every package-derived value must match the referenced
		// package so a queued command can never fail on the terminal for metadata.
		packageID, _ := p["packageId"].(string)
		pkg := packages[packageID]
		if pkg == nil || pkg.State != packageStatePublished {
			return http.StatusBadRequest, []string{"bad-request", "unknown or revoked packageId"}
		}
		if pkg.Kind != "plugin" {
			return http.StatusBadRequest, []string{"bad-request", "plugin.install requires a plugin package"}
		}
		if errStr := installCommandFields(p, pkg); errStr != "" {
			return http.StatusBadRequest, []string{"bad-request", errStr}
		}
		pluginID, _ := p["pluginId"].(string)
		if pluginID != pkg.PluginID {
			return http.StatusBadRequest, []string{"bad-request", "pluginId does not match the package manifest"}
		}
		if version, _ := p["version"].(string); !versionPattern.MatchString(version) || version != pkg.Version {
			return http.StatusBadRequest, []string{"bad-request", "version must match the package version (1.2, 1.2.3, 1.2.3-beta.1)"}
		}
	case "kiosk.open", "kiosk.navigate":
		raw, _ := p["url"].(string)
		u, err := url.Parse(raw)
		if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" {
			return http.StatusBadRequest, []string{"bad-request", "url must be an absolute http(s) URL"}
		}
	case "kiosk.setZoom":
		// Same band as the terminal executor (0.25..5) so a queued command can never
		// fail with invalid-params on the terminal.
		factor, ok := p["factor"].(float64)
		if !ok || factor < 0.25 || factor > 5 {
			return http.StatusBadRequest, []string{"bad-request", "factor must be a number in [0.25,5]"}
		}
	case "update.apply":
		// §5.4 shape (app update): {packageId, sha256, signature, keyId, version,
		// platform, arch} — the old {target, version} shape no longer exists.
		packageID, _ := p["packageId"].(string)
		pkg := packages[packageID]
		if pkg == nil || pkg.State != packageStatePublished {
			return http.StatusBadRequest, []string{"bad-request", "unknown or revoked packageId"}
		}
		if pkg.Kind != "app" {
			return http.StatusBadRequest, []string{"bad-request", "update.apply requires an app package"}
		}
		if errStr := installCommandFields(p, pkg); errStr != "" {
			return http.StatusBadRequest, []string{"bad-request", errStr}
		}
		if version, _ := p["version"].(string); !versionPattern.MatchString(version) || version != pkg.Version {
			return http.StatusBadRequest, []string{"bad-request", "version must match the package version (1.2, 1.2.3, 1.2.3-beta.1)"}
		}
		platform, _ := p["platform"].(string)
		if platform != pkg.Platform || !appPlatforms[platform] {
			return http.StatusBadRequest, []string{"bad-request", "platform must match the package platform (windows|linux)"}
		}
		arch, _ := p["arch"].(string)
		if arch != pkg.Arch || !appArchs[arch] {
			return http.StatusBadRequest, []string{"bad-request", "arch must match the package arch (x64|arm64)"}
		}
	}
	return 0, nil
}

// terminalKioskCapable reports whether the terminal's last check-in reports the
// webkiosk module installed AND enabled — the minimal precondition for kiosk.open.
func terminalKioskCapable(t *Terminal) bool {
	v := t.status()
	if v == nil {
		return false
	}
	for _, p := range v.Plugins {
		if p.ID == "fan.summer.webkiosk" {
			return p.Enabled
		}
	}
	return false
}

// installCommandFields checks the params shared by plugin.install and
// update.apply (§5.4): the pinned digest plus the verbatim publisher signature
// material, all matching the referenced package.
func installCommandFields(p map[string]any, pkg *Package) string {
	sha, _ := p["sha256"].(string)
	if !sha256HexPattern.MatchString(sha) {
		return "sha256 must be 64 hex chars"
	}
	for _, field := range []string{"signature", "keyId"} {
		v, _ := p[field].(string)
		if v == "" {
			return field + " is required"
		}
	}
	if sig, _ := p["signature"].(string); sig != pkg.Signature {
		return "signature does not match the package's stored signature"
	}
	if keyID, _ := p["keyId"].(string); keyID != pkg.KeyID {
		return "keyId does not match the package's signing key"
	}
	if sha != pkg.Sha256 {
		return "sha256 does not match the package digest"
	}
	return ""
}

// handleSessionStart implements POST /terminals/{id}/session: requested → active on
// the terminal's next check → ended (§1, §2.2).
func (f *FleetState) handleSessionStart(w http.ResponseWriter, r *http.Request, id, user string) {
	var req struct {
		EndsAt *int64 `json:"endsAt"`
	}
	_ = decodeJSONBody(w, r, &req, 4<<10) // body fully optional
	f.mu.Lock()
	t := f.data.Terminals[id]
	if t == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
		return
	}
	now := f.now()
	if t.openSession() != nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusConflict, "session-exists", "a maintenance session is already requested or active")
		return
	}
	endsAt := now.Add(defaultSessionMinutes * time.Minute).UnixMilli()
	if req.EndsAt != nil {
		min := now.UnixMilli()
		max := now.Add(24 * time.Hour).UnixMilli()
		if *req.EndsAt >= min && *req.EndsAt <= max {
			endsAt = *req.EndsAt
		}
	}
	session := &MaintenanceSession{
		ID:          "s_" + randomHex(6),
		State:       sessionStateRequested,
		RequestedBy: user,
		RequestedAt: now.UnixMilli(),
		EndsAt:      endsAt,
		PollSeconds: defaultSessionPollSeconds,
	}
	t.Session = session
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "terminal.session_start", Object: id,
		Params: map[string]any{"sessionId": session.ID, "endsAt": session.EndsAt}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"session": map[string]any{
		"id": session.ID, "state": session.State, "requestedAt": session.RequestedAt, "endsAt": session.EndsAt,
	}})
}

// handleSessionStop implements DELETE /terminals/{id}/session.
func (f *FleetState) handleSessionStop(w http.ResponseWriter, r *http.Request, id, user string) {
	f.mu.Lock()
	t := f.data.Terminals[id]
	if t == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
		return
	}
	if t.Session == nil || t.Session.State == sessionStateEnded {
		f.mu.Unlock()
		writeAdminError(w, http.StatusConflict, "no-session", "no open maintenance session for this terminal")
		return
	}
	nowMillis := f.now().UnixMilli()
	t.Session.State = sessionStateEnded
	t.Session.EndedAt = nowMillis
	t.Session.EndedBy = "admin"
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "terminal.session_stop", Object: id})
	writeAdminJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// handleTerminalLogs implements GET /terminals/{id}/logs (admin side, §3) with
// source/level/q/limit filters over the latest session's collected lines.
func (f *FleetState) handleTerminalLogs(w http.ResponseWriter, r *http.Request, id string) {
	q := r.URL.Query()
	limit := parsePositiveInt(q.Get("limit"), 500, maxLogLinesPerSession)
	filter := logFilter{Source: q.Get("source"), Level: strings.ToUpper(q.Get("level")), Q: q.Get("q"), Limit: limit}
	f.mu.Lock()
	t := f.data.Terminals[id]
	if t == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown terminal")
		return
	}
	lines, sessionID, collected, ok := f.lastSessionLogs(t, filter)
	f.mu.Unlock()
	if !ok {
		writeAdminError(w, http.StatusConflict, "session-required", "no maintenance session was ever started for this terminal")
		return
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": lines, "sessionId": sessionID, "collected": collected})
}

// parsePositiveInt parses a query integer with a fallback default and hard max.
func parsePositiveInt(raw string, def, max int) int {
	if raw == "" {
		return def
	}
	v, err := strconv.Atoi(raw)
	if err != nil || v < 1 {
		return def
	}
	if v > max {
		return max
	}
	return v
}
