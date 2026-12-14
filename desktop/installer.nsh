; Custom NSIS upgrade hooks for AI Assistant.
; Fixes two upgrade failures that surface as "$(appCannotBeClosed)":
;   1. Electron child processes (renderer/GPU/utility/crashpad) or residual
;      bundled node.exe/postgres.exe under $INSTDIR still exiting when the
;      installer starts replacing files.
;   2. electron-builder's default un.atomicRMDir calls Rename from $INSTDIR to
;      $PLUGINSDIR\old-install, which always fails across drives (e.g. D:\ -> C:\).

!macro _AI_FIND_INSTDIR_PROCESS _RETURN
  System::Call 'kernel32::SetEnvironmentVariable(t "AI_INSTDIR", t "$INSTDIR")'
  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$d=($$env:AI_INSTDIR.TrimEnd('\'))+'\'; $$p=@(Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$PID -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) }); if ($$p.Count -gt 0) { exit 0 } else { exit 1 }"`
    Pop ${_RETURN}
  ${else}
    nsExec::Exec `"$CmdPath" /C tasklist /FI "USERNAME eq %USERNAME%" /FI "IMAGENAME eq ${APP_EXECUTABLE_FILENAME}" /FO CSV /NH | "$SYSDIR\findstr.exe" /B /I /C:"\"${APP_EXECUTABLE_FILENAME}\""`
    Pop ${_RETURN}
  ${endIf}
!macroend

!macro _AI_KILL_INSTDIR_PROCESS
  System::Call 'kernel32::SetEnvironmentVariable(t "AI_INSTDIR", t "$INSTDIR")'
  ${if} $IsPowerShellAvailable == 0
    nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "$$d=($$env:AI_INSTDIR.TrimEnd('\'))+'\'; Get-CimInstance Win32_Process | Where-Object { $$_.ProcessId -ne $$PID -and $$_.ExecutablePath -and $$_.ExecutablePath.StartsWith($$d, [System.StringComparison]::OrdinalIgnoreCase) } | ForEach-Object { Stop-Process -Id $$_.ProcessId -Force -ErrorAction SilentlyContinue }"`
    Pop $0
  ${else}
    nsExec::Exec `"$CmdPath" /C taskkill /F /T /IM "${APP_EXECUTABLE_FILENAME}" /FI "USERNAME eq %USERNAME%"`
    Pop $0
  ${endIf}
!macroend

!macro customCheckAppRunning
  !define _AI_CHK_ID ${__LINE__}
  ; Release the installer's own working-directory handle on $INSTDIR.
  SetOutPath $TEMP
  !insertmacro IS_POWERSHELL_AVAILABLE

  ; Allow an in-app updater exit to finish shutting down Electron children cleanly.
  ${if} ${isUpdated}
    StrCpy $R2 16
  ${else}
    StrCpy $R2 4
  ${endIf}
  StrCpy $R1 0

  _ai_grace_wait_${_AI_CHK_ID}:
    !insertmacro _AI_FIND_INSTDIR_PROCESS $R0
    ${if} $R0 != 0
      Goto _ai_not_running_${_AI_CHK_ID}
    ${endIf}
    IntOp $R1 $R1 + 1
    ${if} $R1 <= $R2
      Sleep 500
      Goto _ai_grace_wait_${_AI_CHK_ID}
    ${endIf}

  ; Still running after graceful wait. Ask manual interactive callers to confirm closing.
  ${ifNot} ${isUpdated}
  ${andIfNot} ${Silent}
    MessageBox MB_OKCANCEL|MB_ICONEXCLAMATION "$(appRunning)" /SD IDOK IDOK _ai_stop_proc_${_AI_CHK_ID}
    Quit
  ${endIf}

  _ai_stop_proc_${_AI_CHK_ID}:
    DetailPrint "$(appClosing)"
    StrCpy $R1 0

  _ai_kill_loop_${_AI_CHK_ID}:
    IntOp $R1 $R1 + 1
    !insertmacro _AI_KILL_INSTDIR_PROCESS
    Sleep 1000
    !insertmacro _AI_FIND_INSTDIR_PROCESS $R0
    ${if} $R0 != 0
      Goto _ai_not_running_${_AI_CHK_ID}
    ${endIf}
    DetailPrint `Waiting for "${PRODUCT_NAME}" to close.`
    ${if} $R1 >= 5
      MessageBox MB_RETRYCANCEL|MB_ICONEXCLAMATION "$(appCannotBeClosed)" /SD IDCANCEL IDRETRY _ai_kill_loop_${_AI_CHK_ID}
      Quit
    ${else}
      Goto _ai_kill_loop_${_AI_CHK_ID}
    ${endIf}

  _ai_not_running_${_AI_CHK_ID}:
    !ifndef BUILD_UNINSTALLER
      ; Older uninstallers (<= 0.1.4) move $INSTDIR files into $PLUGINSDIR on C:\.
      ; If the previous version was installed on another drive, clear old app files
      ; in place first while leaving the uninstaller binary for shortcut/registry cleanup.
      StrCpy $R2 $INSTDIR 2
      StrCpy $R3 $TEMP 2
      ${if} $R2 != $R3
      ${andIf} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ${if} $IsPowerShellAvailable == 0
          System::Call 'kernel32::SetEnvironmentVariable(t "AI_INSTDIR", t "$INSTDIR")'
          System::Call 'kernel32::SetEnvironmentVariable(t "AI_UNINST", t "${UNINSTALL_FILENAME}")'
          nsExec::Exec `"$PowerShellPath" -NoProfile -NonInteractive -Command "Get-ChildItem -LiteralPath $$env:AI_INSTDIR -Force | Where-Object { $$_.Name -ine $$env:AI_UNINST } | Remove-Item -Recurse -Force -ErrorAction SilentlyContinue"`
          Pop $0
        ${else}
          RMDir /r "$INSTDIR\resources"
          RMDir /r "$INSTDIR\locales"
          Delete "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
        ${endIf}
      ${endIf}
    !endif
  !undef _AI_CHK_ID
!macroend

!macro customRemoveFiles
  !define _AI_RM_ID ${__LINE__}
  ; Remove files directly in $INSTDIR instead of renaming across volumes into $PLUGINSDIR.
  SetOutPath $TEMP
  StrCpy $R1 0
  _ai_rm_loop_${_AI_RM_ID}:
    IntOp $R1 $R1 + 1
    RMDir /r "$INSTDIR"
    ${IfNot} ${FileExists} "$INSTDIR\${APP_EXECUTABLE_FILENAME}"
    ${AndIfNot} ${FileExists} "$INSTDIR\resources\*.*"
      Goto _ai_rm_done_${_AI_RM_ID}
    ${EndIf}
    ${If} $R1 >= 5
      Abort `Can't remove existing files from "$INSTDIR".`
    ${EndIf}
    Sleep 1000
    Goto _ai_rm_loop_${_AI_RM_ID}
  _ai_rm_done_${_AI_RM_ID}:
  !undef _AI_RM_ID
!macroend
