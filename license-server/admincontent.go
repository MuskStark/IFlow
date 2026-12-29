// Admin content endpoints (§3, continued from adminapi.go): defaults/locks/policy,
// groups, package staging, rollouts, grants/bans visibility, audit query and admin
// management (owner-only).
package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"time"
)

// ---- defaults / locks / policy (§2.4, §3) ----

func (f *FleetState) handleDefaults(w http.ResponseWriter, r *http.Request, user string) {
	switch r.Method {
	case http.MethodGet:
		f.mu.Lock()
		d := f.data.Defaults
		f.mu.Unlock()
		writeAdminJSON(w, http.StatusOK, map[string]any{
			"platform":         d.Platform,
			"plugins":          d.Plugins,
			"locks":            d.Locks,
			"defaultsRevision": d.Revision,
			"policyRevision":   d.PolicyRevision,
		})
	case http.MethodPut:
		var req struct {
			Platform map[string]any            `json:"platform"`
			Plugins  map[string]map[string]any `json:"plugins"`
			Locks    []string                  `json:"locks"`
		}
		if err := decodeJSONBody(w, r, &req, maxDefaultsBytes); err != nil {
			writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
			return
		}
		if req.Platform == nil || req.Plugins == nil || req.Locks == nil {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "platform, plugins and locks are all required")
			return
		}
		if len(req.Locks) > 1000 {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "too many locks")
			return
		}
		for _, lock := range req.Locks {
			if strings.TrimSpace(lock) == "" {
				writeAdminError(w, http.StatusBadRequest, "bad-request", "locks entries must be non-empty dotted keys")
				return
			}
		}
		f.mu.Lock()
		d := &f.data.Defaults
		prevInterval := d.CheckIntervalSeconds
		d.Platform = req.Platform
		d.Plugins = req.Plugins
		d.Locks = req.Locks
		// The global checkIntervalSeconds policy travels inside
		// defaults.platform.checkIntervalSeconds and is clamped 60..86400.
		if raw, ok := req.Platform["checkIntervalSeconds"]; ok {
			seconds, isNum := raw.(float64)
			if !isNum || seconds != seconds || seconds < 0 {
				f.mu.Unlock()
				writeAdminError(w, http.StatusBadRequest, "bad-request", "platform.checkIntervalSeconds must be a number")
				return
			}
			clamped := int(seconds)
			if clamped < minCheckIntervalSeconds {
				clamped = minCheckIntervalSeconds
			}
			if clamped > maxCheckIntervalSeconds {
				clamped = maxCheckIntervalSeconds
			}
			d.Platform["checkIntervalSeconds"] = clamped
			d.CheckIntervalSeconds = clamped
		}
		d.Revision++
		if d.CheckIntervalSeconds != prevInterval {
			d.PolicyRevision++
		}
		saveErr := f.saveLocked()
		revision := d.Revision
		policyRevision := d.PolicyRevision
		f.mu.Unlock()
		if saveErr != nil {
			writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
			return
		}
		f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "defaults.update",
			Object: fmt.Sprintf("revision/%d", revision), Params: req})
		writeAdminJSON(w, http.StatusOK, map[string]any{
			"platform": req.Platform, "plugins": req.Plugins, "locks": req.Locks,
			"defaultsRevision": revision, "policyRevision": policyRevision,
		})
	default:
		writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "use GET or PUT")
	}
}

// ---- groups (§3) ----

var groupNamePattern = regexp.MustCompile(`^[\p{L}\p{N} _.-]{1,100}$`)

func (f *FleetState) handleGroups(w http.ResponseWriter, r *http.Request, user string) {
	switch r.Method {
	case http.MethodGet:
		f.mu.Lock()
		nowMillis := f.now().UnixMilli()
		intervalMillis := int64(f.data.Defaults.CheckIntervalSeconds) * 1000
		items := []map[string]any{}
		counts := map[string][5]int{}
		for _, t := range f.data.Terminals {
			c := counts[t.Group]
			c[0]++
			state := t.lastAppState()
			if state == "running" {
				c[1]++
			}
			if state == "degraded" || t.appErrors24h() > 0 {
				c[2]++
			}
			if state == "stopped" {
				c[3]++
			}
			if nowMillis > t.LastSeenAt+intervalMillis+overdueGraceSeconds*1000 {
				c[4]++
			}
			counts[t.Group] = c
		}
		for _, g := range f.data.Groups {
			c := counts[g.Name]
			items = append(items, map[string]any{
				"name": g.Name, "createdAt": g.CreatedAt,
				"total": c[0], "running": c[1], "errors": c[2], "stopped": c[3], "overdue": c[4],
			})
		}
		f.mu.Unlock()
		writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
	case http.MethodPost:
		var req struct {
			Name string `json:"name"`
		}
		if err := decodeJSONBody(w, r, &req, 4<<10); err != nil {
			writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
			return
		}
		name := strings.TrimSpace(req.Name)
		if !groupNamePattern.MatchString(name) {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "group name must be 1-100 letters, digits, spaces, dots, dashes or underscores")
			return
		}
		f.mu.Lock()
		for _, g := range f.data.Groups {
			if g.Name == name {
				f.mu.Unlock()
				writeAdminError(w, http.StatusConflict, "group-exists", "group already exists")
				return
			}
		}
		f.data.Groups = append(f.data.Groups, GroupEntry{Name: name, CreatedAt: f.now().UnixMilli()})
		saveErr := f.saveLocked()
		f.mu.Unlock()
		if saveErr != nil {
			writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
			return
		}
		f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "group.create", Object: name})
		writeAdminJSON(w, http.StatusOK, map[string]any{"group": map[string]any{"name": name}})
	default:
		writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "use GET or POST")
	}
}

