// Publisher trust anchors (§5.1 of docs/fleet-protocol.md) and the server-side
// package verification helpers: Ed25519 signature checks over the exact uploaded
// bytes, namespace authorization, app-package filename parsing (§5.2) and the
// version-monotonicity comparison used by rollout eligibility (§5.3).
package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// publisherKey is one trusted publisher anchor loaded from
// <dataDir>/publishers/. The key id comes from the PEM filename
// (publishers/ops.pem → "ops"); the optional sidecar publishers/ops.json
// declares the namespaces the key may sign ({"namespaces":["fan.summer."]}).
// A key without namespaces may sign nothing — operators must declare coverage,
// there is no default-allow.
type publisherKey struct {
	KeyID       string
	Namespaces  []string
	Public      ed25519.PublicKey
	Fingerprint string // "sha256:<64 hex>" over the 32-byte Ed25519 public key
}

// loadPublishers (re)loads the trust anchors from <dataDir>/publishers. It is
// called once when the state opens (hot reload is deliberately not wired:
// rotating a key restarts the server, which also re-reads fleet.json). A
// missing directory is normal — a server with no anchors accepts no uploads
// (§5.1). Undecodable files are skipped with a loud warning so one bad PEM
// cannot keep the server from starting.
func (f *FleetState) loadPublishers() {
	dir := filepath.Join(f.dataDir, "publishers")
	entries, err := os.ReadDir(dir)
	if err != nil {
		f.publishers = nil
		return
	}
	var loaded []publisherKey
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.EqualFold(filepath.Ext(name), ".pem") {
			continue
		}
		keyID := strings.TrimSuffix(name, filepath.Ext(name))
		if keyID == "" {
			continue
		}
		raw, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			fmt.Fprintf(os.Stderr, "license-server: publishers: cannot read %s: %v\n", name, err)
			continue
		}
		block, _ := pem.Decode(raw)
		if block == nil {
			fmt.Fprintf(os.Stderr, "license-server: publishers: %s is not a PEM file — skipped\n", name)
			continue
		}
		parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
		if err != nil {
			fmt.Fprintf(os.Stderr, "license-server: publishers: %s holds no PKIX public key — skipped (%v)\n", name, err)
			continue
		}
		pub, ok := parsed.(ed25519.PublicKey)
		if !ok {
			fmt.Fprintf(os.Stderr, "license-server: publishers: %s is not an Ed25519 public key — skipped\n", name)
			continue
		}
		loaded = append(loaded, publisherKey{
			KeyID:       keyID,
			Namespaces:  loadPublisherNamespaces(dir, keyID),
			Public:      pub,
			Fingerprint: publisherFingerprint(pub),
		})
	}
	sort.Slice(loaded, func(i, j int) bool { return loaded[i].KeyID < loaded[j].KeyID })
	f.publishers = loaded
	if len(loaded) == 0 {
		fmt.Fprintf(os.Stderr, "license-server: publishers: no usable keys under %s — package uploads are refused until PEM keys are configured\n", dir)
	}
}

// loadPublisherNamespaces reads the optional <keyID>.json sidecar next to the
// PEM file. Only the namespaces list is used; unreadable shapes mean "none".
func loadPublisherNamespaces(dir, keyID string) []string {
	raw, err := os.ReadFile(filepath.Join(dir, keyID+".json"))
	if err != nil {
		return nil
	}
	var side struct {
		Namespaces []string `json:"namespaces"`
	}
	if json.Unmarshal(raw, &side) != nil {
		return nil
	}
	return side.Namespaces
}

// publisherFingerprint pins the anchor identity for GET /api/admin/publishers:
// SHA-256 over the raw 32-byte Ed25519 public key, never the key itself.
func publisherFingerprint(pub ed25519.PublicKey) string {
	sum := sha256.Sum256(pub)
	return "sha256:" + hex.EncodeToString(sum[:])
}

// publisherByKeyID looks up an anchor by its id (nil when unknown). Caller need
// not hold f.mu for the slice read only when already under it; keep calls under
// f.mu for a consistent view.
func (f *FleetState) publisherByKeyID(keyID string) *publisherKey {
	for i := range f.publishers {
		if f.publishers[i].KeyID == keyID {
			cp := f.publishers[i]
			return &cp
		}
	}
	return nil
}

