package main

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func writeBansFile(t *testing.T, entries ...banEntry) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "bans.jsonl")
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, entry := range entries {
		_ = enc.Encode(entry)
	}
	if err := os.WriteFile(path, buf.Bytes(), 0o600); err != nil {
		t.Fatalf("write bans: %v", err)
	}
	return path
}

func TestBannedMachineCodeIsRefusedWith403(t *testing.T) {
	machine := strings.Repeat("9", 64)
	bansPath := writeBansFile(t, banEntry{Code: machine, Time: time.Now(), Note: "cracked build"})
	ledger := filepath.Join(t.TempDir(), "grants.jsonl")
	ts := newBanServer(t, bansPath, ledger)

	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"machineCode":%q}`, goldenNonce, machine))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned machine status = %d, want 403", resp.StatusCode)
	}
	if _, err := os.Stat(ledger); !os.IsNotExist(err) {
		t.Fatalf("banned grants must not reach the ledger (stat err = %v)", err)
	}

	// A different machine on the same server is unaffected.
	other := strings.Repeat("8", 64)
	resp = postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"machineCode":%q}`, goldenNonce, other))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("clean machine status = %d, want 200", resp.StatusCode)
	}
}

func TestBanMatchesClientIdAndIP(t *testing.T) {
	clientID := strings.Repeat("feedface", 8)
	bansPath := writeBansFile(t, banEntry{Code: clientID, Time: time.Now()})
	ts := newBanServer(t, bansPath, filepath.Join(t.TempDir(), "grants.jsonl"))

	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":%q}`,
		goldenNonce, clientID, strings.Repeat("8", 64)))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned client status = %d, want 403", resp.StatusCode)
	}

	// Same client id on a DIFFERENT machine is also refused: the ban matches any identity.
	resp = postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":%q}`,
		goldenNonce, clientID, strings.Repeat("7", 64)))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned client on a new machine status = %d, want 403", resp.StatusCode)
	}

	// An IP ban refuses every request from that address.
	ipBans := writeBansFile(t, banEntry{Code: "127.0.0.1", Time: time.Now()})
	ipServer := newBanServer(t, ipBans, filepath.Join(t.TempDir(), "grants.jsonl"))
	resp = postGrant(t, ipServer.URL, fmt.Sprintf(`{"nonce":%q}`, goldenNonce))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned ip status = %d, want 403", resp.StatusCode)
	}
}

func TestBanListHotReloadWithoutRestart(t *testing.T) {
	machine := strings.Repeat("5", 64)
	bansPath := filepath.Join(t.TempDir(), "bans.jsonl")
	if err := os.WriteFile(bansPath, nil, 0o600); err != nil {
		t.Fatalf("seed bans: %v", err)
	}
	ledger := filepath.Join(t.TempDir(), "grants.jsonl")
	ts := newBanServer(t, bansPath, ledger)

	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"machineCode":%q}`, goldenNonce, machine))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pre-ban status = %d, want 200", resp.StatusCode)
	}

	// Ban via the CLI command while the server runs — no restart.
	if code := runBan([]string{"--bans", bansPath, machine, "--note", "test ban"}, &bytes.Buffer{}, &bytes.Buffer{}); code != 0 {
		t.Fatalf("runBan exit = %d", code)
	}
	resp = postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"machineCode":%q}`, goldenNonce, machine))
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("post-ban status = %d, want 403 (ban list must hot-reload)", resp.StatusCode)
	}
}

func TestUnbanRestoresAccess(t *testing.T) {
	machine := strings.Repeat("4", 64)
	bansPath := writeBansFile(t, banEntry{Code: machine, Time: time.Now()})
	ledger := filepath.Join(t.TempDir(), "grants.jsonl")
	ts := newBanServer(t, bansPath, ledger)

	if resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"machineCode":%q}`, goldenNonce, machine)); resp.StatusCode != http.StatusForbidden {
		t.Fatalf("banned status = %d, want 403", resp.StatusCode)
	}

	var out, errOut bytes.Buffer
	if code := runUnban([]string{"--bans", bansPath, machine}, &out, &errOut); code != 0 {
		t.Fatalf("runUnban exit = %d, stderr: %s", code, errOut.String())
	}

	// mtime granularity: ensure the rewrite is observed as a change even on coarse
	// filesystems by bumping the size with a trailing newline-separated empty line.
	// (The rewrite above always shrinks the file, which already changes its size.)
	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"machineCode":%q}`, goldenNonce, machine))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("post-unban status = %d, want 200", resp.StatusCode)
	}
}

func TestBanUnbanBansCommands(t *testing.T) {
	machine := strings.Repeat("3", 64)
	bansPath := filepath.Join(t.TempDir(), "bans.jsonl")

	var out, errOut bytes.Buffer
	if code := runBan([]string{"--bans", bansPath, machine, "--note", "pirate build"}, &out, &errOut); code != 0 {
		t.Fatalf("runBan exit = %d, stderr: %s", code, errOut.String())
	}
	if !strings.Contains(out.String(), "banned "+machine) {
		t.Fatalf("ban output: %s", out.String())
	}

	entries, err := readBans(bansPath, &errOut)
	if err != nil || len(entries) != 1 {
		t.Fatalf("entries = %d, err = %v", len(entries), err)
	}
	if entries[0].Note != "pirate build" || entries[0].Time.IsZero() {
		t.Fatalf("entry = %+v", entries[0])
	}

	out.Reset()
	if code := runBans([]string{"--bans", bansPath, "--json"}, &out, &errOut); code != 0 {
		t.Fatalf("runBans exit = %d", code)
	}
	var listed []banEntry
	if err := json.Unmarshal(out.Bytes(), &listed); err != nil {
		t.Fatalf("bans --json output: %v", err)
	}

	out.Reset()
	if code := runUnban([]string{"--bans", bansPath, machine}, &out, &errOut); code != 0 {
		t.Fatalf("runUnban exit = %d", code)
	}
	out.Reset()
	if code := runBans([]string{"--bans", bansPath}, &out, &errOut); code != 0 {
		t.Fatalf("runBans exit = %d", code)
	}
	if !strings.Contains(out.String(), "no banned identities") {
		t.Fatalf("post-unban listing: %s", out.String())
	}

	out.Reset()
	if code := runBan([]string{"--bans", bansPath, "not a valid identity!"}, &out, &errOut); code != 2 {
		t.Fatalf("invalid identity exit = %d, want 2", code)
	}
}

func TestJunkMachineCodeIsIgnoredAndNeverBanned(t *testing.T) {
	bansPath := writeBansFile(t, banEntry{Code: strings.Repeat("feedface", 8), Time: time.Now()})
	ledger := filepath.Join(t.TempDir(), "grants.jsonl")
	ts := newBanServer(t, bansPath, ledger)

	// A malformed machine code is dropped server-side; the clean client id is not banned
	// and the grant succeeds with the machine falling back to IP grouping.
	resp := postGrant(t, ts.URL, fmt.Sprintf(`{"nonce":%q,"clientId":%q,"machineCode":"hello world"}`,
		goldenNonce, strings.Repeat("deadbeef", 8)))
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("status = %d, want 200", resp.StatusCode)
	}
	records := readLedgerFile(t, ledger)
	if len(records) != 1 || records[0].Machine != "" {
		t.Fatalf("records = %+v, want one record with empty machine", records)
	}
}
