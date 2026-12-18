// Command license-server is the companion server for FengYu's recurring
// authorization guard (循环授权) and the iFlow fleet cloud control center. See
// server.go for the grant protocol, fleetapi.go for the terminal API (docs/
// fleet-protocol.md §2), adminapi.go for the console admin API (§3), and README.md
// for build/run/key-pairing instructions.
package main

import (
	"context"
	"encoding/hex"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
)

// Environment variable carrying the grant signing key when --mac-key is not used.
const macKeyEnv = "FENGYU_LICENSE_MAC_KEY"

// fleetAdvanceInterval drives the background sweep (command expiry, session ends,
// rollout batch progression).
const fleetAdvanceInterval = 10 * time.Second

func main() {
	args := os.Args[1:]
	if len(args) > 0 && !strings.HasPrefix(args[0], "-") {
		switch args[0] {
		case "serve":
			runServe(args[1:])
			return
		case "grants":
			os.Exit(runGrants(args[1:], os.Stdout, os.Stderr))
		case "ban":
			os.Exit(runBan(args[1:], os.Stdout, os.Stderr))
		case "unban":
			os.Exit(runUnban(args[1:], os.Stdout, os.Stderr))
		case "bans":
			os.Exit(runBans(args[1:], os.Stdout, os.Stderr))
		case "admin-add":
			os.Exit(runAdminAdd(args[1:], os.Stdout, os.Stderr))
		case "admin-passwd":
			os.Exit(runAdminPasswd(args[1:], os.Stdout, os.Stderr))
		case "help", "-h", "--help":
			usage(os.Stdout)
			return
		default:
			fmt.Fprintf(os.Stderr, "license-server: unknown command %q\n\n", args[0])
			usage(os.Stderr)
			os.Exit(2)
		}
	}
	// Bare invocation (no subcommand, possibly global flags) stays `serve` — the
	// original single-mode entry point.
	runServe(args)
}

func usage(w io.Writer) {
	fmt.Fprint(w, `license-server — grant server and fleet control center for FengYu

Usage:
  license-server serve [flags]        run the server (default when no subcommand):
                                      grant exchange + fleet terminal API + admin console
  license-server grants [flags]       summarize per-client grant history from the ledger
  license-server ban <identity> [--note …]   ban a machine code / client id / IP
  license-server unban <identity>            lift a ban
  license-server bans [--json]               list banned identities
  license-server admin-add <user> [--role owner|operator]   create a console admin (prints a one-time password)
  license-server admin-passwd <user>  reset a console admin's password (prints a new one-time password)
  license-server help                 this help

Run "license-server <command> -h" for the full flag lists.
`)
}

// resolveDataDir maps the --data-dir flag to an absolute directory: the flag value
// when given, otherwise the directory of the executable (matching the deployed
// layout where grants.jsonl/bans.jsonl sit next to the binary), falling back to the
// working directory when the executable path cannot be resolved.
func resolveDataDir(flagValue string) (string, error) {
	if flagValue != "" {
		return filepath.Abs(flagValue)
	}
	exe, err := os.Executable()
	if err != nil {
		return os.Getwd()
	}
	return filepath.Dir(exe), nil
}

