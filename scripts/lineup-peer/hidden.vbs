Option Explicit
Dim args, shell, files, script, command, item, result
Set args = WScript.Arguments
If args.Count <> 4 Then WScript.Quit 2
For Each item In args
  If InStr(item, Chr(34)) Or InStr(item, "%") Or InStr(item, vbCr) Or InStr(item, vbLf) Then WScript.Quit 2
Next
Set shell = CreateObject("WScript.Shell")
Set files = CreateObject("Scripting.FileSystemObject")
script = files.BuildPath(files.GetParentFolderName(WScript.ScriptFullName), "hidden.mjs")
shell.CurrentDirectory = args.Item(1)
command = Chr(34) & args.Item(0) & Chr(34) & " " & Chr(34) & script & Chr(34) _
  & " " & Chr(34) & args.Item(2) & Chr(34) & " " & Chr(34) & args.Item(3) & Chr(34)
On Error Resume Next
result = shell.Run(command, 0, True)
If Err.Number <> 0 Then WScript.Quit 1
On Error GoTo 0
WScript.Quit result
