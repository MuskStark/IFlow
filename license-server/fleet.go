// Fleet control-center state: the in-memory model mirrored to fleet.json (atomic
// tmp+rename writes under one mutex), plus the sighting hook used by the grant
// endpoint. The HTTP surfaces live in fleetapi.go (terminal) and adminapi.go
// (console admin); log chunks live in logstore.go, the audit trail in audit.go.
package main

import (
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
)

// Protocol constants shared with docs/fleet-protocol.md. Field names on the wire are
// normative; these are server-side knobs the document does not expose.
const (
	fleetProtocolVersion = 1

	defaultCheckIntervalSeconds = 3600
	minCheckIntervalSeconds     = 60
	maxCheckIntervalSeconds     = 86400
	overdueGraceSeconds         = 1800 // constant: how far past nextExpectedAt a terminal is "overdue"
	defaultSessionMinutes       = 30
	defaultSessionPollSeconds   = 10
	maxSessionPollSeconds       = 300

	commandExpiryMillis     = 24 * 60 * 60 * 1000 // §2.2: stop redelivering after 24 h
	maxCommandsPerTerminal  = 200                 // command history kept per terminal
	maxLogLinesPerSession   = 20_000              // §2.5 storage bound per maintenance session
	maxCheckinBodyBytes     = 2 << 20             // 2 MiB check-in cap
	maxLogsBodyBytes        = 1 << 20             // 1 MiB log upload cap
	maxLogLinesPerRequest   = 500                 // §2.5
	maxPackageBytes         = 600 << 20           // 600 MiB staged package cap
	nonceReplayWindowMillis = 10 * 60 * 1000      // per-device nonce replay cache
	clockSkewMillis         = 300 * 1000          // ±300 s clock window

	commandStateQueued    = "queued"
	commandStateDelivered = "delivered"
	commandStateExecuted  = "executed"
	commandStateFailed    = "failed"
	commandStateExpired   = "expired"

	sessionStateRequested = "requested"
	sessionStateActive    = "active"
	sessionStateEnded     = "ended"

	packageStatePublished = "published"
	packageStateRevoked   = "revoked"

	rolloutStatePending   = "pending"
	rolloutStateRunning   = "running"
	rolloutStateCompleted = "completed"
	rolloutStateCancelled = "cancelled"
	rolloutStateExpired   = "expired"

	roleOwner    = "owner"
	roleOperator = "operator"
)

// Identifier and value shapes accepted from the wire. IDs are opaque strings but must
// stay URL-safe and short since they appear in fleet.json keys and admin URL paths.
var (
	// machineCodePattern (64 hex, SHA-256 of the normalized hardware id) is shared
	// with server.go's grant endpoint — terminals send the same value.
	fleetIDPattern      = regexp.MustCompile(`^[A-Za-z0-9._@:-]{3,128}$`)
	nonceHeaderPattern  = regexp.MustCompile(`^[0-9a-fA-F]{32}$`) // 16 random bytes, hex
	macHeaderPattern    = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	sha256HexPattern    = regexp.MustCompile(`^[0-9a-fA-F]{64}$`)
	installTypes        = map[string]bool{"user-dir": true, "system": true}
	appStates           = map[string]bool{"running": true, "stopped": true, "degraded": true, "upgrading": true}
	pluginStates        = map[string]bool{"ok": true, "error": true, "disabled": true}
	logLevels           = map[string]bool{"INFO": true, "WARN": true, "ERROR": true, "DEBUG": true}
	commandTypes        = map[string]bool{"session.ack": true, "app.restart": true, "app.collectDiagnostics": true, "logging.setLevel": true, "settings.apply": true, "plugin.setEnabled": true, "plugin.install": true, "kiosk.open": true, "kiosk.close": true, "kiosk.reload": true, "kiosk.navigate": true, "kiosk.setZoom": true, "kiosk.retryEnter": true, "update.apply": true}
	kioskCommandTypes   = map[string]bool{"kiosk.open": true, "kiosk.close": true, "kiosk.reload": true, "kiosk.navigate": true, "kiosk.setZoom": true, "kiosk.retryEnter": true}
	adminRoles          = map[string]bool{roleOwner: true, roleOperator: true}
	packageKinds        = map[string]bool{"plugin": true, "app": true}
	appPlatforms        = map[string]bool{"windows": true, "linux": true} // §5.2
	appArchs            = map[string]bool{"x64": true, "arm64": true}     // §5.2
	terminalIDURLShape  = regexp.MustCompile(`^/v1/packages/([A-Za-z0-9._:-]{1,128})$`)
	pluginSourcePattern = regexp.MustCompile(`^plugin:[A-Za-z0-9._:-]{1,128}$`)
	// versionPattern mirrors the terminal executor's loose semver check for
	// update.apply's version param (digits.digits[.digits][-prerelease]).
	versionPattern = regexp.MustCompile(`^[0-9]+\.[0-9]+(\.[0-9]+)?([-.].{1,32})?$`)
	// ipPattern classifies a stored ban code as a caller IP (admin view only).
	ipPattern = regexp.MustCompile(`^[0-9]{1,3}(\.[0-9]{1,3}){3}$`)
)

