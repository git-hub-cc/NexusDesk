!define NEXUSDESK_FULL
!define NEXUSDESK_FULL_SOURCE "${__FILEDIR__}"

!macro NEXUSDESK_INSTALL_SOFTWARE
  SetOutPath "$PLUGINSDIR\software-packages"
  File "${NEXUSDESK_FULL_SOURCE}\resources\full-installers\*.*"
  File "${NEXUSDESK_FULL_SOURCE}\install-full-software.ps1"
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\software-packages\install-full-software.ps1" -InstallDirectory "$INSTDIR"'
  Pop $0
  ${If} $0 == 3010
    SetRebootFlag true
  ${ElseIf} $0 != 0
    MessageBox MB_OK|MB_ICONSTOP "Software setup failed ($0). See installation details and %TEMP%\NexusDesk-full-software.log. Install App Installer (winget) if it is missing, then retry." /SD IDOK
    SetErrorLevel 1603
    Abort
  ${EndIf}
  SetOutPath "$INSTDIR"
!macroend

!include "${__FILEDIR__}\installer-hooks.nsh"