// ---- packages (§3) ----

func (f *FleetState) handlePackageList(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	items := []map[string]any{}
	ids := make([]string, 0, len(f.data.Packages))
	for id := range f.data.Packages {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	for _, id := range ids {
		p := f.data.Packages[id]
		items = append(items, packageView(p))
	}
	f.mu.Unlock()
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
}

// handlePackageUpload implements POST /api/admin/packages (multipart: file, kind,
// signature, keyId). The file streams straight to disk with a server-side SHA-256
// and size, capped at 600 MiB.
func (f *FleetState) handlePackageUpload(w http.ResponseWriter, r *http.Request, user string) {
	setDeadline(w, 10*time.Minute)
	reader, err := r.MultipartReader()
	if err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "multipart/form-data body required")
		return
	}
	fields := map[string]string{}
	var tmpPath string
	var pkgID string
	defer func() {
		if tmpPath != "" {
			_ = os.Remove(tmpPath)
		}
	}()
	var size int64
	var shaHex string
	var kind, filename string
	for {
		part, err := reader.NextPart()
		if err == io.EOF {
			break
		}
		if err != nil {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "malformed multipart body")
			return
		}
		formName := part.FormName()
		if formName != "file" {
			value, _ := io.ReadAll(io.LimitReader(part, 16<<10))
			fields[formName] = strings.TrimSpace(string(value))
			_ = part.Close()
			continue
		}
		// The file part: stream to a temp file, hashing as we go.
		kind = fields["kind"]
		if !packageKinds[kind] {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "the kind field (plugin|app) must precede the file part")
			return
		}
		filename = filepath.Base(part.FileName())
		pkgID = "pkg_" + randomHex(6)
		tmpPath = f.packagePath(pkgID) + ".uploading"
		if err := os.MkdirAll(filepath.Join(f.dataDir, "packages"), 0o700); err != nil {
			writeAdminError(w, http.StatusInternalServerError, "internal", "packages dir unavailable")
			return
		}
		tmp, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
		if err != nil {
			writeAdminError(w, http.StatusInternalServerError, "internal", "cannot stage upload")
			return
		}
		hasher := sha256.New()
		size, err = io.Copy(io.MultiWriter(tmp, hasher), io.LimitReader(part, f.pkgCap()+1))
		closeErr := tmp.Close()
		if err != nil || closeErr != nil {
			_ = os.Remove(tmpPath)
			tmpPath = ""
			writeAdminError(w, http.StatusBadRequest, "bad-request", "upload failed")
			return
		}
		if size > f.pkgCap() {
			_ = os.Remove(tmpPath)
			tmpPath = ""
			writeAdminError(w, http.StatusRequestEntityTooLarge, "too-large", "package exceeds the 600 MiB cap")
			return
		}
		shaHex = hex.EncodeToString(hasher.Sum(nil))
		_ = part.Close()
	}
	if tmpPath == "" || kind == "" {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "missing file or kind field")
		return
	}

	// §5.2 metadata comes first (a property of the file itself), then the §5.1
	// publisher verification over the exact uploaded bytes, then the namespace
	// rule. A package that fails any step never enters the library.
	name, version, pluginID, platform, arch, metaProblem := packageMetadata(kind, tmpPath, filename)
	if metaProblem != "" {
		writeAdminError(w, http.StatusBadRequest, "invalid-package", metaProblem)
		return
	}
	f.mu.Lock()
	anchorCount := len(f.publishers)
	publisher := f.publisherByKeyID(fields["keyId"])
	f.mu.Unlock()
	if anchorCount == 0 {
		writeAdminError(w, http.StatusBadRequest, "no-publishers-configured",
			"no publisher keys are configured: put PEM public keys under <data-dir>/publishers/*.pem and restart the server")
		return
	}
	if fields["signature"] == "" || fields["keyId"] == "" {
		writeAdminError(w, http.StatusBadRequest, "signature-required", "the signature and keyId fields are required")
		return
	}
	if publisher == nil {
		writeAdminError(w, http.StatusBadRequest, "unknown-publisher", "keyId is not in the server's publisher trust anchors")
		return
	}
	// §5.1: the signature covers the exact uploaded bytes. The file is already on
	// disk (capped at 600 MiB); re-read it for verification and drop it again.
	content, err := os.ReadFile(tmpPath)
	if err != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "cannot re-read the staged upload")
		return
	}
	if !verifyPublisherSignature(publisher.Public, content, fields["signature"]) {
		writeAdminError(w, http.StatusBadRequest, "signature-invalid", "the Ed25519 signature does not verify over the uploaded bytes")
		return
	}
	if !namespaceAllowed(publisher.Namespaces, kind, pluginID) {
		writeAdminError(w, http.StatusBadRequest, "namespace-mismatch",
			`the signing key's namespaces do not cover this package (plugin ids must start with a key namespace; app packages need the "app" namespace)`)
		return
	}

	pkg := &Package{
		ID: pkgID, Kind: kind, Name: name, Version: version,
		Sha256:    shaHex,
		Signature: fields["signature"], KeyID: publisher.KeyID,
		Verified: true, Namespaces: publisher.Namespaces,
		PluginID: pluginID, Platform: platform, Arch: arch,
		Size: size, Filename: filename,
		UploadedBy: user, UploadedAt: f.now().UnixMilli(),
		State: packageStatePublished,
	}
	if err := os.Rename(tmpPath, f.packagePath(pkgID)); err != nil {
		_ = os.Remove(tmpPath)
		tmpPath = ""
		writeAdminError(w, http.StatusInternalServerError, "internal", "cannot store package")
		return
	}
	tmpPath = "" // consumed by the rename

	f.mu.Lock()
	f.data.Packages[pkg.ID] = pkg
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		f.mu.Lock()
		delete(f.data.Packages, pkg.ID)
		f.mu.Unlock()
		_ = os.Remove(f.packagePath(pkg.ID))
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "package.upload", Object: pkg.ID,
		Params: map[string]any{"kind": pkg.Kind, "name": pkg.Name, "version": pkg.Version,
			"size": pkg.Size, "sha256": pkg.Sha256, "keyId": pkg.KeyID, "verified": pkg.Verified, "filename": pkg.Filename}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"package": packageView(pkg)})
}

