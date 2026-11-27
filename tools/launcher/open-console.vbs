' Infinite Canvas launcher -- opens the console panel in the default browser.
'
' The console is a local remote control only. Starting or stopping the service
' happens in main.py's own process; closing the browser does not stop it.
'
' Usage: double-click the launcher .bat in the project root, or run this file
' with wscript.exe. This file is intentionally plain ASCII.

Option Explicit

Dim fso, shell, launcherDir, repo, portFile, scriptPath
Dim port, pythonw, url, i

Set fso = CreateObject("Scripting.FileSystemObject")
Set shell = CreateObject("WScript.Shell")

launcherDir = fso.GetParentFolderName(WScript.ScriptFullName)
repo = fso.GetParentFolderName(fso.GetParentFolderName(launcherDir))
portFile = repo & "\logs\launcher\console-port.txt"
scriptPath = launcherDir & "\console.py"

port = ReadPort(portFile)
If port > 0 Then
    If Not HttpOk("http://127.0.0.1:" & port & "/api/health") Then port = 0
End If
If port = 0 Then port = ScanPorts()

If port = 0 Then
    pythonw = repo & "\python\pythonw.exe"
    If Not fso.FileExists(pythonw) Then
        pythonw = repo & "\python\python.exe"
        If Not fso.FileExists(pythonw) Then pythonw = "pythonw.exe"
    End If
    shell.CurrentDirectory = repo
    shell.Run Quote(pythonw) & " " & Quote(scriptPath), 0, False
    For i = 1 To 60
        WScript.Sleep 250
        port = ScanPorts()
        If port > 0 Then Exit For
    Next
End If

If port = 0 Then
    MsgBox "Cannot start the Infinite Canvas console." & vbCrLf & vbCrLf & _
           "See logs\launcher\console.log for details, or run:" & vbCrLf & _
           "python\python.exe tools\launcher\console.py", vbExclamation, "Infinite Canvas"
    WScript.Quit 1
End If

url = "http://127.0.0.1:" & port & "/"
CreateObject("Shell.Application").ShellExecute url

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