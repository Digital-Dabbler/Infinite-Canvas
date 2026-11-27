' Infinite Canvas launcher -- opens the console panel in the default browser.
'
' The console is a local remote control only. Starting or stopping the service
' happens in main.py's own process; closing the browser does not stop it.
'
' Usage: double-click the launcher .bat in the project root, or run this file
' with wscript.exe. This file is intentionally plain ASCII.
'
' Why it never probes a port before starting: on this machine a TCP connect to a
' closed loopback port waits about two seconds before it is refused. Probing the
' port file first would make a failed panel look like a frozen double-click, so
' the script just (re)starts console.py -- it detects a running instance, heals
' the port file and exits (0.3s) -- and then waits for the port file to appear.

Option Explicit

Dim fso, shell, launcherDir, repo, portFile, scriptPath
Dim port, pythonw, i, launcher

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

launcherDir = fso.GetParentFolderName(WScript.ScriptFullName)
repo = fso.GetParentFolderName(fso.GetParentFolderName(launcherDir))
portFile = repo & "\logs\launcher\console-port.txt"
scriptPath = launcherDir & "\console.py"

' Hot path: the panel is already running and the port file is accurate, so open it
' without spawning anything (0.2s). The one health request only happens when a
' port file exists; with no file there is nothing to wait two seconds for.
port = ReadPort(portFile)
If port > 0 Then
    If Not HttpOk("http://127.0.0.1:" & port & "/api/health") Then port = 0
End If

If port = 0 Then
    ' A stale port file must not be mistaken for a live panel: remove it and let
    ' console.py write a fresh one, whether it starts the panel or finds one
    ' already running.
    If fso.FileExists(portFile) Then fso.DeleteFile portFile, True

    pythonw = repo & "\python\pythonw.exe"
    If Not fso.FileExists(pythonw) Then
        pythonw = repo & "\python\python.exe"
        If Not fso.FileExists(pythonw) Then pythonw = "pythonw.exe"
    End If
    shell.CurrentDirectory = repo
    ' WScript.Shell.Run is the obvious call, but on this machine it holds the child
    ' for ~3 seconds (window style does not matter), so the panel would look frozen.
    ' Exec starts the same pythonw in ~0.4s and needs no console window.
    Set launcher = shell.Exec(Quote(pythonw) & " " & Quote(scriptPath))

    ' Wait for the port file (a file check, not an HTTP request): 80 x 250ms = 20s.
    For i = 1 To 80
        WScript.Sleep 250
        port = ReadPort(portFile)
        If port > 0 Then
            If HttpOk("http://127.0.0.1:" & port & "/api/health") Then Exit For
            port = 0
        End If
    Next
End If

' Last resort: the panel is up but did not manage to write its port file.
If port = 0 Then port = ScanPorts()

If port = 0 Then
    MsgBox "Cannot start the Infinite Canvas console." & vbCrLf & vbCrLf & _
           "See logs\launcher\console.log for details, or run:" & vbCrLf & _
           "python\python.exe tools\launcher\console.py", vbExclamation, "Infinite Canvas"
    WScript.Quit 1
End If

CreateObject("Shell.Application").ShellExecute "http://127.0.0.1:" & port & "/"

Function Quote(text)
    Quote = Chr(34) & text & Chr(34)
End Function

Function ReadPort(path)
    Dim stream, text
    ReadPort = 0
    On Error Resume Next
    If Not fso.FileExists(path) Then Exit Function
    Set stream = fso.OpenTextFile(path, 1, False)
    If Err.Number <> 0 Then
        Err.Clear
        Exit Function
    End If
    text = Trim(stream.ReadLine)
    stream.Close
    If IsNumeric(text) Then ReadPort = CLng(text)
    Err.Clear
End Function

Function ScanPorts()
    Dim candidate
    ScanPorts = 0
    For candidate = 47925 To 47934
        If HttpOk("http://127.0.0.1:" & candidate & "/api/health") Then
            ScanPorts = candidate
            Exit Function
        End If
    Next
End Function

Function HttpOk(address)
    Dim request
    HttpOk = False
    On Error Resume Next
    Set request = CreateObject("MSXML2.XMLHTTP")
    request.Open "GET", address, False
    request.Send
    If Err.Number = 0 Then
        If request.Status = 200 Then HttpOk = True
    End If
    Err.Clear
End Function