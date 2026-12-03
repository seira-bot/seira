; Extra steps of the Windows NSIS uninstaller (electron-builder nsis.include).
; The template runs customUnInstall inside the uninstall section, before it removes the program files.

!ifdef BUILD_UNINSTALLER
; Delete a folder tree and never follow a junction or a symlink at any depth.
; NSIS "RMDir /r" walks into a junction and deletes the files of its target, and Seira makes junctions inside its data folder
; that point to folders the person owns (for example the Claude and Codex skills). This function removes such a link with a
; plain RMDir or Delete, which removes the link only, and it deletes everything else one entry at a time.
; It uses no LogicLib macro, because this file is read before LogicLib.
; In: top of the stack is the folder. Out: top of the stack is 0 (all removed), 1 (a file or a folder stayed)
; or 2 (a link, or an entry that could not be read, stayed).
Function un.seiraWipe
  Exch $0
  Push $1
  Push $2
  Push $3
  Push $4
  Push $5
  StrCpy $4 0
  FindFirst $1 $2 "$0\*.*"
  seiraNext:
    StrCmp $2 "" seiraDone
    StrCmp $2 "." seiraSkip
    StrCmp $2 ".." seiraSkip
    StrCpy $3 -1
    System::Call 'kernel32::GetFileAttributesW(w "$0\$2")i .r3'
    StrCmp $3 -1 seiraUnknown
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
    StrCpy $3 -1
    System::Call 'kernel32::GetFileAttributesW(w "$0\$2")i .r3'
    StrCmp $3 -1 seiraSkip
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
  StrCpy $3 -1
  System::Call 'kernel32::GetFileAttributesW(w "$0")i .r3'
  StrCmp $3 -1 seiraEnd
  IntCmp $4 1 seiraEnd 0 seiraEnd
  StrCpy $4 1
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

; Delete one folder tree without following a link. $R4 is 0 when it is gone or was not there, 1 when a file or a folder
; stayed, 2 when a link or an unreadable entry stayed. A folder that is itself a junction or a symlink stays as it is.
!macro seiraDeleteFolder path
  StrCpy $R4 0
  StrCpy $R3 -1
  System::Call 'kernel32::GetFileAttributesW(w "${path}")i .R3'
  ${If} $R3 == -1
    ${If} ${FileExists} "${path}\*.*"
      StrCpy $R4 2
    ${EndIf}
  ${Else}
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

; The template deletes its own data folders with "RMDir /r" when the command line has --delete-app-data. Empty them first
; with the link-safe delete, and stop the uninstall when a link stays in them, so that the template never follows it.
!macro seiraDeleteTemplateFolder path
  !insertmacro seiraDeleteFolder "${path}"
  ${If} $R4 == 2
    Abort "Seira could not confirm that the data folder holds no link to other folders, so nothing was removed from it."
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
