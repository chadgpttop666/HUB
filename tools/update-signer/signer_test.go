package main

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/youmark/pkcs8"
)

func writeFile(t *testing.T, path string, contents []byte) {
	t.Helper()
	if err := os.WriteFile(path, contents, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestSignRelease(t *testing.T) {
	dir := t.TempDir()
	public, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(private)
	if err != nil {
		t.Fatal(err)
	}
	key := filepath.Join(dir, "release key.pem")
	writeFile(t, key, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}))

	installerData := []byte("HUB signing fixture")
	encoded := base64.StdEncoding.EncodeToString(public)
	installers := []installer{
		{path: filepath.Join(dir, "Hub-0.1.23-windows-x64-setup.exe"), platform: windowsInstaller},
		{path: filepath.Join(dir, "Hub-0.1.23-android-arm64.apk"), platform: androidInstaller},
	}
	for _, installer := range installers {
		writeFile(t, installer.path, installerData)
	}

	first, err := signRelease(key, nil, encoded, installers[:1], "")
	if err != nil {
		t.Fatal(err)
	}
	result, err := signRelease(key, nil, encoded, installers, "")
	if err != nil {
		t.Fatal(err)
	}
	if first.folder != result.folder {
		t.Fatal("added signature was saved outside the original version folder")
	}
	for _, installer := range installers {
		name := filepath.Base(installer.path)
		signature, err := os.ReadFile(filepath.Join(result.folder, name+".sig"))
		if err != nil {
			t.Fatal(err)
		}
		payload := fmt.Sprintf("HUB-update-v1\n0.1.23\n%s\n19\n%x\n", name, sha256.Sum256(installerData))
		if len(signature) != 64 || !ed25519.Verify(public, []byte(payload), signature) {
			t.Fatalf("invalid signature for %s", name)
		}
	}
	repeated, err := signRelease(key, nil, encoded, installers, dir)
	if err != nil || repeated.folder != result.folder {
		t.Fatalf("repeat signing failed: %v", err)
	}
	existing := filepath.Join(result.folder, filepath.Base(installers[0].path)+".sig")
	writeFile(t, existing, []byte("keep"))
	if _, err := signRelease(key, nil, encoded, installers, dir); err == nil {
		t.Fatal("signing replaced an unrelated file")
	}
	if preserved, err := os.ReadFile(existing); err != nil || string(preserved) != "keep" {
		t.Fatalf("existing signature was modified: %v", err)
	}

	wrongKey := base64.StdEncoding.EncodeToString(make([]byte, 32))
	if _, err := signRelease(key, nil, wrongKey, installers, dir); err == nil || !strings.Contains(err.Error(), "не соответствует") {
		t.Fatalf("wrong key: %v", err)
	}
	mixed := []installer{installers[0], {path: filepath.Join(dir, "Hub-0.1.24-android-arm64.apk"), platform: androidInstaller}}
	writeFile(t, mixed[1].path, installerData)
	intended := t.TempDir()
	if _, err := signRelease(key, nil, encoded, mixed, intended); err == nil || !strings.Contains(err.Error(), "одной версии") {
		t.Fatalf("mixed version release: %v", err)
	}
	entries, err := os.ReadDir(intended)
	if err != nil || len(entries) != 0 {
		t.Fatalf("mixed versions left partial output: %v, %v", entries, err)
	}
}

func TestEncryptedKey(t *testing.T) {
	_, private, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	password := []byte("local password")
	der, err := pkcs8.MarshalPrivateKey(private, password, nil)
	if err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(t.TempDir(), "encrypted.pem")
	writeFile(t, path, pem.EncodeToMemory(&pem.Block{Type: "ENCRYPTED PRIVATE KEY", Bytes: der}))
	if _, err := readPrivateKey(path, nil); err == nil {
		t.Fatal("encrypted key opened without its password")
	}
	if _, err := readPrivateKey(path, []byte("wrong")); err == nil {
		t.Fatal("encrypted key opened with a wrong password")
	}
	key, err := readPrivateKey(path, password)
	if err != nil || !key.Equal(private) {
		t.Fatalf("encrypted key could not be opened: %v", err)
	}
}
