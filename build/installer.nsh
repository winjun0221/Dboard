; Removes the Windows scheduled task made by src/main/winsched.ts (same name as entryName there); updates keep it
!macro customUnInstall
  ${ifNot} ${isUpdated}
    ReadEnvStr $0 USERNAME
    nsExec::Exec '"$SYSDIR\schtasks.exe" /Delete /TN "DBoard scheduled tasks ($0)" /F'
    Pop $0
  ${endIf}
!macroend
