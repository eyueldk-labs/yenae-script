// yenae-remote puts Yenae Script on the person's own Tailscale network, so their other
// devices can open it. The engine downloads and starts it when remote access is turned on
// (packages/engine/src/remote.ts).
//
// It listens only inside that network, on https, and passes requests to the engine's gate on
// 127.0.0.1. It prints one JSON line whenever its status changes, stops when its input
// closes, and leaves the network for good on the line "logout".
package main

import (
	"bufio"
	"cmp"
	"context"
	"crypto/tls"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"
	"net/url"
	"os"
	"strings"
	"time"

	"tailscale.com/client/local"
	"tailscale.com/envknob"
	"tailscale.com/ipn"
	"tailscale.com/ipn/ipnstate"
	"tailscale.com/tsnet"
)

// status is what the engine reads. State is one of:
//
//	starting   connecting
//	signIn     the person signs in to Tailscale at URL
//	approve    their network's admin has to approve this computer, at URL
//	https      they allow secure addresses for their network at URL (once)
//	on         reachable at Address
//	error      Message says what went wrong; it keeps trying
//	loggedOut  this computer has left the network
type status struct {
	State   string `json:"state"`
	URL     string `json:"url,omitempty"`
	Address string `json:"address,omitempty"`
	Message string `json:"message,omitempty"`
}

const (
	machinesPage = "https://login.tailscale.com/admin/machines"
	dnsPage      = "https://login.tailscale.com/admin/dns"
)

type remote struct {
	server *tsnet.Server
	client *local.Client
	proxy  http.Handler
	report func(status)
	// allowHTTPS is where the person allows secure addresses for their network ("" when unknown).
	allowHTTPS func(context.Context) string
	// certificate gets the certificate for this computer's address.
	certificate func(context.Context, string) error
	getCert     func(*tls.ClientHelloInfo) (*tls.Certificate, error)

	serving   bool
	certified string
	retryCert time.Time
	askLogin  time.Time
	httpsURL  string
}

func main() {
	dir := flag.String("dir", "", "folder for this computer's place in the network")
	to := flag.String("to", "", "the engine's gate, 127.0.0.1:port")
	name := flag.String("name", "yenae-script", "this computer's name in the network")
	flag.Parse()
	if *dir == "" || *to == "" {
		flag.Usage()
		os.Exit(2)
	}
	// The person's network activity isn't sent to Tailscale as support logs.
	envknob.SetNoLogsNoSupport()

	s := &tsnet.Server{Dir: *dir, Hostname: *name, UserLogf: func(string, ...any) {}, Logf: func(string, ...any) {}}
	if err := s.Start(); err != nil {
		log.Fatal(err)
	}
	client, err := s.LocalClient()
	if err != nil {
		log.Fatal(err)
	}
	r := newRemote(s, client, *to, os.Getenv("YENAE_REMOTE_KEY"), reporter(os.Stdout))

	ctx, stop := context.WithCancel(context.Background())
	go func() {
		defer stop()
		in := bufio.NewScanner(os.Stdin)
		for in.Scan() {
			if in.Text() != "logout" {
				continue
			}
			out, cancel := context.WithTimeout(ctx, 15*time.Second)
			err := client.Logout(out)
			cancel()
			if err != nil {
				r.report(status{State: "error", Message: "Couldn't sign out: " + err.Error()})
				continue
			}
			r.report(status{State: "loggedOut"})
			return
		}
	}()
	r.run(ctx)
	s.Close()
}

// reporter prints a status when it differs from the one before.
func reporter(w io.Writer) func(status) {
	var last status
	return func(st status) {
		if st == last {
			return
		}
		last = st
		line, _ := json.Marshal(st)
		fmt.Fprintf(w, "%s\n", line)
	}
}

func newRemote(s *tsnet.Server, client *local.Client, to, key string, report func(status)) *remote {
	return &remote{
		server: s,
		client: client,
		proxy:  gateProxy(to, key),
		report: report,
		allowHTTPS: func(ctx context.Context) string {
			q, err := client.QueryFeature(ctx, "serve")
			if err != nil {
				return ""
			}
			return q.URL
		},
		certificate: func(ctx context.Context, domain string) error {
			_, _, err := client.CertPair(ctx, domain)
			return err
		},
		getCert: client.GetCertificate,
	}
}

