Set shell = CreateObject("WScript.Shell")
Set fso = CreateObject("Scripting.FileSystemObject")
scriptDir = fso.GetParentFolderName(WScript.ScriptFullName)
repoRoot = fso.GetParentFolderName(scriptDir)
trayScript = fso.BuildPath(scriptDir, "windows_tray.py")
configPath = fso.BuildPath(repoRoot, "config.json")
shell.CurrentDirectory = repoRoot
shell.Run "pythonw """ & trayScript & """ --config """ & configPath & """", 0, False
