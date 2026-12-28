// Terminal-facing HTTP surface (§2 of docs/fleet-protocol.md): MAC-authenticated
// /v1/checkin, /v1/logs and /v1/packages/{packageId}. Rejections are 401 with no
// body detail; malformed bodies are 400 with a short reason (same JSON error shape
// as the grant endpoint).
package main

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strconv"
	"strings"
	"time"
)

// checkinRequest mirrors §2.2.
type checkinRequest struct {
	Protocol    int             `json:"protocol"`
	DeviceID    string          `json:"deviceId"`
	MachineCode string          `json:"machineCode"`
	Terminal    *terminalBlock  `json:"terminal"`
	Status      json.RawMessage `json:"status"`
	Acks        []ackEntry      `json:"acks"`
	Applied     *appliedBlock   `json:"applied"`
	ClientSeq   int64           `json:"clientSeq"`
}

type terminalBlock struct {
	Name        *string  `json:"name"`
	Group       *string  `json:"group"`
	Tags        []string `json:"tags"`
	OS          *string  `json:"os"`
	Arch        *string  `json:"arch"`
	InstallType string   `json:"installType"`
	AppVersion  *string  `json:"appVersion"`
}

type appliedBlock struct {
	DefaultsRevision *int64 `json:"defaultsRevision"`
	PolicyRevision   *int64 `json:"policyRevision"`
}

// checkinResponse mirrors §2.2 exactly.
type checkinResponse struct {
	Protocol             int           `json:"protocol"`
	ServerTime           int64         `json:"serverTime"`
	CheckIntervalSeconds int           `json:"checkIntervalSeconds"`
	OverdueGraceSeconds  int           `json:"overdueGraceSeconds"`
	PolicyRevision       int           `json:"policyRevision"`
	DefaultsRevision     int           `json:"defaultsRevision"`
	Defaults             defaultsBlob  `json:"defaults"`
	Session              *sessionBlock `json:"session"`
	Commands             []commandWire `json:"commands"`
}

// defaultsBlob is the served defaults map (§2.4).
type defaultsBlob struct {
	Platform map[string]any            `json:"platform"`
	Plugins  map[string]map[string]any `json:"plugins"`
	Locks    []string                  `json:"locks"`
}

// sessionBlock is the response session pointer (§2.2). A requested (not yet picked
// up) session is carried the same way so the terminal learns about it at its next check.
type sessionBlock struct {
	ID          string `json:"id"`
	PollSeconds int    `json:"pollSeconds"`
	EndsAt      int64  `json:"endsAt"`
}

// commandWire is the on-the-wire command shape (§2.3): no server-side state.
type commandWire struct {
	ID       string          `json:"id"`
	Type     string          `json:"type"`
	Params   json.RawMessage `json:"params"`
	IssuedBy string          `json:"issuedBy"`
	Ts       int64           `json:"ts"`
}

// logsRequest mirrors §2.5. acks are accepted here too (§2.3: acks flow on the next
// check or log post).
type logsRequest struct {
	Protocol  int        `json:"protocol"`
	DeviceID  string     `json:"deviceId"`
	SessionID string     `json:"sessionId"`
	ClientSeq int64      `json:"clientSeq"`
	Chunks    []logChunk `json:"chunks"`
	Acks      []ackEntry `json:"acks"`
}

type logChunk struct {
	Source string    `json:"source"`
	Lines  []logLine `json:"lines"`
}

// terminalAPI returns the dispatcher for everything under /v1/ that is not the grant
// endpoint (which the mux registers exactly and therefore wins over this subtree).
func (f *FleetState) terminalAPI() http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch {
		case r.URL.Path == "/v1/checkin" && r.Method == http.MethodPost:
			f.handleCheckin(w, r)
		case r.URL.Path == "/v1/logs" && r.Method == http.MethodPost:
			f.handleLogsPost(w, r)
		case r.Method == http.MethodGet && terminalIDURLShape.MatchString(r.URL.Path):
			f.handlePackageDownload(w, r)
		case r.Method == http.MethodPost && strings.HasPrefix(r.URL.Path, "/v1/"):
			writeError(w, http.StatusNotFound, "not found")
		default:
			writeError(w, http.StatusNotFound, "not found")
		}
	})
}

