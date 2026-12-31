; Installer hooks for xin-lock.
; Upgrades run the previous uninstaller silently; data files are kept in that case.

!macro NSIS_HOOK_PREUNINSTALL
  IfSilent xinlock_uninstall_done
  MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "是否同时删除 XIN-LOCK 的数据文件？$\r$\n$\r$\n将删除本机的账册、备份与设置。$\r$\n选择“否”将保留数据，重新安装后可用原主密码或恢复密钥继续解锁。" IDNO xinlock_uninstall_done

  ; Data directory from environment override or pointer file.
  ReadEnvStr $R0 "XIN_LOCK_DATA_DIR"
  StrCmp $R0 "" xinlock_read_pointer
  Goto xinlock_check_custom
xinlock_read_pointer:
  FileOpen $R1 "$APPDATA\XIN-LOCK\data-dir.txt" r
  IfErrors xinlock_clean_default
  FileRead $R1 $R0
  FileClose $R1
  StrCmp $R0 "" xinlock_clean_default

xinlock_check_custom:
  ; Only remove files from directories that actually contain this app's data.
  IfFileExists "$R0\vault.xinlock" xinlock_clean_custom
  IfFileExists "$R0\config.json" xinlock_clean_custom
  IfFileExists "$R0\lock-guard.json" xinlock_clean_custom
  IfFileExists "$R0\backups\backup-*.xinlock" xinlock_clean_custom
  Goto xinlock_clean_default

xinlock_clean_custom:
  Delete "$R0\vault.xinlock"
  Delete "$R0\vault.xinlock.tmp"
  Delete "$R0\config.json"
  Delete "$R0\data.lock"
  Delete "$R0\lock-guard.json"
  RMDir /r "$R0\backups"
  RMDir "$R0"

xinlock_clean_default:
  Delete "$DOCUMENTS\xin-lock\data\vault.xinlock"
  Delete "$DOCUMENTS\xin-lock\data\vault.xinlock.tmp"
  Delete "$DOCUMENTS\xin-lock\data\config.json"
  Delete "$DOCUMENTS\xin-lock\data\data.lock"
  Delete "$DOCUMENTS\xin-lock\data\lock-guard.json"
  RMDir /r "$DOCUMENTS\xin-lock\data\backups"
  RMDir "$DOCUMENTS\xin-lock\data"
  RMDir "$DOCUMENTS\xin-lock"

  Delete "$APPDATA\XIN-LOCK\vault.xinlock"
  Delete "$APPDATA\XIN-LOCK\vault.xinlock.tmp"
  Delete "$APPDATA\XIN-LOCK\config.json"
  Delete "$APPDATA\XIN-LOCK\data.lock"
  Delete "$APPDATA\XIN-LOCK\lock-guard.json"
  Delete "$APPDATA\XIN-LOCK\data-dir.txt"
  Delete "$APPDATA\XIN-LOCK\data-dir.txt.tmp"
  RMDir /r "$APPDATA\XIN-LOCK\backups"
  RMDir "$APPDATA\XIN-LOCK"

xinlock_uninstall_done:
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$SMPROGRAMS\鑫锁.lnk"
  Delete "$DESKTOP\鑫锁.lnk"
!macroend
