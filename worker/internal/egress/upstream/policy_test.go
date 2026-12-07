package upstream

import (
	"context"
	"errors"
	"net/netip"
	"slices"
	"testing"
)

var allowAll = []netip.Prefix{netip.MustParsePrefix("0.0.0.0/0"), netip.MustParsePrefix("::/0")}

// staticLookup answers every name with answers and counts calls.
func staticLookup(calls *int, answers ...string) func(context.Context, string) ([]string, error) {
	return func(context.Context, string) ([]string, error) {
		*calls++
		return answers, nil
	}
}

func wantKind(t *testing.T, err error, kind Kind) *Error {
	t.Helper()
	var ue *Error
	if !errors.As(err, &ue) {
		t.Fatalf("err = %v (%T), want *Error{Kind: %v}", err, err, kind)
	}
	if ue.Kind != kind {
		t.Fatalf("Kind = %v, want %v", ue.Kind, kind)
	}
	return ue
}

func TestProxyAddrPolicy(t *testing.T) {
	self := netip.MustParseAddr("203.0.113.9")
	hardDenied := []string{
		"169.254.169.254", "127.0.0.1", "::1", "fe80::1", "fd00:ec2::254",
		"0.0.0.0", "::", "0.1.2.3", "224.0.0.1", "ff02::1", "255.255.255.255",
		"::ffff:127.0.0.1", "::ffff:169.254.169.254", "::127.0.0.1",
		"64:ff9b::a9fe:a9fe", "2002:7f00:1::1", "203.0.113.9", "::ffff:203.0.113.9",
		"fe80::1%eth0",
	}
	pol := AddrPolicy{Allow: allowAll, Self: []netip.Addr{self}}
	for _, a := range hardDenied {
		var calls int
		got, err := pol.Resolve(context.Background(), staticLookup(&calls, a), "proxy.example.com")
		if got != nil {
			t.Errorf("%s via name: got %v, want refused", a, got)
		}
		wantKind(t, err, ProxyPolicy)
		got, err = pol.Resolve(context.Background(), staticLookup(&calls), a)
		if got != nil {
			t.Errorf("%s literal: got %v, want refused", a, got)
		}
		wantKind(t, err, ProxyPolicy)
	}

	private := "10.0.0.5"
	var calls int
	if _, err := (AddrPolicy{}).Resolve(context.Background(), staticLookup(&calls, private), "proxy.example.com"); err == nil {
		t.Errorf("%s accepted without allow", private)
	} else {
		wantKind(t, err, ProxyPolicy)
	}
	allow10 := AddrPolicy{Allow: []netip.Prefix{netip.MustParsePrefix("10.0.0.0/8")}}
	got, err := allow10.Resolve(context.Background(), staticLookup(&calls, private), "proxy.example.com")
	if err != nil || !slices.Equal(got, []netip.Addr{netip.MustParseAddr(private)}) {
		t.Errorf("10.0.0.5 with allow 10/8: got %v, %v", got, err)
	}
	got, err = allow10.Resolve(context.Background(), staticLookup(&calls, "::ffff:10.0.0.5"), "proxy.example.com")
	if err != nil || !slices.Equal(got, []netip.Addr{netip.MustParseAddr(private)}) {
		t.Errorf("mapped 10.0.0.5 with allow 10/8: got %v, %v (want unmapped)", got, err)
	}

	calls = 0
	deny := AddrPolicy{Allow: allowAll, DenyHosts: []string{"blocked.example.com"}}
	for _, name := range []string{
		"metadata.google.internal", "Metadata.Google.Internal.", "instance-data",
		"blocked.example.com", "BLOCKED.example.com.",
	} {
		_, err := deny.Resolve(context.Background(), staticLookup(&calls, "203.0.113.5"), name)
		wantKind(t, err, ProxyPolicy)
	}
	if calls != 0 {
		t.Errorf("lookup called %d times for names refused by name", calls)
	}
}

func TestProxyAddrMixedAnswers(t *testing.T) {
	var calls int
	lookup := staticLookup(&calls,
		"10.0.0.1", "203.0.113.5", "127.0.0.1", "169.254.169.254",
		"2001:db8::1", "203.0.113.5", "not-an-ip", "fe80::1%eth0",
	)
	got, err := (AddrPolicy{}).Resolve(context.Background(), lookup, "proxy.example.com")
	want := []netip.Addr{netip.MustParseAddr("203.0.113.5"), netip.MustParseAddr("2001:db8::1")}
	if err != nil || !slices.Equal(got, want) {
		t.Fatalf("mixed answers: got %v, %v; want %v", got, err, want)
	}

	allPrivate := staticLookup(&calls, "10.0.0.1", "127.0.0.1", "192.168.1.1")
	got, err = (AddrPolicy{}).Resolve(context.Background(), allPrivate, "proxy.example.com")
	if got != nil {
		t.Fatalf("all-private answers: got %v, want none", got)
	}
	e := wantKind(t, err, ProxyPolicy)
	if e.Error() != "upstream proxy: proxy policy" {
		t.Errorf("Error() = %q", e.Error())
	}
}

func TestProxyAddrLookupFailure(t *testing.T) {
	lookup := func(context.Context, string) ([]string, error) {
		return nil, errors.New("lookup proxy.example.com: no such host")
	}
	_, err := (AddrPolicy{}).Resolve(context.Background(), lookup, "proxy.example.com")
	e := wantKind(t, err, ProxyUnreachable)
	if !e.ProxyLevel() {
		t.Error("lookup failure must be proxy-level")
	}
	_, err = (AddrPolicy{}).Resolve(context.Background(), func(context.Context, string) ([]string, error) {
		return nil, nil
	}, "proxy.example.com")
	wantKind(t, err, ProxyPolicy)
}