// MaintenanceSession is one admin-initiated maintenance window for a terminal.
// Lifecycle: requested (waiting for the terminal's next check) → active (the terminal
// checked in while the session was requested) → ended (admin stop or endsAt).
type MaintenanceSession struct {
	ID          string `json:"id"`
	State       string `json:"state"`
	RequestedBy string `json:"requestedBy"`
	RequestedAt int64  `json:"requestedAt"`
	ActivatedAt int64  `json:"activatedAt,omitempty"`
	EndsAt      int64  `json:"endsAt"`
	PollSeconds int    `json:"pollSeconds"`
	EndedAt     int64  `json:"endedAt,omitempty"`
	EndedBy     string `json:"endedBy,omitempty"` // "admin" | "expires"
}

// CommandAck is the terminal's answer to a delivered command (§2.2 acks[]).
type CommandAck struct {
	OK         bool            `json:"ok"`
	Result     json.RawMessage `json:"result,omitempty"`
	Error      *string         `json:"error,omitempty"`
	FinishedAt int64           `json:"finishedAt"`
}

// Command is one queued/delivered control-center command (§2.3). state tracks the
// server-side lifecycle: queued (pending delivery/ack) → acked | failed | expired |
// cancelled. Delivery is at-least-once until an ack arrives or 24 h elapse.
type Command struct {
	ID        string          `json:"id"`
	Type      string          `json:"type"`
	Params    json.RawMessage `json:"params"`
	IssuedBy  string          `json:"issuedBy"`
	Ts        int64           `json:"ts"`
	State     string          `json:"state"`
	Ack       *CommandAck     `json:"ack,omitempty"`
	RolloutID string          `json:"rolloutId,omitempty"`
}

// statusView is the parsed subset of the last check-in "status" payload the server
// needs for logic (overdue/health/kiosk gating). The raw payload is preserved
// verbatim in Terminal.Status for the admin detail view.
type statusView struct {
	App struct {
		State         string `json:"state"`
		BackendHealth string `json:"backendHealth"`
		Errors24h     int    `json:"errors24h"`
	} `json:"app"`
	Plugins []struct {
		ID      string `json:"id"`
		Name    string `json:"name"`
		Version string `json:"version"`
		Enabled bool   `json:"enabled"`
		State   string `json:"state"`
	} `json:"plugins"`
	Kiosk          json.RawMessage   `json:"kiosk"`
	Settings       map[string]string `json:"settings"`
	SettingsValues map[string]any    `json:"settingsValues"`
}

// kioskActive reports whether the terminal's last status carries a non-null kiosk
// block — the only condition under which kiosk.* commands may be queued (§2.3).
func (v *statusView) kioskActive() bool {
	return v != nil && len(v.Kiosk) > 0 && !bytesEqualFold(v.Kiosk, "null")
}

func bytesEqualFold(raw []byte, lit string) bool {
	return string(raw) == lit
}

// Terminal is one fleet device. It is created by the first check-in or grant
// sighting and updated by every later contact. Grant-only sightings fill only the
// identity/lastSeen fields — no status is invented for them.
type Terminal struct {
	DeviceID                string              `json:"deviceId"`
	MachineCode             string              `json:"machineCode,omitempty"`
	Name                    string              `json:"name,omitempty"`
	Group                   string              `json:"group,omitempty"`
	Tags                    []string            `json:"tags,omitempty"`
	OS                      string              `json:"os,omitempty"`
	Arch                    string              `json:"arch,omitempty"`
	InstallType             string              `json:"installType,omitempty"`
	AppVersion              string              `json:"appVersion,omitempty"`
	CreatedAt               int64               `json:"createdAt"`
	LastSeenAt              int64               `json:"lastSeenAt"`
	LastIP                  string              `json:"lastIp,omitempty"`
	ClientSeq               int64               `json:"clientSeq,omitempty"`
	AppliedDefaultsRevision int64               `json:"appliedDefaultsRevision,omitempty"`
	AppliedPolicyRevision   int64               `json:"appliedPolicyRevision,omitempty"`
	Status                  json.RawMessage     `json:"status,omitempty"` // last check-in status payload, verbatim
	Session                 *MaintenanceSession `json:"session,omitempty"`
	Commands                []*Command          `json:"commands,omitempty"`

	view *statusView `json:"-"` // derived, never persisted
}

func (t *Terminal) status() *statusView { return t.view }

// lastAppState returns the app state from the last check-in ("" when never checked in).
func (t *Terminal) lastAppState() string {
	if v := t.status(); v != nil {
		return v.App.State
	}
	return ""
}

// appErrors24h returns the last check-in's 24 h error count (0 when unknown).
func (t *Terminal) appErrors24h() int {
	if v := t.status(); v != nil {
		return v.App.Errors24h
	}
	return 0
}

