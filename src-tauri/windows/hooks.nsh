; NSIS installer hooks (bundle.windows.nsis.installerHooks).
; The app adds its Windows Explorer entries itself (shell.rs, setting "Explorer Context Menu");
; the uninstaller removes them. Key names use the app identifier, like shell.rs.

!macro NSIS_HOOK_PREUNINSTALL
  DeleteRegKey HKCU "Software\Classes\*\shell\${BUNDLEID}"
  DeleteRegKey HKCU "Software\Classes\Directory\shell\${BUNDLEID}"
  DeleteRegKey HKCU "Software\Classes\Directory\Background\shell\${BUNDLEID}"
  DeleteRegValue HKCU "Software\Classes\*\OpenWithProgids" "${BUNDLEID}.file"
  DeleteRegKey HKCU "Software\Classes\${BUNDLEID}.file"
!macroend