// pkgCap is the package size cap (a field so tests can shrink it).
func (f *FleetState) pkgCap() int64 {
	if f.packageCapBytes > 0 {
		return f.packageCapBytes
	}
	return maxPackageBytes
}

// packageMetadata derives the stored metadata from the package itself (§5.2):
// plugin .fyp → id/name/version from manifest.json; app → version/platform/arch
// from the pinned filename patterns. The returned problem string is non-empty
// when the upload is not a valid instance of its kind.
func packageMetadata(kind, path, filename string) (name, version, pluginID, platform, arch, problem string) {
	base := strings.TrimSuffix(filename, filepath.Ext(filename))
	if kind == "app" {
		v, p, a, ok := appPackageMeta(filename)
		if !ok {
			return base, "", "", "", "",
				"unrecognised app package filename: use iFlow-<version>-win-<arch>-portable.zip or iFlow-UOS-<version>-linux-<arch>-portable.zip"
		}
		return base, v, "", p, a, ""
	}
	manifest, err := readFypManifest(path)
	if err != nil {
		return base, "", "", "", "", "not a valid .fyp: " + err.Error()
	}
	if manifest.ID == "" || manifest.Version == "" {
		return base, "", "", "", "", "not a valid .fyp: manifest.json must set id and version"
	}
	if manifest.Name != "" {
		base = manifest.Name
	}
	return base, manifest.Version, manifest.ID, "", "", ""
}

// readFypManifest reads manifest.json out of a .fyp (zip) package.
func readFypManifest(path string) (manifest struct {
	ID      string `json:"id"`
	Name    string `json:"name"`
	Version string `json:"version"`
}, err error) {
	zipFile, err := zip.OpenReader(path)
	if err != nil {
		return manifest, errors.New("the file is not a readable .fyp (zip) archive")
	}
	defer zipFile.Close()
	for _, entry := range zipFile.File {
		if entry.Name != "manifest.json" {
			continue
		}
		rc, err := entry.Open()
		if err != nil {
			break
		}
		raw, err := io.ReadAll(io.LimitReader(rc, 256<<10))
		_ = rc.Close()
		if err != nil {
			break
		}
		if json.Unmarshal(raw, &manifest) != nil {
			break
		}
		return manifest, nil
	}
	return manifest, errors.New("manifest.json is missing or unreadable")
}

func packageView(p *Package) map[string]any {
	return map[string]any{
		"id": p.ID, "kind": p.Kind, "name": p.Name, "version": p.Version,
		"sha256": p.Sha256, "signature": p.Signature, "keyId": p.KeyID,
		"verified": p.Verified, "namespaces": p.Namespaces,
		"pluginId": p.PluginID, "platform": p.Platform, "arch": p.Arch,
		"size": p.Size, "filename": p.Filename, "uploadedBy": p.UploadedBy,
		"uploadedAt": p.UploadedAt, "state": p.State,
	}
}

// handlePublishersList serves GET /api/admin/publishers: the §5.1 trust anchors
// the console uses to warn when uploads are impossible and to populate the
// upload drawer's key selector. Read-only, so no audit entry.
func (f *FleetState) handlePublishersList(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	items := make([]map[string]any, 0, len(f.publishers))
	for _, key := range f.publishers {
		namespaces := key.Namespaces
		if namespaces == nil {
			namespaces = []string{}
		}
		items = append(items, map[string]any{
			"keyId":       key.KeyID,
			"namespaces":  namespaces,
			"fingerprint": key.Fingerprint,
		})
	}
	f.mu.Unlock()
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
}

// handlePackagePatch implements PATCH /api/admin/packages/{id} {state} — the
// publish/revoked lifecycle switch.
func (f *FleetState) handlePackagePatch(w http.ResponseWriter, r *http.Request, id, user string) {
	var req struct {
		State string `json:"state"`
	}
	if err := decodeJSONBody(w, r, &req, 4<<10); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	if req.State != packageStatePublished && req.State != packageStateRevoked {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "state must be published or revoked")
		return
	}
	f.mu.Lock()
	pkg := f.data.Packages[id]
	if pkg == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown package")
		return
	}
	pkg.State = req.State
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "package.update", Object: id,
		Params: map[string]any{"state": req.State}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"package": packageView(pkg)})
}

// ---- rollouts (§3) ----

func (f *FleetState) handleRolloutList(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	ids := make([]string, 0, len(f.data.Rollouts))
	for id := range f.data.Rollouts {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	items := []map[string]any{}
	for _, id := range ids {
		items = append(items, f.renderRolloutLocked(f.data.Rollouts[id], f.now().UnixMilli()))
	}
	f.mu.Unlock()
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
}

func (f *FleetState) handleRolloutGet(w http.ResponseWriter, r *http.Request, id string) {
	f.mu.Lock()
	ro := f.data.Rollouts[id]
	if ro == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown rollout")
		return
	}
	rendered := f.renderRolloutLocked(ro, f.now().UnixMilli())
	f.mu.Unlock()
	writeAdminJSON(w, http.StatusOK, map[string]any{"rollout": rendered})
}

