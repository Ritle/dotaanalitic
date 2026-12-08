Option Explicit
Dim shell
Set shell = CreateObject("WScript.Shell")
WScript.Quit shell.Run("powershell.exe -NoProfile -NonInteractive -ExecutionPolicy RemoteSigned -File tools\research\run-dl30-playoff-bo3.ps1", 0, True)
