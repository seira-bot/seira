import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

const builder = readFileSync(new URL("../electron-builder.yml", import.meta.url), "utf8");
const script = readFileSync(new URL("../build/installer.nsh", import.meta.url), "utf8");
const lines = script.split("\n").filter((line) => !line.trimStart().startsWith(";"));
const code = lines.join("\n");
const body = /!macro customUnInstall\n([\s\S]*?)\n!macroend/.exec(code)?.[1] ?? "";

test("the NSIS build loads the uninstaller script", () => {
  const nsis = /^nsis:\n((?:[ #].*\n|\n)*)/m.exec(builder)?.[1] ?? "";
  assert.match(nsis, /^\s+include:\s*build\/installer\.nsh\s*$/m);
});

test("an auto-update neither asks nor deletes", () => {
  assert.ok(body.length > 0, "customUnInstall exists");
  const guard = body.indexOf("${ifNot} ${isUpdated}");
  assert.ok(guard >= 0, "the macro checks isUpdated");
  for (const step of ["MessageBox", "StrCpy $R2 1", "seiraDeleteFolder", "DeleteRegValue"]) {
    assert.ok(body.indexOf(step) > guard, `${step} comes after the isUpdated guard`);
  }
});

test("a silent uninstall deletes data only with --delete-app-data", () => {
  const silent = body.indexOf('${GetOptions} $R0 "/S" $R1');
  const flag = body.indexOf('${GetOptions} $R0 "--delete-app-data" $R1');
  const question = body.indexOf("MessageBox");
  assert.ok(silent >= 0, "the macro reads /S from the command line");
  assert.ok(!/\$\{Silent\}/.test(body), "the macro does not use Silent, which the one-click uninstaller always sets");
  assert.ok(flag > question, "the flag is read only in the silent branch");
  assert.ok(/\$\{Else\}\s*ClearErrors\s*\$\{GetOptions\} \$R0 "--delete-app-data"/.test(body), "the flag belongs to the silent branch");
});

test("the question defaults to No and always shows", () => {
  const box = /MessageBox ([^\n]*)/.exec(body)?.[1] ?? "";
  assert.match(box, /MB_YESNO/);
  assert.match(box, /MB_DEFBUTTON2/);
  assert.doesNotMatch(box, /\/SD/);
  assert.match(box, /IDNO \+2$/);
});

test("only the default folders and the two Run entries are removed", () => {
  const folders = [...body.matchAll(/!insertmacro seiraDeleteFolder "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(folders, ["$PROFILE\\.seira", "$APPDATA\\Seira", "$APPDATA\\openmausbot", "$LOCALAPPDATA\\seira-updater"]);
  const entries = [...body.matchAll(/DeleteRegValue HKCU "([^"]+)" "([^"]+)"/g)].map((match) => match.slice(1));
  assert.deepEqual(entries, [
    ["Software\\Microsoft\\Windows\\CurrentVersion\\Run", "Seira"],
    ["Software\\Microsoft\\Windows\\CurrentVersion\\Run", "Seira at login"],
  ]);
  assert.equal([...code.matchAll(/RMDir \/r/g)].length, 1, "one recursive delete, inside seiraDeleteFolder");
});

test("a folder that is a junction or a symlink is not deleted", () => {
  const macro = /!macro seiraDeleteFolder path\n([\s\S]*?)\n!macroend/.exec(code)?.[1] ?? "";
  const attributes = macro.indexOf("GetFileAttributesW");
  const mask = macro.indexOf("0x400");
  const remove = macro.indexOf("RMDir /r");
  assert.ok(attributes >= 0 && mask > attributes && remove > mask, "the reparse point bit is read before RMDir");
});
