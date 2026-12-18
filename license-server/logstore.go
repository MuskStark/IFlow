// Maintenance-session log storage (§2.5): uploaded chunks are kept in a bounded
// per-session in-memory ring (latest maxLines lines) and mirrored as JSON lines to
// <dataDir>/logs/<sessionId>.jsonl. The file is compacted back to the ring contents
// once enough trimming has accumulated, and on Close, so on-disk growth stays
// bounded per session. Serving (filters, limits) reads from the in-memory ring.
package main

import (
	"bufio"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
)

// logLine is one uploaded log entry (§2.5).
type logLine struct {
	Ts     int64  `json:"ts"`
	Source string `json:"source"`
	Level  string `json:"level"`
	Logger string `json:"logger,omitempty"`
	Msg    string `json:"msg"`
}

// logFilter is the admin logs query (§3): source/level/q/limit.
type logFilter struct {
	Source string
	Level  string
	Q      string
	Limit  int
}

// apply filters lines chronologically and returns the most recent `limit` matches
// (still in chronological order).
func (f logFilter) apply(lines []logLine) []logLine {
	var matched []logLine
	for _, line := range lines {
		if f.Source != "" && line.Source != f.Source {
			continue
		}
		if f.Level != "" && !strings.EqualFold(line.Level, f.Level) {
			continue
		}
		if f.Q != "" && !strings.Contains(strings.ToLower(line.Msg), strings.ToLower(f.Q)) &&
			!strings.Contains(strings.ToLower(line.Logger), strings.ToLower(f.Q)) {
			continue
		}
		matched = append(matched, line)
	}
	limit := f.Limit
	if limit <= 0 || limit > len(matched) {
		limit = len(matched)
	}
	start := len(matched) - limit
	out := make([]logLine, limit)
	copy(out, matched[start:])
	return out
}

// sessionLogs is the ring + append handle for one maintenance session.
type sessionLogs struct {
	deviceID string
	lines    []logLine
	total    int // lines ever collected for this session
	file     *os.File
	trimmed  int // lines trimmed from the ring since the last compaction
}

// logStore owns all session rings. Keys are session ids.
type logStore struct {
	mu       sync.Mutex
	dir      string
	maxLines int
	sessions map[string]*sessionLogs
	loaded   bool
}

func openLogStore(dir string, maxLines int) (*logStore, error) {
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	return &logStore{dir: dir, maxLines: maxLines, sessions: map[string]*sessionLogs{}}, nil
}

// append stores one uploaded batch: every line is appended to the session file and
// the in-memory ring; once the ring overflows the oldest lines are dropped and the
// compaction counter advances (compaction runs at ≥1000 trimmed lines or on Close).
func (s *logStore) append(sessionID, deviceID string, lines []logLine) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	sess := s.sessions[sessionID]
	if sess == nil {
		sess = &sessionLogs{deviceID: deviceID}
		s.sessions[sessionID] = sess
	}
	for _, line := range lines {
		if err := s.appendToFileLocked(sess, sessionID, line); err != nil {
			return err
		}
		sess.lines = append(sess.lines, line)
		sess.total++
	}
	if len(sess.lines) > s.maxLines {
		sess.trimmed += len(sess.lines) - s.maxLines
		sess.lines = append([]logLine(nil), sess.lines[len(sess.lines)-s.maxLines:]...)
		if sess.trimmed >= 1000 {
			s.compactLocked(sess, sessionID)
		}
	}
	return nil
}

// appendToFileLocked lazily opens the session file and appends one JSON line.
func (s *logStore) appendToFileLocked(sess *sessionLogs, sessionID string, line logLine) error {
	if sess.file == nil {
		file, err := os.OpenFile(s.sessionPath(sessionID), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
		if err != nil {
			return err
		}
		sess.file = file
	}
	raw, err := json.Marshal(line)
	if err != nil {
		return err
	}
	_, err = sess.file.Write(append(raw, '\n'))
	return err
}

func (s *logStore) sessionPath(sessionID string) string {
	return filepath.Join(s.dir, sessionID+".jsonl")
}

// compactLocked rewrites the session file from the ring (drops trimmed history).
func (s *logStore) compactLocked(sess *sessionLogs, sessionID string) {
	sess.trimmed = 0
	if sess.file != nil {
		_ = sess.file.Close()
		sess.file = nil
	}
	tmp := s.sessionPath(sessionID) + ".tmp"
	file, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	enc := json.NewEncoder(file)
	for _, line := range sess.lines {
		_ = enc.Encode(line)
	}
	_ = file.Close()
	if err := os.Rename(tmp, s.sessionPath(sessionID)); err != nil {
		_ = os.Remove(tmp)
	}
	// Reopen for future appends; a failure here only loses file mirroring, the
	// in-memory ring keeps serving.
	file, err = os.OpenFile(s.sessionPath(sessionID), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err == nil {
		sess.file = file
	}
}

// sessionLines returns the ring contents and the total collected count for one
// session, loading the file from disk on first touch (e.g. after a restart).
func (s *logStore) sessionLines(sessionID string) ([]logLine, int) {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.loadLocked()
	sess := s.sessions[sessionID]
	if sess == nil {
		return nil, 0
	}
	out := make([]logLine, len(sess.lines))
	copy(out, sess.lines)
	return out, sess.total
}

// loadLocked scans the logs directory once and ingests any session files that are
// not already in memory, keeping only the newest maxLines lines of each.
func (s *logStore) loadLocked() {
	if s.loaded {
		return
	}
	s.loaded = true
	entries, err := os.ReadDir(s.dir)
	if err != nil {
		return
	}
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || !strings.HasSuffix(name, ".jsonl") || strings.HasSuffix(name, ".tmp") {
			continue
		}
		sessionID := strings.TrimSuffix(name, ".jsonl")
		if s.sessions[sessionID] != nil {
			continue
		}
		file, err := os.Open(s.sessionPath(sessionID))
		if err != nil {
			continue
		}
		sess := &sessionLogs{}
		scanner := bufio.NewScanner(file)
		scanner.Buffer(make([]byte, 0, 64*1024), 1024*1024)
		for scanner.Scan() {
			var line logLine
			if json.Unmarshal(scanner.Bytes(), &line) != nil {
				continue
			}
			sess.lines = append(sess.lines, line)
			sess.total++
			if len(sess.lines) > s.maxLines {
				sess.lines = sess.lines[len(sess.lines)-s.maxLines:]
			}
		}
		_ = file.Close()
		if sess.total > 0 {
			s.sessions[sessionID] = sess
		}
	}
}

// Close flushes and closes every session file after compacting rings back to disk.
func (s *logStore) Close() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	for id, sess := range s.sessions {
		if sess.trimmed > 0 {
			s.compactLocked(sess, id)
		}
		if sess.file != nil {
			_ = sess.file.Close()
			sess.file = nil
		}
	}
	return nil
}
