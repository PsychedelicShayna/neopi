package native

import (
	"bytes"
	"encoding/json"
	"os"
	"testing"

	"neocore/internal/journal"
)

// TestReconstructReferenceCapture accepts a journal produced by the real JS
// engine through package 0's reference harness. It is opt-in because the
// capture is generated outside `go test`; ordinary package tests stay
// hermetic and do not depend on a generated fixture file.
func TestReconstructReferenceCapture(t *testing.T) {
	path := os.Getenv("NEOCORE_REFERENCE_CAPTURE")
	if path == "" {
		t.Skip("NEOCORE_REFERENCE_CAPTURE is not set")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var run struct {
		Capture struct {
			Journal []json.RawMessage `json:"journal"`
		} `json:"capture"`
	}
	if err := json.Unmarshal(data, &run); err != nil {
		t.Fatal(err)
	}

	scan := &journal.ScanResult{}
	for _, raw := range run.Capture.Journal {
		var probe struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(raw, &probe); err != nil {
			t.Fatal(err)
		}
		switch probe.Type {
		case "title":
			var slot journal.TitleSlot
			if err := json.Unmarshal(raw, &slot); err != nil {
				t.Fatal(err)
			}
			scan.Title = slot.Title
		case "session":
			scan.HeaderRaw = append(json.RawMessage(nil), raw...)
			if err := json.Unmarshal(raw, &scan.Header); err != nil {
				t.Fatal(err)
			}
		default:
			entry, err := scannedFromRaw(raw)
			if err != nil {
				t.Fatal(err)
			}
			scan.Entries = append(scan.Entries, entry)
		}
	}

	messages, err := Reconstruct(scan)
	if err != nil {
		t.Fatalf("reconstruct real JS journal: %v", err)
	}
	body, err := (&Engine{ModelID: "fixture"}).BuildRequest(messages)
	if err != nil {
		t.Fatal(err)
	}
	for _, want := range []string{"Run the plain fixture.", "Fixture turn complete."} {
		if !bytes.Contains(body, []byte(want)) {
			t.Fatalf("reconstructed request does not contain %q: %s", want, body)
		}
	}
}

func scannedFromRaw(raw json.RawMessage) (journal.Scanned, error) {
	var fields struct {
		Type         string          `json:"type"`
		ID           string          `json:"id"`
		ParentID     *string         `json:"parentId"`
		Timestamp    string          `json:"timestamp"`
		ActiveLeafID json.RawMessage `json:"activeLeafId"`
	}
	if err := json.Unmarshal(raw, &fields); err != nil {
		return journal.Scanned{}, err
	}
	entry := journal.Scanned{
		Raw: append(json.RawMessage(nil), raw...),
		Base: journal.Base{
			Type: fields.Type, ID: fields.ID, ParentID: fields.ParentID, Timestamp: fields.Timestamp,
		},
	}
	if len(fields.ActiveLeafID) > 0 {
		entry.ActiveLeafPresent = true
		if string(fields.ActiveLeafID) != "null" {
			var active string
			if err := json.Unmarshal(fields.ActiveLeafID, &active); err != nil {
				return journal.Scanned{}, err
			}
			entry.ActiveLeaf = &active
		}
	}
	return entry, nil
}
