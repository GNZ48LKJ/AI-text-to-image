Unicode true
ManifestDPIAware true
RequestExecutionLevel user
SetCompressor /SOLID lzma
SetCompressorDictSize 16
SetDatablockOptimize on
CRCCheck force
!include "MUI2.nsh"
!include "x64.nsh"
!include "WinVer.nsh"

!define PROFILE "ai-outpaint-console-clean"
!define APPNAME "AI 扩图工作台（空白版）"
!define EXE "AI扩图工作台.exe"
!define UNKEY "Software\Microsoft\Windows\CurrentVersion\Uninstall\${PROFILE}"
!define DATA "$APPDATA\${PROFILE}\data"
Name "${APPNAME}"
OutFile "${OUTPUT}"
InstallDir "$LOCALAPPDATA\Programs\${PROFILE}"
InstallDirRegKey HKCU "${UNKEY}" "InstallLocation"
BrandingText "${APPNAME}  ${VERSION}  ·  Windows x64"
VIProductVersion "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductName" "${APPNAME}"
VIAddVersionKey /LANG=2052 "FileDescription" "${APPNAME} 安装程序"
VIAddVersionKey /LANG=2052 "FileVersion" "${VERSION}.0"
VIAddVersionKey /LANG=2052 "ProductVersion" "${VERSION}"
VIAddVersionKey /LANG=2052 "CompanyName" "PURE TEA"
VIAddVersionKey /LANG=2052 "LegalCopyright" ""

!define MUI_ICON "${ICON}"
!define MUI_UNICON "${ICON}"
!define MUI_ABORTWARNING
!define MUI_WELCOMEPAGE_TITLE "安装 AI 扩图工作台$\r$\n空白版"
!define MUI_WELCOMEPAGE_TEXT "首次安装不含已保存的接入或 API 密钥。$\r$\n$\r$\n启动后，点击右上角的「接入配置」，添加网关地址、API 密钥和模型即可使用。$\r$\n$\r$\n重装会保留本机已有的配置和历史记录。"
!insertmacro MUI_PAGE_WELCOME
!insertmacro MUI_PAGE_DIRECTORY
!insertmacro MUI_PAGE_INSTFILES
!define MUI_FINISHPAGE_RUN "$INSTDIR\${EXE}"
!define MUI_FINISHPAGE_RUN_TEXT "启动 AI 扩图工作台（空白版）"
!insertmacro MUI_PAGE_FINISH
!define MUI_UNCONFIRMPAGE_TEXT_TOP "即将卸载 AI 扩图工作台（空白版）。请先关闭本程序。配置和历史图片将保留在 $APPDATA\${PROFILE}。"
!insertmacro MUI_UNPAGE_CONFIRM
!insertmacro MUI_UNPAGE_INSTFILES
!insertmacro MUI_LANGUAGE "SimpChinese"

Function .onInit
  ${IfNot} ${RunningX64}
  ${OrIfNot} ${AtLeastWin10}
    MessageBox MB_OK|MB_ICONSTOP "本软件需要 Windows 10 或更高版本的 64 位系统。" /SD IDOK
    Abort
  ${EndIf}
  SetShellVarContext current
FunctionEnd

Section "AI 扩图工作台（空白版）"
  ${If} ${FileExists} "$INSTDIR\*.*"
  ${AndIfNot} ${FileExists} "$INSTDIR\${PROFILE}.install"
    MessageBox MB_OK|MB_ICONSTOP "此目录已有其他文件，请选择空目录，避免覆盖现有程序。" /SD IDOK
    Abort
  ${EndIf}
  SetOutPath "$INSTDIR"
  File /oname=${PROFILE}.install "${STAGE}\edition.txt"
  !include "${STAGE}\install.nsh"

  ${IfNot} ${FileExists} "${DATA}\providers.json"
    SetOutPath "${DATA}"
    SetOverwrite off
    File /oname=providers.json "${STAGE}\empty-providers.json"
    SetOverwrite on
  ${EndIf}
  SetOutPath "$INSTDIR"
  WriteUninstaller "$INSTDIR\卸载.exe"
  CreateShortcut "$DESKTOP\${APPNAME}.lnk" "$INSTDIR\${EXE}"
  CreateShortcut "$SMPROGRAMS\${APPNAME}.lnk" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNKEY}" "DisplayName" "${APPNAME}"
  WriteRegStr HKCU "${UNKEY}" "DisplayVersion" "${VERSION}"
  WriteRegStr HKCU "${UNKEY}" "Publisher" "PURE TEA"
  WriteRegStr HKCU "${UNKEY}" "InstallLocation" "$INSTDIR"
  WriteRegStr HKCU "${UNKEY}" "DisplayIcon" "$INSTDIR\${EXE}"
  WriteRegStr HKCU "${UNKEY}" "UninstallString" '"$INSTDIR\卸载.exe"'
  WriteRegStr HKCU "${UNKEY}" "QuietUninstallString" '"$INSTDIR\卸载.exe" /S'
  WriteRegDWORD HKCU "${UNKEY}" "EstimatedSize" ${SIZE_KB}
  WriteRegDWORD HKCU "${UNKEY}" "NoModify" 1
  WriteRegDWORD HKCU "${UNKEY}" "NoRepair" 1
SectionEnd

Section "Uninstall"
  SetShellVarContext current
  ${IfNot} ${FileExists} "$INSTDIR\${PROFILE}.install"
    Abort
  ${EndIf}
  ClearErrors
  Delete "$INSTDIR\${EXE}"
  ${If} ${Errors}
    MessageBox MB_OK|MB_ICONSTOP "请先退出 AI 扩图工作台（空白版），然后重新卸载。" /SD IDOK
    Abort
  ${EndIf}
  !include "${STAGE}\uninstall.nsh"
  Delete "$INSTDIR\${PROFILE}.install"
  Delete "$DESKTOP\${APPNAME}.lnk"
  Delete "$SMPROGRAMS\${APPNAME}.lnk"
  DeleteRegKey HKCU "${UNKEY}"
  Delete "$INSTDIR\卸载.exe"
  RMDir "$INSTDIR"
SectionEnd
