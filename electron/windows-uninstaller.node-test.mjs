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
  assert.deepEqual(folders, ["$PROFILE\\.seira", "$APPDATA\\Seira", "$LOCALAPPDATA\\seira-updater", "$LOCALAPPDATA\\seira-updater.removing"]);
  const entries = [...body.matchAll(/DeleteRegValue HKCU "([^"]+)" "([^"]+)"/g)].map((match) => match.slice(1));
  assert.deepEqual(entries, [
    ["Software\\Microsoft\\Windows\\CurrentVersion\\Run", "bot.seira.app"],
    ["Software\\Microsoft\\Windows\\CurrentVersion\\Run", "Seira at login"],
  ]);
});

test("the Run entry of the packaged app has the name Electron gives it", () => {
  const identity = readFileSync(new URL("./app-identity.mjs", import.meta.url), "utf8");
  assert.match(identity, /WINDOWS_APP_ID = "bot\.seira\.app"/);
  assert.match(body, /DeleteRegValue HKCU "[^"]+" "bot\.seira\.app"/);
});

test("the login entries go also when the person keeps the data", () => {
  const before = body.slice(0, body.indexOf("DeleteRegValue"));
  const opened = (before.match(/\$\{(?:If|IfNot)\}/gi) ?? []).length;
  const closed = (before.match(/\$\{EndIf\}/gi) ?? []).length;
  assert.equal(opened - closed, 1, "only the isUpdated guard is open, so the entries are outside the data branch");
});

test("nothing uses the recursive delete of NSIS, which follows a junction", () => {
  assert.equal([...code.matchAll(/RMDir\s+\/r/gi)].length, 0);
});

test("the data folders go through a walk that never enters a junction or a symlink", () => {
  const walk = /Function un\.seiraWipe\n([\s\S]*?)\nFunctionEnd/.exec(code)?.[1] ?? "";
  assert.ok(walk.length > 0, "the walk exists");
  const attributes = walk.indexOf("Call un.seiraAttr");
  const mask = walk.indexOf("0x400");
  const recurse = walk.indexOf("Call un.seiraWipe");
  assert.ok(attributes >= 0 && mask > attributes && recurse > mask, "the reparse point bit is read before the walk goes into a folder");
  assert.doesNotMatch(walk, /GetFileAttributesW/, "the walk reads attributes only through un.seiraAttr");
  const beforeRecurse = walk.slice(0, recurse);
  assert.match(beforeRecurse, /StrCmp \$3 -1 seiraSkip\n\s+StrCmp \$3 -2 seiraUnknown/, "an entry that is gone is skipped and an entry that can not be read is never entered");
  const linkFolder = /IntOp \$5 \$3 & 0x10\n\s+StrCmp \$5 0 seiraLinkFile\n\s+RMDir "\$0\\\$2"/.test(walk);
  assert.ok(linkFolder, "a link to a folder is removed with a plain RMDir, which removes the link only");
  assert.match(walk, /seiraLinkFile:\n\s+Delete "\$0\\\$2"/, "a link to a file is removed with Delete");
  assert.doesNotMatch(walk, /\$\{/, "the walk uses no LogicLib macro, which is not loaded where this file is read");
});

test("a failed attribute read is gone only for the Windows errors 2 and 3", () => {
  const helper = /Function un\.seiraAttr\n([\s\S]*?)\nFunctionEnd/.exec(code)?.[1] ?? "";
  assert.ok(helper.length > 0, "the attribute helper exists");
  assert.equal([...code.matchAll(/GetFileAttributesW/g)].length, 1, "only the helper calls GetFileAttributesW");
  assert.match(helper, /GetFileAttributesW\(w r0\)i \.r1 \?e/, "the call also returns GetLastError");
  assert.match(helper, /StrCmp \$2 2 seiraAttrGone\n\s+StrCmp \$2 3 seiraAttrGone\n\s+StrCpy \$1 -2/, "only the errors 2 and 3 are gone, any other error is unknown");
  assert.match(helper, /seiraAttrGone:\n\s+StrCpy \$1 -1/, "gone is -1");
  assert.doesNotMatch(helper, /\$\{/, "the helper uses no LogicLib macro");
});

test("a folder that FindFirst can not open counts as not removed", () => {
  const walk = /Function un\.seiraWipe\n([\s\S]*?)\nFunctionEnd/.exec(code)?.[1] ?? "";
  assert.match(walk, /FindFirst \$1 \$2 "\$0\\\*\.\*"\n\s+StrCmp \$2 "" seiraNoFirst seiraNext\n\s+seiraNoFirst:\n\s+StrCpy \$4 2\n\s+Goto seiraEnd/);
  assert.match(walk, /seiraDone:\n\s+FindClose \$1\n\s+RMDir "\$0"\n\s+Push "\$0"\n\s+Call un\.seiraAttr/, "the folder is read again after the RMDir");
  assert.match(walk, /StrCmp \$3 -2 seiraLastUnknown[\s\S]*seiraLastUnknown:\n\s+StrCpy \$4 2/, "an unknown state of the folder gives 2");
});

test("a top-level folder that is a junction or a symlink is not entered", () => {
  const macro = /!macro seiraDeleteFolder path\n([\s\S]*?)\n!macroend/.exec(code)?.[1] ?? "";
  const attributes = macro.indexOf("Call un.seiraAttr");
  const mask = macro.indexOf("0x400");
  const walk = macro.indexOf("Call un.seiraWipe");
  assert.ok(attributes >= 0 && mask > attributes && walk > mask, "the reparse point bit is read before the walk");
  assert.doesNotMatch(macro, /GetFileAttributesW/, "the macro reads attributes only through un.seiraAttr");
  assert.match(macro, /\$\{If\} \$R3 == -2\n\s+StrCpy \$R4 2/, "an unreadable top-level folder gives 2");
  assert.match(macro, /\$\{ElseIf\} \$R3 != -1/, "only a confirmed absent folder skips the walk with 0");
});

test("the template data folders are emptied by the safe walk, and anything but 0 stops the uninstall", () => {
  const template = [...body.matchAll(/!insertmacro seiraDeleteTemplateFolder "([^"]+)"/g)].map((match) => match[1]);
  assert.deepEqual(template, ["$APPDATA\\${APP_FILENAME}", "$APPDATA\\${APP_PRODUCT_FILENAME}", "$APPDATA\\${APP_PACKAGE_NAME}"]);
  const flag = body.indexOf("StrCpy $R6 1");
  assert.ok(flag >= 0 && body.indexOf("${If} $R6 == 1") > flag, "the template folders are handled only after --delete-app-data");
  const macro = /!macro seiraDeleteTemplateFolder path\n([\s\S]*?)\n!macroend/.exec(code)?.[1] ?? "";
  assert.match(macro, /\$\{If\} \$R4 != 0\n\s+Abort "/, "the template RMDir /r runs only when the result is 0");
  assert.doesNotMatch(macro, /\$R4 == [12]/, "no result other than 0 is let through");
  const text = /Abort "([^"]+)"/.exec(macro)?.[1] ?? "";
  assert.match(text, /stopped/i);
  assert.match(text, /Some data can remain/);
  assert.doesNotMatch(text, /nothing was removed/i, "the text does not say that nothing was removed");
});