// rolloutDeviceState maps a device's rollout command state to the §5.6
// per-terminal vocabulary: pending | applying | installed | failed | manual |
// expired ("downloading" stays reserved; not-eligible targets are never queued
// and render from Rollout.Skipped instead). For update.apply an ok ack means the
// shell accepted the job → "applying"; the target turns "installed" once a
// later check-in reports appVersion >= package version. Ack errors
// manual-required / unsupported-by-shell map to "manual".
func rolloutDeviceState(c *Command, kind, pkgVersion string, t *Terminal) (string, string) {
	if c == nil {
		return "pending", ""
	}
	detail := ""
	switch c.State {
	case commandStateExecuted:
		if c.Type == "update.apply" && kind == "app" {
			if t != nil && pkgVersion != "" && t.AppVersion != "" && versionNotNewer(t.AppVersion, pkgVersion) {
				return "installed", detail // a later check-in confirmed the new appVersion (§5.6)
			}
			return "applying", detail
		}
		return "installed", detail
	case commandStateExpired:
		return "expired", detail
	case commandStateFailed:
		if c.Ack != nil && c.Ack.Error != nil {
			detail = *c.Ack.Error
			if detail == "manual-required" || detail == "unsupported-by-shell" {
				return "manual", detail
			}
		}
		return "failed", detail
	default: // queued | delivered
		return "pending", detail
	}
}

// renderRolloutLocked builds the pinned rollout detail: batches[].terminals[]
// derived from each device's install command (§5.4 acks) with the §5.6 states,
// the never-queued not-eligible targets under the last batch, and a progress
// summary with disjoint counters.
func (f *FleetState) renderRolloutLocked(ro *Rollout, nowMillis int64) map[string]any {
	// Package display metadata; for app rollouts the stored package version is
	// what "installed" is measured against (§5.6).
	packageName, packageVersion, pkgKind := ro.PackageID, ro.Version, ro.Kind
	if pkg := f.data.Packages[ro.PackageID]; pkg != nil {
		if pkg.Name != "" {
			packageName = pkg.Name
		}
		if packageVersion == "" {
			packageVersion = pkg.Version
		}
		if pkgKind == "" {
			pkgKind = pkg.Kind
		}
	}

	// Per-device command lookup in DeviceIDs order.
	type deviceResult struct {
		deviceID  string
		commandID string
		cmd       *Command
	}
	results := make([]deviceResult, len(ro.DeviceIDs))
	for i, deviceID := range ro.DeviceIDs {
		results[i] = deviceResult{deviceID: deviceID}
		if t := f.data.Terminals[deviceID]; t != nil {
			for _, c := range t.Commands {
				if c.RolloutID == ro.ID {
					results[i].commandID = c.ID
					results[i].cmd = c
					break
				}
			}
		}
	}

	// Group devices under their delivery wave (the flush remainder folds into the
	// last configured batch).
	batchViews := []map[string]any{}
	for b := 0; b < len(ro.Batches); b++ {
		state := "pending"
		if b < ro.NextBatch {
			state = "delivered" // every terminal in this wave has been handed its command
		}
		batchViews = append(batchViews, map[string]any{
			"index":          b,
			"count":          ro.Batches[b].Count,
			"observeSeconds": ro.Batches[b].ObserveSeconds,
			"state":          state,
			"terminals":      []map[string]any{},
		})
	}
	var installed, applying, failed, manual, expired, notEligible, pendingCount int
	for i, res := range results {
		wave := len(ro.Batches) - 1
		if i < len(ro.Waves) {
			wave = ro.Waves[i]
		}
		if wave < 0 || wave >= len(batchViews) {
			wave = len(ro.Batches) - 1
		}
		state, detail := "pending", ""
		if ro.State != rolloutStateCancelled {
			state, detail = rolloutDeviceState(res.cmd, pkgKind, packageVersion, f.data.Terminals[res.deviceID])
		}
		switch state {
		case "installed":
			installed++
		case "applying":
			applying++
		case "failed":
			failed++
		case "manual":
			manual++
		case "expired":
			expired++
		default:
			pendingCount++
		}
		entry := map[string]any{"deviceId": res.deviceID, "commandId": nil, "state": state, "detail": detail}
		if res.commandID != "" {
			entry["commandId"] = res.commandID
		}
		if res.cmd != nil && res.cmd.Ack != nil {
			ack := map[string]any{"ok": res.cmd.Ack.OK, "finishedAt": res.cmd.Ack.FinishedAt}
			if res.cmd.Ack.Result != nil {
				ack["result"] = res.cmd.Ack.Result
			}
			if res.cmd.Ack.Error != nil {
				ack["error"] = *res.cmd.Ack.Error
			}
			entry["ack"] = ack
		}
		terminals := batchViews[wave]["terminals"].([]map[string]any)
		batchViews[wave]["terminals"] = append(terminals, entry)
	}

	// §5.3/§5.6: ineligible targets are recorded, never queued — they surface
	// under the last batch with state not-eligible.
	if len(ro.Skipped) > 0 {
		wave := len(batchViews) - 1
		terminals := batchViews[wave]["terminals"].([]map[string]any)
		for _, s := range ro.Skipped {
			entry := map[string]any{
				"deviceId": s.DeviceID, "commandId": nil,
				"state": "not-eligible", "detail": s.Reason, "reasonText": s.Detail,
			}
			if t := f.data.Terminals[s.DeviceID]; t != nil && t.Name != "" {
				entry["name"] = t.Name
			}
			terminals = append(terminals, entry)
			notEligible++
		}
		batchViews[wave]["terminals"] = terminals
	}

	total := len(ro.DeviceIDs) + len(ro.Skipped)
	return map[string]any{
		"id": ro.ID, "packageId": ro.PackageID, "targets": ro.Targets,
		"kind": pkgKind, "allowMissing": ro.AllowMissing,
		"deviceIds": ro.DeviceIDs,
		"window":    map[string]any{"startAt": ro.WindowStart, "endAt": ro.WindowEnd},
		"batches":   batchViews,
		"delivered": ro.Delivered, "total": total,
		"progress": map[string]any{
			"installed": installed, "applying": applying, "failed": failed,
			"manual": manual, "expired": expired, "notEligible": notEligible,
			"pending": pendingCount, "total": total,
		},
		"packageName": packageName, "packageVersion": packageVersion,
		"state": ro.State, "createdBy": ro.CreatedBy, "createdAt": ro.CreatedAt,
	}
}

