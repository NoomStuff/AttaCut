!include "FileFunc.nsh"
!include "nsDialogs.nsh"

AllowRootDirInstall true

!ifndef BUILD_UNINSTALLER
Var AttaCutDesktopShortcutCheckbox
Var AttaCutCreateDesktopShortcut
Var AttaCutUpgrade

; Uninstalling deletes the whole install folder, so it must never be a drive root.
; Only the setup window can add the app subfolder. Silent installs skip its pages.
Function AttaCutRefuseDriveRoot
  ${GetRoot} "$INSTDIR" $0
  StrLen $1 $INSTDIR
  ${If} $1 <= 3
  ${OrIf} $INSTDIR == $0
  ${OrIf} $INSTDIR == "$0\"
    MessageBox MB_OK|MB_ICONSTOP "AttaCut can't be installed directly onto a drive. Choose a folder on it instead." /SD IDOK
    SetErrorLevel 2
    Quit
  ${EndIf}
FunctionEnd

!macro customInit
  ${If} ${Silent}
    Call AttaCutRefuseDriveRoot
  ${EndIf}
  StrCpy $AttaCutUpgrade "0"
  ReadRegStr $0 SHCTX "${INSTALL_REGISTRY_KEY}" "InstallLocation"
  ${If} $0 != ""
  ${AndIf} ${FileExists} "$0\AttaCut.exe"
    StrCpy $AttaCutUpgrade "1"
    StrCpy $INSTDIR $0
    ${IfNot} ${FileExists} "$DESKTOP\${SHORTCUT_NAME}.lnk"
      StrCpy $AttaCutCreateDesktopShortcut "0"
    ${EndIf}
  ${EndIf}
  ; Two installed scopes need an explicit choice. Updater-provided scope flags
  ; already disambiguate these variables in initMultiUser.
  ${If} $hasPerUserInstallation == "1"
  ${AndIf} $hasPerMachineInstallation == "1"
    StrCpy $AttaCutUpgrade "0"
  ${EndIf}
  ${If} ${isUpdated}
    StrCpy $AttaCutUpgrade "1"
  ${EndIf}
  ${If} $AttaCutUpgrade == "1"
    Call AttaCutRefuseDriveRoot
  ${EndIf}
!macroend

!macro customInstallMode
  ${If} $AttaCutUpgrade == "1"
    ${If} $installMode == "all"
      StrCpy $isForceMachineInstall "1"
    ${Else}
      StrCpy $isForceCurrentInstall "1"
    ${EndIf}
  ${EndIf}
!macroend

; Use builder's existing upgrade behavior for manual installer upgrades too.
; Keep --updated support for installs launched by electron-updater.
!macroundef _isUpdated
!macro _isUpdated _a _b _t _f
  ${StdUtils.TestParameter} $R9 "updated"
  StrCmp $AttaCutUpgrade "1" 0 +2
  StrCpy $R9 "true"
  StrCmp "$R9" "true" `${_t}` `${_f}`
!macroend

!macro customPageAfterChangeDir
  Page custom AttaCutShortcutPageCreate AttaCutShortcutPageLeave
  !ifdef allowToChangeInstallationDirectory
    !undef MUI_PAGE_CUSTOMFUNCTION_PRE
    !define MUI_PAGE_CUSTOMFUNCTION_PRE AttaCutInstallFilesPre
  !endif
!macroend

!ifdef allowToChangeInstallationDirectory
Function AttaCutInstallFilesPre
  ${If} $AttaCutUpgrade != "1"
    ; A drive root ends in a backslash, which would double up in the subfolder path.
    StrCpy $0 $INSTDIR 1 -1
    ${If} $0 == "\"
      StrCpy $INSTDIR $INSTDIR -1
    ${EndIf}
    ; Retain builder's app-subfolder protection for first installs. An upgrade
    ; must instead keep the exact registered path, including a generic folder.
    Call instFilesPre
  ${EndIf}
FunctionEnd
!endif

Function AttaCutShortcutPageCreate
  ${If} $AttaCutUpgrade == "1"
    Abort
  ${EndIf}
  nsDialogs::Create 1018
  Pop $0
  ${If} $0 == error
    Abort
  ${EndIf}

  ${NSD_CreateLabel} 0 0 100% 24u "Choose which shortcuts Setup should create."
  Pop $0
  ${NSD_CreateCheckbox} 0 32u 100% 12u "Create a desktop shortcut"
  Pop $AttaCutDesktopShortcutCheckbox
  ${NSD_Check} $AttaCutDesktopShortcutCheckbox
  StrCpy $AttaCutCreateDesktopShortcut "1"

  nsDialogs::Show
