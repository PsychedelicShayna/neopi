package registry

import (
	"database/sql"
	"errors"
	"path/filepath"
	"testing"
)

func openTest(t *testing.T) *Registry {
	t.Helper()
	r, err := Open(filepath.Join(t.TempDir(), "core.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = r.Close() })
	return r
}

func TestNameUniqueness(t *testing.T) {
	r := openTest(t)
	a := Agent{ID: "a1", Name: "Anika", RoomID: "r1", Engine: "hosted", CreatedAt: "t"}
	if err := r.CreateAgent(a); err != nil {
		t.Fatal(err)
	}
	b := a
	b.ID = "a2"
	if err := r.CreateAgent(b); !errors.Is(err, ErrNameTaken) {
		t.Fatalf("duplicate name err = %v, want ErrNameTaken", err)
	}
}

func TestReceiptRoundTrip(t *testing.T) {
	r := openTest(t)
	rc := Receipt{Principal: "op", Target: "room1", OpID: "op1", PayloadHash: "h", Seq: 7}
	if err := r.PutReceipt(rc); err != nil {
		t.Fatal(err)
	}
	if err := r.PutReceipt(rc); !errors.Is(err, ErrReceiptExists) {
		t.Fatalf("second put err = %v, want ErrReceiptExists", err)
	}
	got, err := r.GetReceipt("op", "room1", "op1")
	if err != nil {
		t.Fatal(err)
	}
	if got != rc {
		t.Fatalf("receipt = %+v, want %+v", got, rc)
	}
	if _, err := r.GetReceipt("op", "room1", "nope"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing receipt err = %v, want ErrNoRows", err)
	}
}

func TestGateAllowAndGrants(t *testing.T) {
	r := openTest(t)
	if err := r.RecordGateAllow("a1", "call1", "allowed", "tok", "t"); err != nil {
		t.Fatal(err)
	}
	d, err := r.GateDecision("a1", "call1")
	if err != nil || d != "allowed" {
		t.Fatalf("decision = %q, %v", d, err)
	}
	if _, err := r.GateDecision("a1", "missing"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("missing gate err = %v, want ErrNoRows", err)
	}
	ok, err := r.HasGrant("op", "agent", "a1", "journal")
	if err != nil || ok {
		t.Fatalf("grant before = %v, %v", ok, err)
	}
	if err := r.Grant("op", "agent", "a1", "journal"); err != nil {
		t.Fatal(err)
	}
	ok, err = r.HasGrant("op", "agent", "a1", "journal")
	if err != nil || !ok {
		t.Fatalf("grant after = %v, %v", ok, err)
	}
}

func TestRevokeRemovesOnlyThatGrant(t *testing.T) {
	r := openTest(t)
	for _, kind := range []string{"journal", "preview"} {
		if err := r.Grant("guest", "agent", "a1", kind); err != nil {
			t.Fatal(err)
		}
	}
	if err := r.Revoke("guest", "agent", "a1", "preview"); err != nil {
		t.Fatal(err)
	}
	if ok, err := r.HasGrant("guest", "agent", "a1", "preview"); err != nil || ok {
		t.Fatalf("preview after revoke = %v, %v", ok, err)
	}
	if ok, err := r.HasGrant("guest", "agent", "a1", "journal"); err != nil || !ok {
		t.Fatalf("journal after revoking preview = %v, %v", ok, err)
	}
	if err := r.Revoke("guest", "agent", "a1", "preview"); err != nil {
		t.Fatalf("revoking twice: %v", err)
	}
}

func TestPrincipalIsFoundByTokenHashAndNamesAreUnique(t *testing.T) {
	r := openTest(t)
	if err := r.CreatePrincipal("guest", "hash-1", "t"); err != nil {
		t.Fatal(err)
	}
	if name, err := r.PrincipalByToken("hash-1"); err != nil || name != "guest" {
		t.Fatalf("PrincipalByToken = %q, %v", name, err)
	}
	if _, err := r.PrincipalByToken("hash-2"); !errors.Is(err, sql.ErrNoRows) {
		t.Fatalf("unknown token err = %v, want ErrNoRows", err)
	}
	if err := r.CreatePrincipal("guest", "hash-2", "t"); !errors.Is(err, ErrPrincipalExists) {
		t.Fatalf("second principal of the same name: %v", err)
	}
	if ok, err := r.HasPrincipal("guest"); err != nil || !ok {
		t.Fatalf("HasPrincipal = %v, %v", ok, err)
	}
}
