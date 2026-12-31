; Installer hooks for xin-lock-lite (鑫锁.lite).
; Upgrades run uninstallers silently; data files are kept in that case.

!macro NSIS_HOOK_PREINSTALL
  ; Silently remove a previous xin-lock installation before installing xin-lock-lite.
  ; Its silent uninstaller keeps user data, which is migrated by the app on first launch.
  ReadRegStr $R0 HKCU "Software\Microsoft\Windows\CurrentVersion\Uninstall\xin-lock" "UninstallString"
  StrCmp $R0 "" xinlock_lite_preinstall_done
  StrCpy $R1 $R0 1
  StrCmp $R1 '"' 0 xinlock_lite_old_uninst_path_ready
  StrCpy $R0 $R0 -2 1
xinlock_lite_old_uninst_path_ready:
  IfFileExists "$R0" 0 xinlock_lite_preinstall_done
  ExecWait '"$R0" /S'
xinlock_lite_preinstall_done:
!macroend

!macro NSIS_HOOK_PREUNINSTALL
  IfSilent xinlock_lite_uninstall_done
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除 xin-lock-lite（鑫锁.lite）的数据文件？$\r$\n$\r$\n将删除本机的账册、备份与设置。$\r$\n选择“否”将保留数据，重新安装后可用原主密码或恢复密钥继续解锁。" IDNO xinlock_lite_uninstall_done

  ; Data directory from environment override or pointer file (new, then legacy).
  ReadEnvStr $R0 "XIN_LOCK_LITE_DATA_DIR"
  StrCmp $R0 "" xinlock_lite_read_pointer
  Goto xinlock_lite_check_custom
xinlock_lite_read_pointer:
  FileOpen $R1 "$APPDATA\xin-lock-lite\data-dir.txt" r
  IfErrors xinlock_lite_read_legacy_pointer
  FileRead $R1 $R0
  FileClose $R1
  StrCmp $R0 "" xinlock_lite_read_legacy_pointer
  Goto xinlock_lite_check_custom
xinlock_lite_read_legacy_pointer:
  FileOpen $R1 "$APPDATA\XIN-LOCK\data-dir.txt" r
  IfErrors xinlock_lite_clean_default
  FileRead $R1 $R0
  FileClose $R1
  StrCmp $R0 "" xinlock_lite_clean_default

xinlock_lite_check_custom:
  ; Only remove files from directories that actually contain this app's data.
  IfFileExists "$R0\vault.xinlock" xinlock_lite_clean_custom
  IfFileExists "$R0\config.json" xinlock_lite_clean_custom
  IfFileExists "$R0\lock-guard.json" xinlock_lite_clean_custom
  IfFileExists "$R0\backups\vault-*.xinlock" xinlock_lite_clean_custom
  Goto xinlock_lite_clean_default

xinlock_lite_clean_custom:
  Delete "$R0\vault.xinlock"
  Delete "$R0\vault.xinlock.tmp"
  Delete "$R0\config.json"
  Delete "$R0\data.lock"
  Delete "$R0\lock-guard.json"
  RMDir /r "$R0\backups"
  RMDir "$R0"

xinlock_lite_clean_default:
  ; Default data directory (Documents).
  Delete "$DOCUMENTS\xin-lock-lite\data\vault.xinlock"
  Delete "$DOCUMENTS\xin-lock-lite\data\vault.xinlock.tmp"
  Delete "$DOCUMENTS\xin-lock-lite\data\config.json"
  Delete "$DOCUMENTS\xin-lock-lite\data\data.lock"
  Delete "$DOCUMENTS\xin-lock-lite\data\lock-guard.json"
  RMDir /r "$DOCUMENTS\xin-lock-lite\data\backups"
  RMDir "$DOCUMENTS\xin-lock-lite\data"
  RMDir "$DOCUMENTS\xin-lock-lite"

  ; Legacy default data directory.
  Delete "$DOCUMENTS\xin-lock\data\vault.xinlock"
  Delete "$DOCUMENTS\xin-lock\data\vault.xinlock.tmp"
  Delete "$DOCUMENTS\xin-lock\data\config.json"
  Delete "$DOCUMENTS\xin-lock\data\data.lock"
  Delete "$DOCUMENTS\xin-lock\data\lock-guard.json"
  RMDir /r "$DOCUMENTS\xin-lock\data\backups"
  RMDir "$DOCUMENTS\xin-lock\data"
  RMDir "$DOCUMENTS\xin-lock"

  ; Pointer directories and older AppData data locations.
  Delete "$APPDATA\xin-lock-lite\vault.xinlock"
  Delete "$APPDATA\xin-lock-lite\vault.xinlock.tmp"
  Delete "$APPDATA\xin-lock-lite\config.json"
  Delete "$APPDATA\xin-lock-lite\data.lock"
  Delete "$APPDATA\xin-lock-lite\lock-guard.json"
  Delete "$APPDATA\xin-lock-lite\data-dir.txt"
  Delete "$APPDATA\xin-lock-lite\data-dir.txt.tmp"
  RMDir /r "$APPDATA\xin-lock-lite\backups"
  RMDir "$APPDATA\xin-lock-lite"

  Delete "$APPDATA\XIN-LOCK\vault.xinlock"
  Delete "$APPDATA\XIN-LOCK\vault.xinlock.tmp"
  Delete "$APPDATA\XIN-LOCK\config.json"
  Delete "$APPDATA\XIN-LOCK\data.lock"
  Delete "$APPDATA\XIN-LOCK\lock-guard.json"
  Delete "$APPDATA\XIN-LOCK\data-dir.txt"
  Delete "$APPDATA\XIN-LOCK\data-dir.txt.tmp"
  RMDir /r "$APPDATA\XIN-LOCK\backups"
  RMDir "$APPDATA\XIN-LOCK"

xinlock_lite_uninstall_done:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$SMPROGRAMS\鑫锁.lite.lnk"
  Delete "$SMPROGRAMS\鑫锁.lnk"
  Delete "$SMPROGRAMS\xin-lock-lite.lnk"
  Delete "$SMPROGRAMS\xin-lock.lnk"
  Delete "$DESKTOP\鑫锁.lite.lnk"
  Delete "$DESKTOP\鑫锁.lnk"
  Delete "$DESKTOP\xin-lock-lite.lnk"
  Delete "$DESKTOP\xin-lock.lnk"
!macroend
