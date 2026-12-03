package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync/atomic"
	"testing"
)

func releaseFixture(tag string, platforms ...string) githubRelease {
	release := githubRelease{ID: 1, Tag: tag}
	for _, platform := range platforms {
		name := "Hub-" + strings.TrimPrefix(tag, "v") + "-" + platform
		sum := sha256.Sum256([]byte(name))
		release.Assets = append(release.Assets, githubAsset{Name: name, State: "uploaded", Size: int64(len(name)), Digest: fmt.Sprintf("sha256:%x", sum)})
	}
	return release
}

func TestGitHubReleasePicker(t *testing.T) {
	draft := releaseFixture("v0.1.99", windowsInstaller)
	draft.Draft = true
	prerelease := releaseFixture("v0.1.50", androidInstaller)
	prerelease.Prerelease = true
	unverifiable := releaseFixture("v0.1.51", windowsInstaller)
	unverifiable.Assets[0].Digest = ""
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "" {
			t.Error("public catalog should work without an access token")
		}
		var page []githubRelease
		switch r.URL.Query().Get("page") {
		case "1":
			page = make([]githubRelease, 50)
			copy(page, []githubRelease{releaseFixture("v0.1.9", androidInstaller), draft, prerelease, unverifiable, releaseFixture("signer-v1.2.0")})
		case "2":
			page = []githubRelease{releaseFixture("v0.1.25", windowsInstaller, androidInstaller)}
		default:
			t.Errorf("unexpected page: %s", r.URL)
		}
		if err := json.NewEncoder(w).Encode(page); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	client := newGitHubClient("")
	client.api = server.URL
	releases, err := client.releases()
	if err != nil {
		t.Fatal(err)
	}
	var tags []string
	for _, release := range releases {
		tags = append(tags, release.Tag)
	}
	if !reflect.DeepEqual(tags, []string{"v0.1.25", "v0.1.9"}) {
		t.Fatalf("versions in picker: %v", tags)
	}
	if _, ok := releases[1].installer(windowsInstaller); ok {
		t.Fatal("listed Windows for an Android-only release")
	}
}

func TestDownloadAndSignSelectedInstaller(t *testing.T) {
	private := ed25519.NewKeyFromSeed(make([]byte, ed25519.SeedSize))
	public := private.Public().(ed25519.PublicKey)
	publicText := base64.StdEncoding.EncodeToString(public)
	der, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		t.Fatal(err)
	}
	keyPath := filepath.Join(t.TempDir(), "local-key.pem")
	writeFile(t, keyPath, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))

	release := releaseFixture("v0.1.25", windowsInstaller, androidInstaller)
	asset := release.Assets[1]
	var requests atomic.Int32
	var changed atomic.Bool
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		if r.Method != http.MethodGet || r.URL.Path != "/v0.1.25/"+asset.Name || r.Header.Get("Authorization") != "" {
			t.Errorf("unexpected download: %s %s", r.Method, r.URL)
		}
		name := asset.Name
		if changed.Load() {
			name = "Z" + name[1:]
		}
		if _, err := fmt.Fprint(w, name); err != nil {
			t.Error(err)
		}
	}))
	defer server.Close()
	downloader := installerDownloader{http: server.Client(), base: server.URL + "/"}
	output := t.TempDir()
	progress := func(string) {}
	result, err := downloader.signRelease(keyPath, nil, publicText, output, release, []string{androidInstaller}, progress)
	if err != nil {
		t.Fatal(err)
	}
	got, err := os.ReadFile(filepath.Join(result.folder, asset.Name+".sig"))
	want := signedDescription("0.1.25", asset.Name, asset.Size, strings.TrimPrefix(asset.Digest, "sha256:"))
	if err != nil || len(result.files) != 1 || !ed25519.Verify(public, want, got) || requests.Load() != 1 {
		t.Fatalf("invalid signature or platform selection: %v, %d downloads", err, requests.Load())
	}

	changed.Store(true)
	output = t.TempDir()
	if _, err := downloader.signRelease(keyPath, nil, publicText, output, release, []string{androidInstaller}, progress); err == nil || !strings.Contains(err.Error(), "контрольная сумма") {
		t.Fatalf("modified installer was accepted: %v", err)
	}
	if entries, err := os.ReadDir(output); err != nil || len(entries) != 0 {
		t.Fatalf("failed download left signature files behind: %v, %v", entries, err)
	}
	badKey := base64.StdEncoding.EncodeToString(make([]byte, ed25519.PublicKeySize))
	if _, err := downloader.signRelease(keyPath, nil, badKey, output, release, []string{androidInstaller}, progress); err == nil || requests.Load() != 2 {
		t.Fatalf("invalid key triggered download: %v, %d downloads", err, requests.Load())
	}
}

func TestInstallerDownloadRedirect(t *testing.T) {
	for _, target := range []string{
		"https://release-assets.githubusercontent.com/file",
		"http://release-assets.githubusercontent.com/file",
		"https://release-assets.githubusercontent.com:443/file",
		"https://github.com.evil.example/file",
	} {
		req, err := http.NewRequest(http.MethodGet, target, nil)
		if err != nil {
			t.Fatal(err)
		}
		want := target == "https://release-assets.githubusercontent.com/file"
		if allowed := githubDownloadRedirect(req, nil) == nil; allowed != want {
			t.Errorf("redirect allowed=%t for %s", allowed, target)
		}
	}
}
