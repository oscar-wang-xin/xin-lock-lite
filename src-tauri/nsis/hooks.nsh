; 安装后显示名为 xin-lock（中文名「鑫锁」不用于安装后显示名）。
; productName = xin-lock 时 NSIS 直接生成 xin-lock.lnk / DisplayName = xin-lock / 安装目录 xin-lock；
; 本钩子只清理 旧版本遗留的中文快捷方式 鑫锁.lnk（开始菜单 + 桌面），
; 卸载时同样清理遗留项（新卸载器默认清理 xin-lock.lnk）。

!macro NSIS_HOOK_POSTINSTALL
  Delete "$SMPROGRAMS\鑫锁.lnk"
  Delete "$DESKTOP\鑫锁.lnk"
!macroend

!macro NSIS_HOOK_POSTUNINSTALL
  Delete "$SMPROGRAMS\鑫锁.lnk"
  Delete "$DESKTOP\鑫锁.lnk"
!macroend