// Maintenance-served session: only requested/active sessions are "open".
func (t *Terminal) openSession() *MaintenanceSession {
	if t.Session != nil && (t.Session.State == sessionStateRequested || t.Session.State == sessionStateActive) {
		return t.Session
	}
	return nil
}

// sessionViewOf renders the admin-facing session projection pinned by the
// contract: {id, deviceId, state, requestedAt, activatedAt, endsAt, endedAt,
// pollSeconds}.
func sessionViewOf(deviceID string, s *MaintenanceSession) map[string]any {
	view := map[string]any{
		"id":          s.ID,
		"deviceId":    deviceID,
		"state":       s.State,
		"requestedAt": s.RequestedAt,
		"activatedAt": s.ActivatedAt,
		"endsAt":      s.EndsAt,
		"endedAt":     s.EndedAt,
		"pollSeconds": s.PollSeconds,
	}
	if view["activatedAt"].(int64) == 0 {
		view["activatedAt"] = nil
	}
	if view["endedAt"].(int64) == 0 {
		view["endedAt"] = nil
	}
	return view
}

// GroupEntry is a named terminal group defined via the admin API.
type GroupEntry struct {
	Name      string `json:"name"`
	CreatedAt int64  `json:"createdAt"`
}

// DefaultsState is the versioned defaults/locks/policy blob (§2.4). defaultsRevision
// bumps on every defaults PUT; policyRevision bumps when the global
// checkIntervalSeconds policy changes.
type DefaultsState struct {
	Revision             int                       `json:"defaultsRevision"`
	PolicyRevision       int                       `json:"policyRevision"`
	Platform             map[string]any            `json:"platform"`
	Plugins              map[string]map[string]any `json:"plugins"`
	Locks                []string                  `json:"locks"`
	CheckIntervalSeconds int                       `json:"checkIntervalSeconds"`
}

// Package is one staged distribution package (§3, §5). Bytes live at
// <dataDir>/packages/<id>; this record is the metadata mirror in fleet.json.
// Since §5 the signature is verified against the publisher trust anchors at
// upload time — Verified is always true for accepted packages, and the signing
// key's namespaces travel with the record.
type Package struct {
	ID         string   `json:"id"`
	Kind       string   `json:"kind"` // plugin | app
	Name       string   `json:"name"`
	Version    string   `json:"version,omitempty"`
	Sha256     string   `json:"sha256"`
	Signature  string   `json:"signature,omitempty"`
	KeyID      string   `json:"keyId,omitempty"`
	Verified   bool     `json:"verified"`
	Namespaces []string `json:"namespaces,omitempty"` // signing key's namespaces
	PluginID   string   `json:"pluginId,omitempty"`   // plugin kind: manifest.json id
	Platform   string   `json:"platform,omitempty"`   // app kind: windows | linux
	Arch       string   `json:"arch,omitempty"`       // app kind: x64 | arm64
	Size       int64    `json:"size"`
	Filename   string   `json:"filename,omitempty"`
	UploadedBy string   `json:"uploadedBy"`
	UploadedAt int64    `json:"uploadedAt"`
	State      string   `json:"state"` // published | revoked
}

// RolloutBatch is one delivery wave of a rollout.
type RolloutBatch struct {
	Count          int   `json:"count"`
	ObserveSeconds int64 `json:"observeSeconds"`
}

// RolloutSkip records a resolved target that failed the §5.3 eligibility check:
// it is surfaced with state "not-eligible" in the rollout detail and never
// receives a command.
type RolloutSkip struct {
	DeviceID string `json:"deviceId"`
	Reason   string `json:"reason"`           // machine code (reasonNotNewer, …)
	Detail   string `json:"detail,omitempty"` // human-readable English detail
}

// Rollout stages a package onto a resolved list of device ids in batches.
// Per-device results are derived from the queued install commands' acks, not
// stored here. DeviceIDs holds only the §5.3-eligible targets; Skipped holds
// the not-eligible remainder. Waves[i] is the batch index (0-based, flush
// remainder folds into the last batch) under which DeviceIDs[i] was handed its
// command.
type Rollout struct {
	ID           string          `json:"id"`
	PackageID    string          `json:"packageId"`
	Kind         string          `json:"kind,omitempty"` // plugin | app: picks the delivery command (§5.4)
	PluginID     string          `json:"pluginId,omitempty"`
	Version      string          `json:"version,omitempty"`
	Platform     string          `json:"platform,omitempty"` // app rollouts
	Arch         string          `json:"arch,omitempty"`     // app rollouts
	PkgSha256    string          `json:"packageSha256"`
	Signature    string          `json:"signature,omitempty"`
	KeyID        string          `json:"keyId,omitempty"`
	AllowMissing bool            `json:"allowMissing,omitempty"` // §5.3: plugin rollouts may target terminals without the plugin
	Targets      json.RawMessage `json:"targets,omitempty"`      // original request targets
	DeviceIDs    []string        `json:"deviceIds"`
	Skipped      []RolloutSkip   `json:"skipped,omitempty"`
	WindowStart  int64           `json:"windowStart,omitempty"`
	WindowEnd    int64           `json:"windowEnd,omitempty"`
	Batches      []RolloutBatch  `json:"batches"`
	Waves        []int           `json:"waves,omitempty"`
	NextBatch    int             `json:"nextBatch"` // index of the next batch to deliver
	Delivered    int             `json:"delivered"` // devices handed commands so far
	LastBatchAt  int64           `json:"lastBatchAt,omitempty"`
	CreatedBy    string          `json:"createdBy"`
	CreatedAt    int64           `json:"createdAt"`
	State        string          `json:"state"` // pending|running|completed|cancelled|expired
}

