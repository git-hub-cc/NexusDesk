!define NEXUSDESK_FULL
!define NEXUSDESK_FULL_SOURCE "${__FILEDIR__}"

!macro NEXUSDESK_RUN_SOFTWARE_SCRIPT ARGS
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\software-packages\install-full-software.ps1" -InstallDirectory "$INSTDIR" ${ARGS}'
  Pop $0
  ${If} $0 == 3010
    SetRebootFlag true
  ${ElseIf} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "Software setup failed ($0). See installation details and %TEMP%\NexusDesk-full-software.log." /SD IDOK
    SetErrorLevel 1603
    Abort
  ${EndIf}
!macroend

!macro NEXUSDESK_INSTALL_PACKAGE NAME ARCHIVE
  ReadINIStr $0 "$PLUGINSDIR\software-packages\install-plan.ini" "Packages" "${NAME}"
  ${If} $0 == "install"
    DetailPrint "Extracting ${NAME} package..."
    File "${NEXUSDESK_FULL_SOURCE}\resources\full-installers\${ARCHIVE}"
    !insertmacro NEXUSDESK_RUN_SOFTWARE_SCRIPT "-PackageName ${NAME}"
    Delete "$PLUGINSDIR\software-packages\${ARCHIVE}"
  ${ElseIf} $0 != "skip"
    MessageBox MB_OK|MB_ICONSTOP "Software setup could not determine the status of ${NAME}." /SD IDOK
    SetErrorLevel 1603
    Abort
  ${EndIf}
!macroend

!macro NEXUSDESK_INSTALL_SOFTWARE
  SetOutPath "$PLUGINSDIR\software-packages"
  File "${NEXUSDESK_FULL_SOURCE}\resources\full-installers\packages.json"
  File "${NEXUSDESK_FULL_SOURCE}\install-full-software.ps1"
  !insertmacro NEXUSDESK_RUN_SOFTWARE_SCRIPT ""
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "adb" "adb.zip"
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "scrcpy" "scrcpy.zip"
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "ffmpeg" "ffmpeg.zip"
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "yt-dlp" "yt-dlp.zip"
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "git" "git.zip"
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "codex" "codex.zip"
  !insertmacro NEXUSDESK_INSTALL_PACKAGE "libreoffice" "libreoffice.msi"
  SetOutPath "$INSTDIR"
!macroend

!include "${__FILEDIR__}\installer-hooks.nsh"
