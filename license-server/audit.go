// Append-only audit trail (§3): every mutating admin call and every terminal
// command ack appends one JSON line to audit.jsonl. Secret-looking parameter keys
// (password/token/secret/key) are redacted recursively before writing, and large
// payloads are truncated so a diagnostics ack result cannot bloat the file.
package main

import (
	"encoding/json"
	"os"
	"strings"
	"sync"
)

// auditEntry is one audit.jsonl line. Actor is an admin username, or
// "terminal:<deviceId>" for command acks.
type auditEntry struct {
	Ts     int64  `json:"ts"`
	Actor  string `json:"actor"`
	Action string `json:"action"`
	Object string `json:"object,omitempty"`
	Params any    `json:"params,omitempty"`
	Result any    `json:"result,omitempty"`
}

// auditRedactKeys are the parameter key names (lower-cased, exact match) whose
// values are replaced before writing. keyId/signature are identifiers, not
// secrets, and stay visible.
var auditRedactKeys = map[string]bool{
	"password": true, "currentpassword": true, "newpassword": true,
	"token": true, "secret": true, "key": true, "mac-key": true, "mackey": true,
}

const auditMaxFieldBytes = 16 << 10 // truncate oversized params/result payloads

type auditLog struct {
	path string
	mu   sync.Mutex
}

func (a *auditLog) append(entry auditEntry) {
	entry.Params = redactAuditValue(entry.Params)
	entry.Result = redactAuditValue(entry.Result)
	raw, err := json.Marshal(entry)
	if err != nil {
		return
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	file, err := os.OpenFile(a.path, os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		logStorageError("audit open", err)
		return
	}
	defer file.Close()
	if _, err := file.Write(append(raw, '\n')); err != nil {
		logStorageError("audit write", err)
	}
}

// tail returns the newest n entries (newest first) by reading the end of the file.
func (a *auditLog) tail(n int) []map[string]any {
	if n < 1 {
		n = 1
	}
	a.mu.Lock()
	defer a.mu.Unlock()
	raw, err := os.ReadFile(a.path)
	if err != nil {
		return []map[string]any{}
	}
	lines := strings.Split(strings.TrimRight(string(raw), "\n"), "\n")
	if len(lines) > 4096 {
		lines = lines[len(lines)-4096:]
	}
	out := make([]map[string]any, 0, n)
	for i := len(lines) - 1; i >= 0 && len(out) < n; i-- {
		if lines[i] == "" {
			continue
		}
		var entry map[string]any
		if json.Unmarshal([]byte(lines[i]), &entry) != nil {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// all returns every audit entry in file order (the admin audit query filters and
// pages over this; audit.jsonl is operator-scaled, so a full scan is acceptable).
func (a *auditLog) all() []map[string]any {
	a.mu.Lock()
	defer a.mu.Unlock()
	raw, err := os.ReadFile(a.path)
	if err != nil {
		return nil
	}
	var out []map[string]any
	for _, line := range strings.Split(string(raw), "\n") {
		line = strings.TrimSpace(line)
		if line == "" {
			continue
		}
		var entry map[string]any
		if json.Unmarshal([]byte(line), &entry) != nil {
			continue
		}
		out = append(out, entry)
	}
	return out
}

// redactAuditValue deep-copies a JSON-shaped value replacing secret keys and
// truncating oversized leaves.
func redactAuditValue(v any) any {
	if v == nil {
		return nil
	}
	// Round-trip through JSON so arbitrary caller values become walkable shapes.
	raw, err := json.Marshal(v)
	if err != nil {
		return nil
	}
	if len(raw) > auditMaxFieldBytes {
		raw = truncateJSONBytes(raw)
	}
	var decoded any
	if json.Unmarshal(raw, &decoded) != nil {
		return nil
	}
	return redactWalk(decoded)
}

// truncateJSONBytes cuts oversized payloads at a JSON string boundary.
func truncateJSONBytes(raw []byte) []byte {
	cut := auditMaxFieldBytes
	// Avoid cutting inside a UTF-8 rune.
	for cut > 0 && !validRuneStart(raw[cut]) {
		cut--
	}
	return append(raw[:cut], []byte("…(truncated)")...)
}

func validRuneStart(b byte) bool { return b&0xC0 != 0x80 }

// auditKeySensitive reports whether a parameter key's VALUE must be redacted.
// Substring matching catches composite names the exact table misses ("loginPwd",
// "smtpPassword", "brokerToken") — keyId/signature stay visible (identifiers, not
// secrets), and a bare "key" still redacts via the exact table.
func auditKeySensitive(k string) bool {
	lower := strings.ToLower(k)
	if strings.Contains(lower, "password") || strings.Contains(lower, "pwd") ||
		strings.Contains(lower, "token") || strings.Contains(lower, "secret") ||
		strings.Contains(lower, "apikey") || strings.Contains(lower, "api_key") ||
		strings.Contains(lower, "mac-key") || strings.Contains(lower, "mackey") {
		return true
	}
	return auditRedactKeys[lower]
}

func redactWalk(v any) any {
	switch typed := v.(type) {
	case map[string]any:
		out := make(map[string]any, len(typed))
		for k, val := range typed {
			if auditKeySensitive(k) {
				out[k] = "***"
				continue
			}
			out[k] = redactWalk(val)
		}
		return out
	case []any:
		out := make([]any, len(typed))
		for i, val := range typed {
			out[i] = redactWalk(val)
		}
		return out
	case string:
		if len(typed) > auditMaxFieldBytes {
			return typed[:auditMaxFieldBytes] + "…(truncated)"
		}
		return typed
	default:
		return v
	}
}