// rolloutRequest is the shared POST /api/admin/rollouts body (also reused by the
// preview endpoint, which ignores window/batches).
type rolloutRequest struct {
	PackageID string `json:"packageId"`
	Targets   struct {
		DeviceIDs []string `json:"deviceIds"`
		Groups    []string `json:"groups"`
		Versions  []string `json:"versions"`
	} `json:"targets"`
	Window struct {
		StartAt int64 `json:"startAt"`
		EndAt   int64 `json:"endAt"`
	} `json:"window"`
	Batches []struct {
		Count          int   `json:"count"`
		ObserveSeconds int64 `json:"observeSeconds"`
	} `json:"batches"`
	AllowMissing bool `json:"allowMissing"` // §5.3: plugin rollouts may include terminals without the plugin
}

// resolveRolloutPackage validates the request shell and returns the published
// package plus the resolved target ids (caller holds f.mu).
func (f *FleetState) resolveRolloutRequest(req *rolloutRequest) (*Package, []string, int, []string) {
	if len(req.Targets.DeviceIDs)+len(req.Targets.Groups)+len(req.Targets.Versions) == 0 {
		return nil, nil, http.StatusBadRequest, []string{"bad-request", "targets must list deviceIds, groups or versions"}
	}
	pkg := f.data.Packages[req.PackageID]
	if pkg == nil || pkg.State != packageStatePublished {
		return nil, nil, http.StatusBadRequest, []string{"bad-request", "unknown or revoked packageId"}
	}
	if !packageKinds[pkg.Kind] {
		return nil, nil, http.StatusBadRequest, []string{"bad-request", "package kind must be plugin or app"}
	}
	if pkg.Version == "" {
		return nil, nil, http.StatusBadRequest, []string{"bad-request", "package carries no version; version monotonicity cannot be checked"}
	}
	resolved, errRes := f.resolveTargetsLocked(req.Targets.DeviceIDs, req.Targets.Groups, req.Targets.Versions)
	if errRes != "" {
		return nil, nil, http.StatusBadRequest, []string{"bad-request", errRes}
	}
	if len(resolved) == 0 {
		return nil, nil, http.StatusBadRequest, []string{"bad-request", "targets resolved to zero terminals"}
	}
	return pkg, resolved, 0, nil
}

// handleRolloutPreview implements POST /api/admin/rollouts/preview: the §5.3
// eligibility computation of rollout creation without creating anything — the
// console wizard shows it before the operator confirms.
func (f *FleetState) handleRolloutPreview(w http.ResponseWriter, r *http.Request, user string) {
	var req rolloutRequest
	if err := decodeJSONBody(w, r, &req, 1<<20); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	f.mu.Lock()
	defer f.mu.Unlock()
	pkg, resolved, status, errMsg := f.resolveRolloutRequest(&req)
	if status != 0 {
		writeAdminError(w, status, errMsg[0], errMsg[1])
		return
	}
	items := []map[string]any{}
	eligible := 0
	for _, id := range resolved {
		t := f.data.Terminals[id]
		reason, detail := reasonNoCheckin, "terminal has never checked in"
		if t != nil {
			reason, detail = rolloutEligibility(t, pkg, req.AllowMissing)
		}
		if reason == "" {
			eligible++
		}
		entry := map[string]any{
			"deviceId": id, "name": nil, "group": nil, "installType": nil,
			"os": nil, "arch": nil, "currentVersion": nil,
			"eligible": reason == "", "reason": reason, "reasonText": detail,
		}
		if t != nil {
			entry["name"], entry["group"] = t.Name, t.Group
			entry["installType"], entry["os"], entry["arch"] = t.InstallType, t.OS, t.Arch
			if pkg.Kind == "app" {
				entry["currentVersion"] = t.AppVersion
			} else if v, found := installedPluginVersion(t, pkg.PluginID); found {
				entry["currentVersion"] = v
			}
		}
		items = append(items, entry)
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{
		"package": map[string]any{
			"id": pkg.ID, "kind": pkg.Kind, "name": pkg.Name, "version": pkg.Version,
			"pluginId": pkg.PluginID, "platform": pkg.Platform, "arch": pkg.Arch,
		},
		"allowMissing": req.AllowMissing,
		"items":        items,
		"eligible":     eligible,
		"notEligible":  len(items) - eligible,
		"total":        len(items),
	})
}