// handleCheckin processes POST /v1/checkin (§2.2).
func (f *FleetState) handleCheckin(w http.ResponseWriter, r *http.Request) {
	setDeadline(w, 15*time.Second)
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxCheckinBodyBytes))
	if err != nil {
		writeTerminalBodyError(w, err, maxCheckinBodyBytes)
		return
	}
	deviceID, ok := f.authenticateTerminal(w, r, body)
	if !ok {
		return
	}
	var req checkinRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, http.StatusBadRequest, "malformed JSON body")
		return
	}
	if req.DeviceID != deviceID {
		writeError(w, http.StatusBadRequest, "deviceId does not match auth header")
		return
	}
	if err := validateCheckin(&req); err != nil {
		writeError(w, http.StatusBadRequest, err.Error())
		return
	}
	resp := f.processCheckin(deviceID, &req, remoteIP(r))
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

// handleLogsPost processes POST /v1/logs (§2.5).
func (f *FleetState) handleLogsPost(w http.ResponseWriter, r *http.Request) {
	setDeadline(w, 15*time.Second)
	body, err := io.ReadAll(http.MaxBytesReader(w, r.Body, maxLogsBodyBytes))
	if err != nil {
		writeTerminalBodyError(w, err, maxLogsBodyBytes)
		return
	}
	deviceID, ok := f.authenticateTerminal(w, r, body)
	if !ok {
		return
	}
	var req logsRequest
	if err := json.Unmarshal(body, &req); err != nil {
		writeError(w, http.StatusBadRequest, "malformed JSON body")
		return
	}
	if req.Protocol != fleetProtocolVersion {
		writeError(w, http.StatusBadRequest, "protocol must be 1")
		return
	}
	if !fleetIDPattern.MatchString(req.DeviceID) {
		writeError(w, http.StatusBadRequest, "invalid deviceId")
		return
	}
	if req.DeviceID != deviceID {
		writeError(w, http.StatusBadRequest, "deviceId does not match auth header")
		return
	}
	if !fleetIDPattern.MatchString(req.SessionID) {
		writeError(w, http.StatusBadRequest, "invalid sessionId")
		return
	}
	totalLines := 0
	for _, chunk := range req.Chunks {
		if !validLogSource(chunk.Source) {
			writeError(w, http.StatusBadRequest, "invalid source (app or plugin:<pluginId>)")
			return
		}
		totalLines += len(chunk.Lines)
	}
	if totalLines > maxLogLinesPerRequest {
		writeError(w, http.StatusBadRequest, "more than 500 lines per request")
		return
	}
	for _, chunk := range req.Chunks {
		for _, line := range chunk.Lines {
			if line.Level != "" && !logLevels[line.Level] {
				writeError(w, http.StatusBadRequest, "invalid level (INFO/WARN/ERROR/DEBUG)")
				return
			}
		}
	}
	resp := f.processLogs(deviceID, &req, remoteIP(r))
	if resp == nil {
		writeError(w, http.StatusConflict, "session not active for this device")
		return
	}
	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(resp)
}

