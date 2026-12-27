!define NEXUSDESK_ONLINE_SCRIPT "${__FILEDIR__}\install-online-software.ps1"

!macro NEXUSDESK_INSTALL_ONLINE_SOFTWARE
  InitPluginsDir
  File /oname=$PLUGINSDIR\install-online-software.ps1 "${NEXUSDESK_ONLINE_SCRIPT}"
  DetailPrint "正在通过 WinGet 安装功能依赖..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\install-online-software.ps1" -InstallDirectory "$INSTDIR" -FailureReport "$PLUGINSDIR\online-failures.txt"'
  Pop $0
  ${If} $0 == 3010
    SetRebootFlag true
  ${EndIf}
  ${If} ${FileExists} "$PLUGINSDIR\online-failures.txt"
    FileOpen $1 "$PLUGINSDIR\online-failures.txt" r
    FileRead $1 $2
    FileClose $1
    DetailPrint "以下软件未能安装：$2"
    MessageBox MB_OK|MB_ICONEXCLAMATION "NexusDesk 已安装。以下软件未能安装：$\r$\n$2$\r$\n可在软件管理中重试。日志为 %TEMP%\NexusDesk-online-software.log。" /SD IDOK
  ${ElseIf} $0 != 0
  ${AndIf} $0 != 3010
    DetailPrint "WinGet 安装脚本执行失败（退出代码 $0）。"
    MessageBox MB_OK|MB_ICONEXCLAMATION "NexusDesk 已安装。功能依赖安装未完成，可在软件管理中重试。请查看安装详情。" /SD IDOK
  ${EndIf}
!macroend

!include "${__FILEDIR__}\installer-hooks.nsh"
