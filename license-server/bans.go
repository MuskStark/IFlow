package main

import (
	"bufio"
	"bytes"
	"encoding/json"
	"flag"
	"fmt"
	"io"
	"log"
	"os"
	"regexp"
	"strings"
	"sync"
	"text/tabwriter"
	"time"
)

// banEntry is one line in the JSON-lines ban list. `code` is the identity to ban — a
// machine code (机器码, preferred), a client id, or a caller IP: the grant endpoint
// refuses (403) any request whose machine/client/IP matches an entry. Ban files contain
// caller-adjacent identifiers — keep them private to the operator (mode 0600).
type banEntry struct {
	Code   string    `json:"code"`
	Time   time.Time `json:"ts"`
	Note   string    `json:"note,omitempty"`
	Author string    `json:"by,omitempty"` // console admin username (CLI bans leave it empty)
}

// Identity tokens accepted in the ban list: hex ids, UUIDs, dotted IPs.
var banCodePattern = regexp.MustCompile(`^[A-Za-z0-9._:-]{3,128}$`)

// readBans parses a JSON-lines ban list, skipping (and reporting) malformed lines.
func readBans(path string, stderr io.Writer) ([]banEntry, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer file.Close()
	var entries []banEntry
	scanner := bufio.NewScanner(file)
	scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		var entry banEntry
		if err := json.Unmarshal([]byte(line), &entry); err != nil {
			fmt.Fprintf(stderr, "license-server: skipping malformed ban line: %v\n", err)
			continue
		}
		if entry.Code == "" {
			continue
		}
		entries = append(entries, entry)
	}
	return entries, scanner.Err()
}

// banSet is the serve-side view of the ban list, reloaded whenever the file's mtime or
// size changes — bans take effect without a server restart. A nil set bans nobody.
type banSet struct {
	path    string
	mu      sync.Mutex
	modTime time.Time
	size    int64
	codes   map[string]bool
}

func (b *banSet) banned(identities ...string) bool {
	if b == nil {
		return false
	}
	codes := b.current()
	for _, id := range identities {
		if id != "" && codes[strings.ToLower(id)] {
			return true
		}
	}
	return false
}

func (b *banSet) current() map[string]bool {
	if b == nil || b.path == "" {
		return map[string]bool{}
	}
	b.mu.Lock()
	defer b.mu.Unlock()
	info, err := os.Stat(b.path)
	if err != nil {
		if os.IsNotExist(err) && (b.codes != nil || b.modTime != (time.Time{})) {
			// The list was removed: lift the bans.
			b.codes = map[string]bool{}
			b.modTime, b.size = time.Time{}, 0
		}
		return b.codes
	}
	if b.codes != nil && info.ModTime().Equal(b.modTime) && info.Size() == b.size {
		return b.codes
	}
	entries, err := readBans(b.path, os.Stderr)
	if err != nil {
		log.Printf("license-server: ban list %s unreadable: %v", b.path, err)
		return b.codes // keep the last known set on transient read errors
	}
	codes := make(map[string]bool, len(entries))
	for _, entry := range entries {
		codes[strings.ToLower(entry.Code)] = true
	}
	b.codes = codes
	b.modTime = info.ModTime()
	b.size = info.Size()
	return codes
}

// parseWithPositionals runs flag parsing tolerantly: Go's flag package stops at the
// first non-flag token, which would make `ban <code> --note x` fail. This helper lifts
// non-flag tokens out one round at a time so flags may appear before OR after the
// positional arguments.
func parseWithPositionals(fs *flag.FlagSet, args []string) ([]string, error) {
	var positional []string
	rest := args
	for len(rest) > 0 {
		if err := fs.Parse(rest); err != nil {
			return nil, err
		}
		if fs.NArg() == 0 {
			break
		}
		positional = append(positional, fs.Arg(0))
		rest = fs.Args()[1:]
	}
	return positional, nil
}

