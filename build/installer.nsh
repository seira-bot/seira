; Extra steps of the Windows NSIS uninstaller (electron-builder nsis.include).
; The template runs customUnInstall inside the uninstall section, before it removes the program files.

; Delete one default folder. A folder that is itself a junction or a symlink stays as it is.
!macro seiraDeleteFolder path
  ${If} ${FileExists} "${path}\*.*"
    System::Call 'kernel32::GetFileAttributesW(w "${path}")i .R3'
    IntOp $R3 $R3 & 0x400
    ${If} $R3 == 0
      RMDir /r "${path}"
    ${EndIf}
  ${EndIf}
!macroend

!macro customUnInstall
  ${ifNot} ${isUpdated}
    Push $R0
    Push $R1
    Push $R2
    Push $R3
    StrCpy $R2 0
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
      ${EndIf}
    ${EndIf}
    ${If} $R2 == 1
      SetShellVarContext current
      !insertmacro seiraDeleteFolder "$PROFILE\.seira"
      !insertmacro seiraDeleteFolder "$APPDATA\Seira"
      !insertmacro seiraDeleteFolder "$APPDATA\openmausbot"
      !insertmacro seiraDeleteFolder "$LOCALAPPDATA\seira-updater"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Seira"
      DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "Seira at login"
      ${If} $installMode == "all"
        SetShellVarContext all
      ${EndIf}
    ${EndIf}
    Pop $R3
    Pop $R2
    Pop $R1
    Pop $R0
  ${EndIf}
!macroend
