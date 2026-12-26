package main

import (
	"bufio"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"io"
	"math/big"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"tailscale.com/net/netns"
	"tailscale.com/tailcfg"
	"tailscale.com/tsnet"
	"tailscale.com/tstest/integration"
	"tailscale.com/tstest/integration/testcontrol"
	"tailscale.com/types/logger"
)

func node(t *testing.T, control, name string) *tsnet.Server {
	t.Helper()
	s := &tsnet.Server{Dir: t.TempDir(), Hostname: name, ControlURL: control, UserLogf: logger.Discard, Logf: logger.Discard}
	if err := s.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { s.Close() })
	return s
}

// selfSigned stands in for the certificate a real network gets from Let's Encrypt.
func selfSigned(t *testing.T) *tls.Certificate {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	c := &x509.Certificate{SerialNumber: big.NewInt(1), NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, c, c, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return &tls.Certificate{Certificate: [][]byte{der}, PrivateKey: key}
}

func expect(t *testing.T, got <-chan status, state string) status {
	t.Helper()
	deadline := time.After(30 * time.Second)
	for {
		select {
		case st := <-got:
			if st.State == state {
				return st
			}
			if st.State != "starting" {
				t.Fatalf("got %+v while waiting for %q", st, state)
			}
		case <-deadline:
			t.Fatalf("no %q", state)
		}
	}
}

// From the first sign-in to another device opening the app, over a pretend Tailscale.
func TestSignInThenReachable(t *testing.T) {
	netns.SetEnabled(false)
	t.Cleanup(func() { netns.SetEnabled(true) })
	control := &testcontrol.Server{
		DERPMap:     integration.RunDERPAndSTUN(t, logger.Discard, "127.0.0.1"),
		DNSConfig:   &tailcfg.DNSConfig{Proxied: true},
		RequireAuth: true,
		Logf:        logger.Discard,
	}
	control.HTTPTestServer = httptest.NewUnstartedServer(control)
	control.HTTPTestServer.Start()
	t.Cleanup(control.HTTPTestServer.Close)

	gate := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("X-Yenae-Key") != "the-key" {
			http.Error(w, "no key", http.StatusForbidden)
			return
		}
		if r.Header.Get("Upgrade") == "websocket" {
			conn, _, _ := w.(http.Hijacker).Hijack()
			io.WriteString(conn, "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\nhello socket\n")
			conn.Close()
			return
		}
		io.WriteString(w, "app at "+r.Host)
	}))
	t.Cleanup(gate.Close)

	s := node(t, control.HTTPTestServer.URL, "yenae-pc")
	client, err := s.LocalClient()
	if err != nil {
		t.Fatal(err)
	}
	got := make(chan status, 100)
	var last status
	r := newRemote(s, client, strings.TrimPrefix(gate.URL, "http://"), "the-key", func(st status) {
		if st != last {
			last = st
			got <- st
		}
	})
	cert := selfSigned(t)
	r.allowHTTPS = func(context.Context) string { return "" }
	r.certificate = func(context.Context, string) error { return nil }
	r.getCert = func(*tls.ClientHelloInfo) (*tls.Certificate, error) { return cert, nil }
	ctx, stop := context.WithCancel(context.Background())
	done := make(chan struct{})
	go func() { r.run(ctx); close(done) }()
	t.Cleanup(func() { stop(); <-done })

	signIn := expect(t, got, "signIn")
	if !control.CompleteAuth(signIn.URL) {
		t.Fatalf("not a sign-in address: %s", signIn.URL)
	}
	if st := expect(t, got, "https"); st.URL == "" {
		t.Fatal("nowhere to allow secure addresses")
	}
	control.SetDNSConfig(&tailcfg.DNSConfig{Proxied: true, CertDomains: []string{"yenae-pc.example.ts.net"}})
	if st := expect(t, got, "on"); st.Address != "https://yenae-pc.example.ts.net" {
		t.Fatalf("address %q", st.Address)
	}

	phone := node(t, control.HTTPTestServer.URL, "phone")
	phoneClient, _ := phone.LocalClient()
	for phone.CertDomains() == nil {
		st, err := phoneClient.StatusWithoutPeers(ctx)
		if err != nil {
			t.Fatal(err)
		}
		if st.AuthURL != "" {
			control.CompleteAuth(st.AuthURL)
		}
		time.Sleep(200 * time.Millisecond)
	}
	ip, _ := s.TailscaleIPs()
	open := func(ctx context.Context) (net.Conn, error) { return phone.Dial(ctx, "tcp", ip.String()+":443") }
	browser := &http.Client{Timeout: 20 * time.Second, Transport: &http.Transport{
		DialContext:     func(ctx context.Context, _, _ string) (net.Conn, error) { return open(ctx) },
		TLSClientConfig: &tls.Config{InsecureSkipVerify: true},
	}}
	res, err := browser.Get("https://yenae-pc.example.ts.net/")
	if err != nil {
		t.Fatal(err)
	}
	body, _ := io.ReadAll(res.Body)
	if string(body) != "app at yenae-pc.example.ts.net" {
		t.Fatalf("got %q", body)
	}

	raw, err := open(ctx)
	if err != nil {
		t.Fatal(err)
	}
	conn := tls.Client(raw, &tls.Config{InsecureSkipVerify: true})
	defer conn.Close()
	io.WriteString(conn, "GET /ws HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	in := bufio.NewReader(conn)
	for {
		line, err := in.ReadString('\n')
		if err != nil {
			t.Fatalf("the socket didn't get through: %v", err)
		}
		if line == "hello socket\n" {
			break
		}
	}
}
