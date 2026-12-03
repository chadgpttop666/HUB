package main

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"
)

func (release githubRelease) installer(platform string) (githubAsset, bool) {
	if platform != windowsInstaller && platform != androidInstaller {
		return githubAsset{}, false
	}
	name := "Hub-" + strings.TrimPrefix(release.Tag, "v") + "-" + platform
	if release.ID <= 0 || release.Draft || release.Prerelease || !strings.HasPrefix(release.Tag, "v") || !installerName.MatchString(name) {
		return githubAsset{}, false
	}
	asset, found := release.asset(name)
	digest, hasDigest := strings.CutPrefix(asset.Digest, "sha256:")
	if !found || asset.State != "uploaded" || asset.Size < 1 || asset.Size > maxInstallerSize || !hasDigest || len(digest) != 64 {
		return githubAsset{}, false
	}
	if _, err := hex.DecodeString(digest); err != nil {
		return githubAsset{}, false
	}
	return asset, true
}

func (g githubClient) releases() ([]githubRelease, error) {
	const pageSize = 50
	var available []githubRelease
	for page := 1; ; page++ {
		var releases []githubRelease
		target := fmt.Sprintf("%s?per_page=%d&page=%d", g.api, pageSize, page)
		if _, err := g.request(http.MethodGet, target, "", nil, &releases); err != nil {
			return nil, err
		}
		for _, release := range releases {
			_, windows := release.installer(windowsInstaller)
			_, android := release.installer(androidInstaller)
			if windows || android {
				available = append(available, release)
			}
		}
		if len(releases) < pageSize {
			break
		}
	}
	sort.SliceStable(available, func(i, j int) bool {
		return compareVersions(available[i].Tag[1:], available[j].Tag[1:]) > 0
	})
	return available, nil
}

type installerDownloader struct {
	http *http.Client
	base string
}

func githubDownloadRedirect(request *http.Request, previous []*http.Request) error {
	if request.URL.Scheme != "https" || request.URL.User != nil || len(previous) >= 5 {
		return errors.New("небезопасное перенаправление GitHub")
	}
	switch request.URL.Host {
	case "github.com", "release-assets.githubusercontent.com", "objects.githubusercontent.com":
		return nil
	default:
		return errors.New("перенаправление за пределы хранилища GitHub")
	}
}

func newInstallerDownloader() installerDownloader {
	return installerDownloader{
		http: &http.Client{Timeout: 4 * time.Minute, CheckRedirect: githubDownloadRedirect},
		base: githubDownloads,
	}
}

func (downloader installerDownloader) download(release githubRelease, platform, folder string) (installer, error) {
	asset, valid := release.installer(platform)
	if !valid {
		return installer{}, errors.New("в релизе отсутствует проверяемый установщик для выбранной платформы")
	}
	request, err := http.NewRequest(http.MethodGet, downloader.base+release.Tag+"/"+asset.Name, nil)
	if err != nil {
		return installer{}, errors.New("не удалось подготовить загрузку установщика")
	}
	request.Header.Set("User-Agent", "HUB-Update-Signer")
	response, err := downloader.http.Do(request)
	if err != nil {
		return installer{}, fmt.Errorf("не удалось скачать %s. Проверьте подключение к GitHub", asset.Name)
	}
	defer response.Body.Close()
	if response.StatusCode != http.StatusOK {
		return installer{}, fmt.Errorf("GitHub вернул HTTP %d при загрузке %s", response.StatusCode, asset.Name)
	}
	path := filepath.Join(folder, asset.Name)
	file, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0o600)
	if err != nil {
		return installer{}, fmt.Errorf("не удалось сохранить установщик: %w", err)
	}
	hash := sha256.New()
	size, copyErr := io.Copy(io.MultiWriter(file, hash), io.LimitReader(response.Body, asset.Size+1))
	if err := errors.Join(copyErr, file.Close()); err != nil {
		return installer{}, fmt.Errorf("загрузка %s прервалась: %w", asset.Name, err)
	}
	digest := hex.EncodeToString(hash.Sum(nil))
	if size != asset.Size || "sha256:"+digest != strings.ToLower(asset.Digest) {
		return installer{}, fmt.Errorf("размер или контрольная сумма %s не совпадают с релизом GitHub", asset.Name)
	}
	return installer{path: path, platform: platform, expectedDigest: digest}, nil
}

func (downloader installerDownloader) signRelease(keyPath string, password []byte, publicKey, parent string, release githubRelease, platforms []string, progress func(string)) (signingResult, error) {
	if len(platforms) == 0 || parent == "" {
		return signingResult{}, errors.New("выберите платформу и папку для подписей")
	}
	key, err := signingKey(keyPath, password, publicKey)
	if err != nil {
		return signingResult{}, err
	}
	defer clear(key)
	folder, err := os.MkdirTemp("", "hub-update-signer-")
	if err != nil {
		return signingResult{}, fmt.Errorf("не удалось создать временную папку загрузки: %w", err)
	}
	defer os.RemoveAll(folder)
	installers := make([]installer, 0, len(platforms))
	for _, platform := range platforms {
		asset, _ := release.installer(platform)
		progress("Скачиваю и проверяю " + asset.Name + "…")
		file, err := downloader.download(release, platform, folder)
		if err != nil {
			return signingResult{}, err
		}
		installers = append(installers, file)
	}
	progress("Подписываю проверенные файлы…")
	return signInstallers(key, installers, parent)
}
