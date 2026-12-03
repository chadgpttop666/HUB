package main

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lxn/walk"
	d "github.com/lxn/walk/declarative"
	"golang.org/x/sys/windows"
)

func main() {
	var window *walk.MainWindow
	var keyPath, password, publicKey, windowsPath, androidPath, outputPath *walk.LineEdit
	var sign, publish, access, openFolder, openRelease, refresh *walk.PushButton
	var inputs, releaseInputs, manualInputs *walk.Composite
	var source, releasePicker *walk.ComboBox
	var includeWindows, includeAndroid *walk.CheckBox
	var catalogStatus *walk.Label
	var status *walk.TextEdit
	var catalog []githubRelease
	var busy, loading bool
	var result signingResult
	var releaseURL string

	fromGitHub := func() bool { return source.CurrentIndex() != 1 }
	selectedRelease := func() githubRelease {
		index := releasePicker.CurrentIndex()
		if index >= 0 && index < len(catalog) {
			return catalog[index]
		}
		return githubRelease{}
	}
	selectedPlatforms := func(release githubRelease) []string {
		var platforms []string
		if _, ok := release.installer(windowsInstaller); ok && includeWindows.Checked() {
			platforms = append(platforms, windowsInstaller)
		}
		if _, ok := release.installer(androidInstaller); ok && includeAndroid.Checked() {
			platforms = append(platforms, androidInstaller)
		}
		return platforms
	}
	updateButtons := func() {
		manualWindows, manualAndroid := windowsPath.Text() != "", androidPath.Text() != ""
		picked := 0
		signText, publishText := "Подписать локально", "Подписать и опубликовать"
		auto := fromGitHub()
		if auto {
			picked = len(selectedPlatforms(selectedRelease()))
			signText, publishText = "Скачать и подписать", "Скачать, подписать и опубликовать"
		} else {
			if manualWindows {
				picked++
			}
			if manualAndroid {
				picked++
			}
		}
		ready := keyPath.Text() != ""
		sign.SetText(signText)
		if len(result.files) == 2 {
			publishText = "Опубликовать подписи"
		}
		publish.SetText(publishText)
		canStart := !busy && (!auto || !loading)
		sign.SetEnabled(canStart && ready && picked > 0)
		publish.SetEnabled(canStart && releaseURL == "" && (len(result.files) == 2 || (ready && picked == 2)))
		openFolder.SetEnabled(!busy && result.folder != "")
		openRelease.SetEnabled(!busy && releaseURL != "")
		access.SetEnabled(!busy)
		refresh.SetEnabled(!busy && !loading)
	}
	resetResult := func() {
		result = signingResult{}
		releaseURL = ""
		status.SetText("")
		updateButtons()
	}
	releaseChanged := func() {
		release := selectedRelease()
		_, windowsOK := release.installer(windowsInstaller)
		_, androidOK := release.installer(androidInstaller)
		includeWindows.SetEnabled(windowsOK)
		includeAndroid.SetEnabled(androidOK)
		includeWindows.SetChecked(windowsOK)
		includeAndroid.SetChecked(androidOK)
		if fromGitHub() && !busy {
			resetResult()
		}
	}
	loadReleases := func() {
		if loading || busy {
			return
		}
		tag := selectedRelease().Tag
		loading = true
		catalogStatus.SetText("Загружаю список релизов GitHub…")
		updateButtons()
		go func() {
			releases, err := newGitHubClient("").releases()
			if err != nil {
				if token, tokenErr := loadGitHubToken(); tokenErr == nil && token != "" {
					releases, err = newGitHubClient(token).releases()
				}
			}
			window.Synchronize(func() {
				loading = false
				defer updateButtons()
				if err != nil {
					catalogStatus.SetText("Список недоступен. Обновите список или проверьте доступ к GitHub.")
					return
				}
				catalog = releases
				var labels []string
				selected := 0
				for i, release := range catalog {
					labels = append(labels, release.Tag)
					if release.Tag == tag {
						selected = i
					}
				}
				if err := releasePicker.SetModel(labels); err != nil {
					catalog = nil
					catalogStatus.SetText("Не удалось показать список релизов. Нажмите «Обновить».")
					releaseChanged()
					return
				}
				if len(labels) == 0 {
					catalogStatus.SetText("Опубликованных релизов с установщиками пока нет.")
				} else {
					releasePicker.SetCurrentIndex(selected)
					catalogStatus.SetText("")
				}
				releaseChanged()
			})
		}()
	}
	pick := func(target *walk.LineEdit, title, filter string) {
		dialog := walk.FileDialog{Title: title, Filter: filter}
		if current := target.Text(); current != "" {
			dialog.InitialDirPath = filepath.Dir(current)
		}
		ok, err := dialog.ShowOpen(window)
		if err != nil {
			walk.MsgBox(window, title, err.Error(), walk.MsgBoxIconError)
		} else if ok {
			target.SetText(dialog.FilePath)
			resetResult()
		}
	}
	row := func(label string, target **walk.LineEdit, filter string) d.Composite {
		return d.Composite{
			Layout: d.HBox{MarginsZero: true, Spacing: 8},
			Children: []d.Widget{
				d.Label{Text: label, MinSize: d.Size{Width: 130}},
				d.LineEdit{AssignTo: target, ReadOnly: true, StretchFactor: 1},
				d.PushButton{Text: "Выбрать…", OnClicked: func() { pick(*target, label, filter) }},
				d.PushButton{Text: "Убрать", OnClicked: func() { (*target).SetText(""); resetResult() }},
			},
		}
	}
	chooseFolder := func() {
		dialog := walk.FileDialog{Title: "Куда сохранить подписи"}
		ok, err := dialog.ShowBrowseFolder(window)
		if err != nil {
			walk.MsgBox(window, dialog.Title, err.Error(), walk.MsgBoxIconError)
		} else if ok {
			outputPath.SetText(dialog.FilePath)
			resetResult()
		}
	}
	startSigning := func(online bool) {
		if busy {
			return
		}
		auto := fromGitHub()
		release := selectedRelease()
		platforms := selectedPlatforms(release)
		output := outputPath.Text()
		prepared := signingResult{}
		if online && len(result.files) == 2 {
			prepared = result
		}
		if auto && prepared.folder == "" && output == "" {
			var err error
			output, err = windows.KnownFolderPath(windows.FOLDERID_Downloads, windows.KF_FLAG_CREATE)
			if err != nil {
				status.SetText("Не удалось открыть «Загрузки». Выберите папку для подписей.")
				return
			}
		}
		var token string
		if online {
			var err error
			token, err = loadGitHubToken()
			if err != nil || token == "" {
				editGitHubAccess(window)
				token, err = loadGitHubToken()
			}
			if err != nil {
				status.SetText(err.Error())
				return
			}
			if token == "" {
				return
			}
		}
		var files []installer
		if path := windowsPath.Text(); path != "" {
			files = append(files, installer{path: path, platform: windowsInstaller})
		}
		if path := androidPath.Text(); path != "" {
			files = append(files, installer{path: path, platform: androidInstaller})
		}
		key, secret, public := keyPath.Text(), []byte(password.Text()), publicKey.Text()
		password.SetText("")
		releaseURL = ""
		busy = true
		inputs.SetEnabled(false)
		updateButtons()
		if prepared.folder == "" {
			status.SetText("Проверяю ключ…")
		}
		go func() {
			finished := prepared
			var signErr, uploadErr error
			var published string
			progress := func(message string) {
				window.Synchronize(func() { status.SetText(message) })
			}
			if finished.folder == "" {
				if auto {
					finished, signErr = newInstallerDownloader().signRelease(key, secret, public, output, release, platforms, progress)
				} else {
					finished, signErr = signRelease(key, secret, public, files, output)
				}
			}
			clear(secret)
			if online && signErr == nil {
				progress("Загружаю подписи в GitHub…")
				published, uploadErr = publishSignatures(token, finished)
			}
			window.Synchronize(func() {
				result = finished
				releaseURL = published
				busy = false
				inputs.SetEnabled(true)
				updateButtons()
				if signErr != nil {
					status.SetText("Подпись не создана. " + signErr.Error())
					return
				}
				message := "Подписи готовы и сохранены в папке."
				if uploadErr != nil {
					message += " " + uploadErr.Error()
				} else if published != "" {
					message = "Обе подписи на GitHub. Релиз v" + result.version + " отмечен как Latest для автообновления."
				}
				lines := []string{message, result.folder}
				for _, file := range result.files {
					lines = append(lines, "", file.name, "SHA-256 установщика: "+file.sha256)
				}
				status.SetText(strings.Join(lines, "\r\n"))
				if published != "" {
					openRelease.SetFocus()
				} else if uploadErr != nil {
					publish.SetFocus()
				} else {
					openFolder.SetFocus()
				}
			})
		}()
	}

	ui := d.MainWindow{
		AssignTo: &window,
		Title:    "Подпись релиза HUB",
		Size:     d.Size{Width: 850, Height: 610},
		MinSize:  d.Size{Width: 730, Height: 550},
		Font:     d.Font{Family: "Segoe UI", PointSize: 10},
		Layout:   d.VBox{Margins: d.Margins{Left: 24, Top: 20, Right: 24, Bottom: 20}, Spacing: 12},
		Children: []d.Widget{
			d.Label{Text: "Подпись релиза HUB", Font: d.Font{Family: "Segoe UI", PointSize: 20, Bold: true}},
			d.Composite{
				AssignTo: &inputs,
				Layout:   d.VBox{MarginsZero: true, Spacing: 8},
				Children: []d.Widget{
					d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Label{Text: "Источник", MinSize: d.Size{Width: 130}},
						d.ComboBox{AssignTo: &source, Model: []string{"Релизы GitHub", "Файлы с компьютера"}, CurrentIndex: 0, StretchFactor: 1},
					}},
					d.Composite{AssignTo: &releaseInputs, Layout: d.VBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
							d.Label{Text: "Релиз", MinSize: d.Size{Width: 130}},
							d.ComboBox{AssignTo: &releasePicker, StretchFactor: 1},
							d.PushButton{AssignTo: &refresh, Text: "Обновить", OnClicked: loadReleases},
						}},
						d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
							d.Label{Text: "Платформы", MinSize: d.Size{Width: 130}},
							d.CheckBox{AssignTo: &includeWindows, Text: "Windows x64", OnClicked: resetResult},
							d.CheckBox{AssignTo: &includeAndroid, Text: "Android ARM64", OnClicked: resetResult},
							d.HSpacer{},
						}},
						d.Label{AssignTo: &catalogStatus},
					}},
					d.Composite{AssignTo: &manualInputs, Visible: false, Layout: d.VBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						row("Windows x64", &windowsPath, "Установщики (*.exe)|*.exe"),
						row("Android ARM64", &androidPath, "Установщики (*.apk)|*.apk"),
					}},
					row("Закрытый ключ", &keyPath, "Ключ PEM (*.pem)|*.pem|Все файлы (*.*)|*.*"),
					d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Label{Text: "Пароль ключа", MinSize: d.Size{Width: 130}},
						d.LineEdit{AssignTo: &password, PasswordMode: true, CueBanner: "Только для зашифрованного ключа", StretchFactor: 1},
					}},
					d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Label{Text: "Папка сохранения", MinSize: d.Size{Width: 130}},
						d.LineEdit{AssignTo: &outputPath, ReadOnly: true, CueBanner: "Загрузки", StretchFactor: 1},
						d.PushButton{Text: "Выбрать…", OnClicked: chooseFolder},
						d.PushButton{Text: "Убрать", OnClicked: func() { outputPath.SetText(""); resetResult() }},
					}},
					d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Label{Text: "Публичный ключ", MinSize: d.Size{Width: 130}},
						d.LineEdit{AssignTo: &publicKey, Text: trustedKey, StretchFactor: 1,
							ToolTipText: "Публичный ключ в Base64 из HUB_UPDATE_PUBLIC_KEY. Меняйте при ротации ключей."},
					}},
				},
			},
			d.Composite{
				Layout: d.HBox{MarginsZero: true, Spacing: 8},
				Children: []d.Widget{
					d.PushButton{AssignTo: &sign, Text: "Подписать локально", OnClicked: func() { startSigning(false) }},
					d.PushButton{AssignTo: &publish, Text: "Подписать и опубликовать", OnClicked: func() { startSigning(true) }},
					d.HSpacer{},
					d.PushButton{AssignTo: &access, Text: "Доступ к GitHub…", OnClicked: func() {
						editGitHubAccess(window)
						if fromGitHub() && len(catalog) == 0 {
							loadReleases()
						}
					}},
				}},
			d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
				d.PushButton{AssignTo: &openFolder, Text: "Открыть папку", OnClicked: func() {
					if err := exec.Command("explorer.exe", result.folder).Start(); err != nil {
						walk.MsgBox(window, "Папка подписей", fmt.Sprintf("%s\n\n%s", result.folder, err), walk.MsgBoxIconError)
					}
				}},
				d.PushButton{AssignTo: &openRelease, Text: "Открыть релиз", OnClicked: func() { openGitHubPage(window, releaseURL) }},
				d.HSpacer{},
			},
			},
			d.TextEdit{AssignTo: &status, ReadOnly: true, VScroll: true, MinSize: d.Size{Height: 116}, StretchFactor: 1},
		},
	}
	if err := ui.Create(); err != nil {
		walk.MsgBox(nil, "Подпись релиза HUB", err.Error(), walk.MsgBoxIconError)
		return
	}
	releasePicker.CurrentIndexChanged().Attach(releaseChanged)
	source.CurrentIndexChanged().Attach(func() {
		auto := fromGitHub()
		releaseInputs.SetVisible(auto)
		manualInputs.SetVisible(!auto)
		cue := "Рядом с установщиком"
		if auto {
			cue = "Загрузки"
		}
		outputPath.SetCueBanner(cue)
		resetResult()
	})
	releaseChanged()
	loadReleases()
	window.Run()
}
