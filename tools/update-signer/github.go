package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strings"
	"time"
)

const githubRepo = "chadgpttop666/HUB"
const githubReleases = "https://github.com/" + githubRepo + "/releases/tag/"
const githubDownloads = "https://github.com/" + githubRepo + "/releases/download/"
const githubTokenPage = "https://github.com/settings/personal-access-tokens/new"
const windowsInstaller = "windows-x64-setup.exe"
const androidInstaller = "android-arm64.apk"

type githubClient struct {
	http    *http.Client
	api     string
	uploads string
	token   string
}

func newGitHubClient(token string) githubClient {
	return githubClient{
		http: &http.Client{Timeout: 25 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		}},
		api:     "https://api.github.com/repos/" + githubRepo + "/releases",
		uploads: "https://uploads.github.com/repos/" + githubRepo + "/releases",
		token:   token,
	}
}

type githubAsset struct {
	Name   string `json:"name"`
	State  string `json:"state"`
	Size   int64  `json:"size"`
	Digest string `json:"digest"`
}

type githubRelease struct {
	ID         int64         `json:"id"`
	Tag        string        `json:"tag_name"`
	Draft      bool          `json:"draft"`
	Prerelease bool          `json:"prerelease"`
	Assets     []githubAsset `json:"assets"`
}

func (release githubRelease) asset(name string) (githubAsset, bool) {
	for _, asset := range release.Assets {
		if asset.Name == name {
			return asset, true
		}
	}
	return githubAsset{}, false
}

func (g githubClient) request(method, endpoint, contentType string, data []byte, out any) (int, error) {
	req, err := http.NewRequest(method, endpoint, bytes.NewReader(data))
	if err != nil {
		return 0, errors.New("не удалось подготовить запрос к GitHub")
	}
	req.Header.Set("Accept", "application/vnd.github+json")
	req.Header.Set("User-Agent", "HUB-Update-Signer")
	if g.token != "" {
		req.Header.Set("Authorization", "Bearer "+g.token)
	}
	req.Header.Set("X-GitHub-Api-Version", "2022-11-28")
	if contentType != "" {
		req.Header.Set("Content-Type", contentType)
	}
	res, err := g.http.Do(req)
	if err != nil {
		return 0, errors.New("GitHub не ответил. Проверьте подключение и повторите публикацию")
	}
	defer res.Body.Close()
	switch res.StatusCode {
	case http.StatusOK, http.StatusCreated:
		if err := json.NewDecoder(io.LimitReader(res.Body, 2<<20)).Decode(out); err != nil {
			return res.StatusCode, errors.New("не удалось прочитать ответ GitHub")
		}
		return res.StatusCode, nil
	case http.StatusUnauthorized, http.StatusForbidden:
		if g.token == "" {
			return res.StatusCode, errors.New("GitHub ограничил получение списка релизов. Попробуйте позже")
		}
		return res.StatusCode, errors.New("GitHub отклонил запрос. Проверьте срок действия токена и право Contents: Read and write для репозитория HUB")
	case http.StatusNotFound:
		return res.StatusCode, errors.New("GitHub не нашёл релиз или токен не имеет доступа к репозиторию HUB")
	default:
		return res.StatusCode, fmt.Errorf("GitHub вернул HTTP %d. Повторите публикацию после проверки релиза", res.StatusCode)
	}
}

func verifyReleaseAssets(release githubRelease, result signingResult, key ed25519.PublicKey, requireSignatures bool) ([]signedFile, error) {
	if release.ID <= 0 || release.Tag != "v"+result.version || release.Draft || release.Prerelease {
		return nil, errors.New("нужен уже опубликованный стабильный релиз выбранной версии")
	}
	var missing []signedFile
	for _, file := range result.files {
		name := strings.TrimSuffix(file.name, ".sig")
		asset, found := release.asset(name)
		if !found || asset.State != "uploaded" || asset.Digest != "sha256:"+file.sha256 ||
			asset.Size < 1 || asset.Size > maxInstallerSize ||
			!ed25519.Verify(key, signedDescription(result.version, name, asset.Size, file.sha256), file.signature) {
			return nil, fmt.Errorf("файл %s в релизе отсутствует или не совпадает с подписанным установщиком и доверенным ключом Хаба", name)
		}
		remote, found := release.asset(file.name)
		if !found && !requireSignatures {
			missing = append(missing, file)
			continue
		}
		digest := sha256.Sum256(file.signature)
		if !found || remote.State != "uploaded" || remote.Size != ed25519.SignatureSize ||
			remote.Digest != "sha256:"+hex.EncodeToString(digest[:]) {
			return nil, fmt.Errorf("GitHub не подтвердил точную подпись %s. Проверьте файл в релизе", file.name)
		}
	}
	return missing, nil
}