// handleRolloutCreate implements POST /api/admin/rollouts: targets are expanded
// to a concrete device-id list at creation time, then filtered through the §5.3
// eligibility rules — ineligible targets are recorded not-eligible, never queued.
func (f *FleetState) handleRolloutCreate(w http.ResponseWriter, r *http.Request, user string) {
	var req rolloutRequest
	if err := decodeJSONBody(w, r, &req, 1<<20); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	if len(req.Batches) == 0 || len(req.Batches) > 100 {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "batches must list 1-100 waves")
		return
	}
	for _, b := range req.Batches {
		if b.Count < 1 || b.Count > 10000 {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "batch count must be 1..10000")
			return
		}
		if b.ObserveSeconds < 0 {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "observeSeconds must be >= 0")
			return
		}
	}
	if req.Window.EndAt != 0 && req.Window.EndAt <= req.Window.StartAt {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "window.endAt must be after window.startAt")
		return
	}

	f.mu.Lock()
	pkg, resolved, status, errMsg := f.resolveRolloutRequest(&req)
	if status != 0 {
		f.mu.Unlock()
		writeAdminError(w, status, errMsg[0], errMsg[1])
		return
	}
	// §5.3: split the resolved targets by eligibility at creation time.
	eligible := make([]string, 0, len(resolved))
	skips := []RolloutSkip{}
	for _, id := range resolved {
		t := f.data.Terminals[id]
		reason, detail := reasonNoCheckin, "terminal has never checked in"
		if t != nil {
			reason, detail = rolloutEligibility(t, pkg, req.AllowMissing)
		}
		if reason == "" {
			eligible = append(eligible, id)
		} else {
			skips = append(skips, RolloutSkip{DeviceID: id, Reason: reason, Detail: detail})
		}
	}
	if len(eligible) == 0 {
		f.mu.Unlock()
		writeAdminError(w, http.StatusBadRequest, "no-eligible-targets",
			"no resolved target satisfies the eligibility rules (§5.3); check the preview for per-terminal reasons")
		return
	}
	now := f.now()
	batches := make([]RolloutBatch, len(req.Batches))
	for i, b := range req.Batches {
		batches[i] = RolloutBatch{Count: b.Count, ObserveSeconds: b.ObserveSeconds}
	}
	targetsRaw, _ := json.Marshal(req.Targets)
	ro := &Rollout{
		ID: "r_" + randomHex(6), PackageID: pkg.ID,
		Kind: pkg.Kind, PluginID: pkg.PluginID, Version: pkg.Version,
		Platform: pkg.Platform, Arch: pkg.Arch,
		PkgSha256: pkg.Sha256, Signature: pkg.Signature, KeyID: pkg.KeyID,
		AllowMissing: req.AllowMissing,
		Targets:      targetsRaw, DeviceIDs: eligible, Skipped: skips,
		WindowStart: req.Window.StartAt, WindowEnd: req.Window.EndAt,
		Batches: batches, CreatedBy: user, CreatedAt: now.UnixMilli(),
		State: rolloutStatePending,
	}
	f.data.Rollouts[ro.ID] = ro
	f.advanceRolloutsLocked(now.UnixMilli())
	saveErr := f.saveLocked()
	rendered := f.renderRolloutLocked(ro, now.UnixMilli())
	f.mu.Unlock()
	if saveErr != nil {
		f.mu.Lock()
		delete(f.data.Rollouts, ro.ID)
		f.mu.Unlock()
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "rollout.create", Object: ro.ID,
		Params: map[string]any{"packageId": ro.PackageID, "targets": json.RawMessage(targetsRaw),
			"batches": batches, "allowMissing": req.AllowMissing,
			"eligible": len(eligible), "skipped": len(skips),
			"window": map[string]any{"startAt": ro.WindowStart, "endAt": ro.WindowEnd}}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"rollout": rendered})
}

// resolveTargetsLocked expands targets (deviceIds ∪ groups ∪ versions) into an
// ordered, de-duplicated device id list. Unknown explicit ids/groups are errors.
func (f *FleetState) resolveTargetsLocked(deviceIDs, groups, versions []string) ([]string, string) {
	seen := map[string]bool{}
	var out []string
	add := func(id string) {
		if !seen[id] {
			seen[id] = true
			out = append(out, id)
		}
	}
	for _, id := range deviceIDs {
		if !fleetIDPattern.MatchString(id) {
			return nil, "invalid deviceId in targets.deviceIds"
		}
		if f.data.Terminals[id] == nil {
			return nil, "unknown deviceId in targets.deviceIds: " + id
		}
		add(id)
	}
	for _, group := range groups {
		known := false
		for _, g := range f.data.Groups {
			if g.Name == group {
				known = true
				break
			}
		}
		if !known {
			return nil, "unknown group in targets.groups: " + group
		}
		for _, t := range f.data.Terminals {
			if t.Group == group {
				add(t.DeviceID)
			}
		}
	}
	for _, version := range versions {
		for _, t := range f.data.Terminals {
			if t.AppVersion == version {
				add(t.DeviceID)
			}
		}
	}
	return out, ""
}

// handleRolloutCancel implements DELETE /api/admin/rollouts/{id}: stops further
// batch delivery and cancels still-queued commands.
func (f *FleetState) handleRolloutCancel(w http.ResponseWriter, r *http.Request, id, user string) {
	f.mu.Lock()
	ro := f.data.Rollouts[id]
	if ro == nil {
		f.mu.Unlock()
		writeAdminError(w, http.StatusNotFound, "not-found", "unknown rollout")
		return
	}
	if ro.State == rolloutStateCompleted || ro.State == rolloutStateCancelled {
		f.mu.Unlock()
		writeAdminError(w, http.StatusConflict, "already-finished", "rollout is already "+ro.State)
		return
	}
	ro.State = rolloutStateCancelled
	nowMillis := f.now().UnixMilli()
	for _, t := range f.data.Terminals {
		for _, c := range t.Commands {
			if c.RolloutID == id && (c.State == commandStateQueued || c.State == commandStateDelivered) {
				// The pinned command vocabulary has no "cancelled" state: a cancelled
				// command lands as failed with an explanatory ack error.
				c.State = commandStateFailed
				errText := "cancelled"
				c.Ack = &CommandAck{OK: false, Error: &errText, FinishedAt: nowMillis}
			}
		}
	}
	saveErr := f.saveLocked()
	f.mu.Unlock()
	if saveErr != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "rollout.cancel", Object: id})
	writeAdminJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- grants / bans visibility (§3) ----

