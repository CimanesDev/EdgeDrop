; Fling installer hooks (Tauri NSIS). Fling installs for the current user, without admin rights.
; Other PCs and phones reach Fling over the local network, so after installing we offer to allow
; it through Windows Firewall on private networks (one permission prompt), instead of Windows
; asking later in the middle of a session. Silent installs (the auto-updater) skip all of this.

!macro NSIS_HOOK_POSTINSTALL
  ${IfNot} ${Silent}
    nsExec::ExecToStack 'netsh advfirewall firewall show rule name="Fling"'
    Pop $0
    Pop $1
    ${If} $0 != 0
      MessageBox MB_YESNO|MB_ICONQUESTION "Allow Fling through Windows Firewall on private networks?$\r$\n$\r$\nOther PCs and your phone need this to reach Fling on your Wi-Fi. Windows will ask for permission once. Public networks stay blocked." IDNO fling_fw_skip
        ExecShell /INVOKEIDLIST "runas" "$SYSDIR\netsh.exe" 'advfirewall firewall add rule name="Fling" dir=in action=allow program="$INSTDIR\Fling.exe" profile=private enable=yes' SW_HIDE
      fling_fw_skip:
    ${EndIf}
  ${EndIf}
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  ${IfNot} ${Silent}
    nsExec::ExecToStack 'netsh advfirewall firewall show rule name="Fling"'
    Pop $0
    Pop $1
    ${If} $0 == 0
      ExecShell /INVOKEIDLIST "runas" "$SYSDIR\netsh.exe" 'advfirewall firewall delete rule name="Fling"' SW_HIDE
    ${EndIf}
  ${EndIf}
!macroend
