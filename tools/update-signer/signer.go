package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/youmark/pkcs8"
)

const trustedKey = "dmn89D5q2Bi72Bcx2wmeaD0dbm8IAJi+LaMUlJ54s78="
const maxInstallerSize = 128 * 1024 * 1024

var installerName = regexp.MustCompile(`^Hub-((?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*)\.(?:0|[1-9][0-9]*))-(windows-x64-setup\.exe|android-arm64\.apk)$`)

type installer struct {
	path           string
	platform       string
	expectedDigest string
}

type signedFile struct {
	name      string
	sha256    string
	signature []byte
}

type signingResult struct {
	folder  string
	version string
	files   []signedFile
}

func readPrivateKey(path string, password []byte) (ed25519.PrivateKey, error) {
	file, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("не удалось открыть закрытый ключ: %w", err)
	}
	defer file.Close()

	const keyLimit = 64 * 1024
	raw, err := io.ReadAll(io.LimitReader(file, keyLimit+1))
	if err != nil {
		return nil, fmt.Errorf("не удалось прочитать закрытый ключ: %w", err)
	}
	defer clear(raw)
	if len(raw) > keyLimit {
		return nil, errors.New("выбранный файл слишком большой для закрытого ключа PEM")
	}
	block, rest := pem.Decode(raw)
	if block == nil || len(bytes.TrimSpace(rest)) != 0 {
		return nil, errors.New("выберите файл с одним закрытым ключом Ed25519 в формате PEM")
	}
	defer clear(block.Bytes)

	var parsed any
	switch block.Type {
	case "PRIVATE KEY":
		parsed, err = x509.ParsePKCS8PrivateKey(block.Bytes)
	case "ENCRYPTED PRIVATE KEY":
		if len(password) == 0 {
			return nil, errors.New("введите пароль закрытого ключа")
		}
		parsed, err = pkcs8.ParsePKCS8PrivateKey(block.Bytes, password)
	default:
		return nil, errors.New("выберите закрытый ключ Ed25519 в формате PKCS#8 PEM")
	}
	if err != nil {
		return nil, errors.New("ключ не открылся. Проверьте файл и пароль")
	}
	key, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		return nil, errors.New("для обновлений Хаба нужен закрытый ключ Ed25519")
	}
	return key, nil
}

func signInstaller(file installer, key ed25519.PrivateKey) (signedFile, string, error) {
	name := filepath.Base(file.path)
	match := installerName.FindStringSubmatch(name)
	if match == nil || match[2] != file.platform {
		return signedFile{}, "", fmt.Errorf("неподходящее имя установщика %q. Выберите оригинальный файл HUB для этой платформы", name)
	}
	input, err := os.Open(file.path)
	if err != nil {
		return signedFile{}, "", fmt.Errorf("не удалось открыть %q: %w", name, err)
	}
	defer input.Close()
	before, err := input.Stat()
	if err != nil {
		return signedFile{}, "", fmt.Errorf("не удалось прочитать свойства %q: %w", name, err)
	}
	if !before.Mode().IsRegular() || before.Size() < 1 || before.Size() > maxInstallerSize {
		return signedFile{}, "", fmt.Errorf("размер %q должен быть от 1 байта до 128 МиБ", name)
	}

	hash := sha256.New()
	size, err := io.Copy(hash, io.LimitReader(input, maxInstallerSize+1))
	if err != nil {
		return signedFile{}, "", fmt.Errorf("не удалось прочитать %q: %w", name, err)
	}
	after, err := input.Stat()
	if err != nil {
		return signedFile{}, "", fmt.Errorf("не удалось проверить свойства %q: %w", name, err)
	}
	if size != before.Size() || size != after.Size() || !before.ModTime().Equal(after.ModTime()) {
		return signedFile{}, "", fmt.Errorf("%q изменился во время чтения. Повторите подпись", name)
	}

	digest := fmt.Sprintf("%x", hash.Sum(nil))
	if file.expectedDigest != "" && file.expectedDigest != digest {
		return signedFile{}, "", fmt.Errorf("контрольная сумма %q изменилась после загрузки", name)
	}
	version := match[1]
	return signedFile{name: name + ".sig", sha256: digest, signature: ed25519.Sign(key, signedDescription(version, name, size, digest))}, version, nil
}

func signedDescription(version, name string, size int64, digest string) []byte {
	return fmt.Appendf(nil, "HUB-update-v1\n%s\n%s\n%d\n%s\n", version, name, size, digest)
}

