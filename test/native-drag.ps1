param([string]$PathToShare, [string]$Ready, [int]$DropX, [int]$DropY)
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName PresentationFramework
Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class DragMouse {
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(uint flags, uint dx, uint dy, uint data, UIntPtr extra);
    public static void Move(int x, int y) { SetCursorPos(x,y); }
    public static void Down() { mouse_event(2,0,0,0,UIntPtr.Zero); }
    public static void Up() { mouse_event(4,0,0,0,UIntPtr.Zero); }
    public static void Replay(int x, int y, int dropX, int dropY) {
        System.Threading.Tasks.Task.Run(() => {
            Move(x,y);
            Down();
            System.Threading.Thread.Sleep(110);
            Move(x+24,y);
            System.Threading.Thread.Sleep(160);
            Move(dropX-60,dropY);
            System.Threading.Thread.Sleep(220);
            Move(dropX,dropY);
            System.Threading.Thread.Sleep(260);
            Up();
        });
    }
}
"@
$window = [Windows.Window]::new()
$window.Title = 'EdgeDrop test file drag source'
$window.Width = 220
$window.Height = 135
$window.Left = 130
$window.Top = 150
$window.Topmost = $true
$button = [Windows.Controls.Border]::new()
$button.Background = [Windows.Media.Brushes]::White
$window.Content = $button
$script:started = $false
$button.Add_MouseMove({
    param($origin, $event)
    if ($event.LeftButton -ne [Windows.Input.MouseButtonState]::Pressed -or $script:started) { return }
    $script:started = $true
    $data = [Windows.DataObject]::new()
    $data.SetData([Windows.DataFormats]::FileDrop, [string[]]@($PathToShare))
    $result = [Windows.DragDrop]::DoDragDrop($origin, $data, [Windows.DragDropEffects]::Copy)
    Set-Content -LiteralPath $Ready -Value $result
    $window.Close()
})
$window.Add_ContentRendered({
    $origin = $button.PointToScreen([Windows.Point]::new(44, 38))
    [DragMouse]::Replay([int]$origin.X, [int]$origin.Y, $DropX, $DropY)
})
[void]$window.ShowDialog()
