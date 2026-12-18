// Password and identifier helpers for the fleet control center. Password hashing uses
// PBKDF2-SHA256 from the standard library's crypto/pbkdf2 package (Go 1.24+) with a
// per-admin random salt and a per-record iteration count, so no third-party
// dependency is needed. Identifiers and one-time passwords come from crypto/rand.
package main

import (
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/hex"
	"fmt"
	"strings"
)

// pbkdf2Iterations is the default PBKDF2-SHA256 work factor for admin passwords
// (600k per the control-center requirements). The iteration count is stored per
// admin record so it can be raised later without invalidating existing hashes.
const pbkdf2Iterations = 600_000

// passwordHash derives the hex-encoded PBKDF2-SHA256 hash of password under salt.
func passwordHash(password string, salt []byte, iterations int) (string, error) {
	if iterations < 1 {
		iterations = pbkdf2Iterations
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
	if err != nil {
		return "", err
	}
	return hex.EncodeToString(key), nil
}

// verifyPassword reports whether password matches a stored hash in constant time.
func verifyPassword(password, saltHex, hashHex string, iterations int) bool {
	salt, err := hex.DecodeString(saltHex)
	if err != nil || len(salt) < 8 {
		return false
	}
	want, err := hex.DecodeString(hashHex)
	if err != nil || len(want) != 32 {
		return false
	}
	key, err := pbkdf2.Key(sha256.New, password, salt, iterations, 32)
	if err != nil {
		return false
	}
	return hmacEqual(key, want)
}

// hmacEqual is a constant-time byte-slice comparison for password hashes and MACs.
func hmacEqual(a, b []byte) bool {
	return subtle.ConstantTimeCompare(a, b) == 1
}

// passwordAlphabet excludes look-alike characters (0/O, 1/l/I) so a printed one-time
// password can be transcribed from a console without ambiguity.
const passwordAlphabet = "ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz23456789"

// randomPassword returns a cryptographically random human-transcribable password of
// n characters from passwordAlphabet.
func randomPassword(n int) (string, error) {
	if n < 8 {
		return "", fmt.Errorf("password length %d below minimum 8", n)
	}
	raw := make([]byte, n)
	if _, err := rand.Read(raw); err != nil {
		return "", err
	}
	var b strings.Builder
	b.Grow(n)
	for _, c := range raw {
		b.WriteByte(passwordAlphabet[int(c)%len(passwordAlphabet)])
	}
	return b.String(), nil
}

// randomHex returns n random bytes hex-encoded (2n chars), used for session ids,
// command ids and salts.
func randomHex(n int) string {
	raw := make([]byte, n)
	if _, err := rand.Read(raw); err != nil {
		// crypto/rand failing is unrecoverable; panic rather than emit weak ids.
		panic("license-server: crypto/rand unavailable: " + err.Error())
	}
	return hex.EncodeToString(raw)
}
