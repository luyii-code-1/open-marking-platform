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
AppVersion=0.1.21
VersionInfoVersion=0.1.21.0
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
