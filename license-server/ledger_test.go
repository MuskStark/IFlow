package main

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// fixedBase anchors synthetic ledger records relative to real time so the
// active/expired classification is deterministic: clientA's latest expiry is ~4 weeks
// out (active), the by-ip record's is ~24h out (active), clientB's is already past
// (expired).
var fixedBase = time.Now().Add(-72 * time.Hour)

func sampleRecords() []grantRecord {
	return []grantRecord{
		{Time: fixedBase, Machine: strings.Repeat("1", 64), Client: strings.Repeat("a", 64), IP: "1.1.1.1", Expiry: fixedBase.Add(744 * time.Hour).UnixMilli(), Nonce: "n1"},
		{Time: fixedBase.Add(time.Hour), Machine: strings.Repeat("1", 64), Client: strings.Repeat("a", 64), IP: "2.2.2.2", Expiry: fixedBase.Add(768 * time.Hour).UnixMilli(), Nonce: "n2"},
		{Time: fixedBase.Add(2 * time.Hour), Client: "", IP: "3.3.3.3", Expiry: fixedBase.Add(96 * time.Hour).UnixMilli(), Nonce: "n3"},
		{Time: fixedBase.Add(3 * time.Hour), Machine: strings.Repeat("2", 64), Client: strings.Repeat("b", 64), IP: "4.4.4.4", Expiry: fixedBase.Add(-time.Hour).UnixMilli(), Nonce: "n4"},
	}
}

func writeLedger(t *testing.T, records []grantRecord, extraLines ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "grants.jsonl")
	var b strings.Builder
	for _, rec := range records {
		line, err := json.Marshal(rec)
		if err != nil {
			t.Fatalf("marshal record: %v", err)
		}
		b.Write(line)
		b.WriteByte('\n')
	}
	for _, extra := range extraLines {
		b.WriteString(extra)
		b.WriteByte('\n')
	}
	if err := os.WriteFile(path, []byte(b.String()), 0o600); err != nil {
		t.Fatalf("write ledger: %v", err)
	}
	return path
}

func TestSummarizeGroupsByMachineThenClientThenIP(t *testing.T) {
	machineA := strings.Repeat("1", 64)
	machineB := strings.Repeat("2", 64)
	clientA := strings.Repeat("a", 64)
	clientB := strings.Repeat("b", 64)
	summaries := summarize(sampleRecords(), time.Now())

	if len(summaries) != 3 {
		t.Fatalf("summary count = %d, want 3 (machineA, by-ip, machineB)", len(summaries))
	}
	// Sorted by most recent grant, descending: machineB (base+3h) → by-ip (base+2h) →
	// machineA (base+1h).
	expired := summaries[0]
	if expired.Machine != machineB || expired.Client != clientB || expired.Grants != 1 || expired.Active {
		t.Fatalf("expired machine summary = %+v", expired)
	}
	byIP := summaries[1]
	if byIP.Machine != "" || byIP.Client != "" || byIP.IP != "3.3.3.3" || byIP.Grants != 1 || !byIP.Active {
		t.Fatalf("by-ip summary = %+v", byIP)
	}
	active := summaries[2]
	if active.Machine != machineA || active.Client != clientA || active.Grants != 2 || active.IP != "2.2.2.2" {
		t.Fatalf("machineA summary = %+v", active)
	}
	if active.FirstGrant != fixedBase.UTC().Format(time.RFC3339) {
		t.Fatalf("firstGrant = %s", active.FirstGrant)
	}
	if active.Expiry != fixedBase.Add(768*time.Hour).UnixMilli() || !active.Active {
		t.Fatalf("machineA expiry/active = %d/%v", active.Expiry, active.Active)
	}
}

func TestReadLedgerSkipsMalformedLines(t *testing.T) {
	path := writeLedger(t, sampleRecords()[:2],
		"this is not json", `{"ts":"also bad"}`, "")
	var stderr bytes.Buffer
	records, err := readLedger(path, &stderr)
	if err != nil {
		t.Fatalf("readLedger: %v", err)
	}
	if len(records) != 2 {
		t.Fatalf("records = %d, want 2 (malformed lines skipped)", len(records))
	}
	if !strings.Contains(stderr.String(), "malformed ledger line") {
		t.Fatalf("stderr should report skipped lines, got: %s", stderr.String())
	}
}

