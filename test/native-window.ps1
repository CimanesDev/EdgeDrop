param([int]$AppPid, [ValidateSet('Close', 'Minimize', 'Restore', 'Minimized')][string]$Action)
$ErrorActionPreference = 'Stop'
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class EdgeDropWindow {
    private delegate bool EnumProc(IntPtr hwnd, IntPtr arg);
    [DllImport("user32.dll")] private static extern bool EnumWindows(EnumProc callback, IntPtr arg);
    [DllImport("user32.dll")] private static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll", CharSet=CharSet.Unicode)] private static extern int GetWindowText(IntPtr hwnd, System.Text.StringBuilder title, int length);
    [DllImport("user32.dll")] public static extern bool PostMessage(IntPtr hwnd, uint message, IntPtr wParam, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr hwnd, int command);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hwnd);
    public static IntPtr Find(uint pid) {
        IntPtr result = IntPtr.Zero;
        EnumWindows((hwnd, arg) => {
            uint owner;
            GetWindowThreadProcessId(hwnd, out owner);
            if (owner != pid) return true;
            var title = new System.Text.StringBuilder(256);
            GetWindowText(hwnd, title, title.Capacity);
            if (title.ToString() != "Fling" && !title.ToString().EndsWith("Demo partner")) return true;
            result = hwnd;
            return false;
        }, IntPtr.Zero);
        return result;
    }
}
"@
$window = [EdgeDropWindow]::Find($AppPid)
if ($window -eq [IntPtr]::Zero) { throw 'Could not find the EdgeDrop window' }
switch ($Action) {
    'Close' { [void][EdgeDropWindow]::PostMessage($window, 16, [IntPtr]::Zero, [IntPtr]::Zero) }
    'Minimize' { [void][EdgeDropWindow]::ShowWindow($window, 6) }
    'Restore' { [void][EdgeDropWindow]::ShowWindow($window, 9) }
    'Minimized' {
        for ($attempt = 0; $attempt -lt 25; $attempt++) {
            if ([EdgeDropWindow]::IsIconic($window)) { return }
            Start-Sleep -Milliseconds 100
        }
        throw 'EdgeDrop did not remain minimized'
    }
}
