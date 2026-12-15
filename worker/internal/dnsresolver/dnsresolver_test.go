package dnsresolver

import (
	"reflect"
	"testing"
)

func TestParseOverride(t *testing.T) {
	got, err := ParseOverride(" 10.0.0.2 , 10.0.0.3:5353,::1 ")
	if err != nil {
		t.Fatalf("ParseOverride: %v", err)
	}
	want := []string{"10.0.0.2:53", "10.0.0.3:5353", "[::1]:53"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("ParseOverride = %v, want %v", got, want)
	}
}

func TestParseOverrideRejectsNonIP(t *testing.T) {
	for _, bad := range []string{
		"dns.example.com",
		"10.0.0.2:0",
		"10.0.0.2:70000",
		"10.0.0.2 -sr",
		"10.0.0.2;id",
		",",
	} {
		if _, err := ParseOverride(bad); err == nil {
			t.Errorf("ParseOverride(%q) accepted a non-IP resolver", bad)
		}
	}
}

func TestExplicit(t *testing.T) {
	cases := map[string]string{
		"":                       "",
		"off":                    "",
		"OFF":                    "",
		"not-an-ip":              "",
		"10.0.0.2":               "10.0.0.2:53",
		"10.0.0.2, 1.1.1.1:5353": "10.0.0.2:53,1.1.1.1:5353",
	}
	for in, want := range cases {
		if got := Explicit(in); got != want {
			t.Errorf("Explicit(%q) = %q, want %q", in, got, want)
		}
	}
}
