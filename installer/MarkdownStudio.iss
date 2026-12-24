; Requires Inno Setup 6.x. Supply a verified portable directory and version.
#ifndef PortableDir
  #error "Pass /DPortableDir=<verified Windows x64 portable directory>"
#endif
#ifndef AppVersion
  #error "Pass /DAppVersion=<package version>"
#endif
#ifndef OutputFolder
  #define OutputFolder "output"
#endif

[Setup]
AppId={{AA3AD916-7C72-4B17-83A7-7DD7EEBD23C6}
AppName=Markdown Studio
AppVersion={#AppVersion}
AppPublisher=Markdown Studio
DefaultDirName={localappdata}\Programs\Markdown Studio
DefaultGroupName=Markdown Studio
DisableProgramGroupPage=yes
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
OutputDir={#OutputFolder}
OutputBaseFilename=MarkdownStudio-{#AppVersion}-Windows-x64-Setup
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
UninstallDisplayIcon={app}\MarkdownStudio.exe
ChangesAssociations=yes
CloseApplications=yes
RestartApplications=no
UsePreviousAppDir=yes
SetupLogging=yes

[Tasks]
Name: "desktopicon"; Description: "Create a desktop shortcut"; Flags: unchecked
Name: "markdownopenwith"; Description: "Add Markdown Studio to Open with for .md and .markdown files (does not change the default app)"; Flags: unchecked

[Files]
Source: "{#PortableDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs

[Icons]
Name: "{group}\Markdown Studio"; Filename: "{app}\MarkdownStudio.exe"
Name: "{autodesktop}\Markdown Studio"; Filename: "{app}\MarkdownStudio.exe"; Tasks: desktopicon

; Register only our ProgID and OpenWithProgids entries. Never set a default
; extension value, never modify UserChoice, never remove another application's key.
[Registry]
Root: HKCU; Subkey: "Software\Classes\MarkdownStudio.Document"; ValueType: string; ValueData: "Markdown Studio document"; Flags: uninsdeletekey; Tasks: markdownopenwith
Root: HKCU; Subkey: "Software\Classes\MarkdownStudio.Document\DefaultIcon"; ValueType: string; ValueData: "{app}\MarkdownStudio.exe,0"; Tasks: markdownopenwith
Root: HKCU; Subkey: "Software\Classes\MarkdownStudio.Document\shell\open\command"; ValueType: string; ValueData: """{app}\MarkdownStudio.exe"" --open-with ""%1"""; Tasks: markdownopenwith
Root: HKCU; Subkey: "Software\Classes\.md\OpenWithProgids"; ValueType: none; ValueName: "MarkdownStudio.Document"; Flags: uninsdeletevalue; Tasks: markdownopenwith
Root: HKCU; Subkey: "Software\Classes\.markdown\OpenWithProgids"; ValueType: none; ValueName: "MarkdownStudio.Document"; Flags: uninsdeletevalue; Tasks: markdownopenwith
