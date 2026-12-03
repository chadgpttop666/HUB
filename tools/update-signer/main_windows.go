package main

import (
	"fmt"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lxn/walk"
	d "github.com/lxn/walk/declarative"
)

func main() {
	var window *walk.MainWindow
	var keyPath, password, publicKey, windowsPath, androidPath, outputPath *walk.LineEdit
	var sign, publish, access, openFolder, openRelease *walk.PushButton
	var inputs *walk.Composite
	var status *walk.TextEdit
	var result signingResult
	var releaseURL string

	updateButtons := func() {
		sign.SetEnabled(keyPath.Text() != "" && (windowsPath.Text() != "" || androidPath.Text() != ""))
		publish.SetEnabled(releaseURL == "" && (len(result.files) == 2 || (keyPath.Text() != "" && windowsPath.Text() != "" && androidPath.Text() != "")))
		if len(result.files) == 2 {
			publish.SetText("Опубликовать подписи")
		} else {
			publish.SetText("Подписать и опубликовать")
		}
		openFolder.SetEnabled(result.folder != "")
		openRelease.SetEnabled(releaseURL != "")
	}
	resetResult := func() {
		result = signingResult{}
		releaseURL = ""
		status.SetText("Выберите ключ и хотя бы один установщик.")
		updateButtons()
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
			files = append(files, installer{path, "windows-x64-setup.exe"})
		}
		if path := androidPath.Text(); path != "" {
			files = append(files, installer{path, "android-arm64.apk"})
		}
		key, secret, public, output := keyPath.Text(), []byte(password.Text()), publicKey.Text(), outputPath.Text()
		password.SetText("")
		prepared := signingResult{}
		if online && len(result.files) == 2 {
			prepared = result
		}
		releaseURL = ""
		inputs.SetEnabled(false)
		sign.SetEnabled(false)
		publish.SetEnabled(false)
		access.SetEnabled(false)
		openFolder.SetEnabled(false)
		openRelease.SetEnabled(false)
		if prepared.folder == "" {
			status.SetText("Проверяю ключ и подписываю установщики…")
		}
		go func() {
			finished := prepared
			var signErr, uploadErr error
			var published string
			if finished.folder == "" {
				finished, signErr = signRelease(key, secret, public, files, output)
			}
			clear(secret)
			if online && signErr == nil {
				window.Synchronize(func() {
					status.SetText("Сверяю установщики и загружаю подписи в GitHub…")
				})
				published, uploadErr = publishSignatures(token, finished)
			}
			window.Synchronize(func() {
				result = finished
				releaseURL = published
				inputs.SetEnabled(true)
				access.SetEnabled(true)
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
				lines := []string{message}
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
		Size:     d.Size{Width: 830, Height: 600},
		MinSize:  d.Size{Width: 730, Height: 550},
		Font:     d.Font{Family: "Segoe UI", PointSize: 10},
		Layout:   d.VBox{Margins: d.Margins{Left: 24, Top: 20, Right: 24, Bottom: 20}, Spacing: 12},
		Children: []d.Widget{
			d.Label{Text: "Подпись релиза HUB", Font: d.Font{Family: "Segoe UI", PointSize: 20, Bold: true}},
			d.Label{Text: "Выберите локальный ключ и готовые установщики. Обе подписи можно сразу отправить в релиз GitHub."},
			d.Composite{
				AssignTo: &inputs,
				Layout:   d.VBox{MarginsZero: true, Spacing: 8},
				Children: []d.Widget{
					row("Закрытый ключ", &keyPath, "Ключ PEM (*.pem)|*.pem|Все файлы (*.*)|*.*"),
					d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Label{Text: "Пароль ключа", MinSize: d.Size{Width: 130}},
						d.LineEdit{AssignTo: &password, PasswordMode: true, CueBanner: "Только для зашифрованного ключа", StretchFactor: 1},
					}},
					row("Windows x64", &windowsPath, "Установщики (*.exe)|*.exe"),
					row("Android ARM64", &androidPath, "Установщики (*.apk)|*.apk"),
					d.Composite{Layout: d.HBox{MarginsZero: true, Spacing: 8}, Children: []d.Widget{
						d.Label{Text: "Папка сохранения", MinSize: d.Size{Width: 130}},
						d.LineEdit{AssignTo: &outputPath, ReadOnly: true, CueBanner: "Рядом с установщиком", StretchFactor: 1},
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
					d.PushButton{AssignTo: &access, Text: "Доступ к GitHub…", OnClicked: func() { editGitHubAccess(window) }},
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
	resetResult()
	window.Run()
}