// handleGrantsList serves the §3-pinned grant rows:
// {clientId, machineCode, name, expiry, lastIssuedAt, lastIp} — mapped from the
// ledger's clientSummary (whose machine/client/lastGrant JSON names belong to the
// `grants` CLI, which keeps its own shape).
func (f *FleetState) handleGrantsList(w http.ResponseWriter, r *http.Request) {
	if f.ledgerPath == "" {
		writeAdminJSON(w, http.StatusOK, map[string]any{"items": []map[string]any{}})
		return
	}
	records, err := readLedger(f.ledgerPath, os.Stderr)
	if err != nil {
		writeAdminJSON(w, http.StatusOK, map[string]any{"items": []map[string]any{}})
		return
	}
	items := []map[string]any{}
	for _, s := range summarize(records, f.now()) {
		lastIssuedAt := int64(0)
		if t, perr := time.Parse(time.RFC3339, s.LastGrant); perr == nil {
			lastIssuedAt = t.UnixMilli()
		}
		items = append(items, map[string]any{
			"clientId":     s.Client,
			"machineCode":  s.Machine,
			"name":         "", // the ledger carries no display name
			"expiry":       s.Expiry,
			"lastIssuedAt": lastIssuedAt,
			"lastIp":       s.IP,
		})
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
}

// handleBansList serves the §3-pinned ban rows:
// {id, machineCode, clientId, ip, reason, createdAt, createdBy}. The storage format
// (bans.jsonl, shared with the CLI and the grant endpoint) keeps one opaque `code`
// per entry — it is surfaced as `id`, classified into the machineCode/clientId/ip
// fields, with `note` mapped to `reason`.
func (f *FleetState) handleBansList(w http.ResponseWriter, r *http.Request) {
	entries, err := readBansFileForAdmin(f.bansPath)
	if err != nil {
		writeAdminJSON(w, http.StatusOK, map[string]any{"items": []map[string]any{}})
		return
	}
	items := []map[string]any{}
	for _, entry := range entries {
		items = append(items, banViewOf(entry))
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
}

// banViewOf renders one stored ban entry in the §3 admin shape. `id` equals the
// stored code so DELETE /api/admin/bans/{id} round-trips.
func banViewOf(entry banEntry) map[string]any {
	code := entry.Code
	createdAt := entry.Time.UnixMilli()
	kind := func(pattern *regexp.Regexp) string {
		if pattern.MatchString(code) {
			return code
		}
		return ""
	}
	return map[string]any{
		"id":          code,
		"machineCode": kind(machineCodePattern),
		"clientId":    kind(clientIdPattern),
		"ip":          kind(ipPattern),
		"reason":      entry.Note,
		"createdAt":   createdAt,
		"createdBy":   createdBy(entry),
	}
}

// createdBy names who created a ban: the console admin username when known;
// entries created by the `ban` CLI predate the field and fall back to "operator".
func createdBy(entry banEntry) string {
	if strings.TrimSpace(entry.Author) != "" {
		return entry.Author
	}
	return "operator"
}

func readBansFileForAdmin(path string) ([]banEntry, error) {
	if path == "" {
		return nil, nil
	}
	return readBans(path, io.Discard)
}

// handleBanCreate implements POST /api/admin/bans with the §3 body
// {machineCode?, clientId?, ip?, reason?}: the first present identity becomes the
// stored ban code (the grant endpoint matches all three).
func (f *FleetState) handleBanCreate(w http.ResponseWriter, r *http.Request, user string) {
	var req struct {
		MachineCode string `json:"machineCode"`
		ClientID    string `json:"clientId"`
		IP          string `json:"ip"`
		Reason      string `json:"reason"`
	}
	if err := decodeJSONBody(w, r, &req, 16<<10); err != nil {
		writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
		return
	}
	code := strings.TrimSpace(req.MachineCode)
	if code == "" {
		code = strings.TrimSpace(req.ClientID)
	}
	if code == "" {
		code = strings.TrimSpace(req.IP)
	}
	if !banCodePattern.MatchString(code) {
		writeAdminError(w, http.StatusBadRequest, "bad-request", "one of machineCode, clientId or ip is required (3-128 chars of [A-Za-z0-9._:-])")
		return
	}
	if f.bansPath == "" {
		writeAdminError(w, http.StatusConflict, "bans-disabled", "ban list is disabled on this server")
		return
	}
	entry := banEntry{Code: code, Time: f.now().UTC(), Note: strings.TrimSpace(req.Reason), Author: user}
	if err := appendBan(f.bansPath, entry); err != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "cannot write ban list")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "ban.create", Object: code,
		Params: map[string]any{"reason": entry.Note}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"ban": banViewOf(entry)})
}

