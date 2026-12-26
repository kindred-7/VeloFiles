procedure VeloFilesSHChangeNotify(wEventId: Integer; uFlags: Cardinal; dwItem1, dwItem2: Cardinal);
  external 'SHChangeNotify@shell32.dll stdcall';

function VeloFilesIsChineseUI: Boolean;
begin
  Result := (GetUILanguage and $3FF) = $04;
end;

function VeloFilesCommandMatchesExe(const Command, Exe: String): Boolean;
begin
  Result := (CompareText(NshProgram(Command), Exe) = 0)
    or (CompareText(NshProgram(NshExpand(Command)), Exe) = 0);
end;

procedure VeloFilesCleanupShellCommand(const CommandKey, Exe, Parent1, Parent2, Parent3: String; var Changed, Failed: Boolean);
var
  Command, Delegate: String;
begin
  if not RegQueryStringValue(HKEY_CURRENT_USER, CommandKey, '', Command) then
  begin
    if RegValueExists(HKEY_CURRENT_USER, CommandKey, '') then
    begin
      Failed := True;
      Log('Cannot read shell command: ' + CommandKey);
    end;
    Exit;
  end;
  if not VeloFilesCommandMatchesExe(Command, Exe) then
    Exit;
  // Remove only our two values. Keep the command for retry if clearing the delegate fails.
  if RegQueryStringValue(HKEY_CURRENT_USER, CommandKey, 'DelegateExecute', Delegate) and (Delegate = '') then
  begin
    if not RegDeleteValue(HKEY_CURRENT_USER, CommandKey, 'DelegateExecute') then
    begin
      Failed := True;
      Log('Could not clear DelegateExecute: ' + CommandKey);
      Exit;
    end;
    Changed := True;
  end;
  if not RegDeleteValue(HKEY_CURRENT_USER, CommandKey, '') then
  begin
    Failed := True;
    Log('Could not clear shell command: ' + CommandKey);
    Exit;
  end;
  Changed := True;
  RegDeleteKeyIfEmpty(HKEY_CURRENT_USER, CommandKey);
  if Parent1 <> '' then
    RegDeleteKeyIfEmpty(HKEY_CURRENT_USER, Parent1);
  if Parent2 <> '' then
    RegDeleteKeyIfEmpty(HKEY_CURRENT_USER, Parent2);
  if Parent3 <> '' then
    RegDeleteKeyIfEmpty(HKEY_CURRENT_USER, Parent3);
end;

procedure VeloFilesRestoreThisPcDefaultVerb(var Changed, Failed: Boolean);
var
  ShellKey, Verb: String;
begin
  ShellKey := 'Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell';
  if not RegQueryStringValue(HKEY_CURRENT_USER, ShellKey, '', Verb) then
    Exit;
  if CompareText(Verb, 'velofiles') <> 0 then
    Exit;
  if RegDeleteValue(HKEY_CURRENT_USER, ShellKey, '') then
    Changed := True
  else begin
    Failed := True;
    Log('Could not clear the This PC default verb: ' + ShellKey);
  end;
end;

procedure VeloFilesRestoreExplorer(FinalPass: Boolean);
var
  Exe: String;
  AssocChanged, Failed: Boolean;
begin
  Exe := ExpandConstant('{app}') + '\VeloFiles.exe';
  AssocChanged := False;
  Failed := False;
  VeloFilesCleanupShellCommand(
    'Software\Classes\Folder\shell\open\command',
    Exe,
    'Software\Classes\Folder\shell\open',
    'Software\Classes\Folder\shell',
    'Software\Classes\Folder', AssocChanged, Failed);
  VeloFilesCleanupShellCommand(
    'Software\Classes\Folder\shell\explore\command',
    Exe,
    'Software\Classes\Folder\shell\explore',
    'Software\Classes\Folder\shell',
    'Software\Classes\Folder', AssocChanged, Failed);
  VeloFilesCleanupShellCommand(
    'Software\Classes\Directory\shell\open\command',
    Exe,
    'Software\Classes\Directory\shell\open',
    'Software\Classes\Directory\shell',
    'Software\Classes\Directory', AssocChanged, Failed);
  VeloFilesCleanupShellCommand(
    'Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow\command',
    Exe,
    'Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell\opennewwindow',
    'Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}\shell',
    'Software\Classes\CLSID\{52205fd8-5dfb-447d-801a-d0b52f2e83e1}', AssocChanged, Failed);
  // Clear the default verb first so `shell` becomes deletable when we own it.
  VeloFilesRestoreThisPcDefaultVerb(AssocChanged, Failed);
  VeloFilesCleanupShellCommand(
    'Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell\velofiles\command',
    Exe,
    'Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell\velofiles',
    'Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}\shell',
    'Software\Classes\CLSID\{20D04FE0-3AEA-1069-A2D8-08002B30309D}', AssocChanged, Failed);
  if AssocChanged then
    VeloFilesSHChangeNotify($08000000, $0000, 0, 0);
  if Failed and FinalPass and not UninstallSilent then
  begin
    if VeloFilesIsChineseUI then
      MsgBox('未能完全恢复文件夹、Win+E 或桌面“此电脑”的打开方式。请确认使用的是原 Windows 账户和原安装目录。如仍无法打开资源管理器，请在 VeloFiles 的 GitHub 仓库反馈。', mbError, MB_OK)
    else
      MsgBox('Could not restore all File Explorer and This PC shortcuts. Check that you used the original Windows account and installation folder. If Explorer still fails to open, report the issue on the VeloFiles GitHub repository.', mbError, MB_OK);
  end;
end;
