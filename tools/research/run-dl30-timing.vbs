Option Explicit

Dim args, node, command, shell
Set args = WScript.Arguments
If args.Count <> 2 Then WScript.Quit 2
node = args.Item(0)
If LCase(CreateObject("Scripting.FileSystemObject").GetFileName(node)) <> "node.exe" Then WScript.Quit 2
command = Chr(34) & node & Chr(34)
Select Case args.Item(1)
  Case "prepare-pairs"
    command = command & " --env-file=.env tools/research/collect-dl30-first-pairs.mjs"
  Case "poll"
    command = command & " --env-file=.env tools/research/dl30-parallel-timing.mjs poll .tools/dl30-parallel-timing-round2"
  Case "report-final"
    command = command & " tools/research/dl30-parallel-timing.mjs report-final .tools/dl30-parallel-timing-round2 .tools/dl30-parallel-timing-round2-final.json"
  Case Else
    WScript.Quit 2
End Select

Set shell = CreateObject("WScript.Shell")
' Task Scheduler supplies the checkout as the working directory.
WScript.Quit shell.Run(command, 0, True)
