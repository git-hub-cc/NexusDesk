; This include is resolved from the source directory by Tauri.
!define NEXUSDESK_RUNTIME_SCRIPT "${__FILEDIR__}\ensure-vc-runtime.ps1"

!macro NEXUSDESK_MIGRATE_LEGACY NAME
  ReadRegStr $0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NAME}" "UninstallString"
  ${If} $0 != ""
    DetailPrint "正在移除旧版 ${NAME}..."
    ClearErrors
    ExecWait '$0 /S' $1
    ${If} ${Errors}
      StrCpy $1 1603
    ${EndIf}
    ReadRegStr $0 HKLM "Software\Microsoft\Windows\CurrentVersion\Uninstall\${NAME}" "UninstallString"
    ${If} $1 != 0
    ${OrIf} $0 != ""
      MessageBox MB_OK|MB_ICONSTOP "无法移除旧版 ${NAME}。请关闭应用后重试安装。" /SD IDOK
      SetErrorLevel 1603
      Abort
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREINSTALL
  InitPluginsDir
  File /oname=$PLUGINSDIR\ensure-vc-runtime.ps1 "${NEXUSDESK_RUNTIME_SCRIPT}"
  DetailPrint "正在检查 Microsoft Visual C++ 运行库（${ARCH}）..."
  nsExec::ExecToLog '"$SYSDIR\WindowsPowerShell\v1.0\powershell.exe" -NoLogo -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "$PLUGINSDIR\ensure-vc-runtime.ps1" -Architecture "${ARCH}"'
  Pop $0
  ${If} $0 == 3010
    SetRebootFlag true
  ${ElseIf} $0 != 0
    DetailPrint "Microsoft Visual C++ 运行库安装失败，错误代码：$0"
    MessageBox MB_OK|MB_ICONSTOP "Microsoft Visual C++ 运行库安装失败（错误代码 $0）。请检查网络连接后重新运行安装程序，并查看安装详情。" /SD IDOK
    SetErrorLevel 1603
    Abort
  ${EndIf}
  !insertmacro NEXUSDESK_MIGRATE_LEGACY "NexusDesk-full"
  !insertmacro NEXUSDESK_MIGRATE_LEGACY "NexusDesk-stt"
  !ifdef NEXUSDESK_FULL
    !insertmacro NEXUSDESK_INSTALL_SOFTWARE
  !endif
!macroend

; 注册为 Windows 的浏览器候选，并让旧版 Windows 直接使用 HTTP/HTTPS 关联。
!macro NSIS_HOOK_POSTINSTALL
  !ifmacrodef NEXUSDESK_REMOVE_BUNDLED_MODELS
    !insertmacro NEXUSDESK_REMOVE_BUNDLED_MODELS
  !endif
  !ifmacrodef NEXUSDESK_INSTALL_ONLINE_SOFTWARE
    !insertmacro NEXUSDESK_INSTALL_ONLINE_SOFTWARE
  !endif
  SetRegView 64
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}" "" "${PRODUCTNAME}"
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}" "LocalizedString" "${PRODUCTNAME}"
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\""
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"

  WriteRegStr HKLM "Software\RegisteredApplications" "${PRODUCTNAME}" "Software\Clients\StartMenuInternet\${PRODUCTNAME}\Capabilities"
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}\Capabilities" "ApplicationName" "${PRODUCTNAME}"
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}\Capabilities" "ApplicationDescription" "${PRODUCTNAME} 浏览器"
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}\Capabilities\URLAssociations" "http" "${PRODUCTNAME}URL"
  WriteRegStr HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}\Capabilities\URLAssociations" "https" "${PRODUCTNAME}URL"

  WriteRegStr HKLM "Software\Classes\${PRODUCTNAME}URL" "" "URL:${PRODUCTNAME} URL"
  WriteRegStr HKLM "Software\Classes\${PRODUCTNAME}URL" "URL Protocol" ""
  WriteRegStr HKLM "Software\Classes\${PRODUCTNAME}URL\DefaultIcon" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\",0"
  WriteRegStr HKLM "Software\Classes\${PRODUCTNAME}URL\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""

  ; 直接写入协议命令，兼容尚未使用 UserChoice 保护的 Windows 版本。
  WriteRegStr HKLM "Software\Classes\http\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
  WriteRegStr HKLM "Software\Classes\https\shell\open\command" "" "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  ${If} $UpdateMode <> 1
    RMDir /r "$INSTDIR\software\codex"
    RMDir /r "$INSTDIR\software\codex.previous"
    RMDir "$INSTDIR\software"
    RMDir "$INSTDIR"
  ${EndIf}
  SetRegView 64
  ReadRegStr $0 HKLM "Software\Classes\http\shell\open\command" ""
  ${If} $0 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    DeleteRegKey HKLM "Software\Classes\http\shell\open\command"
  ${EndIf}
  ReadRegStr $0 HKLM "Software\Classes\https\shell\open\command" ""
  ${If} $0 == "$\"$INSTDIR\${MAINBINARYNAME}.exe$\" $\"%1$\""
    DeleteRegKey HKLM "Software\Classes\https\shell\open\command"
  ${EndIf}
  DeleteRegKey HKLM "Software\Classes\${PRODUCTNAME}URL"
  DeleteRegKey HKLM "Software\Clients\StartMenuInternet\${PRODUCTNAME}"
  DeleteRegValue HKLM "Software\RegisteredApplications" "${PRODUCTNAME}"
!macroend