// runBan implements `ban <identity> [--note …] [--bans FILE]`: appends one entry to the
// ban list. Safe to run while the server is up — it only reads the file.
func runBan(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("ban", flag.ExitOnError)
	bansPath := fs.String("bans", "bans.jsonl", "ban list file (default bans.jsonl in serve's working directory)")
	note := fs.String("note", "", "operator note recorded with the entry")
	positional, err := parseWithPositionals(fs, args)
	if err != nil {
		return 2
	}
	if len(positional) != 1 {
		fmt.Fprintln(stderr, "license-server ban: exactly one identity argument is required (machine code, client id, or IP)")
		return 2
	}
	code := strings.TrimSpace(positional[0])
	if !banCodePattern.MatchString(code) {
		fmt.Fprintf(stderr, "license-server ban: invalid identity %q (3-128 chars of [A-Za-z0-9._:-])\n", code)
		return 2
	}
	entry := banEntry{Code: code, Time: time.Now().UTC(), Note: strings.TrimSpace(*note)}
	if err := appendBan(*bansPath, entry); err != nil {
		fmt.Fprintf(stderr, "license-server ban: %v\n", err)
		return 1
	}
	if entry.Note != "" {
		fmt.Fprintf(stdout, "banned %s (note: %s)\n", entry.Code, entry.Note)
	} else {
		fmt.Fprintf(stdout, "banned %s\n", entry.Code)
	}
	return 0
}

func appendBan(path string, entry banEntry) error {
	line, err := json.Marshal(entry)
	if err != nil {
		return err
	}
	file, err := os.OpenFile(path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = file.Write(append(line, '\n'))
	return err
}

// runUnban implements `unban <identity> [--bans FILE]`: removes every entry matching the
// identity (case-insensitive) by rewriting the list.
func runUnban(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("unban", flag.ExitOnError)
	bansPath := fs.String("bans", "bans.jsonl", "ban list file")
	positional, err := parseWithPositionals(fs, args)
	if err != nil {
		return 2
	}
	if len(positional) != 1 {
		fmt.Fprintln(stderr, "license-server unban: exactly one identity argument is required")
		return 2
	}
	code := strings.ToLower(strings.TrimSpace(positional[0]))
	entries, err := readBans(*bansPath, stderr)
	if err != nil {
		fmt.Fprintf(stderr, "license-server unban: cannot read ban list %s: %v\n", *bansPath, err)
		return 1
	}
	var kept []banEntry
	removed := 0
	for _, entry := range entries {
		if strings.ToLower(entry.Code) == code {
			removed++
			continue
		}
		kept = append(kept, entry)
	}
	if removed == 0 {
		fmt.Fprintf(stdout, "%s was not banned\n", code)
		return 0
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, entry := range kept {
		_ = enc.Encode(entry)
	}
	if err := os.WriteFile(*bansPath, buf.Bytes(), 0o600); err != nil {
		fmt.Fprintf(stderr, "license-server unban: rewrite failed: %v\n", err)
		return 1
	}
	fmt.Fprintf(stdout, "unbanned %s (%d entr%s removed)\n", code, removed, plural(removed))
	return 0
}

// runBans implements `bans [--bans FILE] [--json]`: list the ban list.
func runBans(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("bans", flag.ExitOnError)
	bansPath := fs.String("bans", "bans.jsonl", "ban list file")
	asJSON := fs.Bool("json", false, "machine-readable JSON output")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	entries, err := readBans(*bansPath, stderr)
	if err != nil {
		fmt.Fprintf(stderr, "license-server bans: cannot read ban list %s: %v\n", *bansPath, err)
		return 1
	}
	if *asJSON {
		writeJSON(stdout, entries)
		return 0
	}
	if len(entries) == 0 {
		fmt.Fprintln(stdout, "no banned identities")
		return 0
	}
	tw := tabwriter.NewWriter(stdout, 0, 4, 2, ' ', 0)
	fmt.Fprintln(tw, "CODE\tBANNED AT\tNOTE")
	for _, entry := range entries {
		fmt.Fprintf(tw, "%s\t%s\t%s\n", entry.Code, entry.Time.UTC().Format(time.RFC3339), entry.Note)
	}
	_ = tw.Flush()
	fmt.Fprintf(stdout, "\n%d banned identit%s, now %s\n", len(entries), plural(len(entries)), time.Now().UTC().Format(time.RFC3339))
	return 0
}

func plural(n int) string {
	if n == 1 {
		return "y"
	}
	return "ies"
}
