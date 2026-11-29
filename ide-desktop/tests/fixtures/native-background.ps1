param([Parameter(Mandatory=$true)][string]$StatePath, [Parameter(Mandatory=$true)][string]$StopPath)
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = New-Object System.Text.UTF8Encoding($false)
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.AppContext]::SetSwitch('Switch.UseLegacyAccessibilityFeatures',$false)
[System.AppContext]::SetSwitch('Switch.UseLegacyAccessibilityFeatures.2',$false)
[System.AppContext]::SetSwitch('Switch.UseLegacyAccessibilityFeatures.3',$false)
[System.Windows.Forms.Application]::EnableVisualStyles()
[System.Windows.Forms.Application]::SetCompatibleTextRenderingDefault($false)
Add-Type -ReferencedAssemblies @([System.Windows.Forms.Form].Assembly.Location,[System.Drawing.Color].Assembly.Location) -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
using System.Windows.Forms;
public sealed class YoyNativeFixture : Form {
  protected override bool ShowWithoutActivation { get { return true; } }
  protected override CreateParams CreateParams { get { var p = base.CreateParams; p.ExStyle |= 0x08000000; return p; } }
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  private delegate void WinEventProc(IntPtr hook,uint evt,IntPtr hwnd,int obj,int child,uint thread,uint time);
  [DllImport("user32.dll")] private static extern IntPtr SetWinEventHook(uint min,uint max,IntPtr module,WinEventProc callback,uint process,uint thread,uint flags);
  [DllImport("user32.dll")] private static extern bool UnhookWinEvent(IntPtr hook);
  private static WinEventProc observer; private static IntPtr hookHandle;
  public static bool EverForeground { get; private set; }
  public static void ObserveForeground(IntPtr target) {
    observer=(hook,evt,hwnd,obj,child,thread,time)=>{if(hwnd==target)EverForeground=true;};
    hookHandle=SetWinEventHook(3,3,IntPtr.Zero,observer,0,0,0);
    if(hookHandle==IntPtr.Zero)throw new Exception("Foreground observer is unavailable");
  }
  public static void StopObserving(){if(hookHandle!=IntPtr.Zero){UnhookWinEvent(hookHandle);hookHandle=IntPtr.Zero;}}
}
'@
[void][YoyNativeFixture]::SetProcessDPIAware()
$form = New-Object YoyNativeFixture
$form.Text = 'YOY Native Background Fixture ' + $PID
$form.Name = 'YoyNativeFixture'
$form.ShowInTaskbar = $false
$form.StartPosition = 'Manual'
$form.AutoScaleMode = 'None'
$form.Size = New-Object Drawing.Size(640,460)
$virtual = [Windows.Forms.SystemInformation]::VirtualScreen
$form.Location = New-Object Drawing.Point(($virtual.Right + 100),($virtual.Top + 100))
$form.BackColor = [Drawing.Color]::FromArgb(242,242,242)
$title = New-Object Windows.Forms.Label
$title.Text = 'BACKGROUND CONTROL VERIFICATION'
$title.Location = New-Object Drawing.Point(24,22)
$title.Size = New-Object Drawing.Size(560,34)
$title.Font = New-Object Drawing.Font('Segoe UI',15,[Drawing.FontStyle]::Bold)
$field = New-Object Windows.Forms.TextBox
$field.Name = 'BackgroundValue'
$field.AccessibleName = 'Background value'
$field.Text = 'initial value'
$field.Location = New-Object Drawing.Point(24,78)
$field.Size = New-Object Drawing.Size(380,30)
$field.Font = New-Object Drawing.Font('Segoe UI',12)
$button = New-Object Windows.Forms.Button
$button.Name = 'ApplyValue'
$button.AccessibleName = 'Apply value'
$button.Text = 'Apply value'
$button.Location = New-Object Drawing.Point(430,76)
$button.Size = New-Object Drawing.Size(150,36)
$panel = New-Object Windows.Forms.Panel
$panel.Name = 'StatePanel'
$panel.AccessibleName = 'Visual state panel'
$panel.Location = New-Object Drawing.Point(24,144)
$panel.Size = New-Object Drawing.Size(556,226)
$panel.BackColor = [Drawing.Color]::FromArgb(180,30,40)
$stateLabel = New-Object Windows.Forms.Label
$stateLabel.Text = 'NOT APPLIED'
$stateLabel.AccessibleName = 'Application result'
$stateLabel.ForeColor = [Drawing.Color]::White
$stateLabel.AutoSize = $false
$stateLabel.Location = New-Object Drawing.Point(18,60)
$stateLabel.Size = New-Object Drawing.Size(520,90)
$stateLabel.Font = New-Object Drawing.Font('Segoe UI',18,[Drawing.FontStyle]::Bold)
$panel.Controls.Add($stateLabel)
$form.Controls.AddRange(@($title,$field,$button,$panel))
$script:appliedCount = 0
function Save-State {
  $rect = $form.Bounds
  $onScreen = $false
  foreach ($screen in [Windows.Forms.Screen]::AllScreens) { if ($rect.IntersectsWith($screen.Bounds)) { $onScreen = $true } }
  $value = [ordered]@{pid=$PID;hwnd=$form.Handle.ToInt64();title=$form.Text;value=$field.Text;applied=$script:appliedCount;result=$stateLabel.Text;onScreen=$onScreen;focused=($form.Handle -eq [YoyNativeFixture]::GetForegroundWindow());everForeground=[YoyNativeFixture]::EverForeground;foreground=[YoyNativeFixture]::GetForegroundWindow().ToInt64()}
  [IO.File]::WriteAllText($StatePath,($value | ConvertTo-Json -Compress),(New-Object Text.UTF8Encoding($false)))
}
$button.Add_Click({$script:appliedCount++;$stateLabel.Text='APPLIED: '+$field.Text;$panel.BackColor=[Drawing.Color]::FromArgb(30,150,80);Save-State})
$form.Add_Shown({Save-State})
$timer = New-Object Windows.Forms.Timer
$timer.Interval = 150
$timer.Add_Tick({if(Test-Path -LiteralPath $StopPath){$form.Close()}else{Save-State}})
$timer.Start()
[YoyNativeFixture]::ObserveForeground($form.Handle)
try { [Windows.Forms.Application]::Run($form) } finally { [YoyNativeFixture]::StopObserving();$timer.Stop();$timer.Dispose();$form.Dispose() }
