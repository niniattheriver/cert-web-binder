# 다른 프로그램의 명령 창에 보이는 글자를 읽어 파일로 남긴다(start-bat-test.ps1 이 따로 띄워 부른다: 자기 창을 버리고 그 창에 붙기 때문).
#   powershell -NoProfile -ExecutionPolicy Bypass -File packaging\ci\console-text.ps1 -ProcessId <창을 연 cmd 의 PID> -Out <파일> [-Close]
# 첫 줄은 'codepage=<창의 출력 코드 페이지>', 그 아래는 화면의 줄. -Close 는 창의 닫기 단추를 누른 것과 같다(WM_CLOSE).
param(
  [Parameter(Mandatory = $true)][int]$ProcessId,
  [Parameter(Mandatory = $true)][string]$Out,
  [switch]$Close
)
$ErrorActionPreference = 'Stop'
# -IgnoreWarnings: Add-Type 은 컴파일러 경고도 오류로 본다(5.1 의 컴파일러는 Windows 가 채우는 구조체의 필드를 경고한다)
Add-Type -IgnoreWarnings -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

public static class QaeConsole {
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(int processId);
  [DllImport("kernel32.dll")] static extern uint GetConsoleOutputCP();
  [DllImport("kernel32.dll")] static extern IntPtr GetConsoleWindow();
  [DllImport("user32.dll", SetLastError = true)] static extern bool PostMessage(IntPtr window, uint message, IntPtr w, IntPtr l);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern SafeFileHandle CreateFile(string name, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [StructLayout(LayoutKind.Sequential)] struct Coord { public short X; public short Y; }
  [StructLayout(LayoutKind.Sequential)] struct Rect { public short Left; public short Top; public short Right; public short Bottom; }
  [StructLayout(LayoutKind.Sequential)] struct BufferInfo { public Coord Size; public Coord Cursor; public ushort Attributes; public Rect Window; public Coord Largest; }
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetConsoleScreenBufferInfo(SafeFileHandle handle, out BufferInfo info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool ReadConsoleOutputCharacterW(SafeFileHandle handle, [Out] char[] buffer, uint length, Coord start, out uint read);

  public static string[] Read(int processId) {
    FreeConsole();
    if (!AttachConsole(processId)) throw new Win32Exception(Marshal.GetLastWin32Error());
    var lines = new List<string>();
    lines.Add("codepage=" + GetConsoleOutputCP());
    using (var screen = CreateFile("CONOUT$", 0xC0000000, 3, IntPtr.Zero, 3, 0, IntPtr.Zero)) {
      if (screen.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      BufferInfo info;
      if (!GetConsoleScreenBufferInfo(screen, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
      for (short y = 0; y <= info.Cursor.Y; y++) {
        var row = new char[info.Size.X];
        uint read;
        var start = new Coord(); start.Y = y;
        if (!ReadConsoleOutputCharacterW(screen, row, (uint)row.Length, start, out read)) throw new Win32Exception(Marshal.GetLastWin32Error());
        lines.Add(new string(row, 0, (int)read).TrimEnd(' ', '\0'));
      }
    }
    return lines.ToArray();
  }

  public static bool Close() {
    IntPtr window = GetConsoleWindow();
    bool sent = window != IntPtr.Zero && PostMessage(window, 0x10, IntPtr.Zero, IntPtr.Zero);
    FreeConsole(); // 창과 함께 끝나지 않게 떨어진다
    return sent;
  }
}
'@
# 창 너비 때문에 설치 번호가 두 줄에 걸쳐도 시험 기록에 남기지 않는다.
$screen = [QaeConsole]::Read($ProcessId) -join "`r`n"
$screen = $screen -creplace '(?:[A-HJ-NP-Z2-9]\s*){4}-\s*(?:[A-HJ-NP-Z2-9]\s*){3}[A-HJ-NP-Z2-9]', '[숨김]'
[System.IO.File]::WriteAllText($Out, $screen, (New-Object System.Text.UTF8Encoding $false))
if ($Close -and -not [QaeConsole]::Close()) { exit 2 }
exit 0
