package main

import (
	"bufio"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"os"
	"sort"
	"strings"
	"text/tabwriter"
	"time"
)

// grantRecord is one line in the append-only grant ledger: every successful grant
// exchange the server answered. The optional machine/client fields carry the hardware
// machine code (机器码) and the per-installation id the FengYu client sends; records
// without either fall back to caller-IP grouping. Ledger files contain caller IPs —
// keep them private to the operator (mode 0600 on the serve side).
type grantRecord struct {
	Time    time.Time `json:"ts"`
	Machine string    `json:"machine,omitempty"`
	Client  string    `json:"client,omitempty"`
	IP      string    `json:"ip"`
	Expiry  int64     `json:"expiry"`
	Nonce   string    `json:"nonce"`
}

// clientSummary aggregates one client's ledger history for the `grants` command.
// Grouping prefers the machine code (stable across reinstalls — the anti-cheat
// identity), then the per-install client id, then the caller IP.
type clientSummary struct {
	Machine    string `json:"machine,omitempty"`
	Client     string `json:"client,omitempty"` // empty → grouped by machine or caller IP
	IP         string `json:"ip"`               // latest caller IP seen
	Grants     int    `json:"grants"`
	FirstGrant string `json:"firstGrant"`
	LastGrant  string `json:"lastGrant"`
	Expiry     int64  `json:"expiry"`
	Active     bool   `json:"active"` // expiry after `now`
}

// readLedger parses a JSON-lines ledger, skipping (and reporting) malformed lines so a
// corrupted or hand-edited file never hides the records around the damage.
func readLedger(path string, stderr io.Writer) ([]grantRecord, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var records []grantRecord
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var rec grantRecord
		if err := json.Unmarshal([]byte(line), &rec); err != nil {
			fmt.Fprintf(stderr, "license-server: skipping malformed ledger line: %v\n", err)
			continue
		}
		records = append(records, rec)
	}
	return records, scanner.Err()
}

// identityKey is what a record is grouped by: the machine code when present, else the
// client id, else the caller IP.
func identityKey(rec grantRecord) string {
	if rec.Machine != "" {
		return "m:" + rec.Machine
	}
	if rec.Client != "" {
		return "c:" + rec.Client
	}
	return "i:" + rec.IP
}

// summarize collapses the ledger into one row per client, sorted by most recent grant.
func summarize(records []grantRecord, now time.Time) []clientSummary {
	type acc struct {
		machine, client, ip string
		grants              int
		first, last         time.Time
		expiry              int64
	}
	byKey := make(map[string]*acc)
	var order []string
	for _, rec := range records {
		key := identityKey(rec)
		a, ok := byKey[key]
		if !ok {
			byKey[key] = &acc{machine: rec.Machine, client: rec.Client, ip: rec.IP, first: rec.Time, last: rec.Time, expiry: rec.Expiry, grants: 1}
			order = append(order, key)
			continue
		}
		if rec.Machine != "" {
			a.machine = rec.Machine
		}
		if rec.Client != "" {
			a.client = rec.Client
		}
		a.ip = rec.IP // latest caller IP wins
		if rec.Time.Before(a.first) {
			a.first = rec.Time
		}
		if rec.Time.After(a.last) {
			a.last = rec.Time
		}
		if rec.Expiry > a.expiry {
			a.expiry = rec.Expiry
		}
		a.grants++
	}
	summaries := make([]clientSummary, 0, len(order))
	for _, key := range order {
		a := byKey[key]
		summaries = append(summaries, clientSummary{
			Machine:    a.machine,
			Client:     a.client,
			IP:         a.ip,
			Grants:     a.grants,
			FirstGrant: a.first.UTC().Format(time.RFC3339),
			LastGrant:  a.last.UTC().Format(time.RFC3339),
			Expiry:     a.expiry,
			Active:     time.UnixMilli(a.expiry).After(now),
		})
	}
	sort.Slice(summaries, func(i, j int) bool {
		return summaries[i].LastGrant > summaries[j].LastGrant
	})
	return summaries
}