func (f *FleetState) handleBanDelete(w http.ResponseWriter, r *http.Request, code, user string) {
	if f.bansPath == "" {
		writeAdminError(w, http.StatusConflict, "bans-disabled", "ban list is disabled on this server")
		return
	}
	entries, err := readBans(f.bansPath, io.Discard)
	if err != nil {
		writeAdminError(w, http.StatusNotFound, "not-found", "ban list unreadable")
		return
	}
	var kept []banEntry
	removed := 0
	for _, entry := range entries {
		if strings.EqualFold(entry.Code, code) {
			removed++
			continue
		}
		kept = append(kept, entry)
	}
	if removed == 0 {
		writeAdminError(w, http.StatusNotFound, "not-found", "identity is not banned")
		return
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, entry := range kept {
		_ = enc.Encode(entry)
	}
	if err := os.WriteFile(f.bansPath, buf.Bytes(), 0o600); err != nil {
		writeAdminError(w, http.StatusInternalServerError, "internal", "cannot rewrite ban list")
		return
	}
	f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "ban.delete", Object: code,
		Params: map[string]any{"removed": removed}})
	writeAdminJSON(w, http.StatusOK, map[string]any{"ok": true})
}

// ---- audit query (§3) ----

func (f *FleetState) handleAuditList(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query()
	actor, action := q.Get("actor"), q.Get("action")
	page := parsePositiveInt(q.Get("page"), 1, 1_000_000)
	pageSize := parsePositiveInt(q.Get("pageSize"), defaultPageSize, maxPageSize)
	all := f.audit.all()
	var filtered []map[string]any
	for _, entry := range all {
		if actor != "" && entryString(entry, "actor") != actor {
			continue
		}
		if action != "" && entryString(entry, "action") != action {
			continue
		}
		filtered = append(filtered, entry)
	}
	total := len(filtered)
	start := (page - 1) * pageSize
	if start > total {
		start = total
	}
	end := start + pageSize
	if end > total {
		end = total
	}
	if filtered == nil {
		filtered = []map[string]any{}
	}
	writeAdminJSON(w, http.StatusOK, map[string]any{"items": filtered[start:end], "total": total, "page": page, "pageSize": pageSize})
}

func entryString(entry map[string]any, key string) string {
	v, _ := entry[key].(string)
	return v
}

// ---- admin management (§3, owner only) ----

func (f *FleetState) handleAdmins(w http.ResponseWriter, r *http.Request, segs []string, user string) {
	switch {
	case len(segs) == 1 && r.Method == http.MethodGet:
		f.mu.Lock()
		items := []map[string]any{}
		names := make([]string, 0, len(f.data.Admins))
		for name := range f.data.Admins {
			names = append(names, name)
		}
		sort.Strings(names)
		for _, name := range names {
			a := f.data.Admins[name]
			items = append(items, map[string]any{
				"username": a.Username, "role": a.Role, "createdAt": a.CreatedAt,
			})
		}
		f.mu.Unlock()
		writeAdminJSON(w, http.StatusOK, map[string]any{"items": items})
	case len(segs) == 1 && r.Method == http.MethodPost:
		var req struct {
			Username string `json:"username"`
			Password string `json:"password"`
			Role     string `json:"role"`
		}
		if err := decodeJSONBody(w, r, &req, 16<<10); err != nil {
			writeAdminError(w, http.StatusBadRequest, "bad-request", err.Error())
			return
		}
		req.Username = strings.TrimSpace(req.Username)
		if !fleetIDPattern.MatchString(req.Username) {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "invalid username (3-128 chars of [A-Za-z0-9._@:-])")
			return
		}
		if len(req.Password) < minPasswordLength || len(req.Password) > 128 {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "password must be at least 10 characters (max 128)")
			return
		}
		if !adminRoles[req.Role] {
			writeAdminError(w, http.StatusBadRequest, "bad-request", "role must be owner or operator")
			return
		}
		f.mu.Lock()
		if _, exists := f.data.Admins[req.Username]; exists {
			f.mu.Unlock()
			writeAdminError(w, http.StatusConflict, "admin-exists", "username already exists")
			return
		}
		if _, err := f.createAdminLocked(req.Username, req.Password, req.Role, true); err != nil {
			f.mu.Unlock()
			writeAdminError(w, http.StatusInternalServerError, "internal", "cannot create admin")
			return
		}
		f.mu.Unlock()
		f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "admin.create", Object: req.Username,
			Params: map[string]any{"role": req.Role}})
		writeAdminJSON(w, http.StatusOK, map[string]any{"admin": map[string]any{"username": req.Username, "role": req.Role}})
	case len(segs) == 2 && r.Method == http.MethodDelete:
		target := segs[1]
		if target == user {
			writeAdminError(w, http.StatusConflict, "self-delete", "cannot delete your own admin account")
			return
		}
		f.mu.Lock()
		existing, ok := f.data.Admins[target]
		if !ok {
			f.mu.Unlock()
			writeAdminError(w, http.StatusNotFound, "not-found", "unknown admin")
			return
		}
		if existing.Role == roleOwner {
			owners := 0
			for _, a := range f.data.Admins {
				if a.Role == roleOwner {
					owners++
				}
			}
			if owners <= 1 {
				f.mu.Unlock()
				writeAdminError(w, http.StatusConflict, "last-owner", "cannot delete the last owner")
				return
			}
		}
		// Drop the deleted admin's live sessions too.
		for sid, sess := range f.adminSessions {
			if sess.Username == existing.Username {
				delete(f.adminSessions, sid)
			}
		}
		username := existing.Username
		delete(f.data.Admins, username)
		saveErr := f.saveLocked()
		f.mu.Unlock()
		if saveErr != nil {
			writeAdminError(w, http.StatusInternalServerError, "internal", "persisting fleet.json failed")
			return
		}
		f.audit.append(auditEntry{Ts: f.now().UnixMilli(), Actor: user, Action: "admin.delete", Object: username})
		writeAdminJSON(w, http.StatusOK, map[string]any{"ok": true})
	default:
		writeAdminError(w, http.StatusMethodNotAllowed, "method-not-allowed", "unsupported method for admins")
	}
}
