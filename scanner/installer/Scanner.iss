#ifndef PublishDir
  #error PublishDir is required
#endif
#ifndef OutputDir
  #error OutputDir is required
#endif
#ifndef OutputName
  #define OutputName "OpenMarkingPlatform-Scanner-Setup"
#endif

#define ScannerName "OMP 扫描台"

[Setup]
AppId={{91DE2170-7F7E-4ED0-A384-E0956AEB5E8F}
AppName={#ScannerName}
AppVersion=0.1.35
VersionInfoVersion=0.1.35.0
VersionInfoProductName={#ScannerName}
SetupIconFile=..\omp.ico
AppPublisher=Open Marking Platform
DefaultDirName={localappdata}\Programs\OpenMarkingPlatform\Scanner
DefaultGroupName=Open Marking Platform
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputDir}
OutputBaseFilename={#OutputName}
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\OMP.Scanner.exe
CloseApplications=yes
SetupLogging=no

[Tasks]
Name: "cleanwebview"; Description: "清理旧版界面缓存（推荐，不影响待上传答卷与设备授权）"; GroupDescription: "旧数据清理选项（安装前执行）："
Name: "resetalldata"; Description: "完全清理本机所有旧版扫描数据、历史记录与配置（将清空本地队列与设备绑定）"; GroupDescription: "旧数据清理选项（安装前执行）："; Flags: unchecked

[Files]
Source: "{#PublishDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
Type: files; Name: "{group}\Scanner.lnk"

[Icons]
Name: "{group}\{#ScannerName}"; Filename: "{app}\OMP.Scanner.exe"
Name: "{autodesktop}\{#ScannerName}"; Filename: "{app}\OMP.Scanner.exe"

[Registry]
Root: HKCU; Subkey: "Software\Classes\omp-scanner"; ValueType: string; ValueData: "URL:{#ScannerName}"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\omp-scanner"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\omp-scanner\DefaultIcon"; ValueType: string; ValueData: "{app}\OMP.Scanner.exe,0"
Root: HKCU; Subkey: "Software\Classes\omp-scanner\shell\open\command"; ValueType: string; ValueData: """{app}\OMP.Scanner.exe"" ""%1"""

[Run]
Filename: "{app}\OMP.Scanner.exe"; Description: "打开 {#ScannerName}"; Flags: nowait postinstall skipifsilent

[Code]
procedure CurStepChanged(CurStep: TSetupStep);
var
  DataRoot, WebViewDir: String;
begin
  if CurStep = ssInstall then
  begin
    DataRoot := ExpandConstant('{localappdata}\OpenMarkingPlatform\Scanner');
    WebViewDir := DataRoot + '\webview';
    if WizardIsTaskSelected('resetalldata') then
    begin
      if DirExists(DataRoot) then
        DelTree(DataRoot, True, True, True);
    end
    else if WizardIsTaskSelected('cleanwebview') then
    begin
      if DirExists(WebViewDir) then
        DelTree(WebViewDir, True, True, True);
    end;
  end;
end;