FunctionEnd

Function AttaCutShortcutPageLeave
  ${NSD_GetState} $AttaCutDesktopShortcutCheckbox $0
  ${If} $0 == ${BST_CHECKED}
    StrCpy $AttaCutCreateDesktopShortcut "1"
  ${Else}
    StrCpy $AttaCutCreateDesktopShortcut "0"
  ${EndIf}
FunctionEnd
!endif

; Test packages use a unique app identity and must not touch production verbs.
!if "${APP_ID}" == "dev.attacut.app"
  !define ATTACUT_SHELL_VERB "AttaCut"
!else
  !define ATTACUT_SHELL_VERB "${APP_ID}"
!endif

!macro RegisterAttaCutEditVerb EXT
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\${ATTACUT_SHELL_VERB}" "" "Edit with AttaCut"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\${ATTACUT_SHELL_VERB}" "Icon" "$INSTDIR\AttaCut.exe,0"
  WriteRegStr SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\${ATTACUT_SHELL_VERB}\command" "" '$\"$INSTDIR\AttaCut.exe$\" $\"%1$\"'
!macroend

!macro UnregisterAttaCutEditVerb EXT
  DeleteRegKey SHCTX "Software\Classes\SystemFileAssociations\.${EXT}\shell\${ATTACUT_SHELL_VERB}"
!macroend

!macro ForEachAttaCutExtension ACTION
  !insertmacro ${ACTION} "mp4"
  !insertmacro ${ACTION} "mov"
  !insertmacro ${ACTION} "mkv"
  !insertmacro ${ACTION} "webm"
  !insertmacro ${ACTION} "avi"
  !insertmacro ${ACTION} "m4v"
  !insertmacro ${ACTION} "ts"
  !insertmacro ${ACTION} "mts"
  !insertmacro ${ACTION} "m2ts"
  !insertmacro ${ACTION} "mpg"
  !insertmacro ${ACTION} "mpeg"
  !insertmacro ${ACTION} "m2v"
  !insertmacro ${ACTION} "vob"
  !insertmacro ${ACTION} "flv"
  !insertmacro ${ACTION} "wmv"
  !insertmacro ${ACTION} "asf"
  !insertmacro ${ACTION} "ogv"
  !insertmacro ${ACTION} "mxf"
  !insertmacro ${ACTION} "3gp"
  !insertmacro ${ACTION} "3g2"
  !insertmacro ${ACTION} "f4v"
  !insertmacro ${ACTION} "m1v"
  !insertmacro ${ACTION} "mpe"
  !insertmacro ${ACTION} "m2p"
  !insertmacro ${ACTION} "m2t"
  !insertmacro ${ACTION} "mod"
  !insertmacro ${ACTION} "tod"
  !insertmacro ${ACTION} "vro"
  !insertmacro ${ACTION} "divx"
  !insertmacro ${ACTION} "dv"
  !insertmacro ${ACTION} "ogm"
  !insertmacro ${ACTION} "wtv"
  !insertmacro ${ACTION} "dvr-ms"
  !insertmacro ${ACTION} "mjpg"
  !insertmacro ${ACTION} "h264"
  !insertmacro ${ACTION} "264"
  !insertmacro ${ACTION} "h265"
  !insertmacro ${ACTION} "265"
  !insertmacro ${ACTION} "hevc"
!macroend

!macro customInstall
  !ifndef DO_NOT_CREATE_DESKTOP_SHORTCUT
  ${If} $AttaCutCreateDesktopShortcut == "0"
    Delete "$newDesktopLink"
  ${EndIf}
  !endif

  !insertmacro ForEachAttaCutExtension RegisterAttaCutEditVerb
  System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0x1000, i 0, i 0)'
!macroend

!macro customUnInstall
  !insertmacro ForEachAttaCutExtension UnregisterAttaCutEditVerb
  System::Call 'Shell32::SHChangeNotify(i 0x08000000, i 0x1000, i 0, i 0)'
!macroend