func TestRunGrantsJSONOutput(t *testing.T) {
	path := writeLedger(t, sampleRecords())
	var stdout, stderr bytes.Buffer
	if code := runGrants([]string{"--ledger", path, "--json"}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit code = %d, stderr: %s", code, stderr.String())
	}
	var summaries []clientSummary
	if err := json.Unmarshal(stdout.Bytes(), &summaries); err != nil {
		t.Fatalf("stdout is not JSON: %v\n%s", err, stdout.String())
	}
	if len(summaries) != 3 {
		t.Fatalf("summaries = %d, want 3", len(summaries))
	}
}

func TestRunGrantsClientFilterByPrefix(t *testing.T) {
	path := writeLedger(t, sampleRecords())
	var stdout, stderr bytes.Buffer
	// Prefix of clientA's 64-char id — mirrors the truncated table display.
	if code := runGrants([]string{"--ledger", path, "--client", "aaaaaaaa", "--json"}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit code = %d, stderr: %s", code, stderr.String())
	}
	var records []grantRecord
	if err := json.Unmarshal(stdout.Bytes(), &records); err != nil {
		t.Fatalf("stdout is not JSON: %v\n%s", err, stdout.String())
	}
	if len(records) != 2 {
		t.Fatalf("records = %d, want 2 for clientA", len(records))
	}

	// The machine code prefix matches the same client's records too.
	stdout.Reset()
	if code := runGrants([]string{"--ledger", path, "--client", "11111111", "--json"}, &stdout, &stderr); code != 0 {
		t.Fatalf("machine prefix exit code = %d, stderr: %s", code, stderr.String())
	}
	if err := json.Unmarshal(stdout.Bytes(), &records); err != nil {
		t.Fatalf("stdout is not JSON: %v\n%s", err, stdout.String())
	}
	if len(records) != 2 {
		t.Fatalf("machine-prefix records = %d, want 2", len(records))
	}

	stdout.Reset()
	if code := runGrants([]string{"--ledger", path, "--client", "does-not-exist"}, &stdout, &stderr); code != 0 {
		t.Fatalf("filter miss exit code = %d", code)
	}
	if !strings.Contains(stdout.String(), "no grant records match") {
		t.Fatalf("filter miss output: %s", stdout.String())
	}
}

func TestRunGrantsHumanTable(t *testing.T) {
	path := writeLedger(t, sampleRecords())
	var stdout, stderr bytes.Buffer
	if code := runGrants([]string{"--ledger", path}, &stdout, &stderr); code != 0 {
		t.Fatalf("exit code = %d, stderr: %s", code, stderr.String())
	}
	for _, want := range []string{"MACHINE", "CLIENT", "IP", "GRANTS", "FIRST GRANT", "EXPIRY", "active", "expired", "-"} {
		if !strings.Contains(stdout.String(), want) {
			t.Fatalf("table missing %q:\n%s", want, stdout.String())
		}
	}
}

func TestRunGrantsMissingLedgerIsAnError(t *testing.T) {
	var stdout, stderr bytes.Buffer
	if code := runGrants([]string{"--ledger", filepath.Join(t.TempDir(), "absent.jsonl")}, &stdout, &stderr); code != 1 {
		t.Fatalf("missing ledger exit code = %d, want 1", code)
	}
}

func TestRunGrantsEmptyLedger(t *testing.T) {
	path := filepath.Join(t.TempDir(), "empty.jsonl")
	if err := os.WriteFile(path, nil, 0o600); err != nil {
		t.Fatalf("write: %v", err)
	}
	var stdout, stderr bytes.Buffer
	if code := runGrants([]string{"--ledger", path}, &stdout, &stderr); code != 0 {
		t.Fatalf("empty ledger exit code = %d", code)
	}
	if !strings.Contains(stdout.String(), "no grant records yet") {
		t.Fatalf("empty ledger output: %s", stdout.String())
	}
}