// applyDataDirDefaults rewrites the ledger/bans flag values to sit inside the data
// dir unless the operator explicitly passed them.
func applyDataDirDefaults(fs *flag.FlagSet, dataDir string, ledger, bans *string) {
	var explicitLedger, explicitBans bool
	fs.Visit(func(f *flag.Flag) {
		switch f.Name {
		case "ledger":
			explicitLedger = true
		case "bans":
			explicitBans = true
		}
	})
	if !explicitLedger {
		*ledger = filepath.Join(dataDir, "grants.jsonl")
	}
	if !explicitBans {
		*bans = filepath.Join(dataDir, "bans.jsonl")
	}
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", ":8443", "listen address (host:port)")
	path := fs.String("path", "/v1/grant", "grant endpoint path (must match the URL baked into the client)")
	macKeyHex := fs.String("mac-key", "", "grant/fleet signing key, 64 hex chars (falls back to $"+macKeyEnv+")")
	grant := fs.Duration("grant", 720*time.Hour, "authorization period per successful exchange (default: 30 days)")
	ratePerMinute := fs.Int("rate-per-minute", 30, "grant requests allowed per client IP per minute")
	burst := fs.Int("burst", 10, "token-bucket burst per client IP")
	tlsCert := fs.String("tls-cert", "", "TLS certificate PEM (production)")
	tlsKey := fs.String("tls-key", "", "TLS private key PEM")
	dataDirFlag := fs.String("data-dir", "", "state directory for fleet.json, grants/bans ledgers, packages/ and logs/ (default: the directory of the executable)")
	ledger := fs.String("ledger", "", "JSON-lines ledger of successful grants (default <data-dir>/grants.jsonl; empty disables recording)")
	bansPath := fs.String("bans", "", "ban list consulted on every grant (default <data-dir>/bans.jsonl; empty disables banning)")
	if err := fs.Parse(args); err != nil {
		os.Exit(2)
	}

	dataDir, err := resolveDataDir(*dataDirFlag)
	if err != nil {
		log.Fatalf("license-server: cannot resolve data dir: %v", err)
	}
	applyDataDirDefaults(fs, dataDir, ledger, bansPath)

	key, err := loadKey(*macKeyHex)
	if err != nil {
		log.Fatalf("license-server: %v", err)
	}
	if *grant <= 0 {
		log.Fatalf("license-server: --grant must be positive, got %s", *grant)
	}

	fleet, err := openFleetState(fleetOptions{
		DataDir:    dataDir,
		MacKey:     key,
		LedgerPath: *ledger,
		BansPath:   *bansPath,
	})
	if err != nil {
		// Includes the corrupt-fleet.json refusal with the kept-aside path.
		log.Fatalf("license-server: %v", err)
	}
	if err := fleet.ensureBootstrapAdmin(os.Stderr); err != nil {
		log.Fatalf("license-server: bootstrap admin: %v", err)
	}

	srv := &GrantServer{
		macKey:     key,
		grant:      *grant,
		limiter:    newRateLimiter(*ratePerMinute, *burst),
		bans:       &banSet{path: *bansPath},
		ledgerPath: *ledger,
		fleet:      fleet,
	}
	httpServer := &http.Server{
		Addr:              *listen,
		Handler:           srv.routes(*path),
		ReadHeaderTimeout: 5 * time.Second,
		IdleTimeout:       120 * time.Second,
		// Read/Write timeouts are set per handler (see setDeadline) so large
		// package uploads/downloads get a longer window than tiny grant bodies.
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		ticker := time.NewTicker(fleetAdvanceInterval)
		defer ticker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-ticker.C:
				fleet.advance()
			}
		}
	}()
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
		// Graceful shutdown writes the fleet state and closes the log files.
		if err := fleet.Close(); err != nil {
			log.Printf("license-server: shutdown state save failed: %v", err)
		}
	}()

	log.Printf("license-server: listening on %s (path %s, grant period %s, tls=%v, ledger=%s, bans=%s, data-dir=%s)",
		*listen, *path, *grant, *tlsCert != "", *ledger, *bansPath, dataDir)
	var serveErr error
	switch {
	case *tlsCert != "" && *tlsKey != "":
		serveErr = httpServer.ListenAndServeTLS(*tlsCert, *tlsKey)
	case *tlsCert != "" || *tlsKey != "":
		log.Fatal("license-server: --tls-cert and --tls-key must be set together")
	default:
		log.Printf("license-server: WARN plain HTTP — pass --tls-cert/--tls-key in production " +
			"(or terminate TLS at a reverse proxy)")
		serveErr = httpServer.ListenAndServe()
	}
	if serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
		log.Fatalf("license-server: %v", serveErr)
	}
}

// runAdminAdd implements `admin-add <user> [--role owner|operator] [--data-dir …]`:
// creates a console admin and prints a one-time password. Run it while the server
// is stopped (or use POST /api/admin/admins on a live server).
func runAdminAdd(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("admin-add", flag.ExitOnError)
	dataDirFlag := fs.String("data-dir", "", "state directory holding fleet.json (default: the directory of the executable)")
	role := fs.String("role", "operator", "role for the new admin: owner or operator")
	positional, err := parseWithPositionals(fs, args)
	if err != nil {
		return 2
	}
	if len(positional) != 1 {
		fmt.Fprintln(stderr, "license-server admin-add: exactly one username argument is required")
		return 2
	}
	username := strings.TrimSpace(positional[0])
	if !fleetIDPattern.MatchString(username) {
		fmt.Fprintln(stderr, "license-server admin-add: invalid username (3-128 chars of [A-Za-z0-9._@:-])")
		return 2
	}
	if !adminRoles[*role] {
		fmt.Fprintln(stderr, "license-server admin-add: --role must be owner or operator")
		return 2
	}
	var password string
	_, code := adminMutationCLI(*dataDirFlag, stderr, func(f *FleetState) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		if _, exists := f.data.Admins[username]; exists {
			return fmt.Errorf("admin %q already exists", username)
		}
		generated, err := randomPassword(20)
		if err != nil {
			return err
		}
		password = generated
		_, err = f.createAdminLocked(username, password, *role, true)
		return err
	})
	if code != 0 {
		return code
	}
	fmt.Fprintf(stdout, "created admin %s (role %s) with the one-time password: %s\n", username, *role, password)
	fmt.Fprintln(stdout, "The password must be changed via POST /api/admin/password on first login.")
	return 0
}