// filterByClient keeps the records of one client: a prefix query matches the machine
// code, the client id, or the caller IP — whichever identifies that client.
func filterByClient(records []grantRecord, query string) []grantRecord {
	var out []grantRecord
	for _, rec := range records {
		for _, id := range []string{rec.Machine, rec.Client, rec.IP} {
			if id != "" && strings.HasPrefix(id, query) {
				out = append(out, rec)
				break
			}
		}
	}
	return out
}

// runGrants implements the `grants` subcommand: summarize the ledger per client, or
// with --client dump one client's full history. Returns the process exit code.
func runGrants(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("grants", flag.ExitOnError)
	ledger := fs.String("ledger", "grants.jsonl", "grant ledger written by `serve` (default: grants.jsonl in serve's working directory)")
	client := fs.String("client", "", "client id, IP, or unambiguous prefix — show that client's full history")
	asJSON := fs.Bool("json", false, "machine-readable JSON output")
	if err := fs.Parse(args); err != nil {
		return 2
	}

	records, err := readLedger(*ledger, stderr)
	if err != nil {
		fmt.Fprintf(stderr, "license-server: cannot read ledger %s: %v\n", *ledger, err)
		return 1
	}
	if len(records) == 0 {
		fmt.Fprintln(stdout, "no grant records yet")
		return 0
	}

	if *client != "" {
		matched := filterByClient(records, *client)
		if len(matched) == 0 {
			fmt.Fprintf(stdout, "no grant records match %q\n", *client)
			return 0
		}
		if *asJSON {
			writeJSON(stdout, matched)
			return 0
		}
		printRecords(stdout, matched)
		printSummaries(stdout, summarize(matched, time.Now()))
		return 0
	}

	summaries := summarize(records, time.Now())
	if *asJSON {
		writeJSON(stdout, summaries)
		return 0
	}
	printSummaries(stdout, summaries)
	return 0
}

func writeJSON(w io.Writer, value any) {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	_ = enc.Encode(value)
}

func printSummaries(w io.Writer, summaries []clientSummary) {
	tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "MACHINE\tCLIENT\tIP\tGRANTS\tFIRST GRANT\tLAST GRANT\tEXPIRY\tSTATUS")
	for _, s := range summaries {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%d\t%s\t%s\t%s\t%s\n",
			shortIdentity(s.Machine), shortIdentity(s.Client), s.IP, s.Grants, s.FirstGrant, s.LastGrant,
			time.UnixMilli(s.Expiry).UTC().Format(time.RFC3339), statusLabel(s.Active))
	}
	_ = tw.Flush()
	fmt.Fprintf(w, "\n%d client(s), now %s\n", len(summaries), time.Now().UTC().Format(time.RFC3339))
}

func printRecords(w io.Writer, records []grantRecord) {
	tw := tabwriter.NewWriter(w, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "GRANTED AT\tMACHINE\tCLIENT\tIP\tEXPIRY\tNONCE")
	for _, rec := range records {
		fmt.Fprintf(tw, "%s\t%s\t%s\t%s\t%s\t%s\n",
			rec.Time.UTC().Format(time.RFC3339), shortIdentity(rec.Machine), shortIdentity(rec.Client), rec.IP,
			time.UnixMilli(rec.Expiry).UTC().Format(time.RFC3339), shortNonce(rec.Nonce))
	}
	_ = tw.Flush()
	fmt.Fprintln(w)
}

// shortIdentity renders 64-hex ids as a 16-char prefix for the human tables; the full
// values stay available through --json and the detail views.
func shortIdentity(v string) string {
	if v == "" {
		return "-"
	}
	if len(v) > 16 {
		return v[:16] + "…"
	}
	return v
}

func statusLabel(active bool) string {
	if active {
		return "active"
	}
	return "expired"
}

func shortNonce(nonce string) string {
	if len(nonce) > 16 {
		return nonce[:16] + "…"
	}
	return nonce
}