func missingSignatures(folder string, files []signedFile) ([]signedFile, error) {
	var missing []signedFile
	for _, file := range files {
		path := filepath.Join(folder, file.name)
		info, err := os.Lstat(path)
		if errors.Is(err, os.ErrNotExist) {
			missing = append(missing, file)
			continue
		}
		if err != nil || !info.Mode().IsRegular() || info.Size() != ed25519.SignatureSize {
			return nil, fmt.Errorf("в папке уже есть другой файл %q. Выберите другую папку сохранения", file.name)
		}
		existing, err := os.ReadFile(path)
		if err != nil || !bytes.Equal(existing, file.signature) {
			return nil, fmt.Errorf("в папке уже есть другая подпись %q. Выберите другую папку сохранения", file.name)
		}
	}
	return missing, nil
}

func addSignatures(folder string, files []signedFile) error {
	var created []string
	saved := false
	defer func() {
		if !saved {
			for _, path := range created {
				os.Remove(path)
			}
		}
	}()
	for _, file := range files {
		path := filepath.Join(folder, file.name)
		f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
		if err != nil {
			return err
		}
		created = append(created, path)
		_, writeErr := f.Write(file.signature)
		if err := errors.Join(writeErr, f.Close()); err != nil {
			return err
		}
	}
	saved = true
	return nil
}

func saveSignatures(parent, version string, files []signedFile) (string, error) {
	folder := filepath.Join(parent, "HUB-signatures-v"+version)
	if info, err := os.Lstat(folder); !errors.Is(err, os.ErrNotExist) {
		if err != nil || !info.IsDir() {
			return "", fmt.Errorf("путь %q занят. Выберите другую папку сохранения", folder)
		}
		missing, err := missingSignatures(folder, files)
		if err != nil {
			return "", err
		}
		if err := addSignatures(folder, missing); err != nil {
			return "", fmt.Errorf("не удалось сохранить подписи: %w", err)
		}
		return folder, nil
	}

	staging, err := os.MkdirTemp(parent, ".hub-signatures-")
	if err != nil {
		return "", fmt.Errorf("не удалось создать папку для подписей: %w", err)
	}
	defer os.RemoveAll(staging)
	if err := addSignatures(staging, files); err != nil {
		return "", fmt.Errorf("не удалось сохранить подписи: %w", err)
	}
	if err := os.Rename(staging, folder); err != nil {
		return "", fmt.Errorf("не удалось записать папку подписей: %w", err)
	}
	return folder, nil
}

func signingKey(keyPath string, password []byte, publicKey string) (ed25519.PrivateKey, error) {
	expected, err := base64.StdEncoding.DecodeString(strings.TrimSpace(publicKey))
	if err != nil || len(expected) != ed25519.PublicKeySize {
		return nil, errors.New("доверенный публичный ключ должен содержать 32 байта в Base64")
	}
	key, err := readPrivateKey(keyPath, password)
	if err != nil {
		return nil, err
	}
	if !bytes.Equal(key.Public().(ed25519.PublicKey), expected) {
		clear(key)
		return nil, errors.New("закрытый ключ не соответствует доверенному ключу обновлений Хаба")
	}
	return key, nil
}

func signRelease(keyPath string, password []byte, publicKey string, installers []installer, parent string) (signingResult, error) {
	if len(installers) == 0 {
		return signingResult{}, errors.New("выберите установщик Windows или APK Android")
	}
	key, err := signingKey(keyPath, password, publicKey)
	if err != nil {
		return signingResult{}, err
	}
	defer clear(key)
	return signInstallers(key, installers, parent)
}

func signInstallers(key ed25519.PrivateKey, installers []installer, parent string) (signingResult, error) {
	var version string
	files := make([]signedFile, 0, len(installers))
	for _, installer := range installers {
		file, current, err := signInstaller(installer, key)
		if err != nil {
			return signingResult{}, err
		}
		if version != "" && version != current {
			return signingResult{}, errors.New("выберите установщики одной версии Хаба")
		}
		files = append(files, file)
		version = current
	}
	if parent == "" {
		parent = filepath.Dir(installers[0].path)
	}
	folder, err := saveSignatures(parent, version, files)
	if err != nil {
		return signingResult{}, err
	}
	return signingResult{folder: folder, version: version, files: files}, nil
}
