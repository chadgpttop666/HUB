package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestPublishSignatures(t *testing.T) {
	const root = "/repos/chadgpttop666/HUB/releases"
	for _, test := range []struct {
		name        string
		change      string
		wantUploads int
		wantLatest  int
	}{
		{name: "both signatures before Latest", wantUploads: 2, wantLatest: 1},
		{name: "retry interrupted publication", change: "retry", wantUploads: 2, wantLatest: 1},
		{name: "mismatched installer", change: "installer"},
		{name: "existing different signature", change: "signature"},
		{name: "untrusted key", change: "key"},
		{name: "a newer release is already Latest", change: "latest", wantUploads: 2},
	} {
		t.Run(test.name, func(t *testing.T) {
			private := ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize))
			public := private.Public().(ed25519.PublicKey)
			signed := signingResult{version: "0.1.25"}
			release := githubRelease{ID: 25, Tag: "v0.1.25"}
			latest := githubRelease{ID: 23, Tag: "v0.1.23"}
			for _, name := range []string{"Hub-0.1.25-windows-x64-setup.exe", "Hub-0.1.25-android-arm64.apk"} {
				digest := fmt.Sprintf("%x", sha256.Sum256([]byte(name)))
				file := signedFile{name: name + ".sig", sha256: digest, signature: ed25519.Sign(private, signedDescription(signed.version, name, 12, digest))}
				signed.files = append(signed.files, file)
				release.Assets = append(release.Assets, githubAsset{Name: name, State: "uploaded", Size: 12, Digest: "sha256:" + digest})
			}
			switch test.change {
			case "installer":
				release.Assets[1].Size++
			case "signature":
				release.Assets = append(release.Assets, githubAsset{Name: signed.files[1].name, State: "uploaded", Size: 64, Digest: "sha256:different"})
			case "key":
				public = make(ed25519.PublicKey, ed25519.PublicKeySize)
			case "latest":
				latest = githubRelease{ID: 110, Tag: "v0.1.110"}
			}
			type tally struct{ uploads, promotes int }
			calls := make(chan tally, 12)
			failUpload := test.change == "retry"
			server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") != "Bearer test-token" {
					t.Error("missing Authorization header")
					w.WriteHeader(http.StatusUnauthorized)
					return
				}
				reply := func(code int, data any) {
					w.WriteHeader(code)
					if err := json.NewEncoder(w).Encode(data); err != nil {
						t.Error(err)
					}
				}
				switch r.Method + " " + r.URL.Path {
				case "GET " + root + "/tags/v0.1.25":
					reply(http.StatusOK, release)
				case "GET " + root + "/latest":
					reply(http.StatusOK, latest)
				case "POST " + root + "/25/assets":
					name := r.URL.Query().Get("name")
					if failUpload && name == signed.files[1].name {
						failUpload = false
						w.WriteHeader(http.StatusBadGateway)
						return
					}
					if _, exists := release.asset(name); exists {
						t.Error("attempted to replace a published signature")
						w.WriteHeader(http.StatusUnprocessableEntity)
						return
					}
					data, err := io.ReadAll(r.Body)
					if err != nil {
						t.Error(err)
					}
					for _, file := range signed.files {
						if file.name == name && bytes.Equal(data, file.signature) {
							asset := githubAsset{Name: name, State: "uploaded", Size: int64(len(data)), Digest: fmt.Sprintf("sha256:%x", sha256.Sum256(data))}
							release.Assets = append(release.Assets, asset)
							calls <- tally{uploads: 1}
							reply(http.StatusCreated, asset)
							return
						}
					}
					t.Error("uploaded something other than the two detached signatures")
					w.WriteHeader(http.StatusBadRequest)
				case "PATCH " + root + "/25":
					var data map[string]string
					if err := json.NewDecoder(r.Body).Decode(&data); err != nil || len(data) != 1 || data["make_latest"] != "true" || len(release.Assets) != 4 {
						t.Errorf("invalid promotion request: %v, %v", data, err)
						w.WriteHeader(http.StatusBadRequest)
						return
					}
					latest = release
					calls <- tally{promotes: 1}
					reply(http.StatusOK, latest)
				default:
					t.Errorf("unexpected GitHub request: %s %s", r.Method, r.URL.Path)
					w.WriteHeader(http.StatusNotFound)
				}
			}))
			defer server.Close()
			client := newGitHubClient("test-token")
			client.api, client.uploads = server.URL+root, server.URL+root
			if test.change == "retry" {
				if link, err := client.publish(signed, public); err == nil || link != "" {
					t.Fatalf("interrupted publication reported success: %q, %v", link, err)
				}
			}
			link, err := client.publish(signed, public)
			if test.wantLatest == 1 {
				if err != nil || link != githubReleases+"v0.1.25" {
					t.Fatalf("publication failed: %q, %v", link, err)
				}
				if _, err := client.publish(signed, public); err != nil {
					t.Fatalf("repeated publication failed: %v", err)
				}
			} else if err == nil {
				t.Fatal("publication unexpectedly succeeded")
			}
			server.Close()
			close(calls)
			var total tally
			for event := range calls {
				total.uploads += event.uploads
				total.promotes += event.promotes
			}
			if total.uploads != test.wantUploads || total.promotes != test.wantLatest {
				t.Fatalf("sent %d signatures and marked Latest %d times", total.uploads, total.promotes)
			}
		})
	}
}