func (g githubClient) getRelease(endpoint string) (githubRelease, int, error) {
	var release githubRelease
	code, err := g.request(http.MethodGet, endpoint, "", nil, &release)
	return release, code, err
}

func compareVersions(left, right string) int {
	leftParts, rightParts := strings.Split(left, "."), strings.Split(right, ".")
	for i, part := range leftParts {
		other := rightParts[i]
		if len(part) != len(other) {
			return len(part) - len(other)
		}
		if compared := strings.Compare(part, other); compared != 0 {
			return compared
		}
	}
	return 0
}

func (g githubClient) publish(result signingResult, key ed25519.PublicKey) (string, error) {
	tag := "v" + result.version
	prefix := "Hub-" + result.version + "-"
	suffixes := []string{windowsInstaller, androidInstaller}
	if len(result.files) != len(suffixes) {
		return "", errors.New("для публикации выберите оба установщика одной версии")
	}
	for _, suffix := range suffixes {
		name := prefix + suffix
		found := false
		for _, file := range result.files {
			found = found || file.name == name+".sig"
		}
		if !found || !installerName.MatchString(name) {
			return "", errors.New("для публикации нужны оригинальный установщик Windows и APK Android одной версии")
		}
	}

	endpoint := g.api + "/tags/" + tag
	release, _, err := g.getRelease(endpoint)
	if err != nil {
		return "", err
	}
	missing, err := verifyReleaseAssets(release, result, key, false)
	if err != nil {
		return "", err
	}
	for _, file := range missing {
		query := url.Values{"name": {file.name}}
		target := fmt.Sprintf("%s/%d/assets?%s", g.uploads, release.ID, query.Encode())
		var uploaded githubAsset
		if _, err := g.request(http.MethodPost, target, "application/octet-stream", file.signature, &uploaded); err != nil {
			return "", fmt.Errorf("не удалось загрузить %s: %w", file.name, err)
		}
	}
	verified, _, err := g.getRelease(endpoint)
	if err != nil {
		return "", err
	}
	if verified.ID != release.ID {
		return "", errors.New("релиз был заменён во время публикации. Повторите проверку")
	}
	if _, err := verifyReleaseAssets(verified, result, key, true); err != nil {
		return "", err
	}

	latest, code, err := g.getRelease(g.api + "/latest")
	if err != nil && code != http.StatusNotFound {
		return "", err
	}
	if code == http.StatusOK {
		latestName := "Hub-" + strings.TrimPrefix(latest.Tag, "v") + "-" + suffixes[0]
		if !strings.HasPrefix(latest.Tag, "v") || !installerName.MatchString(latestName) {
			return "", errors.New("подписи загружены. Проверьте текущий Latest на GitHub перед включением автообновления")
		}
		if compareVersions(strings.TrimPrefix(latest.Tag, "v"), result.version) > 0 {
			return "", fmt.Errorf("подписи загружены. Автообновления уже используют более новую версию %s", latest.Tag)
		}
	}
	if latest.ID != verified.ID {
		var updated githubRelease
		target := fmt.Sprintf("%s/%d", g.api, verified.ID)
		if _, err := g.request(http.MethodPatch, target, "application/json", []byte(`{"make_latest":"true"}`), &updated); err != nil {
			return "", fmt.Errorf("подписи загружены, отметку Latest установить не удалось: %w", err)
		}
		latest, _, err = g.getRelease(g.api + "/latest")
		if err != nil || latest.ID != verified.ID {
			return "", errors.New("подписи загружены. GitHub ещё не подтвердил отметку Latest. Повторите публикацию")
		}
	}
	if _, err := verifyReleaseAssets(latest, result, key, true); err != nil {
		return "", fmt.Errorf("GitHub ещё не подтвердил подписи в Latest: %w", err)
	}
	return githubReleases + tag, nil
}

func publishSignatures(token string, result signingResult) (string, error) {
	key, err := base64.StdEncoding.DecodeString(trustedKey)
	if err != nil || len(key) != ed25519.PublicKeySize {
		return "", errors.New("доверенный ключ обновлений Хаба повреждён")
	}
	return newGitHubClient(token).publish(result, key)
}
