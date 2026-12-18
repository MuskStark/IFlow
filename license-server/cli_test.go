// CLI subcommand tests for admin-add / admin-passwd: they must create/reset
// admins in fleet.json and print the one-time password exactly once (to the
// caller's stdout, never to a log).
package main

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestAdminAddAndPasswdCLI(t *testing.T) {
	dir := t.TempDir()

	// admin-add creates a fresh fleet.json when none exists and prints one password.
	var out, errOut bytes.Buffer
	code := runAdminAdd([]string{"--data-dir", dir, "--role", "owner", "ops2"}, &out, &errOut)
	if code != 0 {
		t.Fatalf("admin-add exit = %d (stderr: %s)", code, errOut.String())
	}
	added := out.String()
	if !strings.Contains(added, "created admin ops2 (role owner)") || !strings.Contains(added, "one-time password: ") {
		t.Fatalf("admin-add output unexpected: %q", added)
	}
	if strings.Count(added, "one-time password") != 1 {
		t.Fatalf("password must print exactly once: %q", added)
	}
	if strings.Contains(errOut.String(), "one-time password") {
		t.Fatal("the one-time password must never reach stderr")
	}

	fleet, err := openFleetState(fleetOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("reopen: %v", err)
	}
	admin := fleet.adminByUsername("ops2")
	if admin == nil || admin.Role != roleOwner || !admin.MustChangePassword {
		t.Fatalf("stored admin wrong: %+v", admin)
	}
	_ = fleet.Close()

	// Adding the same user again fails.
	out.Reset()
	errOut.Reset()
	if code := runAdminAdd([]string{"--data-dir", dir, "ops2"}, &out, &errOut); code == 0 {
		t.Fatal("duplicate admin-add must fail")
	}

	// admin-passwd resets the password and prints a new one.
	out.Reset()
	errOut.Reset()
	code = runAdminPasswd([]string{"--data-dir", dir, "ops2"}, &out, &errOut)
	if code != 0 {
		t.Fatalf("admin-passwd exit = %d (stderr: %s)", code, errOut.String())
	}
	reset := out.String()
	if !strings.Contains(reset, "reset password for admin ops2") || !strings.Contains(reset, "one-time password is: ") {
		t.Fatalf("admin-passwd output unexpected: %q", reset)
	}
	firstLine := func(s, marker string) string {
		tail := s[strings.Index(s, marker)+len(marker):]
		if nl := strings.IndexAny(tail, "\r\n"); nl >= 0 {
			tail = tail[:nl]
		}
		return strings.TrimSpace(tail)
	}
	oldPassword := firstLine(added, "one-time password: ")
	newPassword := firstLine(reset, "one-time password is: ")
	if oldPassword == newPassword {
		t.Fatal("admin-passwd must generate a new password")
	}

	fleet2, err := openFleetState(fleetOptions{DataDir: dir})
	if err != nil {
		t.Fatalf("reopen after passwd: %v", err)
	}
	reset2 := fleet2.adminByUsername("ops2")
	if reset2 == nil || !reset2.MustChangePassword {
		t.Fatalf("reset admin wrong: %+v", reset2)
	}
	if !verifyPassword(newPassword, reset2.Salt, reset2.Hash, reset2.Iterations) {
		t.Fatal("new password must verify against the stored hash")
	}
	if verifyPassword(oldPassword, reset2.Salt, reset2.Hash, reset2.Iterations) {
		t.Fatal("the old password must stop working")
	}
	_ = fleet2.Close()

	// Missing user and bad username are reported cleanly.
	if code := runAdminPasswd([]string{"--data-dir", dir, "ghost"}, &bytes.Buffer{}, &bytes.Buffer{}); code == 0 {
		t.Fatal("passwd for unknown user must fail")
	}
	if code := runAdminAdd([]string{"--data-dir", dir, "bad name!"}, &bytes.Buffer{}, &bytes.Buffer{}); code == 0 {
		t.Fatal("invalid username must fail")
	}

	// The corrupt-file refusal also covers the CLI path.
	corruptDir := t.TempDir()
	_ = os.WriteFile(filepath.Join(corruptDir, "fleet.json"), []byte("{not json"), 0o600)
	if code := runAdminAdd([]string{"--data-dir", corruptDir, "temp-admin"}, &bytes.Buffer{}, &bytes.Buffer{}); code != 1 {
		t.Fatal("admin-add on a corrupt fleet.json must exit non-zero")
	}
}
