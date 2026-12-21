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
AppVersion=0.1.48
VersionInfoVersion=0.1.48.0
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
Name: "cleanwebview"; Description: "清理旧版界面缓存（仅在界面显示异常时勾选，不影响待上传答卷与设备授权）"; GroupDescription: "旧数据清理选项（安装前执行）："; Flags: unchecked
Name: "resetalldata"; Description: "重置本机旧版扫描数据目录（自动备份至同级目录而非永久删除，将重新初始化设置）"; GroupDescription: "旧数据清理选项（安装前执行）："; Flags: unchecked

[Files]
Source: "{#PublishDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[InstallDelete]
Type: files; Name: "{group}\Scanner.lnk"
Type: filesandordirs; Name: "{app}\recognition"
Type: filesandordirs; Name: "{app}\wwwroot"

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
function NextButtonClick(CurPageID: Integer): Boolean;
var
  DataRoot, QueueDb, PagesDir, WarnMsg: String;
begin
  Result := True;
  if (CurPageID = wpSelectTasks) and WizardIsTaskSelected('resetalldata') then
  begin
    DataRoot := ExpandConstant('{localappdata}\OpenMarkingPlatform\Scanner');
    QueueDb := DataRoot + '\queue.sqlite3';
    PagesDir := DataRoot + '\pages';
    if FileExists(QueueDb) or DirExists(PagesDir) then
    begin
      WarnMsg :=
        '检测到本机存在历史扫描队列或扫描原图数据目录：' + #13#10 +
        DataRoot + #13#10#13#10 +
        '如果当前仍有未上传或未确认入库的答卷，请先取消勾选此项，完成上传后再重置！' + #13#10 +
        '为防止误删，继续安装会将旧目录完整备份移至同级 Scanner.backup-* 目录，不会永久销毁。' + #13#10#13#10 +
        '是否确认重置旧版扫描数据目录？';
      if MsgBox(WarnMsg, mbConfirmation, MB_YESNO or MB_DEFBUTTON2) <> IDYES then
      begin
        Result := False;
      end;
    end;
  end;
end;

procedure CurStepChanged(CurStep: TSetupStep);
var
  DataRoot, WebViewDir, BackupDir, Stamp: String;
begin
  if CurStep = ssInstall then
  begin
    DataRoot := ExpandConstant('{localappdata}\OpenMarkingPlatform\Scanner');
    WebViewDir := DataRoot + '\webview';
    if WizardIsTaskSelected('resetalldata') then
    begin
      if DirExists(DataRoot) then
      begin
        Stamp := GetDateTimeString('yyyymmdd-hhnnss', '-', ':');
        StringChangeEx(Stamp, ':', '', True);
        BackupDir := DataRoot + '.backup-' + Stamp;
        if not RenameFile(DataRoot, BackupDir) then
        begin
          MsgBox(
            '无法移走旧数据目录（可能有旧版扫描端进程仍在占用文件）。' + #13#10 +
            '旧数据保持原样未做更改，安装程序将继续更新程序本体。',
            mbError, MB_OK);
        end;
      end;
    end
    else if WizardIsTaskSelected('cleanwebview') then
    begin
      if DirExists(WebViewDir) then
      begin
        if not DelTree(WebViewDir, True, True, True) then
        begin
          MsgBox(
            '部分旧版网页缓存文件仍被占用，未能完全清理；重启电脑或再次打开扫描端即可恢复。',
            mbInformation, MB_OK);
        end;
      end;
    end;
  end;
end;