// verifyPublisherSignature checks a base64 Ed25519 signature over the exact
// uploaded bytes (§5.1). Surrounding whitespace is tolerated: signatures travel
// through shells and editors that append newlines.
func verifyPublisherSignature(pub ed25519.PublicKey, data []byte, sigB64 string) bool {
	sig, err := decodeBase64Bytes(sigB64)
	if err != nil {
		return false
	}
	return ed25519.Verify(pub, data, sig)
}

// decodeBase64Bytes decodes std- or URL-alphabet base64, padded or not.
func decodeBase64Bytes(s string) ([]byte, error) {
	s = strings.TrimSpace(s)
	if s == "" {
		return nil, errors.New("empty base64 value")
	}
	for _, enc := range []*base64.Encoding{
		base64.StdEncoding, base64.RawStdEncoding, base64.URLEncoding, base64.RawURLEncoding,
	} {
		if out, err := enc.DecodeString(s); err == nil {
			return out, nil
		}
	}
	return nil, errors.New("not valid base64")
}

// namespaceAllowed enforces §5.1's namespace rule: a plugin package's id must
// start with one of the signing key's namespaces; app packages need a key whose
// namespaces include the special "app" entry.
func namespaceAllowed(namespaces []string, kind, pluginID string) bool {
	if kind == "app" {
		for _, ns := range namespaces {
			if ns == publisherAppNamespace {
				return true
			}
		}
		return false
	}
	for _, ns := range namespaces {
		if ns != "" && strings.HasPrefix(pluginID, ns) {
			return true
		}
	}
	return false
}

// publisherAppNamespace is the special namespace entry that authorizes app
// packages (§5.1).
const publisherAppNamespace = "app"

// App package filename patterns (§5.2): Windows portable and UOS/Linux portable.
var (
	appWinFilenamePattern   = regexp.MustCompile(`^iFlow-([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-.][A-Za-z0-9.\-]{1,32})?)-win-(x64|arm64)-portable\.zip$`)
	appLinuxFilenamePattern = regexp.MustCompile(`^iFlow-UOS-([0-9]+\.[0-9]+(?:\.[0-9]+)?(?:[-.][A-Za-z0-9.\-]{1,32})?)-linux-(x64|arm64)-portable\.zip$`)
)

// appPackageMeta derives version/platform/arch from an app package filename
// (§5.2). ok=false for anything else — app uploads with unrecognised names are
// rejected outright so metadata can never silently drift from the filename.
func appPackageMeta(filename string) (version, platform, arch string, ok bool) {
	if m := appWinFilenamePattern.FindStringSubmatch(filename); m != nil {
		return m[1], "windows", m[2], true
	}
	if m := appLinuxFilenamePattern.FindStringSubmatch(filename); m != nil {
		return m[1], "linux", m[2], true
	}
	return "", "", "", false
}

// compareVersions orders loose dotted versions with an optional prerelease
// suffix (1.2.3-beta.1): segment-wise numeric comparison, a missing segment
// counts as 0, and a prerelease sorts before its release. Non-numeric segments
// compare as 0 (the terminal's loose semver mirrors this).
func compareVersions(a, b string) int {
	acore, apre := splitVersionPre(a)
	bcore, bpre := splitVersionPre(b)
	if c := compareVersionCore(acore, bcore); c != 0 {
		return c
	}
	return compareVersionPre(apre, bpre)
}

func splitVersionPre(v string) (string, string) {
	if i := strings.IndexAny(v, "-+"); i >= 0 {
		return v[:i], v[i+1:]
	}
	return v, ""
}

func compareVersionCore(a, b string) int {
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(as) || i < len(bs); i++ {
		av, bv := versionSegNum(as, i), versionSegNum(bs, i)
		if av != bv {
			if av < bv {
				return -1
			}
			return 1
		}
	}
	return 0
}

func versionSegNum(segs []string, i int) int {
	if i >= len(segs) {
		return 0
	}
	n, err := strconv.Atoi(strings.TrimSpace(segs[i]))
	if err != nil || n < 0 {
		return 0
	}
	return n
}

func compareVersionPre(a, b string) int {
	switch {
	case a == b:
		return 0
	case a == "":
		return 1 // release beats prerelease
	case b == "":
		return -1
	}
	as, bs := strings.Split(a, "."), strings.Split(b, ".")
	for i := 0; i < len(as) || i < len(bs); i++ {
		aseg := preSeg(as, i)
		bseg := preSeg(bs, i)
		if aseg == bseg {
			continue
		}
		an, aerr := strconv.Atoi(aseg)
		bn, berr := strconv.Atoi(bseg)
		if aerr == nil && berr == nil {
			if an < bn {
				return -1
			}
			return 1
		}
		if aseg < bseg {
			return -1
		}
		return 1
	}
	return 0
}