// Admin is one console operator. Only salt/hash material is persisted; passwords are
// never stored or logged.
type Admin struct {
	Username           string `json:"username"`
	Role               string `json:"role"`
	Salt               string `json:"salt"`
	Hash               string `json:"hash"`
	Iterations         int    `json:"iterations"`
	CreatedAt          int64  `json:"createdAt"`
	MustChangePassword bool   `json:"mustChangePassword,omitempty"`
}

// fleetData is the on-disk shape of fleet.json.
type fleetData struct {
	Version   int                  `json:"version"`
	Terminals map[string]*Terminal `json:"terminals"`
	Groups    []GroupEntry         `json:"groups"`
	Defaults  DefaultsState        `json:"defaults"`
	Packages  map[string]*Package  `json:"packages"`
	Rollouts  map[string]*Rollout  `json:"rollouts"`
	Admins    map[string]*Admin    `json:"admins"`
}

// FleetState is the single-writer control-center state. Every mutation goes through
// methods that hold mu; save writes atomically (tmp + rename). now is injectable so
// tests can drive sessions, expiry and rollouts with a fake clock.
type FleetState struct {
	mu      sync.Mutex
	dataDir string
	path    string // fleet.json

	macKey     []byte
	ledgerPath string // grants ledger, for the licenses overview
	bansPath   string // bans list, for the admin bans endpoints

	// Publisher trust anchors (§5.1), loaded once from <dataDir>/publishers at
	// start; guarded by mu like the rest of the state.
	publishers []publisherKey

	data  fleetData
	logs  *logStore
	audit *auditLog

	now func() time.Time

	// Package upload cap (overridable in tests; 600 MiB in production).
	packageCapBytes int64
	// Admin password hashing work factor (overridable in tests; 600k in production).
	hashIterations int

	// Ephemeral (not persisted): console cookie sessions, login-failure tracking,
	// terminal MAC nonce replay cache.
	adminSessions map[string]*adminSession
	loginFails    map[string][]time.Time
	nonces        map[string]map[string]time.Time
	authCount     uint64
}

// fleetOptions configures openFleetState.
type fleetOptions struct {
	DataDir    string
	MacKey     []byte
	LedgerPath string // may be empty (recording disabled)
	BansPath   string // may be empty (banning disabled)
}

// openFleetState loads (or initializes) fleet.json under dataDir. A corrupt file is
// preserved as fleet.json.corrupt-<ts> and the error is returned so the caller
// refuses to start — data loss is never silent.
func openFleetState(opts fleetOptions) (*FleetState, error) {
	if opts.DataDir == "" {
		return nil, errors.New("data dir is required")
	}
	if err := os.MkdirAll(opts.DataDir, 0o700); err != nil {
		return nil, fmt.Errorf("create data dir: %w", err)
	}
	f := &FleetState{
		dataDir:         opts.DataDir,
		path:            filepath.Join(opts.DataDir, "fleet.json"),
		macKey:          opts.MacKey,
		ledgerPath:      opts.LedgerPath,
		bansPath:        opts.BansPath,
		now:             time.Now,
		packageCapBytes: maxPackageBytes,
		hashIterations:  pbkdf2Iterations,
		adminSessions:   map[string]*adminSession{},
		loginFails:      map[string][]time.Time{},
		nonces:          map[string]map[string]time.Time{},
	}
	f.data = freshFleetData()
	raw, err := os.ReadFile(f.path)
	switch {
	case errors.Is(err, os.ErrNotExist):
		// First boot: keep the fresh defaults.
	case err != nil:
		return nil, fmt.Errorf("read %s: %w", f.path, err)
	case len(strings.TrimSpace(string(raw))) == 0:
		// Zero-byte file (e.g. an interrupted first write before the atomic-rename
		// scheme existed): treat as fresh rather than bricking the server.
	default:
		var parsed fleetData
		if jerr := json.Unmarshal(raw, &parsed); jerr != nil {
			backup := f.path + fmt.Sprintf(".corrupt-%d", f.now().Unix())
			if rerr := os.Rename(f.path, backup); rerr != nil {
				return nil, fmt.Errorf("%s is corrupt (%v) and could not be kept aside as %s: %w", f.path, jerr, backup, rerr)
			}
			return nil, fmt.Errorf("%s is corrupt (%v); the bad file was kept as %s — restore it manually to recover data", f.path, jerr, backup)
		}
		f.data = normalizeFleetData(parsed)
	}
	if err := f.saveLocked(); err != nil {
		return nil, err
	}
	logs, err := openLogStore(filepath.Join(opts.DataDir, "logs"), maxLogLinesPerSession)
	if err != nil {
		return nil, err
	}
	f.logs = logs
	f.audit = &auditLog{path: filepath.Join(opts.DataDir, "audit.jsonl")}
	f.loadPublishers() // §5.1: PEM anchors under <dataDir>/publishers; a server with none accepts no uploads
	return f, nil
}

