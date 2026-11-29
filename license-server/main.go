// Command license-server is the companion grant server for FengYu's recurring
// authorization guard. See server.go for the wire protocol, ledger.go for the query
// command, and README.md for build/run/key-pairing instructions.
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
	"strings"
	"syscall"
	"time"
)

// Environment variable carrying the grant signing key when --mac-key is not used.
const macKeyEnv = "FENGYU_LICENSE_MAC_KEY"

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
	fmt.Fprint(w, `license-server — grant server for FengYu's recurring authorization guard

Usage:
  license-server serve [flags]   run the grant server (default when no subcommand)
  license-server grants [flags]  summarize per-client grant history from the ledger
  license-server ban <identity> [--note …]   ban a machine code / client id / IP
  license-server unban <identity>            lift a ban
  license-server bans [--json]               list banned identities
  license-server help            this help

Run "license-server <command> -h" for the full flag lists.
`)
}

func runServe(args []string) {
	fs := flag.NewFlagSet("serve", flag.ExitOnError)
	listen := fs.String("listen", ":8443", "listen address (host:port)")
	path := fs.String("path", "/v1/grant", "grant endpoint path (must match the URL baked into the client)")
	macKeyHex := fs.String("mac-key", "", "grant signing key, 64 hex chars (falls back to $"+macKeyEnv+")")
	grant := fs.Duration("grant", 720*time.Hour, "authorization period per successful exchange (default: 30 days)")
	ratePerMinute := fs.Int("rate-per-minute", 30, "grant requests allowed per client IP per minute")
	burst := fs.Int("burst", 10, "token-bucket burst per client IP")
	tlsCert := fs.String("tls-cert", "", "TLS certificate PEM (production)")
	tlsKey := fs.String("tls-key", "", "TLS private key PEM")
	ledger := fs.String("ledger", "grants.jsonl", "JSON-lines ledger of successful grants (query with `grants`; empty disables recording)")
	bansPath := fs.String("bans", "bans.jsonl", "ban list consulted on every grant (manage with `ban`/`unban`/`bans`; empty disables banning)")
	if err := fs.Parse(args); err != nil {
		os.Exit(2)
	}

	key, err := loadKey(*macKeyHex)
	if err != nil {
		log.Fatalf("license-server: %v", err)
	}
	if *grant <= 0 {
		log.Fatalf("license-server: --grant must be positive, got %s", *grant)
	}

	srv := &GrantServer{
		macKey:     key,
		grant:      *grant,
		limiter:    newRateLimiter(*ratePerMinute, *burst),
		bans:       &banSet{path: *bansPath},
		ledgerPath: *ledger,
	}
	httpServer := &http.Server{
		Addr:              *listen,
		Handler:           srv.routes(*path),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       10 * time.Second,
		WriteTimeout:      10 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	go func() {
		<-ctx.Done()
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = httpServer.Shutdown(shutdownCtx)
	}()

	log.Printf("license-server: listening on %s (path %s, grant period %s, tls=%v, ledger=%s, bans=%s)",
		*listen, *path, *grant, *tlsCert != "", *ledger, *bansPath)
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
