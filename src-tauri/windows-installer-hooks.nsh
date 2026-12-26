; Passive installers use Restart Manager to force-close a running application.
; Give the updating instance time to save playback, downloads and cookies first.
!macro NSIS_HOOK_PREINSTALL
  Push $0
  Push $1
  Push $2
  ${GetOptions} $CMDLINE "/BiuBiuWaitPid=" $0
  ${IfNot} ${Errors}
    System::Call 'kernel32::OpenProcess(i 0x00100000, i 0, i r0) p.r1 ?e'
    Pop $2
    ${If} $1 P<> 0
      System::Call 'kernel32::WaitForSingleObject(p r1, i 30000) i.r2'
      System::Call 'kernel32::CloseHandle(p r1)'
      ${If} $2 != 0
        Abort "BiuBiu is still running. Close it and retry the update."
      ${EndIf}
    ${ElseIf} $2 != 87 ; ERROR_INVALID_PARAMETER means the process is already gone.
      Abort "Could not wait for BiuBiu to exit. Please retry the update."
    ${EndIf}
  ${EndIf}
  ClearErrors
  Pop $2
  Pop $1
  Pop $0
!macroend

!macro NotifyBiuBiuIconChanged PATH
  IfFileExists "${PATH}" 0 +2
    ; SHCNE_UPDATEITEM, SHCNF_PATHW | SHCNF_FLUSHNOWAIT
    System::Call 'shell32::SHChangeNotify(i 0x00002000, i 0x2005, w "${PATH}", p 0)'
!macroend

!macro NSIS_HOOK_POSTINSTALL
  !insertmacro NotifyBiuBiuIconChanged "$INSTDIR\${MAINBINARYNAME}.exe"
  !insertmacro NotifyBiuBiuIconChanged "$SMPROGRAMS\${PRODUCTNAME}.lnk"
  !if "${STARTMENUFOLDER}" != ""
    !insertmacro NotifyBiuBiuIconChanged "$SMPROGRAMS\$AppStartMenuFolder\${PRODUCTNAME}.lnk"
  !endif
  !insertmacro NotifyBiuBiuIconChanged "$DESKTOP\${PRODUCTNAME}.lnk"
!macroend
