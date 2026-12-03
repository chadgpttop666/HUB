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
	var sign, openFolder *walk.PushButton
	var inputs *walk.Composite
	var status *walk.TextEdit
	var result signingResult

	updateButtons := func() {
		sign.SetEnabled(keyPath.Text() != "" && (windowsPath.Text() != "" || androidPath.Text() != ""))
		openFolder.SetEnabled(result.folder != "")
	}
	resetResult := func() {
		result = signingResult{}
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
	startSigning := func() {
		var files []installer
		if path := windowsPath.Text(); path != "" {
			files = append(files, installer{path, "windows-x64-setup.exe"})
		}
		if path := androidPath.Text(); path != "" {
			files = append(files, installer{path, "android-arm64.apk"})
		}
		key, secret, public, output := keyPath.Text(), []byte(password.Text()), publicKey.Text(), outputPath.Text()
		password.SetText("")
		result = signingResult{}
		inputs.SetEnabled(false)
		sign.SetEnabled(false)
		openFolder.SetEnabled(false)
		status.SetText("Проверяю ключ и подписываю установщики…")
		go func() {
			finished, err := signRelease(key, secret, public, files, output)
			clear(secret)
			window.Synchronize(func() {
				result = finished
				inputs.SetEnabled(true)
				updateButtons()
				if err != nil {
					status.SetText("Подпись не создана. " + err.Error())
					return
				}
				lines := []string{"Подписи готовы. В релиз можно загрузить файлы .sig из этой папки."}
				for _, file := range result.files {
					lines = append(lines, "", file.name, "SHA-256 установщика: "+file.sha256)
				}
				status.SetText(strings.Join(lines, "\r\n"))
				openFolder.SetFocus()
			})
		}()
	}

	ui := d.MainWindow{
		AssignTo: &window,
		Title:    "Подпись релиза HUB",
		Size:     d.Size{Width: 800, Height: 570},
		MinSize:  d.Size{Width: 680, Height: 530},
		Font:     d.Font{Family: "Segoe UI", PointSize: 10},
		Layout:   d.VBox{Margins: d.Margins{Left: 24, Top: 20, Right: 24, Bottom: 20}, Spacing: 12},
		Children: []d.Widget{
			d.Label{Text: "Подпись релиза HUB", Font: d.Font{Family: "Segoe UI", PointSize: 20, Bold: true}},
			d.Label{Text: "Выберите локальный ключ и готовые установщики. Подписчик работает без интернета."},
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
					d.PushButton{AssignTo: &sign, Text: "Подписать", OnClicked: startSigning},
					d.PushButton{AssignTo: &openFolder, Text: "Открыть папку", OnClicked: func() {
						if err := exec.Command("explorer.exe", result.folder).Start(); err != nil {
							walk.MsgBox(window, "Папка подписей", fmt.Sprintf("%s\n\n%s", result.folder, err), walk.MsgBoxIconError)
						}
					}},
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