func freshFleetData() fleetData {
	return fleetData{
		Version:   1,
		Terminals: map[string]*Terminal{},
		Groups:    []GroupEntry{},
		Defaults: DefaultsState{
			Revision:             1,
			PolicyRevision:       1,
			Platform:             map[string]any{},
			Plugins:              map[string]map[string]any{},
			Locks:                []string{},
			CheckIntervalSeconds: defaultCheckIntervalSeconds,
		},
		Packages: map[string]*Package{},
		Rollouts: map[string]*Rollout{},
		Admins:   map[string]*Admin{},
	}
}

// normalizeFleetData repairs a loaded document defensively so a hand-edited or
// older fleet.json cannot nil-panics the server.
func normalizeFleetData(d fleetData) fleetData {
	if d.Version == 0 {
		d.Version = 1
	}
	if d.Terminals == nil {
		d.Terminals = map[string]*Terminal{}
	}
	if d.Groups == nil {
		d.Groups = []GroupEntry{}
	}
	if d.Defaults.Platform == nil {
		d.Defaults.Platform = map[string]any{}
	}
	if d.Defaults.Plugins == nil {
		d.Defaults.Plugins = map[string]map[string]any{}
	}
	if d.Defaults.Locks == nil {
		d.Defaults.Locks = []string{}
	}
	if d.Defaults.CheckIntervalSeconds == 0 {
		d.Defaults.CheckIntervalSeconds = defaultCheckIntervalSeconds
	}
	if d.Defaults.Revision == 0 {
		d.Defaults.Revision = 1
	}
	if d.Defaults.PolicyRevision == 0 {
		d.Defaults.PolicyRevision = 1
	}
	if d.Packages == nil {
		d.Packages = map[string]*Package{}
	}
	if d.Rollouts == nil {
		d.Rollouts = map[string]*Rollout{}
	}
	if d.Admins == nil {
		d.Admins = map[string]*Admin{}
	}
	for _, t := range d.Terminals {
		t.view = nil
		if t.Status != nil {
			t.view = parseStatusView(t.Status)
		}
	}
	return d
}

// parseStatusView decodes the fields the server logic needs; unknown fields are
// ignored here but preserved verbatim in Terminal.Status.
func parseStatusView(raw json.RawMessage) *statusView {
	var v statusView
	if err := json.Unmarshal(raw, &v); err != nil {
		return nil
	}
	return &v
}

// saveLocked persists fleet.json atomically (tmp + fsync + rename). Callers must
// hold f.mu. A failed save is logged loudly but does not roll back the in-memory
// change — the next successful save converges the file.
func (f *FleetState) saveLocked() error {
	raw, err := json.MarshalIndent(f.data, "", "  ")
	if err != nil {
		return fmt.Errorf("marshal fleet.json: %w", err)
	}
	tmp := f.path + ".tmp"
	file, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return fmt.Errorf("write %s: %w", tmp, err)
	}
	if _, err = file.Write(raw); err == nil {
		if err = file.Sync(); err == nil {
			err = file.Close()
		} else {
			_ = file.Close()
		}
	} else {
		_ = file.Close()
	}
	if err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("write %s: %w", tmp, err)
	}
	if err := os.Rename(tmp, f.path); err != nil {
		_ = os.Remove(tmp)
		return fmt.Errorf("rename %s: %w", f.path, err)
	}
	return nil
}

// Close flushes state and releases the log store (graceful shutdown).
func (f *FleetState) Close() error {
	f.mu.Lock()
	err := f.saveLocked()
	f.mu.Unlock()
	if f.logs != nil {
		if lerr := f.logs.Close(); lerr != nil && err == nil {
			err = lerr
		}
	}
	return err
}