func preSeg(segs []string, i int) string {
	if i >= len(segs) {
		return ""
	}
	return segs[i]
}

// versionNotNewer reports whether the installed version already satisfies the
// package version. §5.3 requires the package version to be STRICTLY greater
// than the target's installed version.
func versionNotNewer(installed, pkg string) bool {
	if pkg == "" {
		return true // without a package version nothing can be proven newer
	}
	if installed == "" {
		return false // unknown installed version is treated as older
	}
	return compareVersions(installed, pkg) >= 0
}

// Eligibility reason codes surfaced to the console (the console owns the
// Chinese copy; unknown codes render the raw code).
const (
	reasonSystemInstall    = "system-install"
	reasonPlatformMismatch = "platform-mismatch"
	reasonArchMismatch     = "arch-mismatch"
	reasonNotNewer         = "not-newer"
	reasonPluginMissing    = "plugin-missing"
	reasonNoCheckin        = "no-checkin"
)

// rolloutEligibility computes §5.3 for one resolved target against one package
// using the terminal's last check-in. Returns ("", "") when eligible, otherwise
// (reasonCode, humanDetail). For app packages the install type must be
// user-dir, platform/arch must match the reported os/arch and appVersion must
// be strictly lower. For plugins the installed version of THAT plugin must be
// strictly lower; a terminal without the plugin is eligible only when the
// rollout opts in via allowMissing.
func rolloutEligibility(t *Terminal, pkg *Package, allowMissing bool) (string, string) {
	if pkg.Kind == "app" {
		if t.InstallType != "user-dir" {
			installType := t.InstallType
			if installType == "" {
				installType = "unknown"
			}
			return reasonSystemInstall, "install type " + installType + " cannot apply app updates remotely"
		}
		if pkg.Platform != "" && !platformMatches(t.OS, pkg.Platform) {
			return reasonPlatformMismatch, fmt.Sprintf("reported os %q does not match package platform %q", t.OS, pkg.Platform)
		}
		if pkg.Arch != "" && !archMatches(t.Arch, pkg.Arch) {
			return reasonArchMismatch, fmt.Sprintf("reported arch %q does not match package arch %q", t.Arch, pkg.Arch)
		}
		if t.AppVersion == "" {
			return reasonNoCheckin, "terminal never reported an appVersion"
		}
		if versionNotNewer(t.AppVersion, pkg.Version) {
			return reasonNotNewer, fmt.Sprintf("appVersion %s is not lower than package version %s", t.AppVersion, pkg.Version)
		}
		return "", ""
	}
	installed, found := installedPluginVersion(t, pkg.PluginID)
	if !found {
		if allowMissing {
			return "", ""
		}
		return reasonPluginMissing, "plugin " + pkg.PluginID + " is not installed and the rollout does not allow missing plugins"
	}
	if installed == "" {
		return reasonNoCheckin, "terminal never reported the plugin's installed version"
	}
	if versionNotNewer(installed, pkg.Version) {
		return reasonNotNewer, fmt.Sprintf("installed version %s is not lower than package version %s", installed, pkg.Version)
	}
	return "", ""
}

// installedPluginVersion returns the version the terminal last reported for a
// plugin. found=false when the terminal does not have the plugin (or never
// checked in).
func installedPluginVersion(t *Terminal, pluginID string) (version string, found bool) {
	v := t.status()
	if v == nil {
		return "", false
	}
	for _, p := range v.Plugins {
		if p.ID == pluginID {
			return p.Version, true
		}
	}
	return "", false
}

// platformMatches maps a terminal's reported os string (free text such as
// "UOS 22" or "Windows 11") onto the package platform.
func platformMatches(os, platform string) bool {
	o := strings.ToLower(os)
	switch platform {
	case "windows":
		return strings.Contains(o, "windows")
	case "linux":
		return strings.Contains(o, "linux") || strings.Contains(o, "uos") ||
			strings.Contains(o, "deepin") || strings.Contains(o, "kylin")
	}
	return false
}

// archMatches maps a terminal's reported arch (x86_64/amd64/arm64/aarch64)
// onto the package arch.
func archMatches(arch, want string) bool {
	a := strings.ToLower(strings.TrimSpace(arch))
	switch want {
	case "x64":
		return a == "x64" || a == "x86_64" || a == "amd64"
	case "arm64":
		return a == "arm64" || a == "aarch64"
	}
	return false
}
