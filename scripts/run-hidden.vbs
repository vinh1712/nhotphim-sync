' Chay trigger-dispatch.ps1 tu Task Scheduler MAKHONG mo cua so terminal.
' Duong dan suy tu thu muc chua script de co the chep ca 2 file di noi khac.
' 0 = an cua so, True = doi script ket thuc de Task Scheduler tinh dung thoi gian chay.
Option Explicit
Dim shell, folder, cmd
folder = Left(WScript.ScriptFullName, InStrRev(WScript.ScriptFullName, "\"))
Set shell = CreateObject("WScript.Shell")
cmd = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File """ & folder & "trigger-dispatch.ps1"""
shell.Run cmd, 0, True
