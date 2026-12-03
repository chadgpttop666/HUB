package main

import (
	"errors"
	"os"
	"path/filepath"
	"strings"
	"unsafe"

	"github.com/lxn/walk"
	d "github.com/lxn/walk/declarative"
	"golang.org/x/sys/windows"
)

func tokenPath() (string, error) {
	dir, err := os.UserConfigDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(dir, "HUB Update Signer", "github-access.dat"), nil
}

func loadGitHubToken() (string, error) {
	path, err := tokenPath()
	if err != nil {
		return "", err
	}
	encrypted, err := os.ReadFile(path)
	if errors.Is(err, os.ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	if len(encrypted) == 0 || len(encrypted) > 16<<10 {
		return "", errors.New("повреждён файл доступа GitHub")
	}
	input := windows.DataBlob{Size: uint32(len(encrypted)), Data: &encrypted[0]}
	var output windows.DataBlob
	if err := windows.CryptUnprotectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output); err != nil {
		return "", errors.New("Windows не смогла прочитать сохранённый токен. Подключите GitHub заново")
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(output.Data)))
	plain := unsafe.Slice(output.Data, output.Size)
	defer clear(plain)
	return string(plain), nil
}

func saveGitHubToken(token []byte) error {
	path, err := tokenPath()
	if err != nil {
		return err
	}
	dir := filepath.Dir(path)
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return err
	}
	input := windows.DataBlob{Size: uint32(len(token)), Data: &token[0]}
	var output windows.DataBlob
	if err := windows.CryptProtectData(&input, nil, nil, 0, nil, windows.CRYPTPROTECT_UI_FORBIDDEN, &output); err != nil {
		return err
	}
	defer windows.LocalFree(windows.Handle(unsafe.Pointer(output.Data)))
	temp, err := os.CreateTemp(dir, "github-access-*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(temp.Name())
	_, writeErr := temp.Write(unsafe.Slice(output.Data, output.Size))
	if err := errors.Join(writeErr, temp.Close()); err != nil {
		return err
	}
	return os.Rename(temp.Name(), path)
}

func openGitHubPage(owner walk.Form, address string) {
	if err := windows.ShellExecute(windows.Handle(owner.Handle()), nil, windows.StringToUTF16Ptr(address), nil, nil, windows.SW_SHOWNORMAL); err != nil {
		walk.MsgBox(owner, "Открыть GitHub", address, walk.MsgBoxIconError)
	}
}

func editGitHubAccess(owner walk.Form) {
	var dialog *walk.Dialog
	var field *walk.LineEdit
	var save, cancel *walk.PushButton
	ui := d.Dialog{
		AssignTo: &dialog, Title: "Доступ к GitHub", Size: d.Size{Width: 560, Height: 240},
		Font: d.Font{Family: "Segoe UI", PointSize: 10}, Layout: d.VBox{},
		DefaultButton: &save, CancelButton: &cancel,
		Children: []d.Widget{
			d.Label{Text: "Создайте fine-grained token для репозитория " + githubRepo + "."},
			d.Label{Text: "В Repository permissions выберите Contents → Read and write."},
			d.PushButton{Text: "Создать токен на GitHub…", OnClicked: func() { openGitHubPage(dialog, githubTokenPage) }},
			d.LineEdit{AssignTo: &field, PasswordMode: true, CueBanner: "Вставьте токен GitHub", MaxLength: 255},
			d.Label{Text: "Windows защитит токен для текущего пользователя."},
			d.Composite{Layout: d.HBox{MarginsZero: true}, Children: []d.Widget{
				d.PushButton{Text: "Удалить сохранённый токен", OnClicked: func() {
					path, err := tokenPath()
					if err == nil {
						err = os.Remove(path)
					}
					if err != nil && !errors.Is(err, os.ErrNotExist) {
						walk.MsgBox(dialog, "Доступ к GitHub", err.Error(), walk.MsgBoxIconError)
						return
					}
					dialog.Accept()
				}},
				d.HSpacer{},
				d.PushButton{AssignTo: &cancel, Text: "Отмена", OnClicked: func() { dialog.Cancel() }},
				d.PushButton{AssignTo: &save, Text: "Сохранить", OnClicked: func() {
					value := strings.TrimSpace(field.Text())
					if !strings.HasPrefix(value, "github_pat_") || len(value) <= len("github_pat_") || strings.ContainsAny(value, " \t\r\n") {
						walk.MsgBox(dialog, "Доступ к GitHub", "Вставьте fine-grained token, начинающийся с github_pat_.", walk.MsgBoxIconWarning)
						return
					}
					token := []byte(value)
					defer clear(token)
					if err := saveGitHubToken(token); err != nil {
						walk.MsgBox(dialog, "Доступ к GitHub", "Не удалось сохранить токен. "+err.Error(), walk.MsgBoxIconError)
						return
					}
					field.SetText("")
					dialog.Accept()
				}},
			}},
		},
	}
	if _, err := ui.Run(owner); err != nil {
		walk.MsgBox(owner, "Доступ к GitHub", err.Error(), walk.MsgBoxIconError)
	}
}
