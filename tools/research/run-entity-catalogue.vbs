Option Explicit

Dim args, origin, shell, files, script, powershell, command
Set args = WScript.Arguments
If args.Count <> 1 Then WScript.Quit 2
origin = args.Item(0)
If origin <> "pc1" And origin <> "pc2" Then WScript.Quit 2

Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
script = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "sync-entity-catalogue.ps1")
powershell = shell.ExpandEnvironmentStrings("%SystemRoot%") & "\System32\WindowsPowerShell\v1.0\powershell.exe"
command = Chr(34) & powershell & Chr(34) & " -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File " _
  & Chr(34) & script & Chr(34) & " -Origin " & origin
WScript.Quit shell.Run(command, 0, True)
