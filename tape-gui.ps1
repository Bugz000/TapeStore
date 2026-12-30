param(
    [Parameter(Mandatory = $true)][string]$Tape,
    [switch]$Create,
    [switch]$ReadOnly
)

$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[Windows.Forms.Application]::EnableVisualStyles()

$nodePath = (Get-Command node.exe -ErrorAction Stop).Source
$tapePath = [IO.Path]::GetFullPath($Tape)
$serverFile = Join-Path $PSScriptRoot 'tape-web.js'
$archiveCli = Join-Path $PSScriptRoot 'tape-cli.js'
$launch = New-Object Diagnostics.ProcessStartInfo
$launch.FileName = $nodePath
$launch.Arguments = '"{0}" "{1}" --port 0' -f $serverFile, $tapePath
if ($Create) { $launch.Arguments += ' --create' }
if ($ReadOnly) { $launch.Arguments += ' --read-only' }
$launch.UseShellExecute = $false
$launch.RedirectStandardOutput = $true
$launch.RedirectStandardError = $true
$launch.CreateNoWindow = $true
$server = [Diagnostics.Process]::Start($launch)

try {
    $serverAddress = $server.StandardOutput.ReadLine()
    if ($serverAddress -notmatch '^http://127\.0\.0\.1:[0-9]+/$') { throw ('Could not open tape. ' + $server.StandardError.ReadToEnd()) }

    function Invoke-TapeApi($Route, $Method = 'Get', $Json = $null) {
        $parameters = @{ Uri = $serverAddress + 'api/' + $Route; Method = $Method; Headers = @{ 'X-TapeStore-Request' = 'local' }; TimeoutSec = 120 }
        if ($null -ne $Json) {
            $parameters.ContentType = 'application/json; charset=utf-8'
            $parameters.Body = [Text.Encoding]::UTF8.GetBytes(($Json | ConvertTo-Json -Depth 64 -Compress))
        }
        Invoke-RestMethod @parameters
    }

    $form = New-Object Windows.Forms.Form
    $form.Text = 'TapeStore | ' + [IO.Path]::GetFileName($tapePath)
    $form.StartPosition = 'CenterScreen'
    $form.ClientSize = New-Object Drawing.Size(860, 650)
    $form.MinimumSize = New-Object Drawing.Size(720, 530)
    $form.Font = New-Object Drawing.Font('Segoe UI', 10)

    $tabs = New-Object Windows.Forms.TabControl
    $tabs.Dock = 'Fill'
    $form.Controls.Add($tabs)
    $documents = New-Object Windows.Forms.TabPage 'Documents'
    $maintenance = New-Object Windows.Forms.TabPage 'Archive and maintenance'
    $tabs.TabPages.Add($documents)
    $tabs.TabPages.Add($maintenance)

    function New-Layout($Parent) {
        $layout = New-Object Windows.Forms.TableLayoutPanel
        $layout.Dock = 'Fill'
        $layout.Padding = New-Object Windows.Forms.Padding(12)
        $layout.ColumnCount = 1
        $layout.RowCount = 4
        [void]$layout.RowStyles.Add((New-Object Windows.Forms.RowStyle('AutoSize')))
        [void]$layout.RowStyles.Add((New-Object Windows.Forms.RowStyle('AutoSize')))
        [void]$layout.RowStyles.Add((New-Object Windows.Forms.RowStyle('Percent', 100)))
        [void]$layout.RowStyles.Add((New-Object Windows.Forms.RowStyle('AutoSize')))
        $Parent.Controls.Add($layout)
        return $layout
    }

    function New-Bar($Layout, $Row) {
        $bar = New-Object Windows.Forms.FlowLayoutPanel
        $bar.Dock = 'Fill'
        $bar.AutoSize = $true
        $Layout.Controls.Add($bar, 0, $Row)
        return $bar
    }

    function Add-Field($Bar, $Label, $Value, $Width) {
        $caption = New-Object Windows.Forms.Label
        $caption.Text = $Label
        $caption.AutoSize = $true
        $caption.Margin = New-Object Windows.Forms.Padding(3, 8, 3, 0)
        $field = New-Object Windows.Forms.TextBox
        $field.Text = $Value
        $field.Width = $Width
        $Bar.Controls.Add($caption)
        $Bar.Controls.Add($field)
        return $field
    }

    function Add-Button($Bar, $Text, $Action, [switch]$Mutates) {
        $button = New-Object Windows.Forms.Button
        $button.Text = $Text
        $button.AutoSize = $true
        $button.Enabled = -not ($ReadOnly -and $Mutates)
        $button.Tag = $Action
        $button.Add_Click({
            param($sender, $eventArgs)
            try { & $sender.Tag; Update-Status }
            catch { [void][Windows.Forms.MessageBox]::Show($_.Exception.Message, 'TapeStore') }
        })
        $Bar.Controls.Add($button)
    }

    $docLayout = New-Layout $documents
    $selection = New-Bar $docLayout 0
    $collection = Add-Field $selection 'Collection' 'notes' 150
    $id = Add-Field $selection 'Document ID' '' 240
    $search = New-Bar $docLayout 1
    $filter = Add-Field $search 'Filter JSON' '{}' 295
    $result = New-Object Windows.Forms.SplitContainer
    $result.Dock = 'Fill'
    $result.Orientation = 'Horizontal'
    $docLayout.Controls.Add($result, 0, 2)
    $editor = New-Object Windows.Forms.TextBox
    $editor.Multiline = $true
    $editor.AcceptsReturn = $true
    $editor.ScrollBars = 'Both'
    $editor.Font = New-Object Drawing.Font('Consolas', 11)
    $editor.Dock = 'Fill'
    $editor.Text = '{"title":"A new record"}'
    $result.Panel1.Controls.Add($editor)
    $matches = New-Object Windows.Forms.ListBox
    $matches.Dock = 'Fill'
    $matches.DisplayMember = 'id'
    $result.Panel2.Controls.Add($matches)
    $writes = New-Bar $docLayout 3

    $archiveLayout = New-Layout $maintenance
    $archiveActions = New-Bar $archiveLayout 0
    $archiveDetails = New-Bar $archiveLayout 1
    $directory = Add-Field $archiveDetails 'Virtual directory' '' 260
    $output = New-Object Windows.Forms.TextBox
    $output.Multiline = $true
    $output.ReadOnly = $true
    $output.WordWrap = $false
    $output.ScrollBars = 'Both'
    $output.Dock = 'Fill'
    $output.Font = New-Object Drawing.Font('Consolas', 11)
    $archiveLayout.Controls.Add($output, 0, 2)

    $status = New-Object Windows.Forms.StatusStrip
    $statusLabel = New-Object Windows.Forms.ToolStripStatusLabel
    [void]$status.Items.Add($statusLabel)
    $form.Controls.Add($status)

    function Update-Status {
        $info = Invoke-TapeApi 'info'
        $statusLabel.Text = '{0}  |  {1} staged  |  {2} segments  |  {3}' -f $info.name, $info.staged, $info.segments, $info.redundancy
    }
    function CollectionQuery { [Uri]::EscapeDataString($collection.Text) }
    function DocumentQuery { (CollectionQuery) + '&id=' + [Uri]::EscapeDataString($id.Text) }

    Add-Button $selection 'Look up' { $row = Invoke-TapeApi ('document?collection=' + (DocumentQuery)); $editor.Text = $row.document | ConvertTo-Json -Depth 64 }
    Add-Button $search 'Find' {
        $query = @{ where = ($filter.Text | ConvertFrom-Json); limit = 200 }
        $found = Invoke-TapeApi ('find?collection=' + (CollectionQuery)) 'Post' $query
        $matches.Items.Clear()
        foreach ($item in $found.results) { [void]$matches.Items.Add($item) }
    }
    $matches.Add_DoubleClick({
        $item = $matches.SelectedItem
        if ($null -ne $item) { $id.Text = $item.id; $editor.Text = $item.document | ConvertTo-Json -Depth 64 }
    })
    Add-Button $writes 'Stage put' { [void](Invoke-TapeApi ('put?collection=' + (DocumentQuery)) 'Post' @{ document = ($editor.Text | ConvertFrom-Json) }) } -Mutates
    Add-Button $writes 'Push new ID' { $id.Text = (Invoke-TapeApi ('push?collection=' + (CollectionQuery)) 'Post' @{ document = ($editor.Text | ConvertFrom-Json) }).id } -Mutates
    Add-Button $writes 'Stage delete' { [void](Invoke-TapeApi ('delete?collection=' + (DocumentQuery)) 'Post') } -Mutates
    Add-Button $writes 'Flush writes' { [void](Invoke-TapeApi 'flush' 'Post') } -Mutates
    Add-Button $writes 'Discard staged' {
        if ([Windows.Forms.MessageBox]::Show('Discard all staged changes?', 'TapeStore', 'YesNo') -eq 'Yes') {
            [void](Invoke-TapeApi 'discard' 'Post')
        }
    } -Mutates

    Add-Button $archiveActions 'Pack directory' {
        $pick = New-Object Windows.Forms.FolderBrowserDialog
        try {
            if ($pick.ShowDialog() -ne 'OK') { return }
            $save = New-Object Windows.Forms.SaveFileDialog
            try {
                $save.Filter = 'TapeStore archive (*.tape)|*.tape'
                if ($save.ShowDialog() -ne 'OK') { return }
                $output.Text = (& $nodePath $archiveCli pack $save.FileName $pick.SelectedPath 2>&1 | Out-String)
                if ($LASTEXITCODE -ne 0) { throw $output.Text }
            } finally { $save.Dispose() }
        } finally { $pick.Dispose() }
    }
    Add-Button $archiveActions 'Extract committed tape' {
        $pick = New-Object Windows.Forms.FolderBrowserDialog
        try {
            if ($pick.ShowDialog() -ne 'OK') { return }
            $output.Text = (& $nodePath $archiveCli extract $tapePath $pick.SelectedPath 2>&1 | Out-String)
            if ($LASTEXITCODE -ne 0) { throw $output.Text }
        } finally { $pick.Dispose() }
    }
    Add-Button $archiveActions 'Preview Braille' { $output.Text = (Invoke-TapeApi 'preview').rows }
    Add-Button $archiveActions 'Verify tape' { $output.Text = Invoke-TapeApi 'verify' 'Post' | ConvertTo-Json -Depth 12 }
    Add-Button $archiveActions 'Compact tape' {
        if ([Windows.Forms.MessageBox]::Show('Compact the tape and keep a backup?', 'TapeStore', 'YesNo') -eq 'Yes') {
            $output.Text = Invoke-TapeApi 'compact' 'Post' | ConvertTo-Json -Depth 12
        }
    } -Mutates
    Add-Button $archiveDetails 'List files' { $output.Text = Invoke-TapeApi ('files?directory=' + [Uri]::EscapeDataString($directory.Text)) | ConvertTo-Json -Depth 12 }

    $form.Add_FormClosing({
        param($sender, $eventArgs)
        try {
            $info = Invoke-TapeApi 'info'
            if ($info.staged -and [Windows.Forms.MessageBox]::Show('Discard staged writes and close?', 'TapeStore', 'YesNo') -ne 'Yes') { $eventArgs.Cancel = $true }
        } catch { $null = $_ }
    })
    Update-Status
    [void]$form.ShowDialog()
} finally {
    if (-not $server.HasExited) { $server.Kill(); $server.WaitForExit() }
    $server.Dispose()
}
