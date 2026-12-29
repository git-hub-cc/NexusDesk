param([int]$DesktopId, [int]$StartX, [int]$StartY, [int]$EndX, [int]$EndY)

$ErrorActionPreference = 'Stop'
Add-Type -ReferencedAssemblies System.Drawing -TypeDefinition @"
using System.Runtime.InteropServices;
public static class NativeDrag {
    [DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool ClientToScreen(System.IntPtr window, ref System.Drawing.Point point);
    [DllImport("user32.dll")] public static extern bool SetCursorPos(int x, int y);
    [DllImport("user32.dll")] public static extern void mouse_event(int flags, int x, int y, int data, int extra);
    [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
}
"@

[void][NativeDrag]::SetProcessDPIAware()
$window = (Get-Process -Id $DesktopId).MainWindowHandle
$origin = [Drawing.Point]::new(0, 0)
if ($window -eq 0 -or -not [NativeDrag]::ClientToScreen($window, [ref]$origin)) {
    throw 'Cannot locate the test window.'
}

function Move-TestPointer([int]$X, [int]$Y) {
    if ([NativeDrag]::GetForegroundWindow() -ne $window) {
        throw 'Test window lost foreground focus.'
    }
    if (-not [NativeDrag]::SetCursorPos(($origin.X + $X), ($origin.Y + $Y))) {
        throw 'Cannot move the pointer.'
    }
}

Move-TestPointer $StartX $StartY
Start-Sleep -Milliseconds 150
Move-TestPointer $StartX $StartY
try {
    [NativeDrag]::mouse_event(2, 0, 0, 0, 0)
    for ($step = 1; $step -le 24; $step++) {
        Move-TestPointer ($StartX + ($EndX - $StartX) * $step / 24) ($StartY + ($EndY - $StartY) * $step / 24)
        Start-Sleep -Milliseconds 24
    }
    Start-Sleep -Milliseconds 300
} finally {
    [NativeDrag]::mouse_event(4, 0, 0, 0, 0)
}
