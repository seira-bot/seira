; Extra steps of the Windows NSIS uninstaller (electron-builder nsis.include).
; The template runs customUnInstall inside the uninstall section, before it removes the program files.

!ifdef BUILD_UNINSTALLER
; Read the attributes of a path without following a link.
; In: top of the stack is the path. Out: top of the stack is the attribute number, -1 when Windows says the path is not there
; (error 2 or 3 only), or -2 for any other failure, which proves nothing about the path.
; It uses no LogicLib macro, because this file is read before LogicLib.
Function un.seiraAttr
  Exch $0
  Push $1
  Push $2
  StrCpy $1 -1
  System::Call 'kernel32::GetFileAttributesW(w r0)i .r1 ?e'
  Pop $2
  StrCmp $1 -1 seiraAttrFailed seiraAttrDone
  seiraAttrFailed:
    StrCmp $2 2 seiraAttrGone
    StrCmp $2 3 seiraAttrGone
    StrCpy $1 -2
    Goto seiraAttrDone
  seiraAttrGone:
    StrCpy $1 -1
  seiraAttrDone:
  StrCpy $0 $1
  Pop $2
  Pop $1
  Exch $0
FunctionEnd

; Delete a folder tree and never follow a junction or a symlink at any depth.
; NSIS "RMDir /r" walks into a junction and deletes the files of its target, and Seira makes junctions inside its data folder
; that point to folders the person owns (for example the Claude and Codex skills). This function removes such a link with a
; plain RMDir or Delete, which removes the link only, and it deletes everything else one entry at a time.
; In: top of the stack is the folder. Out: top of the stack is 0 (the folder is confirmed gone), 1 (a file or a folder stayed)
; or 2 (a link, an entry or a folder that could not be read stayed). Only 0 proves that nothing is left.
Function un.seiraWipe
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $4 0
  FindFirst $1 $2 "$0\*.*"
  StrCmp $2 "" seiraNoFirst seiraNext
  seiraNoFirst:
    StrCpy $4 2
    Goto seiraEnd
  seiraNext:
    StrCmp $2 "" seiraDone
    StrCmp $2 "." seiraSkip
    StrCmp $2 ".." seiraSkip
    Push "$0\$2"
    Call un.seiraAttr
    Pop $3
    StrCmp $3 -1 seiraSkip
    StrCmp $3 -2 seiraUnknown
    IntOp $5 $3 & 0x400
    StrCmp $5 0 seiraNoLink
    IntOp $5 $3 & 0x10
    StrCmp $5 0 seiraLinkFile
    RMDir "$0\$2"
    Goto seiraCheck
  seiraLinkFile:
    Delete "$0\$2"
    Goto seiraCheck
  seiraNoLink:
    IntOp $5 $3 & 0x10
    StrCmp $5 0 seiraPlainFile
    Push "$0\$2"
    Call un.seiraWipe
    Pop $5
    IntCmp $5 $4 seiraCheck seiraCheck seiraTake
  seiraTake:
    StrCpy $4 $5
    Goto seiraCheck
  seiraPlainFile:
    Delete "$0\$2"
  seiraCheck:
    Push "$0\$2"
    Call un.seiraAttr
    Pop $3
    StrCmp $3 -1 seiraSkip
    StrCmp $3 -2 seiraUnknown
    IntOp $5 $3 & 0x400
    StrCmp $5 0 seiraLeft
    StrCpy $4 2
    Goto seiraSkip
  seiraLeft:
    IntCmp $4 1 seiraSkip 0 seiraSkip
    StrCpy $4 1
    Goto seiraSkip
  seiraUnknown:
    StrCpy $4 2
  seiraSkip:
    FindNext $1 $2
    Goto seiraNext
  seiraDone:
  FindClose $1
  RMDir "$0"
  Push "$0"
  Call un.seiraAttr
  Pop $3
  StrCmp $3 -1 seiraEnd
  StrCmp $3 -2 seiraLastUnknown
  IntCmp $4 1 seiraEnd 0 seiraEnd
  StrCpy $4 1
  Goto seiraEnd
  seiraLastUnknown:
    StrCpy $4 2
  seiraEnd:
  StrCpy $0 $4
  Pop $5
  Pop $4
  Pop $3
  Pop $2
  Pop $1
  Exch $0
FunctionEnd
!endif

; Delete one folder tree without following a link. $R4 is 0 only when the folder is confirmed gone or was never there,
; 1 when a file or a folder stayed, 2 when a link, or an entry or a folder that could not be read, stayed.
; A folder that is itself a junction or a symlink stays as it is.
!macro seiraDeleteFolder path
  StrCpy $R4 0
  Push "${path}"
  Call un.seiraAttr
  Pop $R3
  ${If} $R3 == -2
    StrCpy $R4 2
  ${ElseIf} $R3 != -1
    IntOp $R5 $R3 & 0x400
    ${If} $R5 == 0
      Push "${path}"
      Call un.seiraWipe
      Pop $R4
    ${Else}
      StrCpy $R4 2
    ${EndIf}
  ${EndIf}
!macroend

; The template deletes its own data folders with "RMDir /r" when the command line has --delete-app-data. Run the link-safe
; delete first. The uninstall goes on only when the folder is confirmed gone, so the template never walks a tree that the
; link-safe delete did not fully inspect.
!macro seiraDeleteTemplateFolder path
  !insertmacro seiraDeleteFolder "${path}"
  ${If} $R4 != 0
    Abort "Seira stopped the cleanup of its data folders because it could not confirm that a folder is gone or holds no link to other folders. Some data can remain. The folders that a link points to were not touched."
  ${EndIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    Push $R4
    Push $R5
    Push $R6
    StrCpy $R2 0
    StrCpy $R6 0
    ${GetParameters} $R0
    ; The one-click uninstaller sets silent mode itself after its own question, so ${Silent} can not tell
    ; /S from a normal uninstall. Read the command line.
    ClearErrors
    ${GetOptions} $R0 "/S" $R1
    ${If} ${Errors}
      MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Also delete your chats, bots and settings on this computer?" IDNO +2
      StrCpy $R2 1
    ${Else}
      ClearErrors
      ${GetOptions} $R0 "--delete-app-data" $R1
      ${IfNot} ${Errors}
        StrCpy $R2 1
        StrCpy $R6 1
      ${EndIf}
    ${EndIf}
    ${If} $R2 == 1
      SetShellVarContext current
      !insertmacro seiraDeleteFolder "$PROFILE\.seira"
      !insertmacro seiraDeleteFolder "$APPDATA\Seira"
      !insertmacro seiraDeleteFolder "$LOCALAPPDATA\seira-updater"
      !insertmacro seiraDeleteFolder "$LOCALAPPDATA\seira-updater.removing"
      ${If} $R6 == 1
        !insertmacro seiraDeleteTemplateFolder "$APPDATA\${APP_FILENAME}"
        !ifdef APP_PRODUCT_FILENAME
          !insertmacro seiraDeleteTemplateFolder "$APPDATA\${APP_PRODUCT_FILENAME}"
        !endif
        !ifdef APP_PACKAGE_NAME
          !insertmacro seiraDeleteTemplateFolder "$APPDATA\${APP_PACKAGE_NAME}"
        !endif
      ${EndIf}
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    ${EndIf}
    ; The program file is gone after the uninstall, so a login entry that starts it is not data.
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "bot.seira.app"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Seira at login"
    Pop $R6
    Pop $R5
    Pop $R4
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  ${EndIf}
!macroend