// recordSighting is the grant endpoint's hook (§2.7): every successful grant contact
// is recorded as a terminal sighting (device id, machine code, ip, ts) without
// inventing any status for it.
func (f *FleetState) recordSighting(deviceID, machineCode, ip string, ts time.Time) {
	if deviceID == "" || !fleetIDPattern.MatchString(deviceID) {
		return
	}
	if machineCode != "" && !machineCodePattern.MatchString(machineCode) {
		machineCode = ""
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	t, ok := f.data.Terminals[deviceID]
	if !ok {
		t = &Terminal{DeviceID: deviceID, CreatedAt: ts.UnixMilli()}
		f.data.Terminals[deviceID] = t
	}
	t.LastSeenAt = ts.UnixMilli()
	t.LastIP = ip
	if machineCode != "" {
		t.MachineCode = machineCode
	}
	if err := f.saveLocked(); err != nil {
		logStorageError("sighting save", err)
	}
}

// logStorageError keeps storage failures visible without leaking content.
func logStorageError(what string, err error) {
	fmt.Fprintf(os.Stderr, "license-server: fleet %s failed: %v\n", what, err)
}

// advance runs the periodic maintenance sweep: command expiry, session end-of-life
// and rollout batch progression. It is called from the serve loop's ticker and after
// every check-in / admin mutation.
func (f *FleetState) advance() {
	f.mu.Lock()
	defer f.mu.Unlock()
	changed := f.sweepLocked()
	if changed {
		if err := f.saveLocked(); err != nil {
			logStorageError("advance save", err)
		}
	}
}

// sweepLocked expires undelivered/unacked commands (24 h, §2.2), ends sessions past
// endsAt and advances rollouts. Returns whether anything changed.
func (f *FleetState) sweepLocked() bool {
	now := f.now().UnixMilli()
	changed := false
	for _, t := range f.data.Terminals {
		for _, c := range t.Commands {
			if (c.State == commandStateQueued || c.State == commandStateDelivered) && now-c.Ts >= commandExpiryMillis {
				c.State = commandStateExpired
				changed = true
			}
		}
		if s := t.Session; s != nil && s.State != sessionStateEnded && now >= s.EndsAt {
			s.State = sessionStateEnded
			s.EndedAt = now
			s.EndedBy = "expires"
			changed = true
		}
	}
	changed = f.advanceRolloutsLocked(now) || changed
	return changed
}

// advanceRolloutsLocked delivers rollout batches: the first batch as soon as the
// window opens (immediately when no startAt), later batches once the previous batch
// has no queued commands left and its observe period has elapsed. The final listed
// batch delivers every remaining target so no device is silently skipped.
func (f *FleetState) advanceRolloutsLocked(now int64) bool {
	ids := make([]string, 0, len(f.data.Rollouts))
	for id := range f.data.Rollouts {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	changed := false
	for _, id := range ids {
		r := f.data.Rollouts[id]
		switch r.State {
		case rolloutStateCompleted, rolloutStateCancelled:
			continue
		}
		if r.WindowStart != 0 && now < r.WindowStart {
			if r.State != rolloutStatePending {
				r.State = rolloutStatePending
				changed = true
			}
			continue
		}
		if r.WindowEnd != 0 && now > r.WindowEnd {
			if r.Delivered < len(r.DeviceIDs) {
				if r.State != rolloutStateExpired {
					r.State = rolloutStateExpired
					changed = true
				}
				continue
			}
		}
		if f.rolloutBatchReadyLocked(r, now) {
			f.deliverNextRolloutBatchLocked(r, now)
			changed = true
		}
		if r.Delivered >= len(r.DeviceIDs) && f.rolloutAllResolvedLocked(r) {
			if r.State != rolloutStateCompleted {
				r.State = rolloutStateCompleted
				changed = true
			}
		} else if r.State == rolloutStatePending {
			r.State = rolloutStateRunning
			changed = true
		}
	}
	return changed
}

// rolloutBatchReadyLocked reports whether the next wave may be delivered now:
// the first batch as soon as the window opens; every later wave (including the
// final flush of remaining targets) once the previous batch has no queued
// commands left and its observe period has elapsed.
func (f *FleetState) rolloutBatchReadyLocked(r *Rollout, now int64) bool {
	if r.Delivered >= len(r.DeviceIDs) {
		return false
	}
	if r.NextBatch == 0 {
		return true // first batch: deliver as soon as the window is open
	}
	if r.NextBatch > len(r.Batches) {
		return false // everything handed out; only completion checks remain
	}
	// The previous (already delivered) batch governs the wait.
	batch := r.Batches[r.NextBatch-1]
	if now-r.LastBatchAt < batch.ObserveSeconds*1000 {
		return false
	}
	return !f.rolloutHasQueuedLocked(r)
}

// rolloutHasQueuedLocked reports whether any of the rollout's commands are still queued.
func (f *FleetState) rolloutHasQueuedLocked(r *Rollout) bool {
	for _, t := range f.data.Terminals {
		for _, c := range t.Commands {
			if c.RolloutID == r.ID && (c.State == commandStateQueued || c.State == commandStateDelivered) {
				return true
			}
		}
	}
	return false
}

func (f *FleetState) rolloutAllResolvedLocked(r *Rollout) bool {
	for _, t := range f.data.Terminals {
		for _, c := range t.Commands {
			if c.RolloutID == r.ID && (c.State == commandStateQueued || c.State == commandStateDelivered) {
				return false
			}
		}
	}
	return true
}

// rolloutCommandLocked builds the §5.4 delivery command for a rollout: app
// packages ride update.apply, plugin packages ride plugin.install — with the
// full verified-package parameter set (all fields required by §5.4).
func rolloutCommand(r *Rollout) (string, json.RawMessage) {
	params := map[string]any{
		"packageId": r.PackageID, "sha256": r.PkgSha256,
		"signature": r.Signature, "keyId": r.KeyID,
		"version": r.Version,
	}
	typ := "plugin.install"
	if r.Kind == "app" {
		typ = "update.apply"
		params["platform"] = r.Platform
		params["arch"] = r.Arch
	} else {
		params["pluginId"] = r.PluginID
	}
	raw, _ := json.Marshal(params)
	return typ, raw
}

// deliverNextRolloutBatchLocked queues the rollout's install commands for the
// next batch of waiting devices. Past the last listed batch, one final flush
// wave delivers every remaining target so no device is silently skipped.
func (f *FleetState) deliverNextRolloutBatchLocked(r *Rollout, now int64) {
	count := len(r.DeviceIDs) - r.Delivered // flush wave: hand out everything left
	if r.NextBatch < len(r.Batches) {
		count = r.Batches[r.NextBatch].Count
		if count > len(r.DeviceIDs)-r.Delivered {
			count = len(r.DeviceIDs) - r.Delivered
		}
	}
	cmdType, raw := rolloutCommand(r)
	wave := r.NextBatch
	if wave > len(r.Batches)-1 {
		wave = len(r.Batches) - 1 // the flush wave folds into the last listed batch
	}
	for i := 0; i < count; i++ {
		device := r.DeviceIDs[r.Delivered+i]
		r.Waves = append(r.Waves, wave)
		t := f.data.Terminals[device]
		if t == nil {
			continue // target vanished; the slot is consumed regardless
		}
		f.queueCommandLocked(t, Command{
			ID:        "c_" + randomHex(6),
			Type:      cmdType,
			Params:    raw,
			IssuedBy:  "rollout:" + r.ID,
			Ts:        now,
			State:     commandStateQueued,
			RolloutID: r.ID,
		})
	}
	r.Delivered += count
	r.LastBatchAt = now
	r.NextBatch++
	if r.State == rolloutStatePending {
		r.State = rolloutStateRunning
	}
}

// queueCommandLocked appends a command to a terminal's queue, keeping the history
// bounded (oldest resolved commands are dropped first).
func (f *FleetState) queueCommandLocked(t *Terminal, c Command) {
	t.Commands = append(t.Commands, &c)
	for len(t.Commands) > maxCommandsPerTerminal {
		idx := -1
		for i, cmd := range t.Commands {
			if cmd.State != commandStateQueued && cmd.State != commandStateDelivered {
				idx = i
				break
			}
		}
		if idx < 0 {
			break // never drop undelivered commands to keep the bound
		}
		t.Commands = append(t.Commands[:idx], t.Commands[idx+1:]...)
	}
}

// pendingCommandsLocked returns the device's undelivered-or-unacked, unexpired
// commands in queue order (§2.2: delivered at least once until acked or expired).
func (f *FleetState) pendingCommandsLocked(t *Terminal, now int64) []*Command {
	var out []*Command
	for _, c := range t.Commands {
		if (c.State == commandStateQueued || c.State == commandStateDelivered) && now-c.Ts < commandExpiryMillis {
			out = append(out, c)
		}
	}
	return out
}

// countPendingCommandsLocked counts queued+delivered, unexpired commands fleet-wide.
func (f *FleetState) countPendingCommandsLocked(now int64) int {
	count := 0
	for _, t := range f.data.Terminals {
		count += len(f.pendingCommandsLocked(t, now))
	}
	return count
}

// applyAcksLocked processes acks[] from a check-in or log post, marking each command
// terminal (acked/failed) and auditing it. Unknown command ids are ignored.
func (f *FleetState) applyAcksLocked(t *Terminal, acks []ackEntry) {
	for _, ack := range acks {
		if ack.CommandID == "" {
			continue
		}
		for _, c := range t.Commands {
			if c.ID != ack.CommandID || (c.State != commandStateQueued && c.State != commandStateDelivered) {
				continue
			}
			if ack.OK {
				c.State = commandStateExecuted
			} else {
				c.State = commandStateFailed
			}
			c.Ack = &CommandAck{OK: ack.OK, Result: ack.Result, Error: ack.Error, FinishedAt: ack.FinishedAt}
			f.audit.append(auditEntry{
				Ts:     f.now().UnixMilli(),
				Actor:  "terminal:" + t.DeviceID,
				Action: "command.ack",
				Object: t.DeviceID + "/command/" + c.ID,
				Params: map[string]any{"type": c.Type, "ok": ack.OK, "error": ack.Error},
				Result: json.RawMessage(ack.Result),
			})
		}
	}
}

// ackEntry mirrors one acks[] element of the check-in/log request bodies.
type ackEntry struct {
	CommandID  string          `json:"commandId"`
	OK         bool            `json:"ok"`
	Result     json.RawMessage `json:"result"`
	Error      *string         `json:"error"`
	FinishedAt int64           `json:"finishedAt"`
}

// nextExpectedAtMillis computes when the terminal is next expected to check in.
func (f *FleetState) nextExpectedAtMillis(t *Terminal) int64 {
	return t.LastSeenAt + int64(f.data.Defaults.CheckIntervalSeconds)*1000
}

func (f *FleetState) overdueLocked(t *Terminal, nowMillis int64) bool {
	return nowMillis > f.nextExpectedAtMillis(t)+overdueGraceSeconds*1000
}

// terminalView renders the admin-facing terminal projection used by the list and
// detail endpoints (§3).
func (f *FleetState) terminalView(t *Terminal, nowMillis int64) map[string]any {
	view := map[string]any{
		"deviceId":       t.DeviceID,
		"machineCode":    t.MachineCode,
		"name":           t.Name,
		"group":          t.Group,
		"tags":           t.Tags,
		"os":             t.OS,
		"arch":           t.Arch,
		"installType":    t.InstallType,
		"appVersion":     t.AppVersion,
		"appState":       t.lastAppState(),
		"modules":        []map[string]string{},
		"kioskActivated": t.status().kioskActive(),
		"lastSeenAt":     t.LastSeenAt,
		"nextExpectedAt": f.nextExpectedAtMillis(t),
		"overdue":        f.overdueLocked(t, nowMillis),
	}
	if s := t.openSession(); s != nil {
		view["sessionId"] = s.ID
	} else {
		view["sessionId"] = nil
	}
	if v := t.status(); v != nil {
		mods := make([]map[string]string, 0, len(v.Plugins))
		for _, p := range v.Plugins {
			mods = append(mods, map[string]string{"id": p.ID, "state": p.State})
		}
		view["modules"] = mods
	}
	return view
}

// lastSessionLogs returns the log lines of the terminal's latest session (any state)
// after applying the source/level/q filters, plus the total collected line count.
// ok=false means the terminal never had a session (admin logs endpoint → 409).
func (f *FleetState) lastSessionLogs(t *Terminal, filter logFilter) ([]logLine, string, int, bool) {
	if t.Session == nil {
		return nil, "", 0, false
	}
	lines, collected := f.logs.sessionLines(t.Session.ID)
	return filter.apply(lines), t.Session.ID, collected, true
}

// tailAudit returns the most recent n audit entries (newest first) for the overview.
func (f *FleetState) tailAudit(n int) []map[string]any {
	if f.audit == nil {
		return []map[string]any{}
	}
	return f.audit.tail(n)
}

// ensureBootstrapAdmin creates the first admin when none exists: username "admin",
// owner role, a random 20-char one-time password printed exactly once to w. The
// admin must change that password via POST /api/admin/password before any other
// admin endpoint accepts calls.
func (f *FleetState) ensureBootstrapAdmin(w io.Writer) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if len(f.data.Admins) > 0 {
		return nil
	}
	password, err := randomPassword(20)
	if err != nil {
		return err
	}
	if _, err := f.createAdminLocked("admin", password, roleOwner, true); err != nil {
		return err
	}
	fmt.Fprintf(w, "[fleet] no admin existed — created bootstrap admin %q with the one-time password: %s\n"+
		"[fleet] log in and change it via POST /api/admin/password; every other admin endpoint is locked until then.\n",
		"admin", password)
	return nil
}

// createAdminLocked stores a new admin record. Caller holds f.mu and has validated
// username/role.
func (f *FleetState) createAdminLocked(username, password, role string, mustChange bool) (*Admin, error) {
	salt, err := hex.DecodeString(randomHex(8))
	if err != nil {
		return nil, err
	}
	hash, err := passwordHash(password, salt, f.hashIterations)
	if err != nil {
		return nil, err
	}
	a := &Admin{
		Username:           username,
		Role:               role,
		Salt:               hex.EncodeToString(salt),
		Hash:               hash,
		Iterations:         f.hashIterations,
		CreatedAt:          f.now().UnixMilli(),
		MustChangePassword: mustChange,
	}
	f.data.Admins[username] = a
	if err := f.saveLocked(); err != nil {
		delete(f.data.Admins, username)
		return nil, err
	}
	return a, nil
}

// save persists fleet.json (used by CLI mutations). It acquires the state mutex.

// save persists fleet.json (used by CLI mutations). It acquires the state mutex.
func (f *FleetState) save() error {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.saveLocked()
}

// dataDir returns the configured data directory (for CLI help and tests).
func (f *FleetState) dataDirPath() string { return f.dataDir }

// packagePath is where a staged package's bytes live: <dataDir>/packages/<id>.
func (f *FleetState) packagePath(id string) string {
	return filepath.Join(f.dataDir, "packages", id)
}

// packageByID looks up a package record (nil when unknown).
func (f *FleetState) packageByID(id string) *Package {
	f.mu.Lock()
	defer f.mu.Unlock()
	p := f.data.Packages[id]
	if p == nil {
		return nil
	}
	cp := *p
	return &cp
}

// adminByUsername looks up an admin record without copying secret material out.
func (f *FleetState) adminByUsername(username string) *Admin {
	f.mu.Lock()
	defer f.mu.Unlock()
	a := f.data.Admins[username]
	if a == nil {
		return nil
	}
	cp := *a
	return &cp
}