// handlePackageDownload serves GET /v1/packages/{packageId} (§2.6).
func (f *FleetState) handlePackageDownload(w http.ResponseWriter, r *http.Request) {
	setDeadline(w, 10*time.Minute) // up to 600 MiB on slow links
	m := terminalIDURLShape.FindStringSubmatch(r.URL.Path)
	bodyHash := sha256.Sum256(nil)
	if _, ok := f.authenticateTerminalWithBodyHash(w, r, bodyHash[:]); !ok {
		return
	}
	pkg := f.packageByID(m[1])
	if pkg == nil || pkg.State != packageStatePublished {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	file, err := os.Open(f.packagePath(pkg.ID))
	if err != nil {
		writeError(w, http.StatusNotFound, "not found")
		return
	}
	defer file.Close()
	w.Header().Set("Content-Type", "application/octet-stream")
	w.Header().Set("X-Package-Sha256", pkg.Sha256)
	w.Header().Set("Content-Length", strconv.FormatInt(pkg.Size, 10))
	w.WriteHeader(http.StatusOK)
	_, _ = io.Copy(w, file)
}

// setDeadline bounds one request's read/write window (the server no longer uses
// global Read/Write timeouts, so large uploads/downloads can opt into longer ones).
func setDeadline(w http.ResponseWriter, d time.Duration) {
	rc := http.NewResponseController(w)
	_ = rc.SetReadDeadline(time.Now().Add(d))
	_ = rc.SetWriteDeadline(time.Now().Add(d))
}

// writeTerminalBodyError maps body read failures to 413/400 like the grant endpoint.
func writeTerminalBodyError(w http.ResponseWriter, err error, cap int) {
	var tooLarge *http.MaxBytesError
	if asMaxBytes(err, &tooLarge) {
		writeError(w, http.StatusRequestEntityTooLarge, "request body too large")
		return
	}
	_ = cap
	writeError(w, http.StatusBadRequest, "could not read request body")
}

// authenticateTerminal verifies the §2.1 MAC headers over the request body and
// enforces the clock window and per-device nonce replay cache. On failure it writes
// a bare 401 (no detail) and returns false.
func (f *FleetState) authenticateTerminal(w http.ResponseWriter, r *http.Request, body []byte) (string, bool) {
	sum := sha256.Sum256(body)
	return f.authenticateTerminalWithBodyHash(w, r, sum[:])
}

func (f *FleetState) authenticateTerminalWithBodyHash(w http.ResponseWriter, r *http.Request, bodyHash []byte) (string, bool) {
	deviceID := r.Header.Get("X-Fleet-Device")
	ts := r.Header.Get("X-Fleet-Ts")
	nonce := r.Header.Get("X-Fleet-Nonce")
	mac := r.Header.Get("X-Fleet-Mac")
	if !fleetIDPattern.MatchString(deviceID) || !nonceHeaderPattern.MatchString(nonce) || !macHeaderPattern.MatchString(mac) {
		w.WriteHeader(http.StatusUnauthorized)
		return "", false
	}
	tsMillis, err := strconv.ParseInt(ts, 10, 64)
	if err != nil {
		w.WriteHeader(http.StatusUnauthorized)
		return "", false
	}
	now := f.now()
	if abs64(now.UnixMilli()-tsMillis) > clockSkewMillis {
		w.WriteHeader(http.StatusUnauthorized)
		return "", false
	}
	// MAC over nonce:ts:deviceId:sha256hex(body) — the literal header strings are
	// used so the terminal's exact bytes are what gets verified.
	bodyHex := hex.EncodeToString(bodyHash)
	message := nonce + ":" + ts + ":" + deviceID + ":" + bodyHex
	macBytes, _ := hex.DecodeString(mac)
	expected := hmac.New(sha256.New, f.macKey)
	expected.Write([]byte(message))
	if !hmac.Equal(expected.Sum(nil), macBytes) {
		w.WriteHeader(http.StatusUnauthorized)
		return "", false
	}
	if !f.rememberNonce(deviceID, nonce, now) {
		w.WriteHeader(http.StatusUnauthorized)
		return "", false
	}
	return deviceID, true
}

// rememberNonce records a nonce per device and reports false when it was already
// seen inside the replay window. Stale entries are pruned opportunistically.
func (f *FleetState) rememberNonce(deviceID, nonce string, now time.Time) bool {
	f.mu.Lock()
	defer f.mu.Unlock()
	seen := f.nonces[deviceID]
	if seen == nil {
		seen = map[string]time.Time{}
		f.nonces[deviceID] = seen
	}
	for n, t := range seen {
		if now.Sub(t) > time.Duration(nonceReplayWindowMillis)*time.Millisecond {
			delete(seen, n)
		}
	}
	if _, dup := seen[nonce]; dup {
		return false
	}
	seen[nonce] = now
	f.authCount++
	if f.authCount%1024 == 0 {
		for device, entries := range f.nonces {
			if len(entries) == 0 {
				delete(f.nonces, device)
			}
		}
	}
	return true
}

func abs64(v int64) int64 {
	if v < 0 {
		return -v
	}
	return v
}

// validateCheckin enforces the §2.2 shapes: protocol, ids, enum values.
func validateCheckin(req *checkinRequest) error {
	if req.Protocol != fleetProtocolVersion {
		return errors.New("protocol must be 1")
	}
	if !fleetIDPattern.MatchString(req.DeviceID) {
		return errors.New("invalid deviceId")
	}
	if req.MachineCode != "" && !machineCodePattern.MatchString(req.MachineCode) {
		return errors.New("invalid machineCode")
	}
	if req.Terminal != nil && req.Terminal.InstallType != "" && !installTypes[req.Terminal.InstallType] {
		return errors.New("invalid terminal.installType (user-dir|system)")
	}
	if len(req.Status) > 0 && string(req.Status) != "null" {
		var status struct {
			App struct {
				State string `json:"state"`
			} `json:"app"`
			Plugins []struct {
				ID    string `json:"id"`
				State string `json:"state"`
			} `json:"plugins"`
		}
		if err := json.Unmarshal(req.Status, &status); err != nil {
			return errors.New("invalid status object")
		}
		if status.App.State != "" && !appStates[status.App.State] {
			return errors.New("invalid status.app.state")
		}
		for _, p := range status.Plugins {
			if p.ID == "" {
				return errors.New("status.plugins[].id is required")
			}
			if p.State != "" && !pluginStates[p.State] {
				return errors.New("invalid status.plugins[].state")
			}
		}
	}
	for _, ack := range req.Acks {
		if ack.CommandID == "" {
			return errors.New("acks[].commandId is required")
		}
	}
	return nil
}

// validLogSource accepts "app" or "plugin:<pluginId>" (§2.5).
func validLogSource(source string) bool {
	return source == "app" || pluginSourcePattern.MatchString(source)
}

// processCheckin updates the terminal record, applies acks, drives the session state
// machine and builds the §2.2 response. It is the single mutation point for check-ins.
func (f *FleetState) processCheckin(deviceID string, req *checkinRequest, ip string) checkinResponse {
	f.mu.Lock()
	defer f.mu.Unlock()
	now := f.now()
	nowMillis := now.UnixMilli()

	t, ok := f.data.Terminals[deviceID]
	if !ok {
		t = &Terminal{DeviceID: deviceID, CreatedAt: nowMillis}
		f.data.Terminals[deviceID] = t
	}
	t.LastSeenAt = nowMillis
	t.LastIP = ip
	if req.MachineCode != "" {
		t.MachineCode = req.MachineCode
	}
	if req.Terminal != nil {
		if req.Terminal.Name != nil {
			t.Name = strings.TrimSpace(*req.Terminal.Name)
		}
		if req.Terminal.Group != nil {
			t.Group = strings.TrimSpace(*req.Terminal.Group)
			if t.Group != "" {
				f.ensureGroupLocked(t.Group, nowMillis)
			}
		}
		if req.Terminal.Tags != nil {
			t.Tags = req.Terminal.Tags
		}
		if req.Terminal.OS != nil {
			t.OS = *req.Terminal.OS
		}
		if req.Terminal.Arch != nil {
			t.Arch = *req.Terminal.Arch
		}
		// §5.3 rollout eligibility keys off the install type (user-dir only for
		// app updates), so the reported value must land on the record.
		t.InstallType = req.Terminal.InstallType
		if req.Terminal.AppVersion != nil {
			t.AppVersion = *req.Terminal.AppVersion
		}
	}
	if req.Status != nil && string(req.Status) != "null" {
		t.Status = req.Status
		t.view = parseStatusView(req.Status)
	}
	t.ClientSeq = req.ClientSeq
	if req.Applied != nil {
		if req.Applied.DefaultsRevision != nil {
			t.AppliedDefaultsRevision = *req.Applied.DefaultsRevision
		}
		if req.Applied.PolicyRevision != nil {
			t.AppliedPolicyRevision = *req.Applied.PolicyRevision
		}
	}

	f.applyAcksLocked(t, req.Acks)
	f.sweepLocked()

	// Session state machine: a requested session becomes active on the terminal's
	// next check, and a session.ack no-op command is queued so the ack stream
	// carries the activation (§2.3).
	f.activateSessionLocked(t, nowMillis)
	sessionOut := sessionResponseLocked(t)

	resp := f.buildResponseLocked(t, nowMillis, sessionOut)
	if err := f.saveLocked(); err != nil {
		logStorageError("checkin save", err)
	}
	return resp
}

// processLogs validates the session, stores uploaded chunks and answers with the
// same shape as a check-in response (§2.5). Returns nil when the session is not
// open for this device.
func (f *FleetState) processLogs(deviceID string, req *logsRequest, ip string) *checkinResponse {
	f.mu.Lock()
	t := f.data.Terminals[deviceID]
	if t == nil || t.Session == nil || t.Session.ID != req.SessionID ||
		(t.Session.State != sessionStateRequested && t.Session.State != sessionStateActive) {
		f.mu.Unlock()
		return nil
	}
	nowMillis := f.now().UnixMilli()
	t.LastSeenAt = nowMillis
	t.LastIP = ip
	t.ClientSeq = req.ClientSeq

	f.applyAcksLocked(t, req.Acks)
	f.sweepLocked()

	var lines []logLine
	for _, chunk := range req.Chunks {
		for _, line := range chunk.Lines {
			line.Source = chunk.Source
			lines = append(lines, line)
		}
	}
	if err := f.logs.append(req.SessionID, deviceID, lines); err != nil {
		logStorageError("log store", err)
	}

	if t.Session.State == sessionStateRequested {
		f.activateSessionLocked(t, nowMillis)
	}
	sessionOut := sessionResponseLocked(t)
	resp := f.buildResponseLocked(t, nowMillis, sessionOut)
	if err := f.saveLocked(); err != nil {
		logStorageError("logs save", err)
	}
	f.mu.Unlock()
	return &resp
}

// activateSessionLocked transitions a requested session to active and queues the
// session.ack no-op command that carries the activation through the ack stream.
func (f *FleetState) activateSessionLocked(t *Terminal, nowMillis int64) {
	if t.Session == nil || t.Session.State != sessionStateRequested {
		return
	}
	t.Session.State = sessionStateActive
	t.Session.ActivatedAt = nowMillis
	f.queueCommandLocked(t, Command{
		ID:       "c_" + randomHex(6),
		Type:     "session.ack",
		Params:   json.RawMessage(`{}`),
		IssuedBy: "system",
		Ts:       nowMillis,
		State:    commandStateQueued,
	})
}

// sessionResponseLocked returns the wire session block for an open session, ending
// the session first when endsAt has passed.
func sessionResponseLocked(t *Terminal) *sessionBlock {
	s := t.Session
	if s == nil {
		return nil
	}
	if s.State != sessionStateEnded {
		return &sessionBlock{ID: s.ID, PollSeconds: s.PollSeconds, EndsAt: s.EndsAt}
	}
	return nil
}

// buildResponseLocked assembles the §2.2/§2.5 response body.
func (f *FleetState) buildResponseLocked(t *Terminal, nowMillis int64, session *sessionBlock) checkinResponse {
	d := f.data.Defaults
	pending := f.pendingCommandsLocked(t, nowMillis)
	commands := make([]commandWire, 0, len(pending))
	for _, c := range pending {
		if c.State == commandStateQueued {
			// At-least-once delivery: the first inclusion in a response marks the
			// command delivered (still redelivered until acked or expired).
			c.State = commandStateDelivered
		}
		commands = append(commands, commandWire{ID: c.ID, Type: c.Type, Params: c.Params, IssuedBy: c.IssuedBy, Ts: c.Ts})
	}
	if commands == nil {
		commands = []commandWire{}
	}
	return checkinResponse{
		Protocol:             fleetProtocolVersion,
		ServerTime:           nowMillis,
		CheckIntervalSeconds: d.CheckIntervalSeconds,
		OverdueGraceSeconds:  overdueGraceSeconds,
		PolicyRevision:       d.PolicyRevision,
		DefaultsRevision:     d.Revision,
		Defaults: defaultsBlob{
			Platform: d.Platform,
			Plugins:  d.Plugins,
			Locks:    d.Locks,
		},
		Session:  session,
		Commands: commands,
	}
}

// ensureGroupLocked registers a group name so GET /api/admin/groups stays
// consistent with groups referenced by terminals.
func (f *FleetState) ensureGroupLocked(name string, nowMillis int64) {
	for _, g := range f.data.Groups {
		if g.Name == name {
			return
		}
	}
	f.data.Groups = append(f.data.Groups, GroupEntry{Name: name, CreatedAt: nowMillis})
}
