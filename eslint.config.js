// Проверяем новые модули. Подключение остального кода — по мере его изменения.
export default [{
  rules: {
    "no-const-assign": "error",
    "no-dupe-keys": "error",
    "no-unreachable": "error",
    "no-unused-vars": "error",
    "no-unsafe-finally": "error",
    "no-promise-executor-return": ["error", {allowVoid:true}],
    "valid-typeof": "error"
  }
}];