// runAdminPasswd implements `admin-passwd <user> [--data-dir …]`: resets an admin's
// password to a freshly generated one-time value (the old password stops working).
func runAdminPasswd(args []string, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("admin-passwd", flag.ExitOnError)
	dataDirFlag := fs.String("data-dir", "", "state directory holding fleet.json (default: the directory of the executable)")
	positional, err := parseWithPositionals(fs, args)
	if err != nil {
		return 2
	}
	if len(positional) != 1 {
		fmt.Fprintln(stderr, "license-server admin-passwd: exactly one username argument is required")
		return 2
	}
	username := strings.TrimSpace(positional[0])
	var password string
	_, code := adminMutationCLI(*dataDirFlag, stderr, func(f *FleetState) error {
		f.mu.Lock()
		defer f.mu.Unlock()
		admin := f.data.Admins[username]
		if admin == nil {
			return fmt.Errorf("admin %q does not exist", username)
		}
		generated, err := randomPassword(20)
		if err != nil {
			return err
		}
		password = generated
		salt, err := hex.DecodeString(randomHex(8))
		if err != nil {
			return err
		}
		hash, err := passwordHash(password, salt, f.hashIterations)
		if err != nil {
			return err
		}
		admin.Salt = hex.EncodeToString(salt)
		admin.Hash = hash
		admin.Iterations = f.hashIterations
		admin.MustChangePassword = true
		return nil
	})
	if code != 0 {
		return code
	}
	fmt.Fprintf(stdout, "reset password for admin %s; the new one-time password is: %s\n", username, password)
	fmt.Fprintln(stdout, "The password must be changed via POST /api/admin/password on first login.")
	return 0
}

// adminMutationCLI opens the fleet state, applies a mutation under the state mutex
// and saves. One-time passwords are printed by the caller exactly once — never
// logged.
func adminMutationCLI(dataDirFlag string, stderr io.Writer, mutate func(*FleetState) error) (struct{}, int) {
	dataDir, err := resolveDataDir(dataDirFlag)
	if err != nil {
		fmt.Fprintf(stderr, "license-server: cannot resolve data dir: %v\n", err)
		return struct{}{}, 1
	}
	fleet, err := openFleetState(fleetOptions{DataDir: dataDir})
	if err != nil {
		fmt.Fprintf(stderr, "license-server: %v\n", err)
		return struct{}{}, 1
	}
	defer fleet.Close()
	if err := mutate(fleet); err != nil {
		fmt.Fprintf(stderr, "license-server: %v\n", err)
		return struct{}{}, 1
	}
	if err := fleet.save(); err != nil {
		fmt.Fprintf(stderr, "license-server: saving fleet.json failed: %v\n", err)
		return struct{}{}, 1
	}
	return struct{}{}, 0
}

func loadKey(flagHex string) ([]byte, error) {
	keyHex := strings.TrimSpace(flagHex)
	if keyHex == "" {
		keyHex = strings.TrimSpace(os.Getenv(macKeyEnv))
	}
	if keyHex == "" {
		return nil, fmt.Errorf("no signing key: pass --mac-key or set $%s (64 hex chars; the SAME "+
			"value as license.mac-key in FengYu/license-build.properties)", macKeyEnv)
	}
	if len(keyHex) != 64 {
		return nil, fmt.Errorf("mac key must be 64 hex chars (32 bytes), got %d chars", len(keyHex))
	}
	key, err := hex.DecodeString(keyHex)
	if err != nil {
		return nil, fmt.Errorf("mac key is not valid hex: %v", err)
	}
	return key, nil
}