// gateProxy passes requests (and WebSockets) to the engine's gate. The key shows the gate
// that they came through here and not from a page or program on this computer.
func gateProxy(to, key string) http.Handler {
	target := &url.URL{Scheme: "http", Host: to}
	return &httputil.ReverseProxy{
		Rewrite: func(p *httputil.ProxyRequest) {
			p.SetURL(target)
			p.Out.Host = p.In.Host
			p.Out.Header.Set("X-Yenae-Key", key)
		},
		FlushInterval: -1,
		ErrorLog:      log.New(io.Discard, "", 0),
		ErrorHandler: func(w http.ResponseWriter, _ *http.Request, _ error) {
			http.Error(w, "Yenae Script is restarting. Try again in a moment.", http.StatusBadGateway)
		},
	}
}

// run follows the network's state until ctx ends.
func (r *remote) run(ctx context.Context) {
	r.report(status{State: "starting"})
	for {
		wait := time.Second
		st, err := r.client.StatusWithoutPeers(ctx)
		if err == nil {
			next := r.step(ctx, st)
			r.report(next)
			if next.State == "on" {
				wait = 5 * time.Second
			}
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(wait):
		}
	}
}

// step does what the network's state calls for and says how things are.
func (r *remote) step(ctx context.Context, st *ipnstate.Status) status {
	switch st.BackendState {
	case ipn.NeedsLogin.String():
		if st.AuthURL != "" {
			return status{State: "signIn", URL: st.AuthURL}
		}
		// Signed out from elsewhere, or the sign-in ran out: ask for a new address to sign in at.
		if time.Now().After(r.askLogin) {
			r.askLogin = time.Now().Add(20 * time.Second)
			if err := r.client.StartLoginInteractive(ctx); err != nil {
				return status{State: "error", Message: "Couldn't reach Tailscale: " + err.Error()}
			}
		}
		return status{State: "starting"}
	case ipn.NeedsMachineAuth.String():
		return status{State: "approve", URL: machinesPage}
	case ipn.Running.String():
	default:
		return status{State: "starting"}
	}

	if len(st.CertDomains) == 0 {
		if r.httpsURL == "" {
			r.httpsURL = cmp.Or(r.allowHTTPS(ctx), dnsPage)
		}
		return status{State: "https", URL: r.httpsURL}
	}
	r.httpsURL = ""

	domain := st.CertDomains[0]
	if r.certified != domain {
		if time.Now().Before(r.retryCert) {
			return status{State: "error", Message: "Couldn't get this computer's secure address yet. Trying again in a minute."}
		}
		r.report(status{State: "starting"})
		get, cancel := context.WithTimeout(ctx, 2*time.Minute)
		err := r.certificate(get, domain)
		cancel()
		if err != nil {
			log.Printf("certificate for %s: %v", domain, err)
			r.retryCert = time.Now().Add(time.Minute)
			return status{State: "error", Message: "Couldn't get this computer's secure address yet. Trying again in a minute."}
		}
		r.certified = domain
	}
	if !r.serving {
		if err := r.serve(); err != nil {
			return status{State: "error", Message: "Couldn't start listening: " + err.Error()}
		}
		r.serving = true
	}
	return status{State: "on", Address: "https://" + domain}
}

// serve listens inside the network: https for the app, and http only to send browsers there.
func (r *remote) serve() error {
	secure, err := r.server.Listen("tcp", ":443")
	if err != nil {
		return err
	}
	plain, err := r.server.Listen("tcp", ":80")
	if err != nil {
		secure.Close()
		return err
	}
	redirect := http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
		http.Redirect(w, req, "https://"+r.certified+req.URL.RequestURI(), http.StatusFound)
	})
	go listen(plain, redirect)
	go listen(tls.NewListener(secure, &tls.Config{GetCertificate: r.getCert, MinVersion: tls.VersionTLS12}), r.proxy)
	return nil
}

func listen(ln net.Listener, h http.Handler) {
	srv := &http.Server{Handler: h, ReadHeaderTimeout: 15 * time.Second, ErrorLog: log.New(io.Discard, "", 0)}
	if err := srv.Serve(ln); err != nil && !errors.Is(err, net.ErrClosed) && !strings.Contains(err.Error(), "closed") {
		log.Printf("stopped listening: %v", err)
	}
}
