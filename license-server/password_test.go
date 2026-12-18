// Password hashing and identifier generation tests: the PBKDF2-SHA256 call is
// pinned against the public RFC 6070-style test vectors (the well-known
// password/salt/1-iteration vector) so a stdlib signature change cannot slip
// through silently.
package main

import (
	"encoding/hex"
	"strings"
	"testing"
)

func TestPBKDF2KnownVector(t *testing.T) {
	// PBKDF2-HMAC-SHA256, P="password", S="salt", c=1, dkLen=32.
	hash, err := passwordHash("password", []byte("salt"), 1)
	if err != nil {
		t.Fatal(err)
	}
	const want = "120fb6cffcf8b32c43e7225256c4f837a86548c92ccc35480805987cb70be17b"
	if hash != want {
		t.Fatalf("pbkdf2 vector mismatch:\n got %s\nwant %s", hash, want)
	}
}

func TestPasswordHashRoundTrip(t *testing.T) {
	salt, _ := hex.DecodeString(randomHex(8))
	hash, err := passwordHash("correct horse battery staple", salt, 1000)
	if err != nil {
		t.Fatal(err)
	}
	if !verifyPassword("correct horse battery staple", hex.EncodeToString(salt), hash, 1000) {
		t.Fatal("correct password must verify")
	}
	if verifyPassword("wrong password entirely", hex.EncodeToString(salt), hash, 1000) {
		t.Fatal("wrong password must not verify")
	}
	if verifyPassword("correct horse battery staple", hex.EncodeToString(salt), hash, 999) {
		t.Fatal("a different iteration count must not verify")
	}
	if verifyPassword("x", "zz-not-hex", hash, 1000) {
		t.Fatal("malformed salt must fail closed")
	}
}

func TestRandomPasswordShape(t *testing.T) {
	seen := map[string]bool{}
	for i := 0; i < 50; i++ {
		password, err := randomPassword(20)
		if err != nil {
			t.Fatal(err)
		}
		if len(password) != 20 {
			t.Fatalf("password length = %d, want 20", len(password))
		}
		if strings.ContainsAny(password, "0O1lI") {
			t.Fatalf("password contains an ambiguous character: %q", password)
		}
		if seen[password] {
			t.Fatal("random password repeated — the alphabet/rng is broken")
		}
		seen[password] = true
	}
	if _, err := randomPassword(7); err == nil {
		t.Fatal("passwords below 8 characters must be rejected")
	}
}

func TestRandomHexShape(t *testing.T) {
	value := randomHex(16)
	if len(value) != 32 {
		t.Fatalf("randomHex(16) length = %d, want 32", len(value))
	}
	if strings.ToLower(value) != value {
		t.Fatal("randomHex must be lowercase")
	}
}
