Set fso = CreateObject("Scripting.FileSystemObject")
rootDir = fso.GetParentFolderName(WScript.ScriptFullName)
Set shell = CreateObject("WScript.Shell")
shell.CurrentDirectory = rootDir
shell.Run "cmd /c node """ & rootDir & "\server\bridgeServer.mjs"" >> """ & rootDir & "\bridge.log"" 2>&1", 0, False
