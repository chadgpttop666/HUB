/* Одинаковое чтение сочетаний в оболочке и в песочницах приложений. */
(function () {
  "use strict";
  function chord(event) {
    if (event.isComposing || event.getModifierState("AltGraph")) return "";
    var code = event.code;
    if (!/^(Key[A-Z]|Digit[0-9]|Numpad[0-9]|F(?:[1-9]|1[0-9]|2[0-4])|Space|Enter|NumpadEnter|Escape|Delete|Backspace|Arrow(?:Left|Right|Up|Down)|Home|End|PageUp|PageDown|Insert|Slash|Backslash|Period|Comma|Semicolon|Quote|Minus|Equal|Bracket(?:Left|Right)|Backquote)$/.test(code)) return "";
    code = code.replace(/^Numpad(\d)$/, "Digit$1").replace(/^NumpadEnter$/, "Enter");
    return [event.ctrlKey && "Ctrl", event.altKey && "Alt", event.shiftKey && "Shift", event.metaKey && "Meta", code].filter(Boolean).join("+");
  }
  function match(event, shortcuts) {
    var pressed = chord(event);
    if (!pressed) return null;
    return Object.keys(shortcuts).find(function (action) { return shortcuts[action] === pressed; }) || null;
  }
  window.HubKeys = Object.freeze({ chord: chord, match: match });
})();
