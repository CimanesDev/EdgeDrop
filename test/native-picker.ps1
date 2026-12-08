param([string]$PathToShare)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class FilePickerWindow {
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern IntPtr FindWindow(string cls, string title);
    [DllImport("user32.dll")] public static extern bool SetForegroundWindow(IntPtr hwnd);
}
"@
for ($i = 0; $i -lt 70; $i++) {
    $dialog = [FilePickerWindow]::FindWindow('#32770', 'Choose a file to send')
    if ($dialog -ne [IntPtr]::Zero) { break }
    Start-Sleep -Milliseconds 100
}
if ($dialog -eq [IntPtr]::Zero) { throw 'Could not locate EdgeDrop file dialog' }
[void][FilePickerWindow]::SetForegroundWindow($dialog)
[Windows.Forms.SendKeys]::SendWait('%n')
[Windows.Forms.SendKeys]::SendWait(($PathToShare -replace '([+^%~()\[\]{}])','{$1}'))
[Windows.Forms.SendKeys]::SendWait('{ENTER}')
