package main

import (
	"bytes"
	"os"
	"testing"
)

func TestGitHubTokenProtectedByWindows(t *testing.T) {
	t.Setenv("APPDATA", t.TempDir())
	for _, token := range []string{"github_pat_first_fixture", "github_pat_replacement_fixture"} {
		if err := saveGitHubToken([]byte(token)); err != nil {
			t.Fatal(err)
		}
		path, err := tokenPath()
		if err != nil {
			t.Fatal(err)
		}
		stored, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		if bytes.Contains(stored, []byte(token)) {
			t.Fatal("token saved in plain text")
		}
		if loaded, err := loadGitHubToken(); err != nil || loaded != token {
			t.Fatalf("DPAPI round trip failed: %v", err)
		}
	}
}
